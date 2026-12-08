import type { WorktreeRetirement } from '../integrations/worktree-retirement.js';
import { randomUUID } from 'node:crypto';
import { assertRepositoryPathVisible, readBoundedFile } from '../repository/filesystem.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import type { DeliverAction, DeliverInput, DeliverResult } from '../tools/deliver.js';
import type { ToolContext } from '../tools/types.js';
import { createDeliverGit, type DeliverGitContext, type DeliverGitIntent } from './deliver-git.js';
import {
  createDeliverRemote,
  DeliverTransportBlocked,
  type DeliverIntegrationIntent,
  type DeliverRemoteResult,
  type DeliverRemoteScope,
} from './deliver-remote.js';
import {
  fixedDocumentRevision,
  publicationDigest,
  type DeliverDocument,
  type DeliverDocumentContent,
  type DeliverPublicationRequest,
  type DeliverPublicationState,
  type PublishedDocument,
  type PublishedDocumentRevision,
} from './deliver-publication.js';
import type { OperationalCommandRunner } from './process.js';

export interface DeliverBinding {
  sessionId: string;
  agentId: string;
  passId: string;
  taskId: string;
  scopeId?: string;
  planId?: string;
  phase?: 'preparation' | 'execution' | 'cleanup' | 'abandoned';
  repositoryRoot: string;
  repositoryIdentity: string;
  remoteRepository?: string;
  gitDirectory?: string;
  worktree: string;
  branch: string;
  baseRevision: string;
  targetBranch: string;
  allowUnsigned?: boolean;
  passRevision?: number;
  worktreeIncarnation?: string;
  worktreeRetired?: boolean;
  followUpId?: string;
}

export type DeliverMutation = {
  step: string;
  operationId?: string;
  head?: string;
  paths?: readonly string[];
  publication?: DeliverPublicationRequest;
  prContent?: string;
};

export type DeliverIntegrationProof = NonNullable<DeliverRemoteResult['integration']>;
type RemoteBinding = Omit<DeliverRemoteScope, 'signal' | 'cwd' | 'branch' | 'targetBranch'>;
type RemotePorts = Pick<
  Parameters<typeof createDeliverRemote>[0],
  'integrate' | 'queued' | 'transport'
>;
type PublicationAction = 'publish-document' | 'publish-index' | 'set-lifecycle' | 'abandon';
type OperationAction =
  'prepare' | 'commit' | 'push' | 'pr' | 'sync' | 'integrate' | 'cleanup' | PublicationAction;
type Checkpoint = {
  step: string;
  head?: string;
  git?: DeliverGitIntent;
  remote?: Pick<RemoteBinding, 'remote' | 'repository'>;
  // > null records a checked, absent branch. Omission means there is no recorded observation.
  remoteHead?: string | null;
  unsigned?: true;
  integration?: DeliverIntegrationIntent;
  proof?: DeliverIntegrationProof;
  comment?: boolean;
  titleDigest?: string;
  publicationRequest?: DeliverPublicationRequest;
  publication?: DeliverPublicationState;
};
type RetirementReceipt = WorktreeRetirement & { associationReleased?: boolean };

type OperationResult = DeliverResult & {
  retirement?: RetirementReceipt;
  integration?: DeliverIntegrationProof;
  publication?: DeliverPublicationState;
  observedMerge?: DeliverRemoteResult['observedMerge'];
};

type JournalOutcome = {
  retirement?: RetirementReceipt;
  status: DeliverResult['status'];
  code?: string;
  revision?: string;
  unsigned?: true;
  pullRequest?: number;
  url?: string;
  publication?: DeliverPublicationState;
  observedMerge?: DeliverRemoteResult['observedMerge'];
};

export interface DeliverRecord {
  id: string;
  action: OperationAction;
  passId: string;
  taskId: string;
  scopeId?: string;
  agentId: string;
  passRevision?: number;
  repositoryIdentity: string;
  followUpId?: string;
  worktree: string;
  worktreeIncarnation?: string;
  branch: string;
  baseRevision: string;
  targetBranch: string;
  startedAt: string;
  checkpoint: Checkpoint;
  outcome: JournalOutcome;
}

/** Resolve only the document acknowledged by this successful scoped operation. */
export function publishedDeliverDocument(
  record: DeliverRecord,
): (PublishedDocument & { document: DeliverDocument }) | undefined {
  const request = record.checkpoint.publicationRequest;
  const published = record.outcome.publication;
  if (record.outcome.status !== 'success' || request?.kind !== 'document' || !published) return;
  const receipt = published.documentRevision;
  if (receipt?.document === request.document && receipt.revision === request.revision) {
    if (
      !receipt.complete ||
      receipt.digest !== publicationDigest(request.markdown) ||
      !receipt.parts.length
    )
      return;
    return { document: receipt.document, revision: receipt.revision, parts: receipt.parts };
  }
  const latest = published.documents?.[request.document];
  if (latest && latest.revision === request.revision && latest.parts.length)
    return { document: request.document, ...latest };
}

export interface DeliverServiceOptions extends RemotePorts {
  run: OperationalCommandRunner;
  authorize(
    context: ToolContext,
    action: DeliverAction,
    expected?: DeliverBinding,
    mutation?: DeliverMutation,
    selection?: string,
  ): DeliverBinding | Promise<DeliverBinding>;
  records(binding: DeliverBinding): readonly DeliverRecord[];
  save(binding: DeliverBinding, record: DeliverRecord): void;
  remote(
    binding: DeliverBinding,
    signal: AbortSignal,
  ): RemoteBinding | undefined | Promise<RemoteBinding | undefined>;
  localEnvironment?(binding: DeliverBinding): NodeJS.ProcessEnv | undefined;
  publicationDocument?(
    binding: DeliverBinding,
    input: DeliverInput,
    signal: AbortSignal,
  ): Promise<DeliverDocumentContent | undefined>;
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
  cleanupAbandoned?(
    binding: DeliverBinding,
    signal: AbortSignal,
    previous?: RetirementReceipt,
  ): Promise<RetirementReceipt>;
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const checksOnly = new Set<DeliverAction>(['status', 'diff', 'history', 'verify', 'recover']);

function sameScope(left: DeliverRecord | DeliverBinding, right: DeliverBinding) {
  return (
    (left.scopeId ?? left.passId) === (right.scopeId ?? right.passId) &&
    left.repositoryIdentity === right.repositoryIdentity &&
    left.worktree === right.worktree &&
    left.branch === right.branch &&
    left.baseRevision === right.baseRevision &&
    left.targetBranch === right.targetBranch &&
    (left.worktreeIncarnation === undefined ||
      left.worktreeIncarnation === right.worktreeIncarnation)
  );
}

function sameBinding(left: DeliverBinding, right: DeliverBinding) {
  return (
    sameScope(left, right) &&
    left.sessionId === right.sessionId &&
    left.agentId === right.agentId &&
    left.taskId === right.taskId &&
    left.passId === right.passId &&
    left.planId === right.planId &&
    left.phase === right.phase &&
    left.repositoryRoot === right.repositoryRoot &&
    left.remoteRepository === right.remoteRepository &&
    left.gitDirectory === right.gitDirectory &&
    left.worktreeIncarnation === right.worktreeIncarnation &&
    left.worktreeRetired === right.worktreeRetired &&
    left.followUpId === right.followUpId &&
    left.allowUnsigned === right.allowUnsigned
  );
}

function needsRecovery(record: DeliverRecord) {
  const { status } = record.outcome;
  return status === 'pending' || status === 'unknown';
}

function outcome(result: OperationResult): JournalOutcome {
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
    ...(typeof result.url === 'string' && /^https:\/\/github\.com\//.test(result.url)
      ? { url: result.url }
      : {}),
    ...(result.publication && { publication: result.publication }),
    ...(result.observedMerge && { observedMerge: result.observedMerge }),
    ...(result.retirement && { retirement: result.retirement }),
  };
}

function publicationResource(operation: DeliverPublicationRequest) {
  if (operation.kind === 'document') return operation.document;
  return operation.kind === 'index' ? 'index' : 'lifecycle';
}

function publicationAction(operation: DeliverPublicationRequest): PublicationAction {
  switch (operation.kind) {
    case 'document':
      return 'publish-document';
    case 'index':
      return 'publish-index';
    case 'lifecycle':
      return 'set-lifecycle';
    case 'abandon':
      return 'abandon';
  }
}

function relatedRecovery(
  record: DeliverRecord,
  action: DeliverAction,
  publication?: DeliverPublicationRequest,
) {
  if (!needsRecovery(record)) return false;
  const pending = record.checkpoint.publicationRequest;
  if (publication) {
    if (pending)
      return (
        (publication.kind === 'abandon' && pending.kind === 'document') ||
        publicationResource(pending) === publicationResource(publication)
      );
    return record.action === 'pr';
  }
  if (pending) return action === 'cleanup' && pending.kind === 'document';
  // > Local Git mutations share a checkout and its index. An uncertain PR-only
  // > operation has its own recovery lane.
  return record.action === 'pr' ? action === 'pr' : action !== 'pr';
}

function blocked(code: string): DeliverResult {
  return { status: 'blocked', code };
}

function uncertain(code: string): DeliverResult {
  return { status: 'unknown', code };
}

function superseded(): DeliverResult {
  return { status: 'failure', code: 'SUPERSEDED_FOLLOW_UP_RECONCILED' };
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
    code: result.code ?? 'LOCAL_COMMIT_UNCONFIRMED',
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

  return async (
    input: DeliverInput,
    context: ToolContext,
    authorize = options.authorize,
    reconcileSupersededFollowUp = false,
  ): Promise<DeliverResult> => {
    const { action } = input;
    const binding = await authorize(context, action, undefined, undefined, input.deliveryScopeId);
    const signal = context.signal;
    signal.throwIfAborted();

    const exclusive = action === 'recover' || !checksOnly.has(action);
    if (exclusive && locked.has(binding.repositoryIdentity))
      return { status: 'pending', code: 'DELIVERY_REPOSITORY_BUSY' };
    if (exclusive) locked.add(binding.repositoryIdentity);

    let active: DeliverRecord | undefined;
    let knownCommit: { revision: string; unsigned?: true } | undefined;
    let remoteCleanupConfirmed = false;
    let abandoned = action === 'abandon';
    let id: string = randomUUID();
    let remoteScope: DeliverRemoteScope | undefined;

    function records() {
      return options
        .records(binding)
        .filter((record) => sameScope(record, binding))
        .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    }

    function publishedState() {
      let state: DeliverPublicationState | undefined;
      for (const { checkpoint, outcome } of records()) {
        if (outcome.status !== 'success') continue;
        const published = outcome.publication;
        const request = checkpoint.publicationRequest;
        if (!published) {
          if (outcome.pullRequest && outcome.url) {
            if (state && state.pullRequest !== outcome.pullRequest)
              throw new Error('Deliver records refer to different pull requests.');
            state ??= { pullRequest: outcome.pullRequest, url: outcome.url };
          }
          continue;
        }
        if (
          state &&
          (state.pullRequest !== published.pullRequest ||
            state.url.toLowerCase() !== published.url.toLowerCase())
        )
          throw new Error('Deliver records refer to different pull requests.');
        state ??= { pullRequest: published.pullRequest, url: published.url };
        if (request?.kind === 'document') {
          const document = published.documents?.[request.document];
          if (document) state.documents = { ...state.documents, [request.document]: document };
        } else if (request?.kind === 'index') {
          if (published.indexDigest !== undefined) state.indexDigest = published.indexDigest;
        } else if (published.lifecycle !== undefined) state.lifecycle = published.lifecycle;
      }
      return state;
    }

    function stateForPublication(
      request: DeliverPublicationRequest,
    ): DeliverPublicationState | undefined {
      const state = publishedState();
      if (!state || request.kind !== 'document') return state;
      const exact = fixedDocumentRevision(request);
      if (!exact) return state;
      for (const record of records().reverse()) {
        const savedRequest = record.checkpoint.publicationRequest;
        if (
          savedRequest?.kind !== 'document' ||
          savedRequest.document !== exact.document ||
          savedRequest.revision !== exact.revision
        )
          continue;
        const document = publishedDeliverDocument(record);
        if (!document) continue;
        const publication = record.outcome.publication;
        if (
          !publication ||
          publication.pullRequest !== state.pullRequest ||
          publication.url.toLowerCase() !== state.url.toLowerCase()
        )
          throw new Error('The saved document reference is outside this pull request.');
        const known = publication.documentRevision;
        const receipt: PublishedDocumentRevision = {
          ...exact,
          digest: publicationDigest(savedRequest.markdown),
          parts: document.parts,
          complete: true,
          ...(known?.document === exact.document &&
            known.revision === exact.revision &&
            known.actorId !== undefined && { actorId: known.actorId }),
        };
        return { ...state, documentRevision: receipt };
      }
      return state;
    }

    async function authorizeMutation(actionName: DeliverAction, mutation: DeliverMutation) {
      signal.throwIfAborted();
      const current = await authorize(
        context,
        actionName,
        binding,
        { ...mutation, ...(active && { operationId: active.id }) },
        input.deliveryScopeId,
      );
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
        mutation ?? {
          step: intent.step,
          ...(intent.head && { head: intent.head }),
          ...(intent.publicationRequest && { publication: intent.publicationRequest }),
        },
      );
      const next: DeliverRecord = {
        id,
        action: actionName,
        passId: binding.passId,
        taskId: binding.taskId,
        scopeId: binding.scopeId,
        agentId: binding.agentId,
        passRevision: binding.passRevision,
        repositoryIdentity: binding.repositoryIdentity,
        ...(binding.followUpId && { followUpId: binding.followUpId }),
        worktree: binding.worktree,
        worktreeIncarnation: binding.worktreeIncarnation,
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
      if (
        !remote ||
        (binding.remoteRepository !== undefined && binding.remoteRepository !== remote.repository)
      )
        return undefined;
      remoteScope = {
        ...remote,
        cwd: binding.worktreeRetired ? binding.repositoryRoot : binding.worktree,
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
        acknowledgePublication(_remote, publication) {
          if (!active || active.checkpoint.step !== 'publish') return;
          const updated: DeliverRecord = {
            ...active,
            checkpoint: { ...active.checkpoint, publication },
          };
          options.save(binding, updated);
          active = updated;
        },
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
          const mutation =
            step === 'push' &&
            (binding.phase === 'preparation' || binding.followUpId) &&
            intent.head
              ? {
                  step,
                  head: intent.head,
                  paths: await git.preparationHistoryPaths(local, intent.head),
                }
              : undefined;
          await checkpoint(
            actionName,
            { ...intent, ...precondition, step, remote: remoteIdentity(remote) },
            mutation,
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
      const current = await git.status(local, { allowUntrackedPreparationDocuments: true });
      if (current.staged || current.modified || current.untracked)
        return { result: blocked('VERIFICATION_REQUIRES_CLEAN_CHECKOUT') };
      if (await git.hasPreparationFiles(local, current.head))
        return { result: blocked('TRACKED_PREPARATION_DOCUMENTS') };
      const remote = await scope();
      const observed = remote && (await observeRemote.status(remote));
      return options.verify(
        binding,
        { head: current.head, ...(observed && { remote: observed }) },
        signal,
      );
    }

    async function recover(record: DeliverRecord): Promise<OperationResult> {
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
      if (intent.publicationRequest) {
        if (!remote) return uncertain('PUBLICATION_UNCONFIRMED');
        const result = await observeRemote.observePublication(
          remote,
          intent.publicationRequest,
          intent.publication,
        );
        if (result.code === 'REMOTE_PUBLICATION_PUBLIC_LINK_NOT_WRITTEN')
          return { ...result, status: 'failure' };
        return { ...result };
      }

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
        if (reconcileSupersededFollowUp && observed === (await git.status(local)).head)
          return superseded();
      }
      if (record.action === 'pr' && remote && intent.head) {
        const result = await observeRemote.observePr(
          remote,
          intent.head,
          intent.comment ? record.id : undefined,
          record.followUpId ? undefined : intent.titleDigest,
        );
        if (record.followUpId && result.code === 'REMOTE_PR_ABSENT_AT_CONFIRMED_HEAD')
          return { status: 'failure', code: 'PR_RETRY_ALLOWED', next: 'pr' };
        if (reconcileSupersededFollowUp && result.status === 'blocked') {
          const currentHead = (await git.status(local)).head;
          if (currentHead !== intent.head) {
            const current = await observeRemote.observePr(remote, currentHead);
            if (
              (current.status === 'success' && current.draft) ||
              current.code === 'REMOTE_PR_ABSENT_AT_CONFIRMED_HEAD'
            )
              return superseded();
          }
        }
        return result.status === 'success' || result.code === 'REMOTE_PR_TITLE_CHANGE_REQUIRES_USER'
          ? { ...result }
          : uncertain('PR_UNCONFIRMED');
      }
      if (record.action === 'integrate' && remote && intent.integration) {
        if ((await git.status(local)).head !== intent.integration.head)
          return blocked('INTEGRATION_CANDIDATE_CHANGED');
        const result = await observeRemote.integration(remote, intent.integration);
        if (result.integration) {
          await authorizeMutation('integrate', {
            step: 'record-integration',
            head: result.integration.head,
          });
          await options.recordIntegration(binding, result.integration, signal);
          return { ...result, revision: result.integration.revision };
        }
        if (result.code === 'REMOTE_INTEGRATION_NOT_MERGED')
          return { status: 'failure', code: 'INTEGRATION_RETRY_ALLOWED', next: 'integrate' };
        if (result.observedMerge) return { ...result };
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

    async function publish(
      request: DeliverPublicationRequest,
      previous = stateForPublication(request),
    ): Promise<OperationResult> {
      const actionName = publicationAction(request);
      const intent = {
        step: 'publication-pending',
        publicationRequest: request,
        publication: previous,
      };
      await authorizeMutation(actionName, { step: intent.step, publication: request });
      const remote = await scope().catch(() => undefined);
      if (!remote) {
        await checkpoint(actionName, intent);
        return { status: 'pending', code: 'PUBLICATION_DEFERRED' };
      }
      const result = await remoteClient(actionName, intent).publish(remote, request, previous);
      if (
        !active &&
        result.status === 'success' &&
        JSON.stringify(result.publication) === JSON.stringify(previous)
      )
        return { ...result };
      if (
        result.status === 'success' &&
        (!active || active.checkpoint.step === 'publication-pending')
      ) {
        // > A previously published record can be adopted without a remote write.
        await checkpoint(actionName, {
          ...intent,
          step: 'publication-observed',
          remote: remoteIdentity(remote),
        });
      } else if (!active && result.status !== 'blocked') await checkpoint(actionName, intent);
      return { ...result };
    }

    async function perform(): Promise<OperationResult> {
      if (action === 'status') {
        const current = binding.worktreeRetired ? undefined : await git.status(local);
        const remote = await scope();
        const recordsNeedingRecovery = records().filter(needsRecovery);
        const publication = publishedState();
        return {
          status: 'success',
          deliveryScopeId: binding.scopeId ?? binding.passId,
          ...(current && { local: current }),
          ...(publication && { publication }),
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
        if (
          record.followUpId &&
          (!binding.followUpId ||
            (record.followUpId !== binding.followUpId && !reconcileSupersededFollowUp))
        )
          return blocked('USER_WORKFLOW_RECOVERY_REQUIRES_USER_CONSENT');
        if (
          reconcileSupersededFollowUp &&
          (!record.followUpId ||
            record.followUpId === binding.followUpId ||
            ![
              'commit',
              'push',
              'pr',
              'publish-document',
              'publish-index',
              'set-lifecycle',
            ].includes(record.action))
        )
          return blocked('DELIVERY_RECOVERY_SCOPE_CHANGED');
        abandoned = record.action === 'abandon';
        if (record.action === 'cleanup' || abandoned) {
          const pending = existing.find(
            (item) =>
              item.id !== record.id &&
              needsRecovery(item) &&
              item.checkpoint.publicationRequest?.kind === 'document',
          );
          if (pending) return { ...blocked('DELIVERY_RECOVERY_REQUIRED'), operationId: pending.id };
        }
        if (
          !reconcileSupersededFollowUp &&
          record.checkpoint.step === 'publication-pending' &&
          record.checkpoint.publicationRequest &&
          needsRecovery(record)
        ) {
          id = record.id;
          active = record;
          return publish(record.checkpoint.publicationRequest);
        }
        let result = await recover(record);
        const observedMissing =
          result.code === 'REMOTE_PUBLICATION_PENDING' ||
          (record.checkpoint.step === 'publication-pending' && !record.checkpoint.remote);
        if (reconcileSupersededFollowUp && record.checkpoint.publicationRequest && observedMissing)
          result = { ...result, ...superseded() };
        if (
          !reconcileSupersededFollowUp &&
          result.code === 'REMOTE_PUBLICATION_PENDING' &&
          record.checkpoint.publicationRequest
        ) {
          id = record.id;
          active = record;
          return publish(
            record.checkpoint.publicationRequest,
            result.publication ?? record.checkpoint.publication,
          );
        }
        if ((result.status !== 'blocked' || result.observedMerge) && needsRecovery(record))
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

      let publication: DeliverPublicationRequest | undefined;
      if (action === 'publish-document' && input.document) {
        if (input.document === 'goal' && (input.path !== undefined || input.body !== undefined))
          return blocked('PUBLICATION_DOCUMENT_UNAVAILABLE');
        const document = await options.publicationDocument?.(binding, input, signal);
        if (!document || (input.document === 'goal' && !document.revision))
          return blocked('PUBLICATION_DOCUMENT_UNAVAILABLE');
        publication = { kind: 'document', document: input.document, ...document };
      } else if (action === 'publish-index' && input.body)
        publication = { kind: 'index', markdown: input.body };
      else if (action === 'set-lifecycle' && input.label !== undefined)
        publication = { kind: 'lifecycle', label: input.label };
      else if (action === 'abandon') publication = { kind: 'abandon' };
      const previous = records().find((record) => relatedRecovery(record, action, publication));
      if (previous) return { ...blocked('DELIVERY_RECOVERY_REQUIRED'), operationId: previous.id };
      if (publication) return publish(publication);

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
        if (!result.integration)
          return { ...result, ...(result.status === 'partial' && { recoveryRequired: true }) };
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
        await authorizeMutation(action, {
          step: 'pr-content',
          head: current.head,
          prContent: [input.title, body].filter(Boolean).join('\n'),
        });
        const result = await remoteClient(action, {
          step: 'pr',
          head: current.head,
          comment: Boolean(body),
        }).pr(remote, current.head, {
          operationId: id,
          ...(binding.followUpId && { preserveDraft: true }),
          ...(input.title !== undefined && { title: input.title }),
          ...(body !== undefined && { comment: body }),
        });
        if (!active && result.status === 'success' && result.pullRequest) {
          await checkpoint(action, {
            step: 'pr-observed',
            head: current.head,
            remote: remoteIdentity(remote),
          });
        }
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
      let result: OperationResult;
      try {
        result = await perform();
      } catch (error) {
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
          };
        else if (knownCommit)
          result = {
            ...knownCommit,
            status: 'partial',
            code: 'DELIVERY_PUSH_UNCONFIRMED',
            recoveryRequired: active?.checkpoint.step === 'push',
          };
        else
          result = active
            ? uncertain('DELIVERY_OPERATION_INTERRUPTED')
            : blocked('DELIVERY_UNAVAILABLE');
      }
      const retireAbandoned =
        binding.phase === 'abandoned' && abandoned && result.status === 'success';
      if (active) {
        const preservePublication =
          result.status === 'blocked' && active.checkpoint.publicationRequest?.kind === 'document';
        const saved = outcome(
          result.recoveryRequired === true || preservePublication
            ? { ...result, status: 'unknown' }
            : result,
        );
        options.save(binding, { ...active, outcome: saved });
        result = { ...result, operationId: active.id };
      }
      if (retireAbandoned && options.cleanupAbandoned) {
        const prior = records().findLast(({ outcome }) => outcome.retirement !== undefined);
        const retirement = await options
          .cleanupAbandoned(binding, signal, prior?.outcome.retirement)
          .catch(() => ({
            removed: false,
            blocker: 'Managed checkout retirement failed before it could be confirmed.',
          }));
        const record =
          active ??
          (result.operationId
            ? records().find(({ id }) => id === result.operationId)
            : records().findLast(
                ({ action, outcome }) => action === 'abandon' && outcome.status === 'success',
              ));
        if (record)
          options.save(binding, { ...record, outcome: { ...outcome(result), retirement } });
        return { ...result, retirement, worktreeRetired: retirement.removed };
      }
      return result;
    } finally {
      if (exclusive) locked.delete(binding.repositoryIdentity);
    }
  };
}
