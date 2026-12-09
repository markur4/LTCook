import { lstatSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { isWithin } from '../path-containment.js';
import { findRepositoryExecutable, runRepositoryCommand } from '../repository/process.js';
import { listGitWorktrees } from '../repository/providers/git.js';
import {
  openRepositoryWorkspace,
  repositoryWorkspaceIdentity,
  type RepositoryWorkspace,
} from '../repository/workspace.js';
import type { PassCheckoutIntent } from '../workflow-api/index.js';

export type PassWorktreeRecord = {
  id: string;
  passId?: string;
  repositoryRoot?: string;
  remoteRepository?: string;
  deliveryScopeId?: string;
  abandoned?: boolean;
  intent: PassCheckoutIntent;
  repository: string;
  identity?: string;
  incarnation?: string;
  reviewedHead?: string;
  integratedRevision?: string;
  state: 'preparing' | 'ready' | 'released';
};

export function hasGitCheckout(root: string): boolean {
  for (let directory = root; ; directory = path.dirname(directory)) {
    try {
      lstatSync(path.join(directory, '.git'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
    if (directory === path.dirname(directory)) return false;
  }
}

function worktreeFilesystemIdentity(checkout: string) {
  try {
    const info = lstatSync(checkout, { bigint: true });
    if (!info.isDirectory() || realpathSync(checkout) !== checkout) return;
    const current = lstatSync(checkout, { bigint: true });
    if (
      !current.isDirectory() ||
      current.birthtimeNs !== info.birthtimeNs ||
      repositoryWorkspaceIdentity(current) !== repositoryWorkspaceIdentity(info)
    )
      return;
    const identity = repositoryWorkspaceIdentity(info);
    return { identity, incarnation: `${identity}:${info.birthtimeNs}` };
  } catch {
    return;
  }
}

export function worktreeIdentity(checkout: string): string | undefined {
  return worktreeFilesystemIdentity(checkout)?.identity;
}

export function worktreeIncarnation(checkout: string): string | undefined {
  return worktreeFilesystemIdentity(checkout)?.incarnation;
}

function git(
  workspace: RepositoryWorkspace,
  args: string[],
  signal?: AbortSignal,
  prepare = false,
) {
  const pathValue = process.env.PATH ?? '';
  const executable = findRepositoryExecutable('git', pathValue, workspace);
  if (!executable) throw new Error('Git is unavailable for Pass checkout preparation');
  return runRepositoryCommand(executable, ['--no-pager', ...args], workspace, pathValue, {
    signal,
    timeoutMs: 30_000,
    maxBytes: 1024 * 1024,
    env: {
      ...(prepare
        ? {
            ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
            ...(process.env.XDG_CONFIG_HOME
              ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
              : {}),
            ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
            GIT_OPTIONAL_LOCKS: '1',
          }
        : { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull }),
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1',
      GIT_GRAFT_FILE: devNull,
      GIT_ALLOW_PROTOCOL: '',
    },
  });
}

async function repositoryIdentity(workspace: RepositoryWorkspace, signal?: AbortSignal) {
  const top = await git(workspace, ['rev-parse', '--show-toplevel'], signal);
  const common = await git(
    workspace,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    signal,
  );
  if (top.code || common.code || path.relative(workspace.root, top.stdout.trimEnd()) !== '')
    throw new Error('The approved Session must identify a Git worktree root');
  return realpath(common.stdout.trimEnd());
}

export async function inspectPassWorktree(
  workspaceRoot: string,
  record: PassWorktreeRecord,
  signal?: AbortSignal,
) {
  const source = await openRepositoryWorkspace(workspaceRoot);
  if ((await repositoryIdentity(source, signal)) !== record.repository)
    throw new Error('The original Git repository changed');
  const entries = await listGitWorktrees(source, process.env.PATH ?? '', signal);
  const entry = entries.find(
    ({ path: checkout }) => path.relative(checkout, record.intent.path) === '',
  );
  const filesystem =
    entry && !entry.bare && !entry.prunable && entry.branch === record.intent.branch
      ? worktreeFilesystemIdentity(record.intent.path)
      : undefined;
  return {
    source,
    entries,
    entry,
    identity: filesystem?.identity,
    incarnation: filesystem?.incarnation,
  };
}

/**
 * Check that the nearest existing ancestor of a checkout parent is canonical.
 * Missing directories, such as `feat` in `<worktrees>/<repo>/feat/x`, are absent
 * entries that Git creates for the worktree.
 */
async function hasCanonicalParent(checkout: string): Promise<boolean> {
  for (let directory = path.dirname(checkout); ; directory = path.dirname(directory)) {
    let info;
    try {
      info = lstatSync(directory);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOTDIR') return false;
      if (code !== 'ENOENT') throw error;
      if (directory === path.dirname(directory)) return false;
      continue;
    }
    return info.isDirectory() && (await realpath(directory)) === directory;
  }
}

export async function beginPassWorktree(
  workspaceRoot: string,
  id: string,
  intent: PassCheckoutIntent,
): Promise<PassWorktreeRecord> {
  const source = await openRepositoryWorkspace(workspaceRoot);
  if (
    !path.isAbsolute(intent.path) ||
    path.normalize(intent.path) !== intent.path ||
    intent.path.includes('\n') ||
    intent.path === source.root ||
    !(await hasCanonicalParent(intent.path)) ||
    intent.branch === intent.targetBranch
  )
    throw new Error('An approved Pass needs a distinct canonical checkout and branch');
  for (const name of [intent.branch, intent.targetBranch]) {
    if ((await git(source, ['check-ref-format', `refs/heads/${name}`])).code)
      throw new Error('The approved checkout contains an invalid branch name');
  }
  if (intent.kind === 'create') {
    try {
      lstatSync(intent.path);
      throw new Error('The approved creation path already exists; explicitly adopt a checkout');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const branch = await git(source, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${intent.branch}`,
    ]);
    if (branch.code !== 1) throw new Error('The approved creation branch is not confirmed absent');
  }
  return {
    id,
    intent,
    repository: await repositoryIdentity(source),
    repositoryRoot: source.root,
    state: 'preparing',
  };
}

export async function preparePassWorktree(workspaceRoot: string, record: PassWorktreeRecord) {
  const { intent } = record;
  let observed = await inspectPassWorktree(workspaceRoot, record);
  // The checkpoint is written only after confirming that both the path and branch are absent.
  // An exact registered checkout can therefore reconcile a completed-but-unrecorded creation.
  if (intent.kind === 'create' && observed.entry) {
    if (record.repositoryRoot !== observed.source.root)
      throw new Error('The checkout creation has no confirmed absence checkpoint');
    // Git can register a worktree before its post-checkout hook fails.
    const hook = await git(
      await openRepositoryWorkspace(intent.path),
      ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/post-checkout'],
      undefined,
      true,
    );
    const hookPath = hook.stdout.trimEnd();
    const unconfirmed =
      'The checkout exists without confirmed preparation; inspect the Git hook and worktree before retrying';
    if (hook.code || !path.isAbsolute(hookPath)) throw new Error(unconfirmed);
    try {
      lstatSync(hookPath);
      throw new Error(unconfirmed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (intent.kind === 'create' && !observed.entry) {
    if (observed.entries.some(({ path: root }) => isWithin(root, intent.path, true)))
      throw new Error('The approved checkout cannot be inside another Git worktree');
    const revision = await git(observed.source, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${intent.startRevision}^{commit}`,
    ]);
    if (revision.code || revision.stdout.trimEnd() !== intent.startRevision)
      throw new Error('The approved starting revision is unavailable');
    await observed.source.assertUnchanged();
    const result = await git(
      observed.source,
      ['worktree', 'add', '-b', intent.branch, '--', intent.path, intent.startRevision],
      undefined,
      true,
    );
    if (result.code)
      throw new Error(
        'Git did not confirm worktree creation. Inspect the checkout and branch, safely remove any partial result, and retry',
      );
    observed = await inspectPassWorktree(workspaceRoot, record);
  }
  if (!observed.identity || !observed.incarnation || !observed.entry?.head)
    throw new Error('The approved worktree is absent or has a different identity or branch');
  if (record.incarnation && record.incarnation !== observed.incarnation)
    throw new Error('The approved worktree changed identity');
  const base = await git(observed.source, [
    'merge-base',
    '--is-ancestor',
    intent.startRevision,
    observed.entry.head,
  ]);
  if (base.code || (intent.kind === 'create' && observed.entry.head !== intent.startRevision))
    throw new Error('The worktree does not match the approved starting revision');
  return {
    ...record,
    identity: observed.identity,
    incarnation: observed.incarnation,
    state: 'ready' as const,
  };
}

export async function confirmPassWorktreeReleased(
  workspaceRoot: string,
  record: PassWorktreeRecord,
  integratedRevision: string | undefined,
  signal?: AbortSignal,
  confirmedRemote?: string,
) {
  const { source, entries, entry } = await inspectPassWorktree(workspaceRoot, record, signal);
  if (entry) throw new Error('The Pass checkout is still registered with Git or present on disk');
  try {
    lstatSync(record.intent.path);
    throw new Error('The Pass checkout is still present on disk');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!record.reviewedHead)
    throw new Error('No verified completed-Pass revision is available for release');
  const target = `refs/heads/${record.intent.targetBranch}`;
  const resolved = await git(
    source,
    ['rev-parse', '--verify', '--end-of-options', `${integratedRevision ?? target}^{commit}`],
    signal,
  );
  if (resolved.code) throw new Error('The approved target integration revision is unavailable');
  const verified = resolved.stdout.trimEnd();
  if (integratedRevision !== undefined && integratedRevision !== verified)
    throw new Error('The integration revision must be the full verified commit ID');
  const committed = await git(source, ['merge-base', '--is-ancestor', verified, target], signal);
  const tracked =
    committed.code && confirmedRemote === 'origin' && record.remoteRepository
      ? await git(
          source,
          [
            'merge-base',
            '--is-ancestor',
            verified,
            `refs/remotes/origin/${record.intent.targetBranch}`,
          ],
          signal,
        )
      : undefined;
  const reviewed = await git(
    source,
    ['merge-base', '--is-ancestor', record.reviewedHead, verified],
    signal,
  );
  if (
    (committed.code && tracked?.code !== 0) ||
    reviewed.code ||
    record.reviewedHead === record.intent.startRevision
  )
    throw new Error('The verified Pass revision has not been integrated into the approved target');
  return { entries, integratedRevision: verified };
}
