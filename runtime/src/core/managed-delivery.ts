import type { SessionWorkflow } from './session-team.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  inspectPassWorktree,
  worktreeIncarnation,
  type PassWorktreeRecord,
} from '../integrations/pass-worktree-preparation.js';
import { preparedDocument, readPlanMarkdown, safeDocument } from './planning-documents.js';
import { formatPresentedPlan } from '../paseo-plugin/shared/plan-markdown.js';
import { workflowAnchorCheckout } from './workflow-documents.js';
import { taskGateBlockers } from './task-gates.js';
import { redactDiagnosticText } from '../diagnostics/telemetry.js';
import { isWithin } from '../path-containment.js';
import { bugHunterTeamId } from '../services/bughunter-team.js';
import type {
  DeliverBinding,
  DeliverIntegrationProof,
  DeliverMutation,
  DeliverRecord,
} from '../operations/deliver-service.js';
import { type DeliverAction, type DeliverInput } from '../tools/deliver.js';
import type { ManagedCheckout } from './managed-checkout.js';
import { deliverPublicationActions } from './workflow-publication.js';
import type { PlanningWorkflow } from './planning.js';
import type { GoalWorkflow } from './goal.js';
import type {
  NativeBinding,
  PlanningRecord,
  RuntimeEvent,
  Session,
  Task,
} from '../workflow-api/index.js';
import type { CoordinationStore, PassAgentBinding } from '../storage/coordination.js';

interface ManagedDeliveryDependencies {
  evaluationSessionId?: string;
  session(sessionId: string): Session;
  workflowFor(session: Session | string): SessionWorkflow;
  initialized(sessionId: string): boolean;
  boundAgent(sessionId: string, agentId: string): NativeBinding | PassAgentBinding | undefined;
  isActiveExecutionPass(sessionId: string, passId: string): boolean;
  passCanRelease(
    sessionId: string,
    passId: string,
    worktree: string,
    root?: string,
  ): Promise<boolean>;
  wake(session: Session): void;
  emit(event: RuntimeEvent): void;
  assertOpen(): void;
}

const deliverRecords = 'deliver-operation';
const deliverIntegrationRecords = 'deliver-integration';
const tasksDocumentMarker = '<!-- LTCook Tasks from Core -->';
const deliverReadActions = new Set<DeliverAction>(['status', 'diff', 'history']);
const deliverPreparationActions = new Set<DeliverAction>([
  ...deliverReadActions,
  ...deliverPublicationActions,
  'prepare',
  'commit',
  'push',
  'pr',
  'recover',
]);
const deliverRetiredActions = new Set<DeliverAction>([
  ...deliverPublicationActions,
  'status',
  'recover',
]);

export class ManagedDelivery {
  constructor(
    private readonly store: CoordinationStore,
    private readonly checkouts: ManagedCheckout,
    private readonly planning: PlanningWorkflow,
    private readonly goals: GoalWorkflow,
    private readonly dependencies: ManagedDeliveryDependencies,
  ) {}

  deliverBinding(
    sessionId: string,
    nativeAgentId: string,
    action: DeliverAction,
    mutation?: DeliverMutation,
    selection?: string,
    followUpPaths?: ReadonlySet<string>,
  ): DeliverBinding {
    this.dependencies.assertOpen();
    const session = this.dependencies.session(sessionId);
    const native = this.dependencies.boundAgent(sessionId, nativeAgentId);
    if (
      !native ||
      !this.dependencies.initialized(sessionId) ||
      session.teamId === bugHunterTeamId ||
      session.id === this.dependencies.evaluationSessionId
    )
      throw new Error('Deliver requires a reconciled LTCook Session.');
    const team = this.dependencies.workflowFor(session);
    const member = team.members.find(({ key }) => key === native.memberKey);
    if (!member || member.readOnly)
      throw new Error('This Team member is not authorized to use Deliver.');
    const coordinator = member.key === team.leaderKey;
    if (!coordinator && !deliverReadActions.has(action))
      throw new Error('Deliver mutations require the authorized coordinator.');

    if (selection !== undefined) {
      const scopedPreparation =
        followUpPaths !== undefined && deliverPreparationActions.has(action);
      if (
        !coordinator ||
        (action !== 'abandon' && !deliverRetiredActions.has(action) && !scopedPreparation)
      )
        throw new Error('Selecting a delivery scope requires coordinator publication authority.');
      const binding = this.selectedDelivery(
        session,
        nativeAgentId,
        action,
        selection,
        mutation,
        scopedPreparation,
      );
      if (scopedPreparation && (action === 'commit' || action === 'push') && mutation) {
        if (!mutation.paths?.length || mutation.paths.some((file) => !followUpPaths.has(file)))
          throw new Error('Publication may use only the confirmed repository paths.');
      }
      return binding;
    }

    const scoped = 'passId' in native ? native : undefined;
    const tasks = this.store
      .listAssignments(sessionId)
      .filter(
        ({ nativeAgentId: agentId, status }) =>
          agentId === nativeAgentId && (status === 'sending' || status === 'sent'),
      )
      .map(({ taskId }) => this.store.getTask(sessionId, taskId))
      .filter(
        (task) =>
          task.workType === 'task.execute' &&
          task.status === 'running' &&
          task.passId !== undefined &&
          this.dependencies.isActiveExecutionPass(sessionId, task.passId) &&
          (!scoped ||
            (task.passId === scoped.passId &&
              (task.repositoryRoot === undefined ||
                task.repositoryRoot === scoped.repositoryRoot))),
      );
    if (tasks.length > 1) throw new Error('Select one assigned delivery Task');
    const task = tasks[0];
    if (task?.passId) {
      const passId = task.passId;
      if (
        !this.dependencies.isActiveExecutionPass(sessionId, passId) ||
        taskGateBlockers(this.store, sessionId, task).length
      )
        throw new Error('The active delivery Task has pending Core requirements.');
      if (
        (action === 'integrate' || action === 'verify') &&
        task.phase !== 'integration' &&
        task.phase !== 'integration-fix'
      )
        throw new Error('Integration requires its authorized Task.');
      if (action === 'cleanup' && task.phase !== 'cleanup')
        throw new Error('Cleanup requires its own authorized Task after integration.');
      if (action === 'abandon')
        throw new Error('Abandonment requires explicit user authorization.');
      const plan = this.checkouts.executionPlan(sessionId, passId);
      const repositoryRoot =
        task.repositoryRoot ??
        this.checkouts.passSpec(sessionId, passId)?.repositories[0]?.root ??
        session.workspaceRoot;
      const checkout = this.checkouts.checkoutRecord(sessionId, passId, repositoryRoot);
      if (!checkout || (scoped && scoped.workspaceRoot !== checkout.intent.path))
        throw new Error('Deliver requires the current approved Pass checkout.');
      const removing =
        task.phase === 'cleanup' &&
        (action === 'recover' || mutation?.step === 'resume-local-cleanup') &&
        this.hasDeliverRemovalCheckpoint(sessionId, passId, repositoryRoot);
      const binding = this.boundDelivery(
        session,
        nativeAgentId,
        checkout,
        passId,
        task.id,
        task.phase === 'cleanup' ? 'cleanup' : 'execution',
        action,
        plan,
        removing,
      );
      this.validateDeliveryPublication(binding, mutation);
      return binding;
    }
    if (scoped || !coordinator) throw new Error('Deliver requires an active Task for this member.');

    const preparations = this.planning
      .list(sessionId)
      .filter(
        (plan) =>
          plan.documentCheckout &&
          [
            'preparing',
            'prefill',
            'finalize',
            'awaiting-approval',
            'rejected',
            'abandoned',
          ].includes(plan.stage),
      );
    if (preparations.length === 1) {
      const plan = preparations[0]!;
      const passId = this.checkouts.preparationCheckoutId(plan.id);
      const checkout = this.checkouts.checkoutRecord(sessionId, passId);
      if (
        checkout &&
        plan.stage === 'abandoned' &&
        (action === 'abandon' || deliverRetiredActions.has(action))
      ) {
        const binding = this.boundDelivery(
          session,
          nativeAgentId,
          checkout,
          passId,
          plan.id,
          'abandoned',
          action,
          plan,
        );
        this.validateDeliveryPublication(binding, mutation);
        return binding;
      }
      if (checkout && plan.stage !== 'abandoned' && deliverPreparationActions.has(action)) {
        if (
          plan.preparationOnly &&
          !deliverReadActions.has(action) &&
          action !== 'commit' &&
          action !== 'recover'
        )
          throw new Error('Continue settled Design preparation before PR publication.');
        if ((action === 'commit' || action === 'push') && mutation) {
          const allowed = new Set(plan.validationPaths);
          if (!plan.preparationOnly) allowed.add('agents/draft-pr/DESIGN.md');
          if (!mutation.paths?.length || mutation.paths.some((file) => !allowed.has(file)))
            throw new Error(
              'Preparation can commit or push only its authorized Design and validation paths.',
            );
        }
        const binding = this.boundDelivery(
          session,
          nativeAgentId,
          checkout,
          passId,
          plan.id,
          'preparation',
          action,
          plan,
        );
        this.validateDeliveryPublication(binding, mutation);
        return binding;
      }
    }

    if (action === 'abandon' || deliverRetiredActions.has(action)) {
      const candidates = this.checkouts
        .records(sessionId)
        .filter(
          (record) =>
            record.passId &&
            this.checkouts.executionPlan(sessionId, record.passId) &&
            (Boolean(record.abandoned) ||
              (record.state === 'released' && record.integratedRevision !== undefined) ||
              (action !== 'abandon' && this.activePublicationScope(sessionId, record))),
        );
      const active = candidates.filter(
        (record) =>
          record.passId && this.dependencies.isActiveExecutionPass(sessionId, record.passId),
      );
      const available = active.length ? active : candidates;
      if (available.length === 1) {
        const checkout = available[0]!;
        if (action === 'abandon' && !checkout.abandoned)
          throw new Error('Abandonment requires explicit user authorization.');
        const passId = checkout.passId!;
        const plan = this.checkouts.executionPlan(sessionId, passId)!;
        const binding = this.boundDelivery(
          session,
          nativeAgentId,
          checkout,
          passId,
          plan.id,
          checkout.abandoned
            ? 'abandoned'
            : checkout.state === 'released'
              ? 'cleanup'
              : 'execution',
          action,
          plan,
        );
        this.validateDeliveryPublication(binding, mutation);
        return binding;
      }
    }
    throw new Error('Deliver requires an authorized preparation, Pass or cleanup context.');
  }

  private boundDelivery(
    session: Session,
    agentId: string,
    checkout: PassWorktreeRecord,
    passId: string,
    taskId: string,
    phase: NonNullable<DeliverBinding['phase']>,
    action: DeliverAction,
    plan?: PlanningRecord,
    removing = false,
  ): DeliverBinding {
    const retired = checkout.state === 'released';
    const recoveringAbandonment =
      phase === 'abandoned' &&
      !existsSync(checkout.intent.path) &&
      this.deliverJournal({
        sessionId: session.id,
        passId,
        scopeId: checkout.deliveryScopeId ?? checkout.id,
      }).some(({ action, outcome }) => action === 'abandon' && outcome.status === 'success');
    if (
      retired &&
      !deliverRetiredActions.has(action) &&
      !(phase === 'abandoned' && action === 'abandon') &&
      !removing
    )
      throw new Error('The assigned worktree has been retired.');
    if (checkout.state === 'preparing' && action !== 'prepare')
      throw new Error('The assigned worktree has not been verified.');
    if (
      checkout.state === 'ready' &&
      !removing &&
      !recoveringAbandonment &&
      (!checkout.incarnation || worktreeIncarnation(checkout.intent.path) !== checkout.incarnation)
    )
      throw new Error('The assigned worktree changed identity.');
    const repositoryRoot = checkout.repositoryRoot ?? session.workspaceRoot;
    return {
      sessionId: session.id,
      agentId,
      passId,
      taskId,
      scopeId: checkout.deliveryScopeId ?? checkout.id,
      phase,
      planId: plan?.id,
      remoteRepository: checkout.remoteRepository,
      worktreeRetired:
        retired || recoveringAbandonment || (removing && !existsSync(checkout.intent.path)),
      repositoryRoot,
      repositoryIdentity: checkout.repository,
      gitDirectory: checkout.repository,
      worktree: checkout.intent.path,
      branch: checkout.intent.branch,
      baseRevision: checkout.intent.startRevision,
      targetBranch: checkout.intent.targetBranch,
      allowUnsigned: checkout.intent.signaturesRequired !== true,
      worktreeIncarnation: checkout.incarnation,
    };
  }

  private selectedDelivery(
    session: Session,
    agentId: string,
    action: DeliverAction,
    selection: string,
    mutation?: DeliverMutation,
    followUp = false,
  ): DeliverBinding {
    const records = this.checkouts
      .records(session.id)
      .filter((record) => (record.deliveryScopeId ?? record.id) === selection);
    const checkout = records.find((record) => !record.id.startsWith('preparation:')) ?? records[0];
    if (!checkout?.passId) throw new Error('Unknown registered delivery scope.');
    if (followUp && checkout.state !== 'ready')
      throw new Error('The publication checkout is unavailable.');
    const plan = checkout.id.startsWith('preparation:')
      ? this.planning
          .list(session.id)
          .find((record) => this.checkouts.preparationCheckoutId(record.id) === checkout.id)
      : this.checkouts.executionPlan(session.id, checkout.passId);
    if (!plan) throw new Error('The publication scope is not authorized.');
    const abandoned = Boolean(checkout.abandoned || plan.stage === 'abandoned');
    if (plan.preparationOnly && !abandoned && action !== 'status')
      throw new Error('Continue settled Design preparation before PR publication.');
    const preparation = checkout.id.startsWith('preparation:') && plan.stage !== 'approved';
    const recoveringPreparation =
      checkout.id.startsWith('preparation:') &&
      plan.stage === 'approved' &&
      (action === 'status' ||
        action === 'recover' ||
        this.admittedPublication(
          {
            sessionId: session.id,
            passId: checkout.passId,
            scopeId: selection,
          },
          mutation,
        ));
    const delivered = checkout.state === 'released' && checkout.integratedRevision !== undefined;
    if (
      (action === 'abandon' && !abandoned) ||
      (!abandoned &&
        !preparation &&
        !recoveringPreparation &&
        !delivered &&
        !(followUp && plan.stage === 'approved') &&
        !this.activePublicationScope(session.id, checkout))
    )
      throw new Error('The publication scope is not active or retained.');
    const phase = abandoned
      ? 'abandoned'
      : preparation || recoveringPreparation
        ? 'preparation'
        : delivered
          ? 'cleanup'
          : 'execution';
    const binding = this.boundDelivery(
      session,
      agentId,
      checkout,
      checkout.passId,
      plan.id,
      phase,
      action,
      plan,
    );
    this.validateDeliveryPublication(binding, mutation);
    return binding;
  }

  private activePublicationScope(sessionId: string, checkout: PassWorktreeRecord): boolean {
    const passId = checkout.passId;
    if (
      !passId ||
      checkout.state !== 'ready' ||
      !this.dependencies.isActiveExecutionPass(sessionId, passId)
    )
      return false;
    // Keep admitted delivery operations recoverable between Task assignments.
    const scopeId = checkout.deliveryScopeId ?? checkout.id;
    if (this.pendingOperationForScopes(sessionId, new Set([scopeId]))) return true;
    const firstRoot = this.checkouts.passSpec(sessionId, passId)?.repositories[0]?.root;
    return this.store.listTasks(sessionId).some((task) => {
      if (task.passId !== passId || task.status === 'cancelled') return false;
      const running = task.status === 'running';
      if ((task.status === 'pending' || running) && task.requestId?.endsWith(':execution-handoff'))
        return true;
      if ((task.repositoryRoot ?? firstRoot) !== checkout.repositoryRoot) return false;
      return running || (task.scheduled && task.phase === 'integration');
    });
  }

  private validateDeliveryPublication(binding: DeliverBinding, mutation?: DeliverMutation): void {
    const publication = mutation?.publication;
    const goal =
      publication && binding.planId && this.goals.forPlan(binding.sessionId, binding.planId);
    if (
      goal &&
      goal.approvedLink &&
      ['pausing', 'paused'].includes(goal.status) &&
      !this.admittedPublication(binding, mutation)
    )
      throw new Error(
        'Goal pause holds new publication operations. Recover admitted work by operation ID.',
      );
    if (publication?.kind === 'index')
      this.assertPublishableMarkdown(binding, publication.markdown);
    if (publication?.kind === 'lifecycle') {
      if (publication.label === 'abandoned' && binding.phase !== 'abandoned')
        throw new Error('Abandonment requires explicit user authorization.');
      if (
        binding.phase === 'preparation' &&
        !['preparing', 'planned'].includes(publication.label ?? '')
      )
        throw new Error('Preparation can publish only its preparation lifecycle.');
    }
    if (mutation?.prContent) this.assertPublishableMarkdown(binding, mutation.prContent);
  }

  private admittedPublication(
    binding: Pick<DeliverBinding, 'sessionId' | 'passId' | 'scopeId'>,
    mutation?: DeliverMutation,
  ): boolean {
    if (!mutation?.operationId || !mutation.publication) return false;
    return this.deliverJournal(binding).some(
      ({ id, outcome, checkpoint }) =>
        id === mutation.operationId &&
        ['pending', 'unknown'].includes(outcome.status) &&
        JSON.stringify(checkpoint.publicationRequest) === JSON.stringify(mutation.publication),
    );
  }

  deliverSession(nativeAgentId: string): string | undefined {
    const [sessionId, otherSession] = this.store.sessionsForNativeAgent(nativeAgentId);
    if (!sessionId || otherSession) return undefined;
    try {
      this.deliverBinding(sessionId, nativeAgentId, 'status');
      return sessionId;
    } catch {
      try {
        this.deliverBinding(sessionId, nativeAgentId, 'recover');
        return sessionId;
      } catch {
        return this.deliveryScopes(sessionId, nativeAgentId).length ? sessionId : undefined;
      }
    }
  }

  deliveryScopes(sessionId: string, agentId: string) {
    return this.deliveryScopeIds(sessionId).flatMap((deliveryScopeId) => {
      try {
        const binding = this.deliverBinding(
          sessionId,
          agentId,
          'status',
          undefined,
          deliveryScopeId,
        );
        return [
          { deliveryScopeId, planId: binding.planId, passId: binding.passId, phase: binding.phase },
        ];
      } catch {
        return [];
      }
    });
  }

  deliveryScopeIds(sessionId: string): string[] {
    const records = this.checkouts.records(sessionId);
    return [...new Set(records.map((record) => record.deliveryScopeId ?? record.id))];
  }

  pendingOperationForScopes(
    sessionId: string,
    scopeIds: ReadonlySet<string>,
    includeUserFollowUps = true,
  ) {
    return this.store
      .records<DeliverRecord>(sessionId, deliverRecords)
      .find(
        (record) =>
          (includeUserFollowUps || !record.followUpId) &&
          scopeIds.has(record.scopeId ?? record.passId) &&
          (record.outcome.status === 'pending' || record.outcome.status === 'unknown'),
      );
  }

  deliverJournal(
    binding: Pick<DeliverBinding, 'sessionId' | 'passId' | 'scopeId'>,
  ): readonly DeliverRecord[] {
    return this.store
      .records<DeliverRecord>(binding.sessionId, deliverRecords)
      .filter(
        (record) => (record.scopeId ?? record.passId) === (binding.scopeId ?? binding.passId),
      );
  }

  hasDeliverRemovalCheckpoint(sessionId: string, passId: string, repositoryRoot?: string): boolean {
    const record = this.checkouts.checkoutRecord(sessionId, passId, repositoryRoot);
    return this.deliverJournal({
      sessionId,
      passId,
      scopeId: record?.deliveryScopeId ?? record?.id,
    }).some(
      ({ action, checkpoint, outcome }) =>
        action === 'cleanup' &&
        checkpoint.step === 'local-cleanup' &&
        (outcome.status === 'pending' || outcome.status === 'unknown'),
    );
  }

  /** Verify only the approved integration Task's prerequisites and current candidate. */
  deliverVerification(binding: DeliverBinding, head: string) {
    const pass = this.store.getPass(binding.sessionId, binding.passId);
    const task = this.store.getTask(binding.sessionId, binding.taskId);
    const incompleteTasks = taskGateBlockers(this.store, binding.sessionId, task).length;
    const requirement =
      pass.reviewRequirement ?? this.dependencies.workflowFor(binding.sessionId).reviewPolicy;
    const gate = this.deliveryReviewTask(binding.sessionId, pass.id, binding.repositoryRoot);
    const multiple =
      (this.checkouts.passSpec(binding.sessionId, pass.id)?.repositories.length ?? 0) > 1;
    const review = this.store.listReviews(binding.sessionId).findLast((item) => {
      if (
        item.passId !== pass.id ||
        (!multiple && item.revision !== pass.revision) ||
        !item.assignmentId
      )
        return false;
      return this.store.getAssignment(binding.sessionId, item.assignmentId).taskId === gate?.id;
    });
    const checkout = this.checkouts.checkoutRecord(
      binding.sessionId,
      pass.id,
      binding.repositoryRoot,
    );
    const candidateMatches = checkout?.reviewedHead === head;
    const reviewAccepted =
      (!requirement.required && !gate) ||
      (gate?.status === 'completed' &&
        review?.outcome === 'accepted' &&
        review.kind === requirement.mode);
    return {
      passed:
        incompleteTasks === 0 &&
        candidateMatches &&
        reviewAccepted &&
        (task.phase === 'integration' || task.phase === 'integration-fix'),
      incompleteTasks,
      checks: {
        tasks: incompleteTasks ? 'pending' : 'passed',
        review: reviewAccepted ? 'passed' : 'pending',
        candidate: candidateMatches ? 'passed' : 'pending',
      },
    };
  }

  deliveryReviewTask(sessionId: string, passId: string, repositoryRoot?: string): Task | undefined {
    return this.store
      .listTasks(sessionId)
      .find(
        (candidate) =>
          candidate.passId === passId &&
          candidate.scheduled &&
          candidate.phase === 'review' &&
          candidate.reviewBatch !== 'intermediate' &&
          (candidate.repositoryRoot ?? repositoryRoot) === repositoryRoot,
      );
  }

  recordDeliverIntegration(binding: DeliverBinding, proof: DeliverIntegrationProof): void {
    if (!this.deliverVerification(binding, proof.head).passed)
      throw new Error('Deliver integration evidence no longer matches Core Task acceptance.');
    this.store.putRecord(binding.sessionId, deliverIntegrationRecords, {
      id: this.checkouts.checkoutId(binding.sessionId, binding.passId, binding.repositoryRoot),
      ...proof,
    });
  }

  deliverIntegration(
    binding: Pick<DeliverBinding, 'sessionId' | 'passId'> &
      Partial<Pick<DeliverBinding, 'repositoryRoot'>>,
  ): DeliverIntegrationProof | undefined {
    const checkout = this.checkouts.checkoutRecord(
      binding.sessionId,
      binding.passId,
      binding.repositoryRoot,
    );
    const record = this.store.record<DeliverIntegrationProof & { id: string }>(
      binding.sessionId,
      deliverIntegrationRecords,
      this.checkouts.checkoutId(binding.sessionId, binding.passId, binding.repositoryRoot),
    );
    return checkout?.reviewedHead === record?.head ? record : undefined;
  }

  /** Publication on a Plan anchor supplies no Pass integration or cleanup evidence. */
  passDeliveryAccepted(sessionId: string, passId: string): boolean {
    const repositories = this.checkouts.passSpec(sessionId, passId)?.repositories;
    if (!repositories) return false;
    const tasks = this.store.listTasks(sessionId).filter((task) => task.passId === passId);
    return repositories.every(({ root }) => {
      const record = this.checkouts.checkoutRecord(sessionId, passId, root);
      if (record?.state !== 'released' || record.abandoned || !record.integratedRevision)
        return false;
      const accepted = tasks.filter(
        (task) =>
          task.status === 'completed' && (task.repositoryRoot ?? repositories[0]?.root) === root,
      );
      return accepted.some(
        (task) =>
          (task.phase === 'integration' || task.phase === 'integration-fix') &&
          accepted.some(
            (cleanup) => cleanup.phase === 'cleanup' && cleanup.dependencyIds?.includes(task.id),
          ),
      );
    });
  }

  deliverPublicationDocument(binding: DeliverBinding, input: DeliverInput, signal: AbortSignal) {
    signal.throwIfAborted();
    const plan = binding.planId && this.planning.get(binding.sessionId, binding.planId);
    if (!plan || !input.document) return undefined;
    const document = input.document;
    let markdown: string;
    let revision: string | undefined;
    const goal = this.goals.forPlan(binding.sessionId, plan.id);
    if (document === 'goal' || document === 'plan' || document === 'design') {
      const anchor = workflowAnchorCheckout(
        plan,
        this.checkouts.records(binding.sessionId),
        this.checkouts.preparationCheckoutId(plan.id),
        goal?.skippedPassIds,
      );
      if (binding.scopeId !== (anchor?.deliveryScopeId ?? anchor?.id) || input.body !== undefined)
        return undefined;
    }
    if (document === 'goal') {
      if (input.path !== undefined) return undefined;
      if (!goal) return undefined;
      const reference = this.planning.presented(binding.sessionId, plan.id)?.goal;
      const goalRevision = goal.approvedRevision
        ? this.goals.approved(binding.sessionId, goal.id)
        : reference?.id === goal.id
          ? this.goals.revision(binding.sessionId, goal.id, reference.revision)
          : undefined;
      if (!goalRevision) return undefined;
      markdown = goalRevision.markdown;
      revision = goalRevision.revision;
    } else if (document === 'plan') {
      const presented = this.planning.presented(binding.sessionId, plan.id);
      if (!presented) return undefined;
      if (input.path && path.resolve(binding.worktree, input.path) !== plan.plan.path)
        throw new Error('Use the registered Plan document');
      markdown = formatPresentedPlan(presented);
      revision = presented.revision;
    } else if (document === 'design') {
      if (binding.worktreeRetired) return undefined;
      if (
        !isWithin(binding.worktree, plan.design.path) ||
        (input.path && path.resolve(binding.worktree, input.path) !== plan.design.path)
      )
        throw new Error('Use the registered Design document');
      markdown = readPlanMarkdown({ ...plan, plan: plan.design });
      revision = createHash('sha256').update(markdown).digest('hex');
    } else if (document === 'tasks') {
      if (input.body !== undefined || binding.phase === 'preparation') return undefined;
      if (
        input.path &&
        path.resolve(binding.worktree, input.path) !==
          path.join(binding.worktree, 'agents/draft-pr/TODO.md')
      )
        throw new Error('Use the generated Tasks checklist');
      markdown = this.deliveryTasksMarkdown(binding);
    } else {
      if (input.body !== undefined) markdown = input.body;
      else if (input.path && !binding.worktreeRetired) {
        const report = path.join(binding.worktree, 'agents/draft-pr/REPORT.md');
        if (path.resolve(binding.worktree, input.path) !== report)
          throw new Error('Use the Pass report in the assigned preparation directory');
        markdown = readPlanMarkdown({ ...plan, plan: { ...plan.plan, path: report } });
      } else return undefined;
    }
    this.assertPublishableMarkdown(binding, markdown);
    const repositoryRoots = new Set(
      plan.passSpecs?.flatMap(({ repositories }) => repositories.map(({ root }) => root)),
    );
    const requirePrivateRepository =
      (document === 'goal' || document === 'plan') &&
      (repositoryRoots.size !== 1 || !repositoryRoots.has(binding.repositoryRoot));
    return {
      markdown,
      revision,
      ...(requirePrivateRepository && { requirePrivateRepository: true as const }),
    };
  }

  private deliveryTasksMarkdown(binding: DeliverBinding): string {
    const checklist = this.store
      .listTasks(binding.sessionId)
      .filter(
        (task) =>
          task.passId === binding.passId &&
          (task.repositoryRoot === undefined || task.repositoryRoot === binding.repositoryRoot),
      );
    const label = (text: string) =>
      redactDiagnosticText(text)
        .replaceAll(binding.worktree, '[Pass checkout]')
        .replaceAll(binding.repositoryRoot, '[repository]')
        .replace(/[\r\n]+/g, ' ');
    return (
      checklist
        .map((task) => {
          const owner = task.assigneeKey ? ` · ${task.assigneeKey}` : '';
          const prerequisites = task.dependencyIds?.length
            ? ` · depends on ${task.dependencyIds.join(', ')}`
            : '';
          const reason = task.blocker ? ` · ${label(task.blocker)}` : '';
          const title = task.requestId?.endsWith(':execution-handoff')
            ? 'Schedule approved Pass'
            : label(task.title);
          return `- [${task.status === 'completed' ? 'x' : ' '}] ${task.id} · ${title} · ${task.status}${owner}${prerequisites}${reason}`;
        })
        .join('\n') || 'No Tasks have been registered.'
    );
  }

  writeDeliveryTasks(binding: DeliverBinding): void {
    if (binding.worktreeRetired || binding.phase !== 'execution') return;
    const agents = path.join(binding.worktree, 'agents');
    const directory = path.join(agents, 'draft-pr');
    for (const candidate of [agents, directory]) {
      if (!existsSync(candidate)) mkdirSync(candidate, { mode: 0o700 });
      if (realpathSync(candidate) !== candidate)
        throw new Error('Tasks document directory changed');
    }
    const file = path.join(directory, 'TODO.md');
    safeDocument(directory, file);
    const next = `${tasksDocumentMarker}\n\n# Tasks\n\n${this.deliveryTasksMarkdown(binding)}\n`;
    const old = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    if (old === next || (old !== undefined && !old.startsWith(tasksDocumentMarker))) return;
    const temporary = path.join(directory, `.tasks-${randomUUID()}`);
    try {
      writeFileSync(temporary, next, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }

  assertPublishableMarkdown(
    binding: Pick<DeliverBinding, 'sessionId' | 'planId' | 'worktree' | 'repositoryRoot'>,
    markdown: string,
  ): void {
    const plan = binding.planId && this.planning.get(binding.sessionId, binding.planId);
    const repositories = plan
      ? plan.passSpecs?.flatMap(({ repositories }) => repositories.map(({ root }) => root))
      : [];
    const privatePaths = [
      binding.worktree,
      binding.repositoryRoot,
      process.env.HOME,
      this.planning.documentsDirectory,
      ...(repositories ?? []),
    ].filter((value): value is string =>
      Boolean(value && path.isAbsolute(value) && value.length > 3),
    );
    if (
      privatePaths.some((location) => markdown.includes(location)) ||
      redactDiagnosticText(markdown) !== markdown ||
      /(?:-----BEGIN [\w ]+PRIVATE KEY-----|file:\/\/|\b(?:localhost|127\.0\.0\.1):\d+)/i.test(
        markdown,
      )
    )
      throw new Error('Prepare a publication-ready document without private paths or credentials');
  }

  async requireDeliverCleanup(
    binding: DeliverBinding,
    head: string | undefined,
    recovering = false,
  ): Promise<void> {
    const pass = this.store.getPass(binding.sessionId, binding.passId);
    const proof = this.deliverIntegration(binding);
    const record = this.checkouts.checkoutRecord(
      binding.sessionId,
      binding.passId,
      binding.repositoryRoot,
    );
    const task = this.store.getTask(binding.sessionId, binding.taskId);
    if (
      (task.phase === 'cleanup' ? pass.status !== 'running' : pass.status !== 'completed') ||
      !proof ||
      proof.head !== head ||
      (record?.state !== 'ready' && !(recovering && record?.state === 'released')) ||
      record.reviewedHead !== head ||
      !(await this.dependencies.passCanRelease(
        binding.sessionId,
        binding.passId,
        record?.intent.path,
        binding.repositoryRoot,
      ))
    )
      throw new Error('Deliver cleanup requires a verified integrated and idle Pass checkout.');
  }

  retireDeliverDocuments(binding: DeliverBinding, preserveSources = false): void {
    const checkout = this.checkouts.checkoutRecord(
      binding.sessionId,
      binding.passId,
      binding.repositoryRoot,
    );
    if (!checkout || checkout.incarnation !== worktreeIncarnation(binding.worktree))
      throw new Error('The cleanup checkout changed identity');
    const current = path.join(binding.worktree, 'agents/draft-pr');
    if (!existsSync(current)) return;
    const folder = path.join(this.planning.documentsDirectory, 'retired-passes');
    if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
    if (realpathSync(folder) !== folder) throw new Error('Retired document root changed identity');
    const key = createHash('sha256')
      .update(JSON.stringify([binding.sessionId, checkout.id]))
      .digest('hex');
    const directory = path.join(folder, key);
    if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
    const plan = binding.planId && this.planning.get(binding.sessionId, binding.planId);
    for (const [kind, filename] of [
      ['goal', 'GOAL.md'],
      ['design', 'DESIGN.md'],
      ['plan', 'PLAN.md'],
      ['tasks', 'TODO.md'],
      ['report', 'REPORT.md'],
    ] as const) {
      const source = path.join(current, filename);
      const registered = kind === 'goal' || kind === 'design' || kind === 'plan';
      if (
        registered &&
        plan &&
        this.planning.ownsRetirementSource(plan.sessionId, plan.id, kind, source)
      ) {
        if (!checkout.incarnation) throw new Error('The checkout identity is unavailable');
        this.planning.retireDocument(
          plan.sessionId,
          plan.id,
          kind,
          directory,
          preserveSources,
          checkout.incarnation,
        );
        continue;
      }
      if (preserveSources || kind === 'goal' || !existsSync(source)) continue;
      preparedDocument(
        {
          id: filename,
          kind: 'plan',
          path: source,
          createdAt: new Date().toISOString(),
          timezone: 'UTC',
        },
        directory,
        filename,
      );
      if (!preserveSources) unlinkSync(source);
    }
  }

  async requireAbandonedCheckoutIdle(binding: DeliverBinding): Promise<boolean> {
    if (binding.phase !== 'abandoned' || !binding.planId) return false;
    const checkout = this.checkouts.checkoutRecord(
      binding.sessionId,
      binding.passId,
      binding.repositoryRoot,
    );
    if (
      !checkout ||
      checkout.state !== 'ready' ||
      checkout.incarnation !== worktreeIncarnation(binding.worktree)
    )
      return false;
    const plan = this.planning.get(binding.sessionId, binding.planId);
    if (!checkout.abandoned && plan.stage !== 'abandoned') return false;
    const activePreparation = this.store
      .listAssignments(binding.sessionId)
      .some(
        (assignment) =>
          assignment.status !== 'reported' &&
          this.store
            .getTask(binding.sessionId, assignment.taskId)
            .requestId?.startsWith(`${plan.id}:`),
      );
    return (
      !activePreparation &&
      this.dependencies.passCanRelease(
        binding.sessionId,
        binding.passId,
        binding.worktree,
        binding.repositoryRoot,
      )
    );
  }

  async finishAbandonedCheckout(binding: DeliverBinding): Promise<void> {
    if (binding.phase !== 'abandoned') throw new Error('Checkout is not explicitly abandoned');
    const checkout = this.checkouts.checkoutRecord(
      binding.sessionId,
      binding.passId,
      binding.repositoryRoot,
    );
    if (!checkout) return;
    const observed = await inspectPassWorktree(binding.repositoryRoot, checkout);
    if (observed.entry || existsSync(binding.worktree))
      throw new Error('Abandoned checkout is still present');
    this.checkouts.recordReleased(binding.sessionId, checkout);
    this.dependencies.emit({ type: 'worktree.changed', sessionId: binding.sessionId });
  }

  async confirmDeliverCheckoutRemoval(
    binding: DeliverBinding,
    proof: DeliverIntegrationProof,
    signal?: AbortSignal,
  ): Promise<PassWorktreeRecord> {
    const record = this.checkouts.checkoutRecord(
      binding.sessionId,
      binding.passId,
      binding.repositoryRoot,
    );
    if (
      (record?.state !== 'ready' && record?.state !== 'released') ||
      record.reviewedHead !== proof.head ||
      this.deliverIntegration(binding)?.revision !== proof.revision
    )
      throw new Error('The approved Pass checkout has changed.');
    const { entries } = await this.checkouts.confirmRelease(
      binding.repositoryRoot,
      record,
      proof.revision,
      signal,
      'origin',
    );
    if (entries.some(({ branch }) => branch === binding.branch))
      throw new Error('A Git worktree still uses the Pass branch.');
    return record;
  }

  async finishDeliverCleanup(
    binding: DeliverBinding,
    proof: DeliverIntegrationProof,
    signal?: AbortSignal,
  ): Promise<void> {
    const record = await this.confirmDeliverCheckoutRemoval(binding, proof, signal);
    if (record.state === 'released') return;
    this.checkouts.recordReleased(binding.sessionId, record, proof.revision);
    this.dependencies.emit({ type: 'worktree.changed', sessionId: binding.sessionId });
  }

  saveDeliverRecord(binding: DeliverBinding, record: DeliverRecord): void {
    if (
      (record.scopeId ?? record.passId) !== (binding.scopeId ?? binding.passId) ||
      record.repositoryIdentity !== binding.repositoryIdentity
    )
      throw new Error('Deliver journal scope mismatch.');
    if (record.outcome.status === 'pending' && record.checkpoint.publicationRequest)
      this.validateDeliveryPublication(binding, {
        step: record.checkpoint.step,
        operationId: record.id,
        publication: record.checkpoint.publicationRequest,
      });
    this.store.putRecord(binding.sessionId, deliverRecords, record);
    if (!['pending', 'unknown'].includes(record.outcome.status))
      this.dependencies.emit({ type: 'deliver.changed', sessionId: binding.sessionId });
    if (
      this.goals.active(binding.sessionId)?.status === 'pausing' &&
      !['pending', 'unknown'].includes(record.outcome.status)
    )
      this.dependencies.wake(this.dependencies.session(binding.sessionId));
  }

  async prepareDeliverCheckout(binding: DeliverBinding): Promise<void> {
    const session = this.dependencies.session(binding.sessionId);
    const plan = this.checkouts.executionPlan(session.id, binding.passId);
    if (plan?.stage !== 'approved') throw new Error('The approved Pass checkout is unavailable.');
    await this.checkouts.prepareCheckout(session, plan, binding.passId);
  }

  async observeDeliverCheckout(binding: DeliverBinding, signal: AbortSignal): Promise<boolean> {
    const record = this.checkouts.checkoutRecord(
      binding.sessionId,
      binding.passId,
      binding.repositoryRoot,
    );
    if (record?.state !== 'ready') return false;
    const observed = await inspectPassWorktree(binding.repositoryRoot, record, signal);
    return Boolean(
      observed.entry &&
      observed.identity === record.identity &&
      observed.incarnation === record.incarnation,
    );
  }
}
