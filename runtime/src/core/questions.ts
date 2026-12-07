import { createHash, randomUUID } from 'node:crypto';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  Decision,
  QuestionAnswer,
  QuestionDraft,
  QuestionRecord,
  RuntimeActor,
  RuntimeCommand,
} from '../workflow-api/index.js';
import type { CommandRoutes } from './command-dispatch.js';
import { CommandRejectedError, recordStoredCommand } from './command-outcome.js';

type QuestionCommand = Extract<RuntimeCommand['type'], `question.${string}`>;
type QuestionOffer = {
  id: string;
  turnId: string;
  questionIds: string[];
  receipt: string;
  text: string;
};

export function legacyPlanDecisions(store: CoordinationStore, sessionId: string): Decision[] {
  return store
    .records<Decision | QuestionRecord>(sessionId, 'decision')
    .filter((record): record is Decision => !('subject' in record));
}

export function pendingTaskQuestions(
  store: Pick<CoordinationStore, 'records'>,
  sessionId: string,
  taskId: string,
) {
  return store
    .records<Decision | QuestionRecord>(sessionId, 'decision')
    .filter(
      (record) =>
        'subject' in record &&
        record.status === 'pending' &&
        record.blocking &&
        record.subject.kind === 'task' &&
        record.subject.taskId === taskId,
    );
}

export class Questions {
  constructor(private readonly store: CoordinationStore) {}

  list(sessionId: string): QuestionRecord[] {
    return this.store
      .records<QuestionRecord | Decision>(sessionId, 'decision')
      .filter((record): record is QuestionRecord => 'subject' in record);
  }

  blocksPlan(sessionId: string, planId: string, kind?: 'design' | 'plan'): boolean {
    return this.list(sessionId).some(
      ({ subject, status, blocking }) =>
        status === 'pending' &&
        blocking &&
        (subject.kind === 'design' || subject.kind === 'plan') &&
        (!kind || subject.kind === kind) &&
        subject.planId === planId,
    );
  }

  offerAnswers(sessionId: string, nativeAgentId: string, turnId: string) {
    const previous = this.store.record<QuestionOffer>(sessionId, 'question-offer', nativeAgentId);
    if (previous?.turnId === turnId) return { receipt: previous.receipt, text: previous.text };
    const answered = this.list(sessionId)
      .filter(
        (item): item is Extract<QuestionRecord, { status: 'answered' }> =>
          item.status === 'answered' &&
          !item.deliveredAt &&
          item.proposer.kind === 'agent' &&
          item.proposer.nativeAgentId === nativeAgentId,
      )
      .slice(0, 8);
    if (answered.length === 0) return;
    const questionIds = answered.map(({ id }) => id);
    const receipt = createHash('sha256')
      .update(JSON.stringify([sessionId, nativeAgentId, turnId, questionIds]))
      .digest('hex');
    const answers = answered.map((item) => {
      const { id, subject, prompt, answer } = item;
      return {
        id,
        subject,
        prompt,
        answer:
          answer.kind === 'text'
            ? answer.text
            : {
                optionId: answer.optionId,
                label: item.options.find(({ id }) => id === answer.optionId)?.label,
              },
      };
    });
    const text = `The user answered these Questions. Apply each answer only to its stated subject.\n\n${JSON.stringify(answers, null, 2)}`;
    this.store.putRecord<QuestionOffer>(sessionId, 'question-offer', {
      id: nativeAgentId,
      turnId,
      questionIds,
      receipt,
      text,
    });
    return { receipt, text };
  }

  acknowledgeAnswers(sessionId: string, agentId: string, turnId: string, receipt: string): void {
    const offer = this.store.record<QuestionOffer>(sessionId, 'question-offer', agentId);
    if (offer?.turnId !== turnId || offer.receipt !== receipt) return;
    const deliveredAt = new Date().toISOString();
    for (const question of this.list(sessionId)) {
      if (
        offer.questionIds.includes(question.id) &&
        question.status === 'answered' &&
        !question.deliveredAt
      )
        this.store.putRecord(sessionId, 'decision', { ...question, deliveredAt });
    }
  }

  ask(sessionId: string, proposer: RuntimeActor, draft: QuestionDraft): QuestionRecord {
    const { subject, options, recommendation, requestId } = draft;
    const entries = [draft.prompt, draft.evidence, draft.reason, draft.whyNow, requestId];
    if (
      entries.some((value) => !value.trim()) ||
      options.some(
        ({ id, label, consequence }) => !id.trim() || !label.trim() || !consequence.trim(),
      ) ||
      new Set(options.map(({ id }) => id)).size !== options.length ||
      (recommendation !== undefined && (!recommendation.trim() || options.length === 0))
    )
      throw new CommandRejectedError(
        'invalid-request',
        'Give the Question researched text and distinct choices',
      );

    const payload = {
      requestId,
      subject,
      prompt: draft.prompt,
      evidence: draft.evidence,
      reason: draft.reason,
      whyNow: draft.whyNow,
      blocking: draft.blocking,
      options: options.map(({ id, label, consequence }) => ({ id, label, consequence })),
      ...(recommendation !== undefined && { recommendation }),
    };
    const prior = this.list(sessionId).find(
      (question) =>
        question.requestId === requestId &&
        question.proposer.kind === proposer.kind &&
        (question.proposer.kind !== 'agent' ||
          (proposer.kind === 'agent' &&
            proposer.nativeAgentId === question.proposer.nativeAgentId)),
    );
    if (prior) {
      if (
        Object.entries(payload).some(
          ([field, value]) =>
            JSON.stringify(value) !== JSON.stringify(prior[field as keyof QuestionDraft]),
        )
      )
        throw new CommandRejectedError(
          'state-conflict',
          'This Question request already has different content',
        );
      return prior;
    }

    if (subject.kind === 'session' && draft.blocking)
      throw new CommandRejectedError(
        'invalid-request',
        'A blocking Question requires a specific workflow or Task',
      );
    this.assertSubject(sessionId, subject);
    return this.store.putRecord<QuestionRecord>(sessionId, 'decision', {
      ...payload,
      id: randomUUID(),
      sessionId,
      proposer,
      revision: 1,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
  }

  answer(
    sessionId: string,
    questionId: string,
    revision: number,
    input: QuestionAnswer,
  ): QuestionRecord {
    const question = this.list(sessionId).find(({ id }) => id === questionId);
    if (!question)
      throw new CommandRejectedError('state-conflict', 'Question is unavailable in this Session');
    const answer = input.kind === 'text' ? { ...input, text: input.text.trim() } : input;
    if (
      question.status === 'answered' &&
      question.revision === revision + 1 &&
      JSON.stringify(question.answer) === JSON.stringify(answer)
    )
      return question;
    if (question.status !== 'pending' || question.revision !== revision)
      throw new CommandRejectedError(
        'state-conflict',
        'Question changed. Refresh it before answering.',
      );
    this.assertSubject(sessionId, question.subject);
    if (
      answer.kind === 'text'
        ? !answer.text
        : !question.options.some(({ id }) => id === answer.optionId)
    )
      throw new CommandRejectedError(
        'invalid-request',
        'Give an explicit answer or choose a listed option',
      );
    return this.store.putRecord<QuestionRecord>(sessionId, 'decision', {
      ...question,
      status: 'answered',
      revision: revision + 1,
      answer,
      answeredAt: new Date().toISOString(),
      answeredBy: 'user',
    });
  }

  private assertSubject(sessionId: string, subject: QuestionDraft['subject']): void {
    if (subject.kind === 'session') return;
    if (subject.kind === 'task') {
      const task = this.store.getTask(sessionId, subject.taskId);
      if (!['completed', 'cancelled'].includes(task.status)) return;
    } else {
      const plan = this.store.record<{ stage: string }>(sessionId, 'planning', subject.planId);
      if (plan && !['approved', 'abandoned'].includes(plan.stage)) return;
    }
    throw new CommandRejectedError('state-conflict', 'The Question subject is no longer active');
  }

  commands(): CommandRoutes<QuestionCommand> {
    return {
      'question.ask': {
        effects: ['planning'],
        run: ({ session, actor, identity, leader, recordCommit }, { question }) => {
          if (
            actor.kind === 'agent' &&
            !leader &&
            question.blocking &&
            question.subject.kind !== 'task'
          )
            throw new CommandRejectedError(
              'forbidden',
              'Only the Session owner can block preparation',
            );
          if (actor.kind === 'agent' && !leader && question.subject.kind === 'task') {
            const { taskId } = question.subject;
            if (
              !identity ||
              !this.store
                .listAssignments(session.id)
                .some(
                  (assignment) =>
                    assignment.taskId === taskId &&
                    assignment.nativeAgentId === actor.nativeAgentId &&
                    ['sending', 'sent'].includes(assignment.status),
                )
            )
              throw new CommandRejectedError(
                'forbidden',
                'A Task Question requires its assigned agent',
              );
          }
          return recordStoredCommand(
            recordCommit,
            'question.ask',
            this.ask(session.id, actor, question),
          );
        },
      },
      'question.list': {
        effects: [],
        run: ({ session, actor, leader }) =>
          this.list(session.id).filter(
            (question) =>
              actor.kind === 'user' ||
              leader ||
              (question.proposer.kind === 'agent' &&
                question.proposer.nativeAgentId === actor.nativeAgentId),
          ),
      },
      'question.answer': {
        effects: ['planning', 'schedule'],
        run: ({ session, actor, recordCommit }, command) => {
          if (actor.kind !== 'user')
            throw new CommandRejectedError(
              'forbidden',
              'Question answers require authenticated user authority',
            );
          return recordStoredCommand(
            recordCommit,
            command.type,
            this.answer(session.id, command.questionId, command.expectedRevision, command.answer),
          );
        },
      },
    };
  }
}
