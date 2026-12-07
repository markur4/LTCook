import type { SessionWorkflow } from './session-team.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  Assignment,
  Report,
  Pass,
  NativeBinding,
  RuntimeEvent,
  Session,
  Task,
} from '../workflow-api/index.js';
import { taskGateBlockers } from './task-gates.js';

type SchedulingStore = Pick<
  CoordinationStore,
  | 'createAssignment'
  | 'createTask'
  | 'getPass'
  | 'getTask'
  | 'listApprovals'
  | 'listAssignments'
  | 'listBindings'
  | 'listPasses'
  | 'listReports'
  | 'listReviews'
  | 'listTasks'
  | 'reopenStaleReview'
  | 'records'
  | 'setTaskAssignee'
  | 'updatePass'
  | 'updateTask'
>;

type SchedulerDependencies = {
  isClosed(): boolean;
  executionAllowed(sessionId: string, passId: string): boolean;
  workflowFor(session: Session): SessionWorkflow;
  deliverAssignment(assignment: Assignment): Promise<void>;
  emit(event: RuntimeEvent): void;
  canDispatch?(session: Session, task: Task): boolean;
  canAssign?(session: Session, binding: NativeBinding, assignment?: Assignment): boolean;
  prepareMember?(
    session: Session,
    task: Task,
    memberKey: string,
  ): Promise<NativeBinding | undefined>;
  reviewEvidence?(session: Session, pass: Pass): string | undefined;
  completesAfterReview?(session: Session, pass: Pass): boolean;
  reviewBeforeIntegration?(session: Session, pass: Pass): boolean;
  reviewRepositories?(session: Session, pass: Pass): string[];
  reviewedCheckoutCurrent?(session: Session, task: Task): Promise<boolean | undefined>;
  beforeAdvance?(session: Session): Promise<Session | void>;
  afterAdvance?(session: Session): Promise<void>;
  completionEvidence?(session: Session, pass: Pass): boolean;
  onPassCompleted?(session: Session, pass: Pass): void;
};

function isFinalReview(task: Task): boolean {
  return task.phase === 'review' && task.reviewBatch !== 'intermediate';
}

export class PassScheduler {
  private readonly pendingBySession = new Map<string, Promise<void>>();
  private readonly wakeups = new Set<string>();

  constructor(
    private readonly store: SchedulingStore,
    private readonly dependencies: SchedulerDependencies,
  ) {}

  /** Coalesce native notifications into a queued evaluation of the same scheduler. */
  wake(session: Session): void {
    if (this.wakeups.has(session.id)) return;
    this.wakeups.add(session.id);
    queueMicrotask(() => {
      this.wakeups.delete(session.id);
      void this.schedule(session).catch(() =>
        this.dependencies.emit({ type: 'scheduler.wakeup.failed', sessionId: session.id }),
      );
    });
  }

  /** Serializes dispatch decisions while native members perform their work concurrently. */
  schedule(session: Session): Promise<void> {
    const previous = this.pendingBySession.get(session.id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        this.dependencies.emit({ type: 'scheduler.start', sessionId: session.id });
        try {
          let completed: boolean;
          do {
            if (this.dependencies.isClosed()) break;
            session = (await this.dependencies.beforeAdvance?.(session)) ?? session;
            completed = await this.advanceSession(session);
            await this.dependencies.afterAdvance?.(session);
          } while (completed);
        } finally {
          this.dependencies.emit({ type: 'scheduler.end', sessionId: session.id });
        }
      });
    this.pendingBySession.set(session.id, next);
    return next.finally(() => {
      if (this.pendingBySession.get(session.id) === next) this.pendingBySession.delete(session.id);
    });
  }

  isActiveExecutionPass(sessionId: string, passId: string | undefined): boolean {
    return (
      passId !== undefined &&
      this.store.getPass(sessionId, passId).status === 'running' &&
      this.dependencies.executionAllowed(sessionId, passId)
    );
  }

  private async advanceSession(session: Session): Promise<boolean> {
    let completed = false;
    if (this.dependencies.isClosed()) return completed;
    for (const pass of this.store.listPasses(session.id)) {
      if (pass.status !== 'running' || !this.dependencies.executionAllowed(session.id, pass.id))
        continue;
      const tasks = this.store.listTasks(session.id).filter((task) => task.passId === pass.id);
      const barrier = tasks.find((task) => task.requestId?.endsWith(':execution-handoff'));
      if (!barrier || barrier.status !== 'completed') continue;
      const postReview = this.dependencies.reviewBeforeIntegration?.(session, pass) === true;
      const isDelivery = (task: Task) =>
        task.phase === 'cleanup' || (postReview && task.phase === 'integration');
      const isPreReview = (task: Task) => !isFinalReview(task) && !isDelivery(task);
      await this.advanceWork(session, tasks.filter(isPreReview));
      if (!this.isActiveExecutionPass(session.id, pass.id)) continue;
      const current = this.store.listTasks(session.id).filter((task) => task.passId === pass.id);
      if (!current.some((task) => task.scheduled)) continue;
      const repositories = this.dependencies.reviewRepositories?.(session, pass) ?? [];
      const scopes = repositories.length > 1 ? repositories : [undefined];
      let reviewComplete = true;
      for (const repositoryRoot of scopes) {
        const inScope = (task: Task) =>
          repositoryRoot === undefined || task.repositoryRoot === repositoryRoot;
        let gate = current.find((task) => inScope(task) && task.scheduled && isFinalReview(task));
        if (
          gate?.reviewBatch !== 'final' &&
          !this.tasksCompleted(
            session,
            current.filter((task) => inScope(task) && isPreReview(task)),
          )
        ) {
          reviewComplete = false;
          continue;
        }
        const policy =
          pass.reviewRequirement ?? this.dependencies.workflowFor(session).reviewPolicy;
        if (!gate && policy.required) {
          const evidence = this.dependencies.reviewEvidence?.(session, pass);
          if (
            evidence === undefined &&
            this.dependencies.completesAfterReview?.(session, pass) === false
          ) {
            reviewComplete = false;
            continue;
          }
          gate = this.store.createTask(session.id, {
            passId: pass.id,
            workType: 'task.execute',
            phase: 'review',
            ...(repositoryRoot && { repositoryRoot, reviewBatch: 'final' }),
            requestId: repositoryRoot ? `${pass.id}:review:${repositoryRoot}` : `${pass.id}:review`,
            title: `Review Pass: ${pass.title}`,
            description:
              evidence === undefined
                ? 'Review the complete Pass. Fix in-scope findings before acceptance, or request changes. Record review.create with this assignmentId and the current Pass revision.'
                : 'Review the complete verified tree. Use read-only source inspection. Request changes if a correction is required. Record review.create with this assignmentId and the current Pass revision.',
            acceptance: 'Current-revision Pass-wide acceptance by the declared reviewer',
            ...(postReview &&
              repositories.length === 0 && {
                verificationRequirements: ['deliver.reviewed-head'],
              }),
          });
        }
        if (!gate) continue;
        if (taskGateBlockers(this.store, session.id, gate).length) {
          reviewComplete = false;
          continue;
        }
        const accepted =
          gate.status === 'completed' && (await this.currentReviewAccepted(session, gate));
        if (postReview && gate.status === 'completed' && accepted === false)
          gate = this.store.reopenStaleReview(
            session.id,
            gate.id,
            repositories.length > 0 && this.dependencies.reviewedCheckoutCurrent !== undefined,
          );
        if (gate.status !== 'completed') {
          if (gate.status !== 'failed') await this.dispatchScheduled(session, gate);
          reviewComplete = false;
        } else if (!accepted) {
          reviewComplete = false;
        }
      }
      await this.advanceWork(session, current.filter(isDelivery));
      if (!this.isActiveExecutionPass(session.id, pass.id)) continue;
      const latest = this.store.listTasks(session.id).filter((task) => task.passId === pass.id);
      if (
        !reviewComplete ||
        !this.tasksCompleted(session, latest) ||
        this.dependencies.completionEvidence?.(session, pass) === false ||
        this.dependencies.completesAfterReview?.(session, pass) === false
      )
        continue;
      const passResult = this.store.updatePass(session.id, {
        passId: pass.id,
        status: 'completed',
      });
      this.dependencies.onPassCompleted?.(session, passResult);
      completed = true;
    }
    return completed;
  }

  private tasksCompleted(session: Session, tasks: Task[]): boolean {
    return tasks.every(
      (task) =>
        task.status === 'completed' && taskGateBlockers(this.store, session.id, task).length === 0,
    );
  }

  private async currentReviewAccepted(session: Session, task: Task): Promise<boolean | undefined> {
    if (!task.passId) return false;
    const assignments = new Set(
      this.store
        .listAssignments(session.id)
        .filter((item) => item.taskId === task.id && (item.attempt ?? 1) === (task.attempt ?? 1))
        .map((item) => item.id),
    );
    const latest = this.store
      .listReviews(session.id)
      .findLast(
        (review) =>
          review.passId === task.passId &&
          review.assignmentId !== undefined &&
          assignments.has(review.assignmentId),
      );
    const pass = this.store.getPass(session.id, task.passId);
    const requirement =
      pass.reviewRequirement ?? this.dependencies.workflowFor(session).reviewPolicy;
    if (latest?.outcome !== 'accepted' || latest.kind !== requirement.mode) return false;
    const repositories = this.dependencies.reviewRepositories?.(session, pass) ?? [];
    if (repositories.length <= 1 && latest.revision !== pass.revision) return false;
    if (repositories.length > 0 && this.dependencies.reviewedCheckoutCurrent)
      return this.dependencies.reviewedCheckoutCurrent(session, task);
    return true;
  }

  private async integrationReviewReady(session: Session, task: Task): Promise<boolean> {
    if (task.phase !== 'integration' || !task.passId) return true;
    const pass = this.store.getPass(session.id, task.passId);
    if (this.dependencies.reviewBeforeIntegration?.(session, pass) !== true) return true;
    const tasks = this.store.listTasks(session.id).filter((item) => item.passId === pass.id);
    const multiple = (this.dependencies.reviewRepositories?.(session, pass).length ?? 0) > 1;
    const gate = tasks.find(
      (item) =>
        item.scheduled &&
        isFinalReview(item) &&
        (!multiple || item.repositoryRoot === task.repositoryRoot),
    );
    const requirement =
      pass.reviewRequirement ?? this.dependencies.workflowFor(session).reviewPolicy;
    if (!gate) return !requirement.required;
    return (
      gate.status === 'completed' &&
      (await this.currentReviewAccepted(session, gate)) === true &&
      taskGateBlockers(this.store, session.id, gate).length === 0
    );
  }

  private preservesPassRevision(session: Session, task: Task): boolean {
    return (
      task.phase === 'cleanup' ||
      (task.phase === 'integration' &&
        task.passId !== undefined &&
        this.dependencies.reviewBeforeIntegration?.(
          session,
          this.store.getPass(session.id, task.passId),
        ) === true)
    );
  }

  private updateTaskStatus(
    session: Session,
    task: Task,
    status: 'pending' | 'running' | 'completed' | 'blocked',
    blocker?: string,
  ) {
    return this.store.updateTask(
      session.id,
      { taskId: task.id, status, ...(blocker !== undefined && { blocker }) },
      {
        preservePassRevision: this.preservesPassRevision(session, task),
      },
    );
  }

  private async advanceWork(session: Session, tasks: Task[]): Promise<void> {
    const readDispatchState = () => {
      const assignments = new Map<string, Assignment[]>();
      for (const assignment of this.store.listAssignments(session.id)) {
        const items = assignments.get(assignment.taskId) ?? [];
        items.push(assignment);
        assignments.set(assignment.taskId, items);
      }
      const reports = new Map<string, Report>();
      for (const report of this.store.listReports(session.id))
        if (!reports.has(report.assignmentId)) reports.set(report.assignmentId, report);
      return { assignments, reports };
    };
    let dispatchState = readDispatchState();
    for (const task of tasks.filter((item) => item.scheduled)) {
      if (['completed', 'failed', 'cancelled'].includes(task.status)) continue;
      const gates = taskGateBlockers(this.store, session.id, task);
      const assignment = (dispatchState.assignments.get(task.id) ?? [])
        .filter((item) => (item.attempt ?? 1) === (task.attempt ?? 1))
        .at(-1);
      const report = assignment && dispatchState.reports.get(assignment.id);
      if (report?.outcome === 'success' && gates.length === 0) {
        this.updateTaskStatus(session, task, 'completed');
        continue;
      }
      const failedDependency = (task.dependencyIds ?? []).some((id) =>
        ['failed', 'cancelled'].includes(this.store.getTask(session.id, id).status),
      );
      if (!assignment && failedDependency) {
        if (task.status !== 'blocked')
          this.updateTaskStatus(session, task, 'blocked', gates.join('; '));
        continue;
      }
      if (!assignment && task.status === 'blocked' && gates.length === 0)
        this.updateTaskStatus(session, task, 'pending');
      if (gates.length === 0 && !report) {
        await this.dispatchScheduled(session, this.store.getTask(session.id, task.id));
        // > Other commands may commit assignments or reports during the awaited send.
        dispatchState = readDispatchState();
      }
    }
  }

  private async dispatchScheduled(session: Session, task: Task): Promise<void> {
    if (
      !task.passId ||
      !this.isActiveExecutionPass(session.id, task.passId) ||
      !(await this.integrationReviewReady(session, task)) ||
      this.dependencies.canDispatch?.(session, task) === false ||
      taskGateBlockers(this.store, session.id, task).length
    )
      return;
    const assignments = this.store.listAssignments(session.id);
    const previous = assignments
      .filter((item) => item.taskId === task.id && (item.attempt ?? 1) === (task.attempt ?? 1))
      .at(-1);
    if (previous && previous.status !== 'pending') return;
    const team = this.dependencies.workflowFor(session);
    const { leaderKey, reviewPolicy } = team;
    const pass = this.store.getPass(session.id, task.passId);
    const requirement = pass.reviewRequirement ?? reviewPolicy;
    const review = task.phase === 'review';
    const preservePassRevision = this.preservesPassRevision(session, task);
    const eligible = team.members.filter((member) => {
      if (!member.workTypes.includes('task.execute')) return false;
      if (!review) return true;
      if (requirement.mode === 'self') return member.key === leaderKey;
      return (
        reviewPolicy.reviewerKeys.includes(member.key) &&
        member.key !== leaderKey &&
        !assignments.some(
          (assignment) =>
            assignment.memberKey === member.key &&
            this.store.getTask(session.id, assignment.taskId).passId === task.passId &&
            this.store.getTask(session.id, assignment.taskId).phase !== 'review' &&
            this.store.getTask(session.id, assignment.taskId).correctionOfTaskId !== task.id,
        )
      );
    });
    let selected = task.assigneeKey;
    if (!selected) {
      selected = review
        ? (eligible.find((member) => member.lifetime === 'persistent')?.key ?? eligible[0]?.key)
        : ((await team.selectAssignee?.(
            Object.freeze({
              workType: 'task.execute',
              sessionId: session.id,
              workspaceRoot: session.workspaceRoot,
            }),
            Object.freeze(eligible.map((member) => Object.freeze({ ...member }))),
          )) ?? team.routing['task.execute']);
      if (!selected) return;
      if (!eligible.some((member) => member.key === selected))
        throw new Error(
          `Selected member is not eligible for ${review ? 'Pass review' : 'task.execute'}`,
        );
      this.store.setTaskAssignee(session.id, task.id, selected);
    }
    // > A routing hook may yield while a new blocking decision is recorded.
    if (
      !this.isActiveExecutionPass(session.id, task.passId) ||
      !(await this.integrationReviewReady(session, task)) ||
      taskGateBlockers(this.store, session.id, this.store.getTask(session.id, task.id)).length
    )
      return;
    if (!eligible.some((member) => member.key === selected))
      throw new Error(
        `Selected member is not eligible for ${review ? 'Pass review' : 'task.execute'}`,
      );
    if (
      assignments.some(
        (item) =>
          item.memberKey === selected &&
          item.id !== previous?.id &&
          item.status !== 'reported' &&
          this.store.getTask(session.id, item.taskId).passId === task.passId &&
          (this.store.getTask(session.id, item.taskId).attempt ?? 1) === (item.attempt ?? 1),
      )
    )
      return;
    const binding = this.dependencies.prepareMember
      ? await this.dependencies.prepareMember(session, task, selected)
      : this.store.listBindings(session.id).find((item) => item.memberKey === selected);
    if (binding?.state !== 'bound' || !binding.nativeAgentId) return;
    if (
      this.store
        .listAssignments(session.id)
        .some(
          (item) =>
            item.nativeAgentId === binding.nativeAgentId &&
            item.id !== previous?.id &&
            item.status !== 'reported' &&
            (this.store.getTask(session.id, item.taskId).attempt ?? 1) === (item.attempt ?? 1),
        )
    )
      return;
    if (this.dependencies.canAssign?.(session, binding, previous) === false) return;
    if (
      !this.isActiveExecutionPass(session.id, task.passId) ||
      !(await this.integrationReviewReady(session, task)) ||
      this.dependencies.canDispatch?.(session, task) === false ||
      taskGateBlockers(this.store, session.id, this.store.getTask(session.id, task.id)).length
    )
      return;
    const reviewedTree = isFinalReview(task)
      ? this.dependencies.reviewEvidence?.(session, this.store.getPass(session.id, task.passId))
      : undefined;
    const reviewLabel = isFinalReview(task) ? 'Pass-wide review' : 'Intermediate review';
    const assignmentLabel = review ? reviewLabel : 'Scheduled Task';
    const reviewedHeadInstruction = task.verificationRequirements?.includes('deliver.reviewed-head')
      ? 'Record deliver.reviewed-head as a passing verification entry with evidence equal to the exact full Git commit viewed.'
      : '';
    const assignment =
      previous ??
      this.store.createAssignment(
        session.id,
        {
          taskId: task.id,
          memberKey: selected,
          nativeAgentId: binding.nativeAgentId,
          message: `${assignmentLabel} ${task.id} in Pass ${task.passId}. ${task.description} ${reviewedTree ? `${reviewedTree} ` : ''}${reviewedHeadInstruction ? `${reviewedHeadInstruction} ` : ''}Acceptance: ${task.acceptance}. Verification requirements: ${JSON.stringify(task.verificationRequirements)}. ${review ? 'Submit review.create with assignmentId and the current Pass revision.' : 'Submit report.create with outcome success or failure and named verification entries with evidence.'}`,
        },
        { preservePassRevision },
      );
    if (task.status !== 'running') this.updateTaskStatus(session, task, 'running');
    await this.dependencies.deliverAssignment(assignment);
  }
}
