import { createHash } from 'node:crypto';
import { modeIdPattern, noMode, stockModes } from '../mode-api/index.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  ModeSelectionOption,
  QuestionAnswer,
  QuestionRecord,
  RuntimeCommand,
  SessionModeState,
} from '../workflow-api/index.js';
import type { CommandRoutes } from './command-dispatch.js';
import { CommandRejectedError } from './command-outcome.js';

type ReplyCommand = Extract<RuntimeCommand, { type: 'mode.select' | 'question.answer' }>;
type ReplyResult = { kind: 'ordinary' | 'applied' } | { kind: 'choose'; message: string };
type ReplyReceipt = { id: string; digest: string } & (
  { command: ReplyCommand } | { result: ReplyResult }
);

function normalized(text: string) {
  return text.trim().toLowerCase().replaceAll('’', "'").replace(/[.!]$/, '').trim();
}

function requestedMode(text: string) {
  switch (normalized(text)) {
    case "let's plan this":
    case 'lets plan this':
    case 'start planning':
      return stockModes.plan;
    case "let's design this":
    case 'lets design this':
      return stockModes.design;
    case 'enter goal mode':
      return stockModes.goal;
    case 'return to no mode':
    case 'return to no-mode':
      return noMode;
  }
  const mode = normalized(text).match(/^\/mode (\S+)$/)?.[1];
  if (mode === 'plan' || mode === 'design' || mode === 'goal') return stockModes[mode];
  return mode && modeIdPattern.test(mode) ? mode : undefined;
}

function answerCommand(question: QuestionRecord, answer: QuestionAnswer): ReplyCommand {
  return {
    type: 'question.answer',
    questionId: question.id,
    expectedRevision: question.revision,
    answer,
  };
}

function approvalReply(
  text: string,
  pending: readonly QuestionRecord[],
): ReplyCommand | ReplyResult | undefined {
  const explicit = normalized(text).match(
    /^(?:(?:i )?approve(?: (?:the |this )?(plan|goal))?|start (?:the |this )?(goal))$/,
  );
  if (!explicit) return;
  const target = explicit[1] ?? explicit[2];
  const choices = pending.flatMap((question) =>
    question.subject.kind === 'plan-approval'
      ? question.options
          .filter(({ id }) =>
            target ? id === `approve-${target}` : id === 'approve-plan' || id === 'approve-goal',
          )
          .map(({ id }) => answerCommand(question, { kind: 'option', optionId: id }))
      : [],
  );
  if (choices.length === 1) return choices[0];
  return {
    kind: 'choose',
    message: choices.length
      ? 'More than one approval is available. Open the intended Question card or name the Plan or Goal.'
      : 'There is no current approval matching that reply. Open the current Question card.',
  };
}

function questionReply(
  text: string,
  questions: readonly QuestionRecord[],
): ReplyCommand | ReplyResult {
  const pending = questions.filter(({ status }) => status === 'pending');
  const addressed = text.trim().match(/^answer\s+([^:\s]+)\s*:\s*([\s\S]+)$/i);
  if (addressed) {
    const [, id, value] = addressed;
    const question = pending.find((question) => question.id === id);
    if (!question)
      return { kind: 'choose', message: 'Open the current Question and choose an answer.' };
    const options = question.options.filter(
      ({ id, label }) =>
        normalized(id) === normalized(value) || normalized(label) === normalized(value),
    );
    if (options.length > 1)
      return { kind: 'choose', message: 'Choose the exact option in the Question card.' };
    if (options[0]) return answerCommand(question, { kind: 'option', optionId: options[0].id });
    if (question.subject.kind !== 'plan-approval')
      return answerCommand(question, { kind: 'text', text: value.trim() });
    const approval = approvalReply(value, [question]);
    if (approval) return approval;
    const feedback = value.match(/^revise(?: plan)?\s*:\s*([\s\S]+)$/i)?.[1]?.trim();
    return feedback
      ? answerCommand(question, { kind: 'text', text: feedback })
      : {
          kind: 'choose',
          message: 'Choose a listed action, or say “revise: …” to request changes.',
        };
  }

  return approvalReply(text, pending) ?? { kind: 'ordinary' };
}

export function createWorkflowChat(
  store: CoordinationStore,
  read: (sessionId: string) => {
    sessionMode?: SessionModeState;
    modeSelections?: ModeSelectionOption[];
    questions?: QuestionRecord[];
  },
  apply: (sessionId: string, command: ReplyCommand) => Promise<unknown>,
): CommandRoutes<'workflow.chat'> {
  const pending = new Map<string, Promise<ReplyResult>>();
  return {
    'workflow.chat': {
      effects: [],
      async run({ session, actor, recordCommit }, { requestId: id, text }) {
        if (actor.kind !== 'user')
          throw new CommandRejectedError(
            'forbidden',
            'Workflow chat replies require an authenticated user',
          );
        const digest = createHash('sha256').update(text).digest('hex');
        const stored = store.record<ReplyReceipt>(session.id, 'workflow-chat', id);
        if (stored?.digest !== undefined && stored.digest !== digest)
          throw new CommandRejectedError(
            'state-conflict',
            'This chat submission already has a different reply',
          );
        if (stored && 'result' in stored) return stored.result;
        const key = JSON.stringify([session.id, id]);
        const applying = pending.get(key);
        if (applying) return applying;
        let resolved: ReplyCommand | ReplyResult;
        if (stored) {
          resolved = stored.command;
        } else {
          const current = read(session.id);
          const mode = requestedMode(text);
          if (mode && current.sessionMode) {
            const option = current.modeSelections?.find(({ id }) => id === mode);
            resolved = !option?.available
              ? { kind: 'choose', message: 'That Mode is unavailable in this Session.' }
              : (option.preparation?.length ?? 0) > 1
                ? { kind: 'choose', message: 'Open the Mode menu and choose the intended draft.' }
                : {
                    type: 'mode.select',
                    mode,
                    expectedRevision: current.sessionMode.revision,
                    planId: option.preparation?.[0]?.id,
                  };
          } else {
            resolved = questionReply(text, current.questions ?? []);
          }
        }
        if ('kind' in resolved) {
          if (resolved.kind !== 'ordinary')
            store.putRecord<ReplyReceipt>(session.id, 'workflow-chat', {
              id,
              digest,
              result: resolved,
            });
          return resolved;
        }
        store.putRecord<ReplyReceipt>(session.id, 'workflow-chat', {
          id,
          digest,
          command: resolved,
        });
        const result = apply(session.id, resolved).then(() => {
          const confirmed = { kind: 'applied' } as const;
          store.putRecord<ReplyReceipt>(session.id, 'workflow-chat', {
            id,
            digest,
            result: confirmed,
          });
          recordCommit({ command: 'workflow.chat', recordId: id });
          return confirmed;
        });
        pending.set(key, result);
        try {
          return await result;
        } finally {
          pending.delete(key);
        }
      },
    },
  };
}
