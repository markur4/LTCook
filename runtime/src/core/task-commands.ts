import { ReviewStateConflictError } from '../storage/coordination.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  PlanningRecord,
  PlanPassSpec,
  RuntimeEvent,
  Session,
  TeamPackage,
} from '../workflow-api/index.js';
import { requireLeader, type CommandRoutes } from './command-dispatch.js';
import {
  CommandRejectedError,
  recordStoredCommand,
  type CommandReceipt,
} from './command-outcome.js';
import { taskGateBlockers } from './task-gates.js';
import {
  inspectPassWorktree,
  type PassWorktreeRecord,
} from '../integrations/pass-worktree-preparation.js';
import { redactDiagnosticText } from '../diagnostics/telemetry.js';
import type { PassAgentBinding } from '../storage/coordination.js';
import type {
  AgentBackend,
  Assignment,
  NativeBinding,
  PassWorktreeResolution,
  Report,
  RuntimeActor,
  RuntimeCommand,
  Task,
} from '../workflow-api/index.js';
import { bugHunterTeamId } from '../services/bughunter-team.js';
import type { ConversationRecords } from '../session-memory/conversation.js';
import type { MemoryScope, MemoryTaskContext } from '../session-memory/units.js';
import type { SubagentLifecycle } from './subagent-lifecycle.js';
import type { PlanningWorkflow } from './planning.js';
import type { GoalRecord } from './goal.js';
import type { ManagedCheckout } from './managed-checkout.js';

export const goalReportMissing = 'The assigned native turn settled without an accepted Task report';

type TaskCommandKind =
  | 'task.create'
  | 'task.retry'
  | 'task.update'
  | 'step.create'
  | 'step.update'
  | 'assignment.create'
  | 'report.create'
  | 'review.create'
  | 'approval.create';
interface TaskCommandsDependencies {
  store: CoordinationStore;
  planning: Pick<PlanningWorkflow, 'list'>;
  memory?: ConversationRecords;
  agents: Pick<AgentBackend, 'inspect'>;
  subagents: Pick<SubagentLifecycle, 'canAssign'>;
  evaluationSessionId?: string;
  executionAllowed(sessionId: string, passId: string): boolean;
  executionPlan(sessionId: string, passId: string): PlanningRecord | undefined;
  passSpec(sessionId: string, passId: string): PlanPassSpec | undefined;
  checkoutRecord(
    sessionId: string,
    passId: string,
    repositoryRoot?: string,
  ): PassWorktreeRecord | undefined;
  checkoutRequired(session: Session, passId: string): boolean;
  passAgents(sessionId: string): PassAgentBinding[];
  executionBinding(
    session: Session,
    task: Task,
    memberKey: string,
  ): Promise<NativeBinding | undefined>;
  ensureMember(session: Session, memberKey: string): Promise<NativeBinding>;
  resolvePassCheckout(
    session: Session,
    passId: string,
    signal?: AbortSignal,
    repositoryRoot?: string,
  ): Promise<PassWorktreeResolution>;
  teamFor(session: string): TeamPackage;
  member(session: Session, memberKey: string): TeamPackage['definition']['members'][number];
  goalForPass(sessionId: string, passId: string): GoalRecord | undefined;
  activeBugHunterTask(sessionId: string, agentId: string): Task | undefined;
  bugFixReportAllowed(sessionId: string, task: Task): boolean;
  bugFixReviewAllowed(sessionId: string, task: Task): boolean;
  bugScanReportWaiters: ReadonlyMap<string, (report: Report) => void>;
  sanitizeBugScanEvidence(evidence: string): string;
  deliverAssignment(assignment: Assignment): Promise<void>;
  memoryContext(agentId: string): { scope?: MemoryScope; task?: MemoryTaskContext } | undefined;
  recordReviewedHead: ManagedCheckout['recordReviewedHead'];
  emit(event: RuntimeEvent): void;
}

export function createTaskCommands(deps: TaskCommandsDependencies): CommandRoutes<TaskCommandKind> {
  async function createAssignment(
    session: Session,
    actor: RuntimeActor,
    leader: boolean,
    command: Extract<RuntimeCommand, { type: 'assignment.create' }>,
    recordCommit: (receipt: CommandReceipt) => void,
  ) {
    const sessionId = session.id;
    requireLeader(actor, leader);
    const task = deps.store.getTask(sessionId, command.taskId);
    if (task.scheduled) throw new Error('Scheduled Tasks are assigned by the runtime');
    const workType = task.workType === 'design' ? 'design' : 'task.execute';
    const eligible = deps
      .teamFor(sessionId)
      .definition.members.filter((member) => member.workTypes.includes(workType));
    const selected =
      command.memberKey ??
      (await deps.teamFor(sessionId).selectAssignee?.(
        Object.freeze({
          workType,
          sessionId,
          workspaceRoot: session.workspaceRoot,
        }),
        Object.freeze(eligible.map((member) => Object.freeze({ ...member }))),
      )) ??
      deps.teamFor(sessionId).definition.routing[workType];
    if (!eligible.some((member) => member.key === selected))
      throw new Error(`Selected member is not eligible for ${workType}`);
    const member = deps.member(session, selected);
    const binding =
      task.passId && workType === 'task.execute' && deps.checkoutRequired(session, task.passId)
        ? await deps.executionBinding(session, task, member.key)
        : member.lifetime === 'temporary'
          ? deps.store.listBindings(sessionId).find((item) => item.memberKey === member.key)
          : await deps.ensureMember(session, member.key);
    if (binding === undefined || binding.state !== 'bound' || binding.nativeAgentId === null)
      throw new Error(
        `Member ${member.key} is unavailable: ${binding?.blocker ?? binding?.state ?? 'temporary member has not been explicitly spawned'}`,
      );
    if (!deps.subagents.canAssign(session, binding))
      throw new Error(
        'The member is released, being archived, unavailable, or already used for its one-shot assignment',
      );
    if (
      deps.store
        .listAssignments(sessionId)
        .some((item) => item.taskId === command.taskId && item.memberKey === member.key)
    )
      throw new Error(
        'This task already has an assignment to that member; the handoff will not be replayed',
      );
    const assignment = deps.store.createAssignment(sessionId, {
      ...command,
      memberKey: member.key,
      nativeAgentId: binding.nativeAgentId,
    });
    recordCommit({ command: 'assignment.create', assignmentId: assignment.id });
    await deps.deliverAssignment(assignment);
    return deps.store.getAssignment(sessionId, assignment.id);
  }

  function createReview(
    session: Session,
    actor: RuntimeActor,
    identity: NativeBinding | undefined,
    command: Extract<RuntimeCommand, { type: 'review.create' }>,
  ) {
    const sessionId = session.id;
    if (actor.kind !== 'agent' || identity === undefined)
      throw new CommandRejectedError('forbidden', 'Review requires a bound agent');
    const { leaderKey, reviewPolicy } = deps.teamFor(sessionId).definition;
    const requirement =
      deps.store.getPass(sessionId, command.passId).reviewRequirement ?? reviewPolicy;
    const selfReview = requirement.mode === 'self' && identity.memberKey === leaderKey;
    if (requirement.mode === 'self' && !selfReview)
      throw new Error('This team permits leader self-inspection only');
    if (
      requirement.mode === 'independent' &&
      (!reviewPolicy.reviewerKeys.includes(identity.memberKey) || identity.memberKey === leaderKey)
    )
      throw new CommandRejectedError('forbidden', 'This member is not an independent reviewer');
    const passTasks = deps.store
      .listTasks(sessionId)
      .filter((task) => task.passId === command.passId);
    const assignment = command.assignmentId
      ? deps.store.getAssignment(sessionId, command.assignmentId)
      : undefined;
    const gate = assignment
      ? passTasks.find((task) => task.id === assignment.taskId && task.phase === 'review')
      : passTasks.find(
          (task) =>
            task.scheduled && task.phase === 'review' && task.reviewBatch !== 'intermediate',
        );
    if (!gate && passTasks.some((task) => task.scheduled))
      throw new Error('Scheduled Pass review awaits its runtime review gate');
    if (gate) {
      if (!assignment || command.revision === undefined)
        throw new Error('Scheduled review requires its assignmentId and current Pass revision');
      if (assignment.taskId !== gate.id || assignment.nativeAgentId !== actor.nativeAgentId)
        throw new CommandRejectedError(
          'forbidden',
          'Only the assigned Pass reviewer may submit this review',
        );
      if (command.outcome === 'accepted' && taskGateBlockers(deps.store, sessionId, gate).length)
        throw new CommandRejectedError(
          'state-conflict',
          'Pass review has unmet dependencies or approval gates',
        );
      if (
        gate.reviewBatch === undefined &&
        passTasks.some(
          (task) =>
            task.id !== gate.id &&
            task.status !== 'completed' &&
            task.phase !== 'cleanup' &&
            !(deps.checkoutRequired(session, command.passId) && task.phase === 'integration'),
        )
      )
        throw new Error('Pass review requires all non-review Tasks to be completed');
    }
    if (requirement.mode === 'independent') {
      const assignments = deps.store.listAssignments(sessionId);
      const assignedToPass = deps.store
        .listTasks(sessionId)
        .filter(
          (task) =>
            task.passId === command.passId &&
            task.phase !== 'review' &&
            task.correctionOfTaskId !== gate?.id,
        )
        .some((task) =>
          assignments.some(
            (assignment) =>
              assignment.taskId === task.id && assignment.memberKey === identity.memberKey,
          ),
        );
      if (assignedToPass)
        throw new Error('A member assigned to this Pass cannot independently review it');
    }
    try {
      return deps.store.createReview(sessionId, {
        ...command,
        nativeAgentId: actor.nativeAgentId,
        kind: selfReview ? 'self' : 'independent',
      });
    } catch (error) {
      if (error instanceof ReviewStateConflictError)
        throw new CommandRejectedError('state-conflict', error.message);
      throw error;
    }
  }

  return {
    'task.create': {
      effects: ['schedule', 'publication'],
      run({ session, actor, leader, recordCommit }, command) {
        const sessionId = session.id;
        const create = (input: Parameters<CoordinationStore['createTask']>[1]) =>
          recordStoredCommand(recordCommit, command.type, deps.store.createTask(sessionId, input));
        requireLeader(actor, leader);
        if (
          command.passId &&
          (command.workType === undefined || command.workType === 'task.execute')
        ) {
          if (command.scheduled === false)
            throw new Error('Pass execution Tasks are scheduled by the runtime');
          const repositories = deps.passSpec(sessionId, command.passId)?.repositories;
          if (
            repositories?.length &&
            ((command.repositoryRoot &&
              !repositories.some((scope) => scope.root === command.repositoryRoot)) ||
              (repositories.length > 1 && !command.repositoryRoot))
          )
            throw new Error('Task requires a repository in the approved Pass scope');
          if (command.phase === 'cleanup') {
            const repositoryRoot =
              command.repositoryRoot ?? repositories?.[0]?.root ?? session.workspaceRoot;
            if (
              !command.dependencyIds?.some((id) => {
                const task = deps.store.getTask(sessionId, id);
                return (
                  task.passId === command.passId &&
                  task.phase === 'integration' &&
                  (task.repositoryRoot ?? repositories?.[0]?.root ?? session.workspaceRoot) ===
                    repositoryRoot
                );
              })
            )
              throw new Error('Cleanup must depend on integration for its repository');
            return create({
              ...command,
              assigneeKey: deps.teamFor(sessionId).definition.leaderKey,
            });
          }
          if (command.phase === 'integration' || command.phase === 'integration-fix')
            return create({
              ...command,
              assigneeKey: deps.teamFor(sessionId).definition.leaderKey,
            });
          if (command.phase === 'review' && !command.reviewBatch) {
            const policy =
              deps.store.getPass(sessionId, command.passId).reviewRequirement ??
              deps.teamFor(sessionId).definition.reviewPolicy;
            if (policy.mode !== 'self')
              throw new Error('Core registers the independent Pass-wide review gate');
            const tasks = deps.store
              .listTasks(sessionId)
              .filter((task) => task.passId === command.passId);
            if (
              tasks.some((task) => task.scheduled) &&
              tasks.filter((task) => task.scheduled).every((task) => task.status === 'completed')
            )
              throw new Error('Self-inspection must be registered before the final Task finishes');
            return create({
              ...command,
              requestId: `${command.passId}:review`,
              assigneeKey: deps.teamFor(sessionId).definition.leaderKey,
            });
          }
        }
        if (
          command.assigneeKey &&
          !deps
            .member(session, command.assigneeKey)
            .workTypes.includes(command.workType === 'design' ? 'design' : 'task.execute')
        )
          throw new Error('Selected member is not eligible for this Task');
        return create(command);
      },
    },
    'task.retry': {
      effects: ['schedule', 'publication'],
      run({ session, actor, leader, recordCommit }, command) {
        const sessionId = session.id;
        requireLeader(actor, leader);
        const task = deps.store.retryTask(sessionId, command, {
          allowExecutionHandoff:
            deps.store.getTask(sessionId, command.taskId).blocker === goalReportMissing,
        });
        return recordStoredCommand(recordCommit, command.type, task);
      },
    },
    'task.update': {
      effects: ['schedule', 'checkout-heads', 'publication', 'worktree', 'subagents'],
      run({ session, actor, leader, recordCommit }, command) {
        const sessionId = session.id;
        const task = deps.store.getTask(sessionId, command.taskId);
        if (
          command.status === 'completed' &&
          task.passId &&
          task.requestId?.endsWith(':execution-handoff')
        ) {
          const plan = deps.executionPlan(sessionId, task.passId);
          const repositories = deps.passSpec(sessionId, task.passId)?.repositories ?? [];
          const durable = repositories.filter(
            ({ root }) =>
              deps.goalForPass(sessionId, task.passId!) !== undefined ||
              plan?.preparationCheckout !== undefined ||
              deps.checkoutRecord(sessionId, task.passId!, root)?.remoteRepository !== undefined ||
              repositories.length > 1,
          );
          const passTasks = deps.store
            .listTasks(sessionId)
            .filter(({ passId }) => passId === task.passId);
          for (const { root } of durable) {
            const locally = passTasks.filter(
              (item) => (item.repositoryRoot ?? repositories[0]?.root) === root,
            );
            if (
              !locally.some(
                (item) =>
                  item.phase === 'integration' &&
                  locally.some(
                    (cleanup) =>
                      cleanup.phase === 'cleanup' && cleanup.dependencyIds?.includes(item.id),
                  ),
              )
            )
              throw new Error(
                'Register each repository integration and its dependent cleanup Task before finishing the handoff',
              );
          }
        }
        if (
          sessionId === deps.evaluationSessionId &&
          command.status === 'completed' &&
          task.requestId === `evaluation:${task.passId}:execution-handoff` &&
          !deps.store
            .listTasks(sessionId)
            .some((item) => item.passId === task.passId && item.scheduled)
        )
          throw new Error(
            'Create a scheduled scenario Task with task.create before completing the scheduling handoff',
          );
        if (task.scheduled && command.status !== undefined && command.status !== task.status)
          throw new Error(
            'Scheduled Task status is owned by the runtime; report a result or retry it',
          );
        if (command.dependencyIds !== undefined) requireLeader(actor, leader);
        if (actor.kind === 'agent' && !leader) {
          const ownsTask = deps.store
            .listAssignments(sessionId)
            .some(
              (assignment) =>
                assignment.taskId === task.id && assignment.nativeAgentId === actor.nativeAgentId,
            );
          if (
            !ownsTask ||
            command.status === undefined ||
            !['running', 'blocked', 'failed'].includes(command.status)
          )
            throw new Error(
              'Agents may update only the status of tasks assigned to their bound native identity',
            );
        }
        const updated = deps.store.updateTask(sessionId, command, {
          preservePassRevision:
            task.passId !== undefined &&
            deps.checkoutRequired(session, task.passId) &&
            task.phase === 'integration' &&
            command.dependencyIds === undefined &&
            ['pending', 'running', 'blocked', 'completed'].includes(
              command.status ?? task.status,
            ) &&
            session.teamId !== bugHunterTeamId,
        });
        recordCommit({ command: 'task.update', taskId: updated.id });
        if (updated.status === 'completed' && task.status !== 'completed') {
          for (const assignment of deps.store.listAssignments(sessionId)) {
            if (assignment.taskId === task.id) deps.memory?.finalize(assignment.nativeAgentId);
          }
        }
        return updated;
      },
    },
    'step.create': {
      run({ session, actor, leader, recordCommit }, command) {
        const sessionId = session.id;
        requireLeader(actor, leader);
        return recordStoredCommand(
          recordCommit,
          command.type,
          deps.store.createStep(sessionId, command),
        );
      },
    },
    'assignment.create': {
      run({ session, actor, leader, recordCommit }, command) {
        return createAssignment(session, actor, leader, command, recordCommit);
      },
    },
    'report.create': {
      effects: ['schedule', 'checkout-heads', 'publication', 'worktree', 'reporting-subagent'],
      run({ session, actor, recordCommit }, command) {
        const sessionId = session.id;
        const assignment = deps.store.getAssignment(sessionId, command.assignmentId);
        if (actor.kind !== 'agent' || assignment.nativeAgentId !== actor.nativeAgentId)
          throw new Error('Only the assigned native agent may report this task');
        const reportedTask = deps.store.getTask(sessionId, assignment.taskId);
        const observations = command.verification?.filter(({ goalObservation }) => goalObservation);
        if (observations?.length) {
          const passId = reportedTask.passId;
          const goal = passId ? deps.goalForPass(sessionId, passId) : undefined;
          const passKey = passId ? deps.passSpec(sessionId, passId)?.key : undefined;
          const strategy = goal?.strategy;
          const criteria = [
            ...(goal?.requiredEvidence ?? []),
            ...(strategy?.kind === 'conditional' ? strategy.branches.map(({ when }) => when) : []),
            ...(strategy?.kind === 'bounded' && passKey && strategy.slots.includes(passKey)
              ? [{ ...strategy.until, passKey }]
              : []),
          ];
          if (
            !goal?.approvedLink ||
            !passId ||
            !deps.executionAllowed(sessionId, passId) ||
            !observations.every(({ requirement }) =>
              criteria.some(
                (criterion) =>
                  criterion.passKey === passKey && criterion.verification === requirement,
              ),
            )
          )
            throw new Error(
              'Goal observations require an approved evidence criterion and current Pass',
            );
        }
        if (reportedTask.scheduled && reportedTask.phase === 'review')
          throw new Error('Pass review requires review.create');
        const requestId = reportedTask.requestId;
        if (
          deps.planning
            .list(sessionId)
            .some(
              ({ id, taskId }) =>
                taskId === reportedTask.id ||
                (requestId?.startsWith(`${id}:`) &&
                  /^(?:prefill|finalize)(?::\d+)?$/.test(requestId.slice(id.length + 1))),
            )
        )
          throw new Error('Planning stages require planning.submit with validated document output');
        const bugScan = session.teamId === bugHunterTeamId;
        const bugFix = bugScan && reportedTask.passId !== undefined;
        if (
          bugFix &&
          (!command.outcome ||
            !deps.executionAllowed(sessionId, reportedTask.passId!) ||
            deps.activeBugHunterTask(sessionId, actor.nativeAgentId)?.id !== reportedTask.id ||
            !deps.bugFixReportAllowed(sessionId, reportedTask))
        )
          throw new Error('BugFix requires an active, authorized implementation assignment');
        if (
          bugScan &&
          !bugFix &&
          (!command.outcome || !deps.bugScanReportWaiters.has(assignment.id))
        )
          throw new Error('BugScan requires an active investigation and an explicit outcome');
        if (
          reportedTask.phase === 'cleanup' &&
          reportedTask.passId &&
          command.outcome === 'success' &&
          deps.checkoutRecord(sessionId, reportedTask.passId, reportedTask.repositoryRoot)
            ?.state !== 'released'
        )
          throw new Error('Confirm the checkout release before reporting cleanup success');
        const report = deps.store.createReport(
          sessionId,
          {
            ...(bugScan
              ? {
                  assignmentId: command.assignmentId,
                  summary: redactDiagnosticText(command.summary).slice(0, 4096),
                  evidence: deps.sanitizeBugScanEvidence(command.evidence),
                  outcome: command.outcome,
                }
              : command),
            nativeAgentId: actor.nativeAgentId,
          },
          {
            preservePassRevision:
              reportedTask.phase === 'cleanup' ||
              (reportedTask.phase === 'integration' &&
                reportedTask.passId !== undefined &&
                deps.checkoutRequired(session, reportedTask.passId) &&
                command.outcome !== 'failure' &&
                !bugScan),
          },
        );
        recordCommit({
          command: 'report.create',
          reportId: report.id,
          assignmentId: assignment.id,
        });
        if (
          reportedTask.scheduled &&
          reportedTask.status === 'failed' &&
          reportedTask.blocker === goalReportMissing &&
          (reportedTask.attempt ?? 1) === (assignment.attempt ?? 1) &&
          report.outcome === 'success' &&
          !report.verification?.some((entry) => !entry.goalObservation && entry.result !== 'passed')
        )
          deps.store.updateTask(sessionId, { taskId: reportedTask.id, status: 'running' });
        if (bugScan && !bugFix) {
          deps.store.updateTask(sessionId, {
            taskId: assignment.taskId,
            status: report.outcome === 'success' ? 'completed' : 'failed',
          });
          deps.bugScanReportWaiters.get(assignment.id)?.(report);
        }
        if (!bugScan) deps.memory?.finalize(actor.nativeAgentId);
        deps.emit({
          type: 'assignment.reported',
          sessionId,
          taskId: assignment.taskId,
          assignmentId: assignment.id,
          memberKey: assignment.memberKey,
        });
        return report;
      },
    },
    'step.update': {
      run({ session, actor, leader, recordCommit }, command) {
        const sessionId = session.id;
        const step = deps.store.getStep(sessionId, command.stepId);
        const task = deps.store.getTask(sessionId, step.taskId);
        if (
          actor.kind === 'agent' &&
          !leader &&
          !deps.store
            .listAssignments(sessionId)
            .some(
              (assignment) =>
                assignment.taskId === task.id && assignment.nativeAgentId === actor.nativeAgentId,
            )
        )
          throw new Error('Agents may update only Steps belonging to their assigned tasks');
        const updated = recordStoredCommand(
          recordCommit,
          command.type,
          deps.store.updateStep(sessionId, command),
        );
        if (updated.status !== step.status) {
          for (const assignment of deps.store.listAssignments(sessionId)) {
            if (assignment.taskId === task.id && ['sending', 'sent'].includes(assignment.status)) {
              const context = deps.memoryContext(assignment.nativeAgentId);
              if (context?.scope?.sessionId === sessionId)
                deps.memory?.scopeChanged(assignment.nativeAgentId, context);
            }
          }
        }
        return updated;
      },
    },
    'review.create': {
      effects: ['schedule', 'checkout-heads', 'publication', 'worktree', 'reporting-subagent'],
      async run({ session, actor, identity, recordCommit }, command) {
        const sessionId = session.id;
        const savedReview = () =>
          command.assignmentId &&
          deps.store
            .listReviews(sessionId)
            .some(({ assignmentId }) => assignmentId === command.assignmentId);
        let reviewedCheckout: PassWorktreeRecord | undefined;
        let reviewedHead: string | undefined;
        if (actor.kind === 'agent' && deps.checkoutRequired(session, command.passId)) {
          const task = command.assignmentId
            ? deps.store.getTask(
                sessionId,
                deps.store.getAssignment(sessionId, command.assignmentId).taskId,
              )
            : undefined;
          const verified = await deps.resolvePassCheckout(
            session,
            command.passId,
            undefined,
            task?.repositoryRoot,
          );
          if (
            verified.kind !== 'assigned' ||
            !deps
              .passAgents(sessionId)
              .some(
                (binding) =>
                  binding.passId === command.passId &&
                  binding.nativeAgentId === actor.nativeAgentId &&
                  binding.state === 'bound',
              ) ||
            (await deps.agents.inspect(actor.nativeAgentId))?.workspaceRoot !== verified.path
          )
            throw new CommandRejectedError(
              'state-conflict',
              'Review requires the verified Pass execution checkout',
            );
          if (
            command.outcome === 'accepted' &&
            task?.reviewBatch !== 'intermediate' &&
            !savedReview()
          ) {
            reviewedCheckout = deps.checkoutRecord(sessionId, command.passId, task?.repositoryRoot);
            if (reviewedCheckout) {
              const observed = await inspectPassWorktree(
                verified.repositoryRoot ?? session.workspaceRoot,
                reviewedCheckout,
              );
              if (
                !observed.entry?.head ||
                observed.identity !== reviewedCheckout.identity ||
                observed.incarnation !== reviewedCheckout.incarnation
              )
                throw new CommandRejectedError(
                  'state-conflict',
                  'Review checkout HEAD could not be verified',
                );
              reviewedHead = observed.entry.head;
            }
          }
        }
        if (session.teamId === bugHunterTeamId) {
          const task =
            actor.kind === 'agent'
              ? deps.activeBugHunterTask(sessionId, actor.nativeAgentId)
              : undefined;
          if (
            !task ||
            task.phase !== 'review' ||
            task.passId !== command.passId ||
            !deps.executionAllowed(sessionId, command.passId) ||
            !deps.bugFixReviewAllowed(sessionId, task)
          )
            throw new Error('BugFix review must match its active verified tree');
        }
        const recordAcceptedHead = reviewedCheckout && reviewedHead && !savedReview();
        const review = createReview(
          session,
          actor,
          identity,
          session.teamId === bugHunterTeamId
            ? {
                ...command,
                summary: redactDiagnosticText(command.summary).slice(0, 4096),
                verification: undefined,
              }
            : command,
        );
        recordCommit({ command: 'review.create', reviewId: review.id });
        if (recordAcceptedHead && reviewedCheckout && reviewedHead)
          deps.recordReviewedHead(sessionId, reviewedCheckout, reviewedHead);
        if (actor.kind === 'agent' && session.teamId !== bugHunterTeamId)
          deps.memory?.finalize(actor.nativeAgentId);
        return review;
      },
    },
    'approval.create': {
      run({ session, actor, recordCommit }, command) {
        const sessionId = session.id;
        if (actor.kind !== 'user')
          throw new Error('Only the trusted user route can create approvals');
        return recordStoredCommand(
          recordCommit,
          command.type,
          deps.store.createApproval(sessionId, command),
        );
      },
    },
  };
}
