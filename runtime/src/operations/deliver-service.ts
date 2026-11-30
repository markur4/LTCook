import { randomUUID } from 'node:crypto';
import { assertRepositoryPathVisible, readBoundedFile } from '../repository/filesystem.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import {
  DeliverApprovalRequired,
  type DeliverAction,
  type DeliverInput,
  type DeliverResult,
} from '../tools/deliver.js';
import type { ToolContext } from '../tools/types.js';
import { createDeliverGit, type DeliverGitContext, type DeliverGitIntent } from './deliver-git.js';
import {
  createDeliverRemote,
  DeliverTransportBlocked,
  type DeliverIntegrationIntent,
  type DeliverRemoteResult,
  type DeliverRemoteScope,
} from './deliver-remote.js';
import type { OperationalCommandRunner } from './process.js';

export interface DeliverBinding {
  sessionId: string;
  agentId: string;
  passId: string;
  taskId: string;
  repositoryRoot: string;
  repositoryIdentity: string;
  gitDirectory?: string;
  worktree: string;
  branch: string;
  baseRevision: string;
  targetBranch: string;
  allowUnsigned?: boolean;
  passRevision?: number;
  worktreeIncarnation?: string;
}

export type DeliverMutation = {
  step: string;
  head?: string;
  paths?: readonly string[];
};

export type DeliverIntegrationProof = NonNullable<DeliverRemoteResult['integration']>;
type RemoteBinding = Omit<DeliverRemoteScope, 'signal' | 'cwd' | 'branch' | 'targetBranch'>;
type RemotePorts = Pick<
  Parameters<typeof createDeliverRemote>[0],
  'integrate' | 'queued' | 'transport'
>;
type OperationAction = 'prepare' | 'commit' | 'push' | 'pr' | 'sync' | 'integrate' | 'cleanup';
type Checkpoint = {
  step: string;
  head?: string;
  git?: DeliverGitIntent;
  remote?: Pick<RemoteBinding, 'remote' | 'repository'>;
  // > null records a checked, absent branch. Omission means there is no recorded lease.
  remoteHead?: string | null;
  unsigned?: true;
  integration?: DeliverIntegrationIntent;
  proof?: DeliverIntegrationProof;
  comment?: boolean;
  titleDigest?: string;
};
type RecoveryResult = DeliverResult & { integration?: DeliverIntegrationProof };

type JournalOutcome = {
  status: DeliverResult['status'];
  code?: string;
  revision?: string;
  unsigned?: true;
  pullRequest?: number;
};

export interface DeliverRecord {
  id: string;
  action: OperationAction;
  passId: string;
  taskId: string;
  agentId: string;
  passRevision?: number;
  repositoryIdentity: string;
  worktree: string;
  branch: string;
  baseRevision: string;
  targetBranch: string;
  startedAt: string;
  checkpoint: Checkpoint;
  outcome: JournalOutcome;
}

export interface DeliverServiceOptions extends RemotePorts {
  run: OperationalCommandRunner;
  authorize(
    context: ToolContext,
    action: DeliverAction,
    expected?: DeliverBinding,
    mutation?: DeliverMutation,
  ): DeliverBinding | Promise<DeliverBinding>;
  records(binding: DeliverBinding): readonly DeliverRecord[];
  save(binding: DeliverBinding, record: DeliverRecord): void;
  remote(
    binding: DeliverBinding,
    signal: AbortSignal,
  ): RemoteBinding | undefined | Promise<RemoteBinding | undefined>;
  localEnvironment?(binding: DeliverBinding): NodeJS.ProcessEnv | undefined;
  prepare(binding: DeliverBinding, signal: AbortSignal): Promise<DeliverResult>;
  observePrepare?(binding: DeliverBinding, signal: AbortSignal): Promise<DeliverResult>;
  verify(
    binding: DeliverBinding,
    observation: { head: string; remote?: DeliverRemoteResult },
    signal: AbortSignal,
  ): Promise<{ result: DeliverResult; intent?: DeliverIntegrationIntent }>;
  recordIntegration(
    binding: DeliverBinding,
    proof: DeliverIntegrationProof,
    signal: AbortSignal,
  ): Promise<void>;
  cleanup(
    binding: DeliverBinding,
    proof: DeliverIntegrationProof,
    signal: AbortSignal,
  ): Promise<DeliverResult>;
  recoverCleanup?(
    binding: DeliverBinding,
    proof: DeliverIntegrationProof,
    signal: AbortSignal,
  ): Promise<DeliverResult>;
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const checksOnly = new Set<DeliverAction>(['status', 'diff', 'history', 'verify', 'recover']);

function sameScope(
  left: Pick<
    DeliverBinding,
    'passId' | 'repositoryIdentity' | 'worktree' | 'branch' | 'baseRevision' | 'targetBranch'
  >,
  right: DeliverBinding,
) {
  return (
    left.passId === right.passId &&
    left.repositoryIdentity === right.repositoryIdentity &&
    left.worktree === right.worktree &&
    left.branch === right.branch &&
    left.baseRevision === right.baseRevision &&
    left.targetBranch === right.targetBranch
  );
}

function sameBinding(left: DeliverBinding, right: DeliverBinding) {
  return (
    sameScope(left, right) &&
    left.sessionId === right.sessionId &&
    left.agentId === right.agentId &&
    left.taskId === right.taskId &&
    left.repositoryRoot === right.repositoryRoot &&
    left.gitDirectory === right.gitDirectory &&
    left.passRevision === right.passRevision &&
    left.worktreeIncarnation === right.worktreeIncarnation &&
    left.allowUnsigned === right.allowUnsigned
  );
}

function needsRecovery(record: DeliverRecord) {
  const { status } = record.outcome;
  return status === 'pending' || status === 'unknown';
}

function outcome(result: DeliverResult): JournalOutcome {
  return {
    status: result.status,
    ...(result.code && /^[A-Z0-9_]{1,80}$/.test(result.code) && { code: result.code }),
    ...(typeof result.revision === 'string' && oid.test(result.revision)
      ? { revision: result.revision }
      : {}),
    ...(result.unsigned === true && { unsigned: true }),
    ...(typeof result.pullRequest === 'number' && Number.isSafeInteger(result.pullRequest)
      ? { pullRequest: result.pullRequest }
      : {}),
  };
}

function blocked(code: string): DeliverResult {
  return { status: 'blocked', code };
}

function uncertain(code: string): DeliverResult {
  return { status: 'unknown', code };
}

function localCommit(
  result: Awaited<ReturnType<ReturnType<typeof createDeliverGit>['commit']>>,
): DeliverResult {
  if (result.status === 'committed')
    return {
      status: 'success',
      revision: result.revision,
      ...(result.unsigned && { unsigned: true }),
    };
  if (result.status === 'blocked' && result.retryable)
    return {
      status: 'failure',
      code: 'COMMIT_RETRY_ALLOWED',
      message: result.reason,
      next: 'commit',
    };
  return {
    status: result.status,
    code: 'LOCAL_COMMIT_UNCONFIRMED',
    message: result.reason,
    ...(result.status === 'partial' && { recoveryRequired: true }),
  };
}

async function readBody(binding: DeliverBinding, name: string) {
  const workspace = await openRepositoryWorkspace(binding.worktree);
  const file = await workspace.resolvePath(name, { kind: 'file' });
  assertRepositoryPathVisible(file.relative);
  const body = await readBoundedFile(file.absolute, 16_000);
  await workspace.assertUnchanged();
  if (!body) throw new Error('The PR body file exceeds the delivery limit.');
  return new TextDecoder('utf-8', { fatal: true }).decode(body);
}

export function createDeliverService(options: DeliverServiceOptions) {
  const locked = new Set<string>();
  const git = createDeliverGit(options.run);

  return async (input: DeliverInput, context: ToolContext): Promise<DeliverResult> => {
    const { action } = input;
    const binding = await options.authorize(context, action);
    const signal = context.signal;
    signal.throwIfAborted();

    const exclusive = action === 'recover' || !checksOnly.has(action);
    if (exclusive && locked.has(binding.repositoryIdentity))
      return { status: 'pending', code: 'DELIVERY_REPOSITORY_BUSY' };
    if (exclusive) locked.add(binding.repositoryIdentity);

    let active: DeliverRecord | undefined;
    let knownCommit: { revision: string; unsigned?: true } | undefined;
    let remoteCleanupConfirmed = false;
    const id = randomUUID();
    let remoteScope: DeliverRemoteScope | undefined;

    function records() {
      return options
        .records(binding)
        .filter((record) => sameScope(record, binding))
        .sort(
          (left, right) =>
            left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id),
        );
    }

    async function authorizeMutation(actionName: DeliverAction, mutation: DeliverMutation) {
      signal.throwIfAborted();
      const current = await options.authorize(context, actionName, binding, mutation);
      signal.throwIfAborted();
      if (!sameBinding(binding, current)) throw new Error('Delivery authorization changed.');
    }

    async function checkpoint(
      actionName: OperationAction,
      intent: Checkpoint,
      mutation?: DeliverMutation,
      authorizationAction: DeliverAction = actionName,
    ) {
      await authorizeMutation(
        authorizationAction,
        mutation ?? { step: intent.step, ...(intent.head && { head: intent.head }) },
      );
      const next: DeliverRecord = {
        id,
        action: actionName,
        passId: binding.passId,
        taskId: binding.taskId,
        agentId: binding.agentId,
        passRevision: binding.passRevision,
        repositoryIdentity: binding.repositoryIdentity,
        worktree: binding.worktree,
        branch: binding.branch,
        baseRevision: binding.baseRevision,
        targetBranch: binding.targetBranch,
        startedAt: active?.startedAt ?? new Date().toISOString(),
        checkpoint: intent,
        outcome: { status: 'pending' },
      };
      options.save(binding, next);
      active = next;
    }

    async function scope() {
      if (remoteScope) return remoteScope;
      const remote = await options.remote(binding, signal);
      if (!remote) return undefined;
      remoteScope = {
        ...remote,
        cwd: binding.worktree,
        branch: binding.branch,
        targetBranch: binding.targetBranch,
        signal,
      };
      return remoteScope;
    }

    function remoteIdentity(remote: DeliverRemoteScope) {
      return { remote: remote.remote, repository: remote.repository };
    }

    const local: DeliverGitContext = {
      worktree: binding.worktree,
      branch: binding.branch,
      baseRevision: binding.baseRevision,
      targetBranch: binding.targetBranch,
      ...(binding.allowUnsigned && { allowUnsigned: true }),
      env: options.localEnvironment?.(binding),
      signal,
    };

    function remoteClient(actionName: OperationAction, intent: Checkpoint) {
      return createDeliverRemote({
        run: options.run,
        transport: options.transport,
        ...(options.integrate && { integrate: options.integrate }),
        ...(options.queued && { queued: options.queued }),
        async beforeMutation(remote, step, precondition) {
          const current = await options.remote(binding, signal);
          if (
            !current ||
            current.remote !== remote.remote ||
            current.repository !== remote.repository ||
            current.gitDirectory !== remote.gitDirectory ||
            current.repositoryRoot !== remote.repositoryRoot
          )
            throw new Error('The authorized remote changed before delivery.');
          await checkpoint(
            actionName,
            { ...intent, ...precondition, step, remote: remoteIdentity(remote) },
            undefined,
            actionName === 'commit' && step === 'push' ? 'push' : actionName,
          );
        },
      });
    }

    const observeRemote = createDeliverRemote({
      run: options.run,
      transport: options.transport,
      ...(options.queued && { queued: options.queued }),
      beforeMutation() {
        throw new Error('An observation cannot change delivery state.');
      },
    });

    async function verification() {
      const current = await git.status(local);
      if (current.staged || current.modified || current.untracked)
        return { result: blocked('VERIFICATION_REQUIRES_CLEAN_CHECKOUT') };
      const remote = await scope();
      const observed = remote && (await observeRemote.status(remote));
      return options.verify(
        binding,
        { head: current.head, ...(observed && { remote: observed }) },
        signal,
      );
    }

    async function recover(record: DeliverRecord): Promise<RecoveryResult> {
      const intent = record.checkpoint;
      if (!needsRecovery(record)) return record.outcome;
      if (record.action === 'prepare')
        return (
          (await options.observePrepare?.(binding, signal)) ?? uncertain('PREPARATION_UNCONFIRMED')
        );
      if (intent.step === 'commit' && intent.git?.action === 'commit')
        return localCommit(await git.reconcileCommit(local, intent.git));
      if (record.action === 'cleanup' && intent.step === 'local-cleanup' && intent.proof) {
        await authorizeMutation('cleanup', {
          step: 'resume-local-cleanup',
          head: intent.proof.head,
        });
        const result =
          (await options.recoverCleanup?.(binding, intent.proof, signal)) ??
          uncertain('CLEANUP_UNCONFIRMED');
        return result.status === 'success' ? result : { ...result, recoveryRequired: true };
      }

      const remote = intent.remote && (await scope());
      if (
        intent.remote &&
        (!remote ||
          remote.remote !== intent.remote.remote ||
          remote.repository !== intent.remote.repository)
      )
        return blocked('DELIVERY_REMOTE_CHANGED');

      if (intent.step === 'sync' && intent.git?.action === 'sync') {
        return (await git.status(local)).head === intent.git.to
          ? { status: 'success', revision: intent.git.to }
          : uncertain('SYNC_UNCONFIRMED');
      }
      if (record.action === 'sync' && intent.step === 'fetch') {
        // > Fetch may have updated remote-tracking refs. The Pass branch could
        // > only have moved after a separate sync checkpoint.
        return { status: 'failure', code: 'SYNC_RETRY_ALLOWED', next: 'sync' };
      }
      if (remote && intent.step === 'push' && intent.head) {
        const observed = await observeRemote.remoteRef(remote, binding.branch);
        const committed = {
          revision: intent.head,
          ...(intent.unsigned && { unsigned: true }),
        };
        if (observed === intent.head)
          return { status: 'success', ...committed, remoteHead: observed };
        if ((observed ?? null) === intent.remoteHead)
          return {
            status: record.action === 'commit' ? 'partial' : 'failure',
            code: 'PUSH_RETRY_ALLOWED',
            ...(record.action === 'commit' && committed),
            next: 'push',
          };
      }
      if (record.action === 'pr' && remote && intent.head) {
        const result = await observeRemote.observePr(
          remote,
          intent.head,
          intent.comment ? record.id : undefined,
          intent.titleDigest,
        );
        return result.status === 'success' || result.code === 'REMOTE_PR_TITLE_CHANGE_REQUIRES_USER'
          ? { ...result }
          : uncertain('PR_UNCONFIRMED');
      }
      if (record.action === 'integrate' && remote && intent.integration) {
        if (record.passRevision !== binding.passRevision)
          return intent.step === 'observe-integration'
            ? { status: 'failure', code: 'INTEGRATION_PASS_REVISION_CHANGED', next: 'verify' }
            : blocked('INTEGRATION_PASS_REVISION_CHANGED');
        const result = await observeRemote.integration(remote, intent.integration);
        if (result.integration) {
          await authorizeMutation('integrate', {
            step: 'record-integration',
            head: result.integration.head,
          });
          await options.recordIntegration(binding, result.integration, signal);
          return { ...result, revision: result.integration.revision };
        }
        return result.status === 'pending' ? { ...result } : uncertain('INTEGRATION_UNCONFIRMED');
      }
      if (record.action === 'cleanup' && remote && intent.proof) {
        const observed = await observeRemote.remoteRef(remote, binding.branch);
        if (observed === undefined)
          return { status: 'partial', code: 'LOCAL_CLEANUP_PENDING', next: 'cleanup' };
        if (observed === intent.remoteHead)
          return { status: 'failure', code: 'CLEANUP_RETRY_ALLOWED', next: 'cleanup' };
      }

      return uncertain('OPERATION_UNCONFIRMED');
    }

    async function perform(): Promise<DeliverResult> {
      if (action === 'status') {
        const current = await git.status(local);
        const remote = await scope();
        const recordsNeedingRecovery = records().filter(needsRecovery);
        return {
          status: 'success',
          local: current,
          ...(remote && { remote: await observeRemote.status(remote) }),
          ...(recordsNeedingRecovery.length && {
            recoveryCount: recordsNeedingRecovery.length,
            recovery: recordsNeedingRecovery
              .slice(-5)
              .map(({ id, action, outcome }) => ({ id, action, status: outcome.status })),
          }),
        };
      }
      if (action === 'diff') return { status: 'success', ...(await git.diff(local, input)) };
      if (action === 'history') return { status: 'success', ...(await git.history(local, input)) };
      if (action === 'verify') return (await verification()).result;
      if (action === 'recover') {
        const existing = records();
        const record = input.operationId
          ? existing.find(({ id }) => id === input.operationId)
          : existing.filter(needsRecovery).at(-1);
        if (!record) return blocked('DELIVERY_OPERATION_NOT_FOUND');
        const result = await recover(record);
        if (result.status !== 'blocked' && needsRecovery(record))
          options.save(binding, {
            ...record,
            ...(result.integration && {
              checkpoint: { ...record.checkpoint, proof: result.integration },
            }),
            outcome: outcome(
              result.recoveryRequired === true ? { ...result, status: 'unknown' } : result,
            ),
          });
        return { ...result, operationId: record.id };
      }

      const previous = records().find(needsRecovery);
      if (previous) return { ...blocked('DELIVERY_RECOVERY_REQUIRED'), operationId: previous.id };

      if (action === 'prepare') {
        await checkpoint(action, { step: 'prepare' });
        return options.prepare(binding, signal);
      }

      if (action === 'commit') {
        const result = localCommit(
          await git.commit(
            {
              ...local,
              beforeMutation(intent) {
                if (intent.action !== 'commit') throw new Error('Unexpected Git operation.');
                return checkpoint(
                  action,
                  { step: 'commit', head: intent.head, git: intent },
                  { step: 'commit', head: intent.head, paths: intent.paths },
                );
              },
            },
            input,
          ),
        );
        if (result.status !== 'success' || !input.push || typeof result.revision !== 'string')
          return result;
        knownCommit = {
          revision: result.revision,
          ...(result.unsigned === true && { unsigned: true }),
        };
        const remote = await scope();
        if (!remote)
          return { ...knownCommit, status: 'partial', code: 'DELIVERY_REMOTE_UNAVAILABLE' };
        const pushed = await remoteClient(action, {
          step: 'push',
          head: knownCommit.revision,
          ...(knownCommit.unsigned && { unsigned: true }),
        }).push(remote, knownCommit.revision, { setUpstream: true });
        if (pushed.status === 'unknown')
          return { ...pushed, ...knownCommit, status: 'partial', recoveryRequired: true };
        return {
          ...pushed,
          ...knownCommit,
          status: pushed.status === 'success' ? 'success' : 'partial',
        };
      }

      const remote = await scope();
      if (!remote) return blocked('DELIVERY_REMOTE_UNAVAILABLE');

      if (action === 'integrate') {
        const checked = await verification();
        if (checked.result.status !== 'success') return checked.result;
        if (!checked.intent) return blocked('INTEGRATION_EVIDENCE_REQUIRED');
        const intent = checked.intent;
        const result = await remoteClient(action, {
          step: 'integrate',
          head: intent.head,
          integration: intent,
        }).integrate(remote, intent);
        if (result.code === 'REMOTE_EXACT_INTEGRATION_UNAVAILABLE') {
          await checkpoint(action, {
            step: 'observe-integration',
            head: intent.head,
            integration: intent,
            remote: remoteIdentity(remote),
          });
          return {
            ...result,
            next: 'recover',
            recoveryRequired: true,
          };
        }
        if (!result.integration) return { ...result };
        await checkpoint(action, {
          step: 'record-integration',
          head: intent.head,
          integration: intent,
          proof: result.integration,
          remote: remoteIdentity(remote),
        });
        await options.recordIntegration(binding, result.integration, signal);
        return { ...result, revision: result.integration.revision };
      }

      if (action === 'cleanup') {
        const integrated = records().findLast(
          (record) =>
            record.action === 'integrate' &&
            record.outcome.status === 'success' &&
            record.checkpoint.proof,
        );
        const proof = integrated?.checkpoint.proof;
        const intent = integrated?.checkpoint.integration;
        if (!proof || !intent) return blocked('INTEGRATION_EVIDENCE_REQUIRED');
        const evidence = await observeRemote.integration(remote, intent);
        if (evidence.integration?.revision !== proof.revision)
          return blocked('INTEGRATION_EVIDENCE_CHANGED');
        await authorizeMutation(action, { step: 'verify-cleanup', head: proof.head });
        const deleted = await remoteClient(action, {
          step: 'cleanup',
          head: proof.head,
          proof,
        }).cleanup(remote, proof.head);
        if (deleted.status !== 'success') return { ...deleted };
        remoteCleanupConfirmed = true;
        await checkpoint(action, {
          step: 'local-cleanup',
          head: proof.head,
          proof,
          remote: remoteIdentity(remote),
        });
        const cleaned = await options.cleanup(binding, proof, signal);
        if (cleaned.status === 'success') return cleaned;
        return {
          ...cleaned,
          status: 'partial',
          remoteBranchRemoved: true,
          recoveryRequired: true,
        };
      }

      const current = await git.status(local);
      if (action === 'push')
        return {
          ...(await remoteClient(action, { step: 'push', head: current.head }).push(
            remote,
            current.head,
            { setUpstream: true },
          )),
        };
      if (action === 'pr') {
        const body =
          input.bodyFile === undefined ? input.body : await readBody(binding, input.bodyFile);
        const result = await remoteClient(action, {
          step: 'pr',
          head: current.head,
          comment: Boolean(body),
        }).pr(remote, current.head, {
          operationId: id,
          ...(input.title !== undefined && { title: input.title }),
          ...(body !== undefined && { comment: body }),
        });
        return {
          ...result,
          ...(result.code === 'REMOTE_PR_COMMENT_UNCONFIRMED' && { recoveryRequired: true }),
        };
      }
      if (action === 'sync') {
        const fetched = await remoteClient(action, { step: 'fetch', head: current.head }).fetch(
          remote,
        );
        if (fetched.status !== 'success' || !fetched.remoteTarget) return { ...fetched };
        const moved = await git.fastForward(
          {
            ...local,
            beforeMutation(intent) {
              return checkpoint(action, {
                step: 'sync',
                head: current.head,
                git: intent,
                remote: remoteIdentity(remote),
              });
            },
          },
          { from: current.head, to: fetched.remoteTarget },
        );
        return moved.status === 'completed'
          ? { status: 'success', revision: moved.revision }
          : {
              status: 'partial',
              code: 'LOCAL_SYNC_UNCONFIRMED',
              message: moved.reason,
              remoteTarget: fetched.remoteTarget,
              ...(moved.status === 'unknown' && { recoveryRequired: true }),
            };
      }
      return blocked('DELIVERY_ACTION_UNAVAILABLE');
    }

    try {
      let result: DeliverResult;
      try {
        result = await perform();
      } catch (error) {
        const approval = error instanceof DeliverApprovalRequired ? error.approval : undefined;
        if (error instanceof DeliverTransportBlocked)
          result = {
            ...knownCommit,
            status: knownCommit ? 'partial' : 'blocked',
            code: error.code,
            message: error.message,
          };
        else if (remoteCleanupConfirmed)
          result = {
            status: 'partial',
            code: 'LOCAL_CLEANUP_UNCONFIRMED',
            remoteBranchRemoved: true,
            recoveryRequired: Boolean(active),
            ...(approval && { approval }),
          };
        else if (knownCommit)
          result = {
            ...knownCommit,
            status: 'partial',
            code: 'DELIVERY_PUSH_UNCONFIRMED',
            recoveryRequired: active?.checkpoint.step === 'push',
            ...(approval && { approval }),
          };
        else
          result = active
            ? {
                ...uncertain('DELIVERY_OPERATION_INTERRUPTED'),
                ...(approval && { approval }),
              }
            : approval
              ? { ...blocked('CORE_APPROVAL_REQUIRED'), approval }
              : blocked('DELIVERY_UNAVAILABLE');
      }
      if (!active) return result;
      const saved = outcome(
        result.recoveryRequired === true ? { ...result, status: 'unknown' } : result,
      );
      options.save(binding, { ...active, outcome: saved });
      return { ...result, operationId: active.id };
    } finally {
      if (exclusive) locked.delete(binding.repositoryIdentity);
    }
  };
}
