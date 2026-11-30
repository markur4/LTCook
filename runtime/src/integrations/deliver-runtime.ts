import { devNull } from 'node:os';
import path from 'node:path';
import type { RuntimeController } from '../core/runtime.js';
import { createDeliverTransport } from './deliver-transport.js';
import { worktreeIncarnation } from './pass-worktree-preparation.js';
import {
  createDeliverService,
  type DeliverBinding,
  type DeliverIntegrationProof,
} from '../operations/deliver-service.js';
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

async function configuredRemote(binding: DeliverBinding, signal: AbortSignal) {
  // > Compare Git's effective remote with the approved canonical repository.
  // > Transport later uses that identity and its own configuration.
  if (!binding.gitDirectory) return undefined;
  const roots = [...new Set([binding.repositoryRoot, binding.worktree])];
  const results = await Promise.all(
    roots.flatMap((cwd) => [
      git(cwd, ['remote', 'get-url', '--all', 'origin'], signal),
      git(cwd, ['remote', 'get-url', '--push', '--all', 'origin'], signal),
    ]),
  );
  const urls = results.map(({ code, stdout }) => (code === 0 ? stdout.trim() : ''));
  const repository = githubRepository(urls[0] ?? '');
  if (!repository || urls.some((url) => githubRepository(url) !== repository)) return undefined;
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
    git(
      binding.repositoryRoot,
      ['merge-base', '--is-ancestor', integrated, `refs/heads/${binding.targetBranch}`],
      signal,
    ),
  ]);
  if (
    clean.code ||
    clean.stdout ||
    branch.code ||
    branch.stdout.trim() !== `refs/heads/${binding.branch}` ||
    revision.code ||
    revision.stdout.trim() !== head ||
    contains.code
  )
    throw new Error(
      'Cleanup requires a clean checkout and the confirmed integration on the local target.',
    );
}

export function managedDeliverTool(
  runtime: () => RuntimeController | undefined,
  stateDirectory: string,
) {
  const protectedRoots = (checkout: string, root: string | undefined) => [
    ...new Set([checkout, root ?? checkout]),
  ];
  const transport = createDeliverTransport(stateDirectory, (input, scope) =>
    runDeliverCommand(input, protectedRoots(scope.cwd, scope.repositoryRoot)),
  );
  function controller() {
    const owner = runtime();
    if (!owner) throw new Error('Deliver is not available until Core is ready.');
    return owner;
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
      await requireCleanIntegratedCheckout(binding, proof.head, proof.revision, signal);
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

  return createDeliverTool(
    createDeliverService({
      run: runDeliverCommand,
      transport: (scope, input) =>
        input.command === 'gh'
          ? runDeliverCommand(input, protectedRoots(scope.cwd, scope.repositoryRoot))
          : transport(scope, input),
      localEnvironment: deliveryEnvironment,
      async authorize(context, action, _expected, mutation) {
        if (!context.sessionId) throw new Error('Deliver requires a managed LTCook Session.');
        const owner = controller();
        const binding = owner.deliverBinding(context.sessionId, context.agentId, action, mutation);
        if (action === 'cleanup' && mutation?.step === 'verify-cleanup') {
          await owner.requireDeliverCleanup(binding, mutation.head);
          const proof = owner.deliverIntegration(binding)!;
          await requireCleanIntegratedCheckout(binding, proof.head, proof.revision, context.signal);
        }
        return binding;
      },
      records: (binding) => controller().deliverJournal(binding),
      save: (binding, record) => controller().saveDeliverRecord(binding, record),
      async remote(binding, signal) {
        const remote = await configuredRemote(binding, signal);
        return remote && controller().deliverRemoteApproved(binding, remote.repository)
          ? remote
          : undefined;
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
        const target = remote?.remoteTarget;
        if (!target || !remote?.pullRequest || remote.remoteHead !== head || remote.prHead !== head)
          return { result: { status: 'blocked', code: 'UNVERIFIED_REMOTE_HEAD_OR_TARGET' } };
        const tree = await git(
          binding.worktree,
          ['rev-parse', '--verify', `${head}^{tree}`],
          signal,
        );
        const treeId = tree.stdout.trim();
        if (tree.code !== 0 || !gitOid.test(treeId))
          return { result: { status: 'unknown', code: 'LOCAL_TREE_UNVERIFIED' } };
        const checks = controller().deliverVerification(binding, head, treeId, target);
        const result = {
          status: checks.passed ? ('success' as const) : ('pending' as const),
          head,
          target,
          tree: treeId,
          pullRequest: remote.pullRequest,
          checks: checks.checks,
          ...(checks.approval && { approval: checks.approval }),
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
      recoverCleanup: (binding, proof, signal) =>
        completeLocalCleanup(binding, proof, signal, true),
    }),
  );
}
