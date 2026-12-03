import type { SessionWorkflow } from './session-team.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type { PlanningRecord, PlanPassSpec, RuntimeEvent } from '../workflow-api/index.js';
import { requireLeader, type CommandRoutes } from './command-dispatch.js';
import { taskGateBlockers } from './task-gates.js';
import { recordStoredCommand } from './command-outcome.js';
import { type PassWorktreeRecord } from '../integrations/pass-worktree-preparation.js';
import type { DeliverBinding } from '../operations/deliver-service.js';
import type { ManagedCheckout } from './managed-checkout.js';
type PassCommandKind = 'pass.abandon' | 'pass.create' | 'pass.update' | 'pass.worktree.release';
interface PassCommandsDependencies {
  store: CoordinationStore;
  markCheckoutReleased: ManagedCheckout['recordReleased'];
  markCheckoutAbandoned: ManagedCheckout['recordAbandoned'];
  confirmCheckoutRelease: ManagedCheckout['confirmRelease'];
  checkoutRecords: ManagedCheckout['records'];
  completionEvidence(sessionId: string, passId: string): boolean;
  executionAllowed(sessionId: string, passId: string): boolean;
  executionPlan(sessionId: string, passId: string): PlanningRecord | undefined;
  passSpec(sessionId: string, passId: string): PlanPassSpec | undefined;
  checkoutRecord(
    sessionId: string,
    passId: string,
    repositoryRoot?: string,
  ): PassWorktreeRecord | undefined;
  passCanRelease(
    sessionId: string,
    passId: string,
    checkout: string,
    repositoryRoot?: string,
  ): Promise<boolean>;
  deliverIntegration(
    binding: Pick<DeliverBinding, 'sessionId' | 'passId'> &
      Partial<Pick<DeliverBinding, 'repositoryRoot'>>,
  ): unknown;
  workflowFor(session: string): SessionWorkflow;
  emit(event: RuntimeEvent): void;
}

export function createPassCommands(deps: PassCommandsDependencies): CommandRoutes<PassCommandKind> {
  function abandonPass(sessionId: string, passId: string) {
    const pass = deps.store.getPass(sessionId, passId);
    if (!deps.executionPlan(sessionId, pass.id) || pass.status === 'completed')
      throw new Error('Only an unfinished managed Pass may be abandoned');
    const records = deps
      .checkoutRecords(sessionId)
      .filter((record) => record.passId === pass.id && record.state !== 'released');
    for (const record of records)
      if (
        deps.deliverIntegration({
          sessionId,
          passId: pass.id,
          repositoryRoot: record.repositoryRoot,
        })
      )
        throw new Error('Use authorized cleanup for the integrated Pass checkout');
    for (const record of records) deps.markCheckoutAbandoned(sessionId, record);
    return deps.store.updatePass(sessionId, { passId: pass.id, status: 'cancelled' });
  }

  return {
    'pass.worktree.release': {
      effects: ['schedule', 'publication'],
      async run({ session, actor, leader, recordCommit }, command) {
        const sessionId = session.id;
        const pass = deps.store.getPass(sessionId, command.passId);
        const cleanupTasks = deps.store
          .listTasks(sessionId)
          .filter(
            (task) =>
              task.passId === pass.id &&
              task.phase === 'cleanup' &&
              task.status === 'running' &&
              (command.repositoryRoot === undefined ||
                task.repositoryRoot === command.repositoryRoot),
          );
        const cleanup =
          actor.kind === 'agent' && leader
            ? cleanupTasks.find((task) =>
                deps.store
                  .listAssignments(sessionId)
                  .some(
                    (assignment) =>
                      assignment.taskId === task.id &&
                      assignment.nativeAgentId === actor.nativeAgentId &&
                      ['sending', 'sent'].includes(assignment.status),
                  ),
              )
            : actor.kind === 'user' && cleanupTasks.length === 1
              ? cleanupTasks[0]
              : undefined;
        const legacyRecovery = actor.kind === 'user' && pass.status === 'completed';
        if (
          !legacyRecovery &&
          (!cleanup ||
            pass.status !== 'running' ||
            !deps.executionAllowed(sessionId, pass.id) ||
            taskGateBlockers(deps.store, sessionId, cleanup).length > 0)
        )
          throw new Error(
            'Only the trusted user or approved coordinator cleanup Task can confirm Pass release',
          );
        const repositoryRoot =
          cleanup?.repositoryRoot ??
          command.repositoryRoot ??
          deps.passSpec(sessionId, pass.id)?.repositories[0]?.root ??
          session.workspaceRoot;
        const record = deps.checkoutRecord(sessionId, pass.id, repositoryRoot);
        if (!record || record.state === 'preparing')
          throw new Error('Pass release requires its verified checkout');
        if (record.state === 'released') {
          recordCommit({ command: 'pass.worktree.release', passId: pass.id });
          return record;
        }
        if (!(await deps.passCanRelease(sessionId, pass.id, record.intent.path, repositoryRoot)))
          throw new Error('Pass release requires reported assignments and idle native work');
        const { integratedRevision } = await deps.confirmCheckoutRelease(
          repositoryRoot,
          record,
          command.integratedRevision,
        );
        const released = deps.markCheckoutReleased(sessionId, record, integratedRevision);
        recordCommit({ command: 'pass.worktree.release', passId: pass.id });
        deps.emit({ type: 'worktree.changed', sessionId });
        return released;
      },
    },
    'pass.abandon': {
      effects: ['schedule', 'planning', 'publication'],
      run({ session, actor, recordCommit }, command) {
        const sessionId = session.id;
        if (actor.kind !== 'user')
          throw new Error('Abandonment requires explicit user authorization');
        return recordStoredCommand(
          recordCommit,
          command.type,
          abandonPass(sessionId, command.passId),
        );
      },
    },
    'pass.create': {
      run({ session, actor, leader, recordCommit }, command) {
        const sessionId = session.id;
        requireLeader(actor, leader);
        return recordStoredCommand(
          recordCommit,
          command.type,
          deps.store.createPass(sessionId, command),
        );
      },
    },
    'pass.update': {
      effects: ['schedule', 'checkout-heads', 'worktree', 'planning', 'publication'],
      run({ session, actor, leader, recordCommit }, command) {
        const sessionId = session.id;
        requireLeader(actor, leader);
        if (command.status === 'cancelled' && deps.executionPlan(sessionId, command.passId)) {
          if (actor.kind !== 'user')
            throw new Error('Abandonment requires explicit user authorization');
          return recordStoredCommand(
            recordCommit,
            command.type,
            abandonPass(sessionId, command.passId),
          );
        }
        if (command.status === 'running' && !deps.executionAllowed(sessionId, command.passId))
          throw new Error('Pass execution requires its registered Plan approval');
        if (
          command.status === 'completed' &&
          deps.store
            .listTasks(sessionId)
            .some((task) => task.passId === command.passId && task.scheduled)
        )
          throw new Error('Scheduled Pass completion is owned by the runtime');
        if (command.status === 'completed') {
          const pass = deps.store.getPass(sessionId, command.passId);
          if (
            pass.status !== 'completed' &&
            deps.executionPlan(sessionId, pass.id) &&
            (pass.status !== 'running' || !deps.executionAllowed(sessionId, pass.id))
          )
            throw new Error('Pass completion requires active approved execution');
          const requirement = pass.reviewRequirement ?? deps.workflowFor(sessionId).reviewPolicy;
          const latest = deps.store
            .listReviews(sessionId)
            .filter((review) => review.passId === pass.id)
            .at(-1);
          if (
            requirement.required &&
            (latest?.outcome !== 'accepted' ||
              latest.kind !== requirement.mode ||
              latest.revision !== pass.revision)
          ) {
            throw new Error('Pass requires an accepted review of its current revision');
          }
          if (!deps.completionEvidence(sessionId, pass.id))
            throw new Error('Pass requires accepted integration and cleanup evidence');
        }
        return recordStoredCommand(
          recordCommit,
          command.type,
          deps.store.updatePass(sessionId, command),
        );
      },
    },
  };
}
