import { existsSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import type { ManagedDelivery } from '../core/managed-delivery.js';
import { createDeliverTransport } from './deliver-transport.js';
import { worktreeIncarnation } from './pass-worktree-preparation.js';
import { archiveAndRetireWorktree } from './worktree-retirement.js';
import {
  createDeliverService,
  type DeliverBinding,
  type DeliverIntegrationProof,
} from '../operations/deliver-service.js';
import { createDeliverRemote } from '../operations/deliver-remote.js';
import type { DeliverResult } from '../tools/deliver.js';
import { runOperationalCommand, type OperationalCommandInput } from '../operations/process.js';
import { externalPathEntries, findRepositoryExecutable } from '../repository/process.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import { createDeliverTool } from '../tools/deliver.js';

const gitOid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const github =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)\/?$/i;

function githubRepository(url: string): string | undefined {
  const repository = github
    .exec(url.trim())?.[1]
    ?.replace(/\.git$/i, '')
    .toLowerCase();
  return repository?.split('/').some((part) => part === '.' || part === '..')
    ? undefined
    : repository;
}

function deliveryEnvironment(): NodeJS.ProcessEnv {
  const { PATH, HOME, USERPROFILE, SystemRoot, SSH_AUTH_SOCK } = process.env;
  return {
    PATH,
    HOME,
    USERPROFILE,
    SystemRoot,
    SSH_AUTH_SOCK,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_GRAFT_FILE: devNull,
    GIT_OPTIONAL_LOCKS: '0',
    GH_PROMPT_DISABLED: '1',
    GH_HOST: 'github.com',
    LC_ALL: 'C',
  };
}

export async function runDeliverCommand(
  input: OperationalCommandInput,
  protectedRoots = [input.cwd],
) {
  const workspace = await openRepositoryWorkspace(input.cwd);
  const protectedWorkspaces = await Promise.all(
    protectedRoots
      .filter((root) => root !== input.cwd)
      .map((root) => openRepositoryWorkspace(root)),
  );
  const env = deliveryEnvironment();
  const executablePath = externalPathEntries(
    env.PATH ?? '',
    workspace,
    ...protectedWorkspaces,
  ).join(path.delimiter);
  const executable =
    (input.command === 'git' || input.command === 'gh') &&
    findRepositoryExecutable(input.command, executablePath, workspace, ...protectedWorkspaces);
  if (!executable || workspace.root !== input.cwd)
    throw new Error('The authorized delivery executable or checkout is unavailable.');
  return runOperationalCommand({
    ...input,
    command: executable,
    env: { ...env, ...input.env, PATH: executablePath },
  });
}

export function worktreeRetirementRunner(repositoryRoot: string, checkout: string) {
  // > Once preservation moves the checkout, its old path is unavailable to the runner.
  return (input: OperationalCommandInput) =>
    runDeliverCommand(input, existsSync(checkout) ? [repositoryRoot, checkout] : [repositoryRoot]);
}

async function git(cwd: string, args: string[], signal: AbortSignal) {
  return runDeliverCommand({
    command: 'git',
    args: ['-c', 'core.fsmonitor=false', ...args],
    cwd,
    signal,
    timeout: 10_000,
    maxOutputBytes: 64 * 1024,
  });
}

export async function resolveDeliverRepository(
  repositoryRoot: string,
  worktree: string | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  const roots = [...new Set([repositoryRoot, worktree ?? repositoryRoot])];
  const results = await Promise.all(
    roots.flatMap((cwd) => [
      git(cwd, ['remote', 'get-url', '--all', 'origin'], signal),
      git(cwd, ['remote', 'get-url', '--push', '--all', 'origin'], signal),
    ]),
  );
  const urls = results.map(({ code, stdout }) => (code === 0 ? stdout.trim() : ''));
  const repository = githubRepository(urls[0] ?? '');
  if (repository && urls.every((url) => githubRepository(url) === repository)) return repository;
}

export async function configuredRemote(binding: DeliverBinding, signal: AbortSignal) {
  // > Compare the effective remote with the repository pinned by Core.
  if (!binding.gitDirectory || !binding.remoteRepository) return undefined;
  const repository = await resolveDeliverRepository(
    binding.repositoryRoot,
    binding.worktreeRetired ? undefined : binding.worktree,
    signal,
  );
  if (repository !== binding.remoteRepository) return undefined;
  return {
    remote: 'origin',
    repository,
    gitDirectory: binding.gitDirectory,
    repositoryRoot: binding.repositoryRoot,
    env: deliveryEnvironment(),
  };
}

export async function requireCleanIntegratedCheckout(
  binding: DeliverBinding,
  head: string,
  integrated: string,
  signal: AbortSignal,
) {
  const [clean, revision, branch, contains] = await Promise.all([
    git(
      binding.worktree,
      ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'],
      signal,
    ),
    git(binding.worktree, ['rev-parse', '--verify', 'HEAD'], signal),
    git(binding.worktree, ['symbolic-ref', '--quiet', 'HEAD'], signal),
    containsIntegration(binding, integrated, signal),
  ]);
  if (
    clean.code ||
    clean.stdout ||
    branch.code ||
    branch.stdout.trim() !== `refs/heads/${binding.branch}` ||
    revision.code ||
    revision.stdout.trim() !== head ||
    !contains
  )
    throw new Error(
      'Cleanup requires a clean checkout and the confirmed integration on the target or its verified tracking ref.',
    );
}

async function containsIntegration(
  binding: DeliverBinding,
  revision: string,
  signal: AbortSignal,
): Promise<boolean> {
  const target = await git(
    binding.repositoryRoot,
    ['merge-base', '--is-ancestor', revision, `refs/heads/${binding.targetBranch}`],
    signal,
  );
  if (target.code === 0) return true;
  if (!binding.remoteRepository) return false;
  const tracked = await git(
    binding.repositoryRoot,
    ['merge-base', '--is-ancestor', revision, `refs/remotes/origin/${binding.targetBranch}`],
    signal,
  );
  return tracked.code === 0;
}

type ManagedDeliverPorts = Pick<
  ManagedDelivery,
  | 'requireDeliverCleanup'
  | 'retireDeliverDocuments'
  | 'confirmDeliverCheckoutRemoval'
  | 'finishDeliverCleanup'
  | 'deliverBinding'
  | 'deliverIntegration'
  | 'deliverJournal'
  | 'saveDeliverRecord'
  | 'deliverPublicationDocument'
  | 'prepareDeliverCheckout'
  | 'observeDeliverCheckout'
  | 'deliverVerification'
  | 'recordDeliverIntegration'
  | 'finishAbandonedCheckout'
  | 'requireAbandonedCheckoutIdle'
  | 'deliveryScopes'
>;

export function managedDeliverTool(
  delivery: () => ManagedDeliverPorts | undefined,
  stateDirectory: string,
) {
  const protectedRoots = (checkout: string, root: string | undefined) => [
    ...new Set([checkout, root ?? checkout]),
  ];
  const transport = createDeliverTransport(stateDirectory, (input, scope) =>
    runDeliverCommand(input, protectedRoots(scope.cwd, scope.repositoryRoot)),
  );
  function controller() {
    const owner = delivery();
    if (!owner) throw new Error('Deliver is not available until Core is ready.');
    return owner;
  }

  async function verifyLocalCleanup(
    binding: DeliverBinding,
    proof: DeliverIntegrationProof,
    signal: AbortSignal,
    recovering = false,
  ): Promise<void> {
    if (!(await containsIntegration(binding, proof.revision, signal))) {
      const remote = await configuredRemote(binding, signal);
      if (remote) {
        // > Fetch the verified target into its tracking ref without updating a local branch.
        const client = createDeliverRemote({
          run: runDeliverCommand,
          transport,
          async beforeMutation(_scope, action) {
            if (action !== 'fetch' || !(await configuredRemote(binding, signal)))
              throw new Error('The bound cleanup remote changed.');
            await controller().requireDeliverCleanup(binding, proof.head, recovering);
          },
        });
        await client.fetch({
          ...remote,
          cwd: binding.repositoryRoot,
          branch: binding.branch,
          targetBranch: binding.targetBranch,
          signal,
        });
      }
    }
    await requireCleanIntegratedCheckout(binding, proof.head, proof.revision, signal);
  }

  async function completeLocalCleanup(
    binding: DeliverBinding,
    proof: DeliverIntegrationProof,
    signal: AbortSignal,
    recovering = false,
  ): Promise<DeliverResult> {
    const owner = controller();
    await owner.requireDeliverCleanup(binding, proof.head, recovering);
    const incarnation = worktreeIncarnation(binding.worktree);
    if (!recovering || (incarnation && incarnation === binding.worktreeIncarnation)) {
      if (!incarnation || incarnation !== binding.worktreeIncarnation)
        return { status: 'blocked', code: 'WORKTREE_IDENTITY_CHANGED' };
      owner.retireDeliverDocuments(binding);
      await verifyLocalCleanup(binding, proof, signal, recovering);
      const remove = await git(
        binding.repositoryRoot,
        ['worktree', 'remove', '--', binding.worktree],
        signal,
      );
      if (remove.code !== 0) return { status: 'unknown', code: 'WORKTREE_REMOVAL_UNCONFIRMED' };
    }

    await owner.confirmDeliverCheckoutRemoval(binding, proof, signal);
    const ref = `refs/heads/${binding.branch}`;
    const branch = await git(binding.repositoryRoot, ['show-ref', '--exists', ref], signal);
    if (branch.code === 0) {
      const removal = await git(
        binding.repositoryRoot,
        ['update-ref', '--no-deref', '-d', ref, proof.head],
        signal,
      );
      if (removal.code !== 0)
        return { status: 'partial', code: 'LOCAL_BRANCH_REMOVAL_UNCONFIRMED' };
    } else if (branch.code !== 2) {
      return { status: 'partial', code: 'LOCAL_BRANCH_REMOVAL_UNCONFIRMED' };
    }

    await owner.finishDeliverCleanup(binding, proof, signal);
    return { status: 'success', revision: proof.revision };
  }

  const deliver = createDeliverService({
    run: runDeliverCommand,
    transport: (scope, input) =>
      input.command === 'gh'
        ? runDeliverCommand(input, protectedRoots(scope.cwd, scope.repositoryRoot))
        : transport(scope, input),
    localEnvironment: deliveryEnvironment,
    async authorize(context, action, _expected, mutation, selection) {
      if (!context.sessionId) throw new Error('Deliver requires a managed LTCook Session.');
      const owner = controller();
      const binding = owner.deliverBinding(
        context.sessionId,
        context.agentId,
        action,
        mutation,
        selection,
      );
      if (action === 'cleanup' && mutation?.step === 'verify-cleanup') {
        await owner.requireDeliverCleanup(binding, mutation.head);
        const proof = owner.deliverIntegration(binding);
        if (!proof) throw new Error('The verified integration is unavailable.');
        owner.retireDeliverDocuments(binding);
        await verifyLocalCleanup(binding, proof, context.signal);
      }
      return binding;
    },
    records: (binding) => controller().deliverJournal(binding),
    save: (binding, record) => controller().saveDeliverRecord(binding, record),
    remote: configuredRemote,
    async publicationDocument(binding, input, signal) {
      return controller().deliverPublicationDocument(binding, input, signal);
    },
    async prepare(binding) {
      await controller().prepareDeliverCheckout(binding);
      return { status: 'success' };
    },
    async observePrepare(binding, signal) {
      return (await controller().observeDeliverCheckout(binding, signal))
        ? { status: 'success' }
        : { status: 'unknown', code: 'WORKTREE_PREPARATION_UNCONFIRMED' };
    },
    async verify(binding, { head, remote }, signal) {
      const merged = remote?.pullRequestState === 'MERGED';
      const observedMerge = merged ? remote.observedMerge : undefined;
      const target = merged ? observedMerge?.target : remote?.remoteTarget;
      const remoteHead = merged ? observedMerge?.head : remote?.remoteHead;
      if (!target || !remote?.pullRequest || remoteHead !== head || remote.prHead !== head)
        return { result: { status: 'blocked', code: 'UNVERIFIED_REMOTE_HEAD_OR_TARGET' } };
      const tree = await git(binding.worktree, ['rev-parse', '--verify', `${head}^{tree}`], signal);
      const treeId = tree.stdout.trim();
      if (tree.code !== 0 || !gitOid.test(treeId))
        return { result: { status: 'unknown', code: 'LOCAL_TREE_UNVERIFIED' } };
      if (observedMerge && observedMerge.tree !== treeId)
        return { result: { status: 'blocked', code: 'REMOTE_INTEGRATION_REVISION_MISMATCH' } };
      const checks = controller().deliverVerification(binding, head);
      const result = {
        status: checks.passed ? ('success' as const) : ('pending' as const),
        head,
        target,
        tree: treeId,
        pullRequest: remote.pullRequest,
        checks: checks.checks,
        ...(checks.incompleteTasks && { incompleteTasks: checks.incompleteTasks }),
      };
      return {
        result,
        ...(checks.passed && {
          intent: { head, target, tree: treeId, pullRequest: remote.pullRequest, mode: 'direct' },
        }),
      };
    },
    async recordIntegration(binding, proof) {
      controller().recordDeliverIntegration(binding, proof);
    },
    cleanup: completeLocalCleanup,
    async cleanupAbandoned(binding, signal, previous) {
      const owner = controller();
      if (binding.worktreeRetired) {
        try {
          await owner.finishAbandonedCheckout(binding);
          const { blocker: _blocker, ...receipt } = previous ?? { removed: true };
          return { ...receipt, removed: true, associationReleased: true };
        } catch {
          return {
            ...previous,
            removed: previous?.removed ?? false,
            blocker: 'Managed checkout release could not be confirmed.',
          };
        }
      }
      if (!binding.worktreeIncarnation || !(await owner.requireAbandonedCheckoutIdle(binding)))
        return { removed: false, blocker: 'The managed checkout is not eligible for release.' };
      // > Core files its workflow documents separately. Leave their original bytes for the archive.
      owner.retireDeliverDocuments(binding, true);
      const retirement = await archiveAndRetireWorktree({
        repositoryRoot: binding.repositoryRoot,
        checkout: binding.worktree,
        expected: {
          incarnation: binding.worktreeIncarnation,
          branch: binding.branch,
          gitDirectory: binding.gitDirectory,
        },
        signal,
        beforeMove: () => owner.requireAbandonedCheckoutIdle(binding),
        run: worktreeRetirementRunner(binding.repositoryRoot, binding.worktree),
      });
      if (!retirement.removed) return retirement;
      try {
        await owner.finishAbandonedCheckout(binding);
        return { ...retirement, associationReleased: true };
      } catch {
        return {
          ...retirement,
          associationReleased: false,
          blocker: 'Managed checkout release could not be confirmed.',
        };
      }
    },
    recoverCleanup: (binding, proof, signal) => completeLocalCleanup(binding, proof, signal, true),
  });
  const tool = createDeliverTool(async (input, context) => {
    const { sessionId, agentId } = context;
    if (sessionId && input.action === 'status' && !input.deliveryScopeId) {
      const owner = controller();
      try {
        owner.deliverBinding(sessionId, agentId, 'status');
      } catch {
        const deliveryScopes = owner.deliveryScopes(sessionId, agentId);
        if (deliveryScopes.length) return { status: 'success', deliveryScopes };
      }
    }
    return deliver(input, context);
  });
  return { ...tool, invokeFollowUp: deliver };
}
