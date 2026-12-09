import { createHash, randomUUID } from 'node:crypto';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  Decision,
  PlanPresentation,
  PlanningRecord,
  QuestionAnswer,
  QuestionDraft,
  QuestionRecord,
  QuestionSubject,
  PreparationScope,
  RuntimeActor,
  RuntimeCommand,
} from '../workflow-api/index.js';
import type { CommandRoutes } from './command-dispatch.js';
import { CommandRejectedError, recordStoredCommand } from './command-outcome.js';
import { documentDigest } from './planning-documents.js';
import { workflowPublicationRecord, type WorkflowFollowUp } from './workflow-follow-ups.js';

type QuestionCommand = Extract<RuntimeCommand['type'], `question.${string}`>;
type PlanConsent = Extract<QuestionSubject, { kind: 'plan-approval' }>;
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

  project(sessionId: string): QuestionRecord[] {
    return this.list(sessionId).map((question) =>
      question.status === 'pending' && !this.currentSubject(sessionId, question.subject)
        ? { ...question, status: 'superseded', revision: question.revision + 1 }
        : question,
    );
  }

  get(sessionId: string, id: string): QuestionRecord | undefined {
    const record = this.store.record<QuestionRecord | Decision>(sessionId, 'decision', id);
    if (record && 'subject' in record) return record;
  }

  supersede(sessionId: string, id: string): void {
    const question = this.get(sessionId, id);
    if (question?.status === 'pending')
      this.store.putRecord<QuestionRecord>(sessionId, 'decision', {
        ...question,
        status: 'superseded',
        revision: question.revision + 1,
      });
  }

  openPlanConsent(
    sessionId: string,
    planId: string,
    presentation: PlanPresentation,
    goal?: PlanConsent['goal'],
  ): void {
    if (!presentation.id) return;
    if (
      this.list(sessionId).some(
        ({ subject }) =>
          subject.kind === 'plan-approval' && subject.presentationId === presentation.id,
      )
    )
      return;
    const proposer: RuntimeActor = presentation.proposerNativeId
      ? { kind: 'agent', nativeAgentId: presentation.proposerNativeId }
      : { kind: 'user' };
    const { id: presentationId, revision } = presentation;
    this.ask(sessionId, proposer, {
      requestId: `approval-${presentationId}`,
      subject: { kind: 'plan-approval', planId, presentationId, revision, ...(goal && { goal }) },
      prompt: 'What should happen with this Plan revision?',
      evidence: `The frozen Plan revision is ${revision.slice(0, 12)}.`,
      reason: 'Execution requires the authenticated user to approve the exact Plan.',
      whyNow: 'Review the frozen Plan, Pass scope, and any linked Goal before deciding.',
      blocking: false,
      options: [
        {
          id: 'approve-plan',
          label: 'Approve & implement',
          consequence: 'Authorize all included Passes and return to No-Mode.',
        },
        ...(goal
          ? [
              {
                id: 'approve-goal',
                label: 'Approve & start Goal',
                consequence: 'Bind the Plan and Goal revisions and start pursuit.',
              },
            ]
          : []),
        {
          id: 'revise-plan',
          label: 'Revise Plan',
          consequence: 'Return the Plan to drafting for a new presentation.',
        },
        {
          id: 'reject-plan',
          label: 'Reject Plan',
          consequence: 'Close this presentation without authorizing execution.',
        },
      ],
    });
  }

  recordPlanChoice(sessionId: string, plan: PlanningRecord, answer: QuestionAnswer): void {
    const question = this.list(sessionId).find(
      ({ subject }) =>
        subject.kind === 'plan-approval' &&
        subject.planId === plan.id &&
        subject.presentationId === plan.presentationId &&
        subject.revision === plan.revision,
    );
    if (question?.status === 'pending') this.storeAnswer(sessionId, question, answer);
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

  ask(
    sessionId: string,
    proposer: RuntimeActor,
    draft: QuestionDraft,
    attachment?: QuestionRecord['attachment'],
  ): QuestionRecord {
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
      recommendation,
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
      ...(attachment && { attachment }),
      revision: 1,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
  }

  private validateAnswer(
    sessionId: string,
    questionId: string,
    revision: number,
    input: QuestionAnswer,
  ) {
    const question = this.get(sessionId, questionId);
    if (!question)
      throw new CommandRejectedError('state-conflict', 'Question is unavailable in this Session');
    const answer = input.kind === 'text' ? { ...input, text: input.text.trim() } : input;
    if (
      question.status === 'answered' &&
      question.revision === revision + 1 &&
      JSON.stringify(question.answer) === JSON.stringify(answer)
    )
      return { question, answer, retry: true };
    if (question.status !== 'pending' || question.revision !== revision)
      throw new CommandRejectedError(
        'state-conflict',
        'Question changed. Refresh it before answering.',
      );
    this.assertSubject(sessionId, question.subject);
    if (question.subject.kind === 'scope') {
      const current = this.store.record<PreparationScope>(
        sessionId,
        'preparation-scope',
        question.subject.planId,
      );
      const plan = this.store.record<PlanningRecord>(
        sessionId,
        'planning',
        question.subject.planId,
      );
      if (
        current?.revision !== question.subject.revision ||
        current.questionId !== question.id ||
        !plan ||
        documentDigest(plan.design.path) !== current.designDigest
      )
        throw new CommandRejectedError(
          'state-conflict',
          'The proposed scope changed. Open the current Question.',
        );
    }
    if (question.subject.kind === 'workflow-publication' && answer.kind !== 'option')
      throw new CommandRejectedError('invalid-request', 'Choose Publish or Keep local.');
    if (
      answer.kind === 'text'
        ? !answer.text
        : !question.options.some(({ id }) => id === answer.optionId)
    )
      throw new CommandRejectedError(
        'invalid-request',
        'Give an explicit answer or choose a listed option',
      );
    return { question, answer, retry: false };
  }

  private storeAnswer(
    sessionId: string,
    question: QuestionRecord,
    answer: QuestionAnswer,
  ): QuestionRecord {
    return this.store.putRecord<QuestionRecord>(sessionId, 'decision', {
      ...question,
      status: 'answered',
      revision: question.revision + 1,
      answer,
      answeredAt: new Date().toISOString(),
      answeredBy: 'user',
    });
  }

  private planCommand(subject: PlanConsent, answer: QuestionAnswer): RuntimeCommand {
    const { planId, presentationId, revision, goal } = subject;
    const target = { planId, presentationId, revision };
    if (answer.kind === 'text') {
      return {
        type: 'planning.continue',
        planId,
        expectedPresentationId: presentationId,
        reviewFeedback: answer.text,
      };
    }
    switch (answer.optionId) {
      case 'approve-plan':
        return { type: 'planning.approve', ...target };
      case 'approve-goal':
        if (goal) return { type: 'planning.approve', ...target, goal };
        break;
      case 'revise-plan':
        return { type: 'planning.continue', planId, expectedPresentationId: presentationId };
      case 'reject-plan':
        return { type: 'planning.reject', ...target };
    }
    throw new CommandRejectedError(
      'invalid-request',
      'Choose an action offered by this Plan presentation',
    );
  }

  private currentSubject(sessionId: string, subject: QuestionDraft['subject']): boolean {
    if (subject.kind === 'session') return true;
    if (subject.kind === 'task') {
      const task = this.store.listTasks(sessionId).find(({ id }) => id === subject.taskId);
      return task !== undefined && !['completed', 'cancelled'].includes(task.status);
    }
    const plan = this.store.record<PlanningRecord>(sessionId, 'planning', subject.planId);
    if (subject.kind === 'workflow-publication') {
      const followUp = this.store.record<WorkflowFollowUp>(
        sessionId,
        workflowPublicationRecord,
        subject.followUpId,
      );
      return (
        followUp?.status === 'pending' &&
        followUp.event.planId === plan?.id &&
        plan.stage !== 'abandoned' &&
        (followUp.event.type === 'design.finished' ||
          ((plan.stage === 'awaiting-approval' || plan.stage === 'approved') &&
            plan.presentationId === followUp.event.id &&
            plan.revision === followUp.event.revision))
      );
    }
    if (subject.kind === 'plan-approval')
      return (
        plan?.stage === 'awaiting-approval' &&
        plan.presentationId === subject.presentationId &&
        plan.revision === subject.revision
      );
    return plan !== undefined && !['approved', 'abandoned'].includes(plan.stage);
  }

  private assertSubject(sessionId: string, subject: QuestionDraft['subject']): void {
    if (!this.currentSubject(sessionId, subject))
      throw new CommandRejectedError('state-conflict', 'The Question subject is no longer active');
  }

  commands(
    apply: (sessionId: string, command: RuntimeCommand) => Promise<unknown>,
  ): CommandRoutes<QuestionCommand> {
    return {
      'question.ask': {
        effects: ['planning'],
        run: ({ session, actor, leader, recordCommit }, { question }) => {
          const { subject, blocking } = question;
          if (subject.kind === 'workflow-publication')
            throw new CommandRejectedError(
              'forbidden',
              'Only Core can request workflow publication.',
            );
          if (subject.kind === 'scope')
            throw new CommandRejectedError(
              'invalid-request',
              'Propose preparation scope with scope.propose',
            );
          if (subject.kind === 'plan-approval')
            throw new CommandRejectedError(
              'invalid-request',
              'Plan approval requires a confirmed presentation',
            );
          if (actor.kind === 'agent' && !leader && (subject.kind === 'task' || blocking)) {
            const plan =
              subject.kind === 'design' || subject.kind === 'plan'
                ? this.store.record<{ assignmentId?: string }>(
                    session.id,
                    'planning',
                    subject.planId,
                  )
                : undefined;
            const assigned = this.store
              .listAssignments(session.id)
              .some(
                (assignment) =>
                  (subject.kind === 'task'
                    ? assignment.taskId === subject.taskId
                    : assignment.id === plan?.assignmentId) &&
                  assignment.nativeAgentId === actor.nativeAgentId &&
                  ['sending', 'sent'].includes(assignment.status),
              );
            if (!assigned)
              throw new CommandRejectedError(
                'forbidden',
                'A blocking Question requires the Session owner or current assignee',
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
          this.project(session.id).filter(
            (question) =>
              actor.kind === 'user' ||
              leader ||
              (question.proposer.kind === 'agent' &&
                question.proposer.nativeAgentId === actor.nativeAgentId),
          ),
      },
      'question.answer': {
        effects: ['planning', 'schedule'],
        run: async ({ session, actor, recordCommit }, command) => {
          if (actor.kind !== 'user')
            throw new CommandRejectedError(
              'forbidden',
              'Question answers require authenticated user authority',
            );
          const { question, answer, retry } = this.validateAnswer(
            session.id,
            command.questionId,
            command.expectedRevision,
            command.answer,
          );
          if (retry) return recordStoredCommand(recordCommit, command.type, question);
          if (question.subject.kind === 'plan-approval') {
            await apply(session.id, this.planCommand(question.subject, answer));
            const confirmed = this.get(session.id, question.id);
            if (
              confirmed?.status !== 'answered' ||
              JSON.stringify(confirmed.answer) !== JSON.stringify(answer)
            )
              throw new CommandRejectedError(
                'state-conflict',
                'A different Plan decision was recorded',
              );
            return recordStoredCommand(recordCommit, command.type, confirmed);
          }
          return recordStoredCommand(
            recordCommit,
            command.type,
            this.storeAnswer(session.id, question, answer),
          );
        },
      },
    };
  }
}
