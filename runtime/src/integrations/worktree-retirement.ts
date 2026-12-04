import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { isWithin } from '../path-containment.js';
import type { OperationalCommandRunner } from '../operations/process.js';
import { parseGitWorktrees, type GitWorktree } from '../repository/providers/git.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import { worktreeIncarnation } from './pass-worktree-preparation.js';

export type WorktreeRetirement = {
  removed: boolean;
  archive?: string;
  revision?: string;
  branch?: string;
  blocker?: string;
};

const snapshotBytes = 512 * 1024 * 1024;
const snapshotEntries = 50_000;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function exists(file: string) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function writeReceipt(file: string, value: string) {
  const descriptor = await open(file, 'wx', 0o600);
  try {
    await descriptor.writeFile(value);
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

async function lockIndex(index: string, token: string) {
  const file = `${index}.lock`;
  const descriptor = await open(file, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error('The checkout Git index is locked.');
    throw error;
  });
  const held = await descriptor.stat({ bigint: true });
  const release = async () => {
    if (!(await exists(file))) return;
    const current = await lstat(file, { bigint: true });
    if (current.dev !== held.dev || current.ino !== held.ino)
      throw new Error('The Git index lock changed identity.');
    await unlink(file);
  };
  try {
    await descriptor.writeFile(token);
    await descriptor.sync();
  } catch (error) {
    await release();
    throw error;
  } finally {
    await descriptor.close();
  }
  return release;
}

async function fingerprint(root: string, signal: AbortSignal) {
  const rootDevice = (await lstat(root, { bigint: true })).dev;
  const fingerprint = createHash('sha256');
  const buffer = Buffer.alloc(64 * 1024);
  let entries = 0;
  let bytes = 0;
  async function visit(relative: string): Promise<void> {
    signal.throwIfAborted();
    if (++entries > snapshotEntries) throw new Error('Checkout exceeds the archive entry limit.');
    const file = path.join(root, relative);
    const stat = await lstat(file, { bigint: true });
    if (stat.dev !== rootDevice) throw new Error('Checkout contains a filesystem mount.');
    if (path.basename(relative) === '.git' && (relative !== '.git' || !stat.isFile()))
      throw new Error('Checkout contains nested Git metadata or an unsupported Git link.');

    fingerprint.update(
      JSON.stringify([
        relative,
        String(stat.ino),
        String(stat.mode),
        String(stat.mtimeNs),
        String(stat.size),
      ]),
    );
    if (stat.isDirectory()) {
      if ((await realpath(file)) !== file) throw new Error('Checkout directory identity changed.');
      const names = await readdir(file);
      if (names.length + entries > snapshotEntries)
        throw new Error('Checkout exceeds the archive entry limit.');
      for (const name of names.sort()) {
        if (name.includes('\uFFFD')) throw new Error('Checkout contains an unsupported file name.');
        await visit(path.join(relative, name));
      }
    } else if (stat.isSymbolicLink()) {
      fingerprint.update(await readlink(file, { encoding: 'buffer' }));
    } else if (stat.isFile()) {
      bytes += Number(stat.size);
      if (stat.nlink !== 1n || bytes > snapshotBytes)
        throw new Error('Checkout contains hard links or exceeds the archive size limit.');
      const descriptor = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const observed = await descriptor.stat({ bigint: true });
        if (observed.ino !== stat.ino || observed.dev !== stat.dev || !observed.isFile())
          throw new Error('Checkout file identity changed.');
        let remaining = Number(stat.size);
        while (remaining > 0) {
          signal.throwIfAborted();
          const { bytesRead } = await descriptor.read(
            buffer,
            0,
            Math.min(remaining, buffer.length),
          );
          if (!bytesRead) throw new Error('Checkout file changed during preservation.');
          fingerprint.update(buffer.subarray(0, bytesRead));
          remaining -= bytesRead;
        }
      } finally {
        await descriptor.close();
      }
    } else {
      throw new Error('Checkout contains a special file.');
    }
    const after = await lstat(file, { bigint: true });
    if (after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs || after.mtimeNs !== stat.mtimeNs)
      throw new Error('Checkout changed during preservation.');
    fingerprint.update('\0');
  }
  await visit('');
  return fingerprint.digest('hex');
}

/** Preserve a linked checkout as a private sibling, then remove its Git registration. */
export async function archiveAndRetireWorktree(input: {
  repositoryRoot: string;
  checkout: string;
  expected?: { incarnation: string; branch: string; gitDirectory?: string };
  beforeMove?: () => Promise<boolean>;
  signal: AbortSignal;
  run: OperationalCommandRunner;
}): Promise<WorktreeRetirement> {
  const { signal, run } = input;
  const result: WorktreeRetirement = { removed: false };
  let archive: string | undefined;
  let moved = false;
  let gitLinkMoved = false;
  let removeStarted = false;
  let observeRegistration: ((abort: AbortSignal) => Promise<GitWorktree[]>) | undefined;
  let originalAdminIsIntact: (() => Promise<boolean>) | undefined;
  let unlockIndex: (() => Promise<void>) | undefined;

  try {
    const repositoryRoot = await realpath(input.repositoryRoot);
    const checkout = path.resolve(input.checkout);
    const incarnation = worktreeIncarnation(checkout);
    if (
      !incarnation ||
      isWithin(checkout, repositoryRoot, true) ||
      isWithin(checkout, await realpath(process.cwd()), true)
    )
      throw new Error('Choose a linked checkout and run retirement from outside it.');

    async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, abort = signal) {
      const completed = await run({
        command: 'git',
        args: ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=true', ...args],
        cwd,
        env,
        signal: abort,
        maxOutputBytes: 16 * 1024 * 1024,
      });
      if (completed.code !== 0) throw new Error(`Git ${args.slice(0, 2).join(' ')} failed.`);
      return completed.stdout;
    }

    const workspace = await openRepositoryWorkspace(repositoryRoot);
    observeRegistration = async (abort) => {
      await workspace.assertUnchanged();
      const output = await git(
        repositoryRoot,
        ['worktree', 'list', '--porcelain', '-z'],
        undefined,
        abort,
      );
      await workspace.assertUnchanged();
      return parseGitWorktrees(output);
    };
    const entries = await observeRegistration(signal);
    const matches = entries.filter((entry) => entry.path === checkout);
    const [entry] = matches;
    if (
      matches.length !== 1 ||
      !entry?.branch ||
      !entry.head ||
      !oid.test(entry.head) ||
      entry === entries[0] ||
      entry.bare ||
      entry.prunable
    )
      throw new Error('Choose one registered linked checkout on a branch.');
    if (entries.some((other) => other !== entry && isWithin(checkout, other.path)))
      throw new Error('Checkout contains another registered Git worktree.');
    if (
      input.expected &&
      (input.expected.incarnation !== incarnation || input.expected.branch !== entry.branch)
    )
      throw new Error('The authorized checkout identity changed.');
    result.revision = entry.head;
    result.branch = entry.branch;

    const gitPath = async (cwd: string, target: string) =>
      (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', target])).trimEnd();
    const [gitDirectory, commonDirectory, index, top] = await Promise.all([
      gitPath(checkout, '.'),
      git(repositoryRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      gitPath(checkout, 'index'),
      git(repositoryRoot, ['rev-parse', '--show-toplevel']),
    ]);
    const common = commonDirectory.trimEnd();
    const adminIncarnation = worktreeIncarnation(gitDirectory);
    if (
      top.trimEnd() !== repositoryRoot ||
      gitDirectory !== path.dirname(index) ||
      path.dirname(gitDirectory) !== path.join(common, 'worktrees') ||
      !adminIncarnation ||
      (input.expected?.gitDirectory && input.expected.gitDirectory !== common)
    )
      throw new Error('Checkout does not have the expected linked Git directory.');

    const hadIndex = await exists(index);
    originalAdminIsIntact = async () =>
      worktreeIncarnation(gitDirectory) === adminIncarnation &&
      (await exists(path.join(gitDirectory, 'HEAD'))) &&
      (!hadIndex || (await exists(index)));

    const readStaged = (cwd = checkout, env?: NodeJS.ProcessEnv) =>
      git(cwd, ['ls-files', '--stage', '-z'], env);
    const readFlags = (cwd = checkout, env?: NodeJS.ProcessEnv) =>
      git(cwd, ['ls-files', '-v', '-z'], env);
    const hasOperation = async () => {
      if (!unlockIndex && (await exists(`${index}.lock`))) return true;
      for (const name of [
        'HEAD.lock',
        'MERGE_HEAD',
        'CHERRY_PICK_HEAD',
        'REVERT_HEAD',
        'rebase-apply',
        'rebase-merge',
        'sequencer',
        'BISECT_START',
      ]) {
        if (await exists(path.join(gitDirectory, name))) return true;
      }
      return false;
    };
    if (await hasOperation()) throw new Error('Checkout has a Git operation in progress.');
    const [staged, flags] = await Promise.all([readStaged(), readFlags()]);
    if (
      staged
        .split('\0')
        .some((record) => record && !/^(?:100644|100755|120000) [a-f0-9]+ 0\t/.test(record)) ||
      flags.split('\0').some((record) => record && !record.startsWith('H '))
    )
      throw new Error('Checkout has conflicts, submodules, or unsupported index flags.');
    const before = await fingerprint(checkout, signal);
    const patch = await git(checkout, [
      'diff',
      '--cached',
      '--ita-invisible-in-index',
      '--binary',
      '--full-index',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      entry.head,
      '--',
    ]);
    archive = await mkdtemp(path.join(path.dirname(checkout), '.ltcook-worktree-archive-'));
    const indexLockToken = `LTCook worktree retirement ${path.basename(archive)}\n`;
    const patchFile = path.join(archive, 'staged.patch');
    const scratchIndex = path.join(archive, 'verify-index');
    await writeReceipt(patchFile, patch);
    const scratch = { GIT_INDEX_FILE: scratchIndex };
    await git(checkout, ['read-tree', entry.head], scratch);
    if (patch)
      await git(checkout, ['apply', '--cached', '--whitespace=nowarn', '--', patchFile], scratch);
    if ((await readStaged(checkout, scratch)) !== staged)
      throw new Error('The archived patch does not reproduce the staged changes.');
    await unlink(scratchIndex);
    await writeReceipt(
      path.join(archive, 'manifest.json'),
      JSON.stringify(
        {
          checkout,
          revision: entry.head,
          branch: entry.branch,
          fingerprint: before,
          indexLockToken,
        },
        null,
        2,
      ) + '\n',
    );

    // > The original directory is the preserved copy. Open handles can still write
    // > to it after the rename, without writing into anything Git will remove.
    if (input.beforeMove && !(await input.beforeMove()))
      throw new Error('The managed checkout is no longer eligible for release.');
    if (
      worktreeIncarnation(checkout) !== incarnation ||
      (await readStaged()) !== staged ||
      (await readFlags()) !== flags ||
      (await git(checkout, ['symbolic-ref', 'HEAD'])).trimEnd() !== `refs/heads/${entry.branch}` ||
      (await git(checkout, ['rev-parse', 'HEAD'])).trimEnd() !== entry.head ||
      (await hasOperation())
    )
      throw new Error('The linked checkout changed during preservation.');
    signal.throwIfAborted();
    const savedCheckout = path.join(archive, 'checkout');
    await rename(checkout, savedCheckout);
    moved = true;
    if (
      worktreeIncarnation(savedCheckout) !== incarnation ||
      (await fingerprint(savedCheckout, signal)) !== before ||
      (await exists(checkout))
    )
      throw new Error('The checkout changed during preservation.');

    await rename(path.join(savedCheckout, '.git'), path.join(archive, 'git-link'));
    gitLinkMoved = true;
    if (!(await originalAdminIsIntact()))
      throw new Error('The original Git worktree metadata disappeared or changed identity.');
    // > The original path cannot start another checkout command now. Hold Git's
    // > index lock briefly to fence commands that already resolved the admin directory.
    unlockIndex = await lockIndex(index, indexLockToken);
    const originalIndex = { GIT_INDEX_FILE: index };
    const observed = (await observeRegistration(signal)).filter(
      (candidate) => candidate.path === checkout,
    );
    if (
      observed.length !== 1 ||
      observed[0]?.head !== entry.head ||
      observed[0]?.branch !== entry.branch ||
      (await readStaged(repositoryRoot, originalIndex)) !== staged ||
      (await readFlags(repositoryRoot, originalIndex)) !== flags ||
      (await hasOperation()) ||
      !(await originalAdminIsIntact()) ||
      (await exists(checkout))
    )
      throw new Error('The linked checkout or its index changed during preservation.');
    removeStarted = true;
    await git(repositoryRoot, ['worktree', 'remove', '--', checkout]);
    if (
      (await observeRegistration(AbortSignal.timeout(10_000))).some(
        (candidate) => candidate.path === checkout,
      ) ||
      (await exists(checkout))
    )
      throw new Error('Git did not confirm removal of the linked checkout.');
    return { ...result, archive, removed: true };
  } catch (error) {
    result.blocker = error instanceof Error ? error.message : 'Worktree retirement failed.';
    if (!archive) return result;
    result.archive = archive;

    // > Restore the original checkout on a confirmed failure. If its path was
    // > reused or Git state is uncertain, keep the preserved directory intact.
    try {
      await unlockIndex?.();
      if (moved) {
        const originalPath = path.resolve(input.checkout);
        const registered = (await observeRegistration?.(AbortSignal.timeout(10_000)))?.filter(
          (candidate) => candidate.path === originalPath,
        );
        if (!registered?.length) {
          result.removed =
            removeStarted && registered?.length === 0 && !(await exists(originalPath));
          result.blocker +=
            ' Git no longer lists the original registration. The archive was kept for recovery.';
          return result;
        }
        if (
          registered.length !== 1 ||
          !(await originalAdminIsIntact?.()) ||
          (await exists(originalPath))
        ) {
          result.blocker +=
            ' The original path or Git metadata could not be restored. The archive was kept for recovery.';
          return result;
        }
        const savedCheckout = path.join(archive, 'checkout');
        if (gitLinkMoved)
          await rename(path.join(archive, 'git-link'), path.join(savedCheckout, '.git'));
        await rename(savedCheckout, originalPath);
      }
      for (const name of ['staged.patch', 'manifest.json', 'verify-index', 'verify-index.lock']) {
        const file = path.join(archive, name);
        if (await exists(file)) await unlink(file);
      }
      await rmdir(archive);
      delete result.archive;
    } catch {
      // > Keep the receipt and remaining archive for explicit recovery.
    }
    return result;
  }
}
