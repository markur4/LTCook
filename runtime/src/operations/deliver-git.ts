import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isRepositoryPathVisible, readBoundedFile } from '../repository/filesystem.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import type { OperationalCommandRunner } from './process.js';

export type DeliverGitCommitIntent = {
  head: string;
  paths: string[];
  messageDigest: string;
};

export type DeliverGitIntent =
  | { action: 'commit'; head: string; paths: string[]; messageDigest: string }
  | { action: 'sync'; from: string; to: string };

export type DeliverGitContext = {
  worktree: string;
  branch: string;
  baseRevision: string;
  targetBranch: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  allowUnsigned?: boolean;
  beforeMutation?: (intent: DeliverGitIntent) => void | Promise<void>;
};

export type DeliverGitDiff = {
  scope?: 'worktree' | 'staged' | 'pass' | 'commit';
  paths?: string[];
  detail?: 'summary' | 'patch';
  from?: string;
  to?: string;
};

export type DeliverGitCommit = {
  paths?: string[];
  staged?: true;
  message?: string;
  messageFile?: string;
};

type CommitResult =
  | { status: 'committed'; revision: string; unsigned?: true }
  | {
      status: 'blocked' | 'unknown' | 'partial';
      reason: string;
      revision?: string;
    };

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const readOutputBytes = 512 * 1024;
const patchBytes = 24 * 1024;
const maxPaths = 100;
const messageBytes = 4096;
const unmerged = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function exactRevision(value: string) {
  const revision = value.trim();
  if (!objectId.test(revision)) throw new Error('An exact commit ID is required.');
  return revision;
}

function relativePaths(values: string[], requireVisible: boolean) {
  if (
    values.length > maxPaths ||
    new Set(values).size !== values.length ||
    values.some(
      (value) =>
        !value ||
        value.includes('\0') ||
        value.includes('\\') ||
        path.isAbsolute(value) ||
        /^[a-z]:/i.test(value) ||
        value
          .split('/')
          .some((part) => !part || ['.', '..', '.git'].includes(part.toLowerCase())) ||
        (requireVisible && !isRepositoryPathVisible(value)),
    )
  )
    throw new Error('Use distinct, authorized repository-relative paths.');
  return values;
}

function parsablePaths(output: string) {
  if (output && (!output.endsWith('\0') || output.includes('\uFFFD')))
    throw new Error('Git returned an incomplete or undecodable path list.');
  return output.split('\0').slice(0, -1);
}

function changes(output: string) {
  return parsablePaths(output).map((entry) => {
    if (entry[2] !== ' ' || entry.length < 4)
      throw new Error('Git returned an invalid worktree status.');
    return { flags: entry.slice(0, 2), file: entry.slice(3) };
  });
}

function diffEntries(output: string) {
  const fields = parsablePaths(output);
  const items = [];
  for (let cursor = 0; cursor < fields.length;) {
    const status = fields[cursor++]!;
    const original = fields[cursor++];
    if (!/^[ACDMRTUXB]\d*$/.test(status) || !original)
      throw new Error('Git returned an invalid change summary.');
    if (status.startsWith('R') || status.startsWith('C')) {
      const file = fields[cursor++];
      if (!file) throw new Error('Git returned an incomplete rename.');
      items.push({ status, file, original });
    } else items.push({ status, file: original });
  }
  return items;
}

function digest(message: string) {
  return createHash('sha256').update(message.replace(/\n+$/, '')).digest('hex');
}

function signerUnavailable(stderr: string) {
  return (
    /failed to sign|signing failed/i.test(stderr) &&
    /no secret key|agent refused|signing agent.*(?:not running|unavailable)|could not open a connection/i.test(
      stderr,
    )
  );
}

export function createDeliverGit(run: OperationalCommandRunner) {
  function git(context: DeliverGitContext, args: string[], mutation = false) {
    return run({
      command: 'git',
      args: mutation
        ? ['--literal-pathspecs', ...args]
        : ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args],
      cwd: context.worktree,
      signal: context.signal,
      env: context.env,
      timeout: mutation ? 55_000 : 10_000,
      maxOutputBytes: readOutputBytes,
    });
  }

  async function read(context: DeliverGitContext, args: string[]) {
    const result = await git(context, args);
    if (result.code !== 0) throw new Error('Git could not establish the requested local state.');
    return result.stdout;
  }

  async function checkout(context: DeliverGitContext) {
    const root = (await read(context, ['rev-parse', '--show-toplevel'])).trim();
    const ref = (await read(context, ['symbolic-ref', 'HEAD'])).trim();
    if (path.resolve(root) !== context.worktree || ref !== `refs/heads/${context.branch}`)
      throw new Error('The active checkout no longer matches the authorized branch.');
    return exactRevision(await read(context, ['rev-parse', '--verify', 'HEAD']));
  }

  async function checkFilters(
    context: DeliverGitContext,
    {
      paths = [],
      additionalPaths = [],
      target,
    }: {
      paths?: string[];
      additionalPaths?: string[];
      target?: string;
    } = {},
  ) {
    const kinds = target ? 'clean|process|smudge' : 'clean|process';
    const result = await git(context, [
      'config',
      '--null',
      '--name-only',
      '--get-regexp',
      `^filter\\..*\\.(${kinds})$`,
    ]);
    if (result.code === 1 && !result.stdout) return;
    if (result.code !== 0)
      throw new Error('Git could not establish the configured process filters.');

    const configured = new Set(
      parsablePaths(result.stdout).map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))),
    );
    if (!configured.size || configured.has(''))
      throw new Error('Git returned an invalid process filter configuration.');

    // > Enumerate paths and read attributes without opening file contents through Git filters.
    const tracked = parsablePaths(
      await read(context, ['ls-files', '--cached', '-z', '--', ...paths]),
    );
    const incoming = target
      ? parsablePaths(await read(context, ['ls-tree', '-r', '--name-only', '-z', target, '--']))
      : [];
    const candidates = [...new Set([...tracked, ...additionalPaths, ...incoming])];
    if (candidates.length > 8192)
      throw new Error('Git process filter inspection exceeded its path limit.');

    const attributeSources = [[], ['--cached'], ...(target ? [['--source', target]] : [])];
    for (let cursor = 0; cursor < candidates.length;) {
      const batch = [];
      let bytes = 0;
      while (cursor < candidates.length && batch.length < 64) {
        const file = candidates[cursor]!;
        const length = Buffer.byteLength(file) + 1;
        if (!file || length > 12_000)
          throw new Error('Git process filter inspection encountered an unsupported path.');
        if (bytes + length > 12_000) break;
        batch.push(file);
        bytes += length;
        cursor++;
      }
      for (const source of attributeSources) {
        const fields = parsablePaths(
          await read(context, ['check-attr', '-z', ...source, 'filter', '--', ...batch]),
        );
        if (fields.length !== batch.length * 3)
          throw new Error('Git returned an incomplete process filter attribute report.');
        for (const [index, file] of batch.entries()) {
          const offset = index * 3;
          if (fields[offset] !== file || fields[offset + 1] !== 'filter' || !fields[offset + 2])
            throw new Error('Git returned an invalid process filter attribute report.');
          if (configured.has(fields[offset + 2]!))
            throw new Error(
              'Local Git delivery requires selected paths without active Git process filters.',
            );
        }
      }
    }
  }

  async function ancestor(context: DeliverGitContext, from: string, to: string) {
    const result = await git(context, ['merge-base', '--is-ancestor', from, to]);
    if (result.code > 1) throw new Error('Git could not establish commit ancestry.');
    return result.code === 0;
  }

  async function worktreeChanges(context: DeliverGitContext) {
    return changes(
      await read(context, [
        'status',
        '--porcelain=v1',
        '-z',
        '--no-renames',
        '--untracked-files=all',
        '--ignore-submodules=dirty',
      ]),
    );
  }

  async function requireIdleHistory(context: DeliverGitContext) {
    for (const marker of [
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'rebase-merge',
      'rebase-apply',
      'sequencer',
    ]) {
      const result = await git(context, [
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        marker,
      ]);
      if (result.code !== 0) throw new Error('Git could not identify the active history state.');
      const active = await lstat(result.stdout.trim()).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return false;
        },
      );
      if (active) throw new Error('Finish the existing Git history operation before delivery.');
    }
  }

  async function beforeMutation(
    context: DeliverGitContext,
    intent: DeliverGitIntent,
    expected: string,
  ) {
    if (!context.beforeMutation)
      throw new Error('Git mutation requires a trusted operation record.');
    await context.beforeMutation(intent);
    if ((await checkout(context)) !== expected)
      throw new Error('The checkout advanced after the operation was prepared.');
  }

  async function status(context: DeliverGitContext) {
    const head = await checkout(context);
    await checkFilters(context);
    const files = await worktreeChanges(context);
    const upstream = await git(context, ['rev-parse', '--symbolic-full-name', '@{upstream}']);
    const tracking = upstream.code === 0 ? upstream.stdout.trim() : undefined;
    let aheadBehind: { ahead: number; behind: number } | undefined;
    if (tracking?.startsWith('refs/remotes/')) {
      const counts = (
        await read(context, ['rev-list', '--left-right', '--count', `${head}...${tracking}`])
      )
        .trim()
        .split(/\s+/)
        .map(Number);
      if (counts.length === 2 && counts.every(Number.isSafeInteger))
        aheadBehind = { ahead: counts[0]!, behind: counts[1]! };
    }
    return {
      branch: context.branch,
      target: context.targetBranch,
      head,
      staged: files.filter(({ flags }) => ![' ', '?', '!'].includes(flags[0]!)).length,
      modified: files.filter(({ flags }) => ![' ', '?', '!'].includes(flags[1]!)).length,
      untracked: files.filter(({ flags }) => flags === '??').length,
      ...(tracking ? { upstream: tracking } : {}),
      ...aheadBehind,
    };
  }

  async function diff(context: DeliverGitContext, input: DeliverGitDiff) {
    const head = await checkout(context);
    const scope = input.scope ?? 'worktree';
    if (scope !== 'commit' && (input.from !== undefined || input.to !== undefined))
      throw new Error('Explicit revisions require the commit comparison scope.');
    const paths = relativePaths(input.paths ?? [], true);
    let revisionArgs: string[];
    if (scope === 'staged') revisionArgs = ['--cached', head];
    else if (scope === 'worktree') {
      await checkFilters(context, { paths });
      revisionArgs = [head];
    } else {
      const from = exactRevision(scope === 'pass' ? context.baseRevision : (input.from ?? ''));
      const to = scope === 'pass' ? head : exactRevision(input.to ?? '');
      if (!(await ancestor(context, from, head)) || !(await ancestor(context, to, head)))
        throw new Error('The comparison must use revisions on the authorized branch history.');
      revisionArgs = [from, to];
    }

    const flags = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--color=never'];
    const entries = diffEntries(
      await read(context, [
        'diff',
        ...flags,
        '--find-renames',
        '--name-status',
        '-z',
        ...revisionArgs,
        '--',
        ...paths,
      ]),
    );
    const visible = entries.filter(
      ({ file, original }) =>
        isRepositoryPathVisible(file) && (!original || isRepositoryPathVisible(original)),
    );
    if (input.detail !== 'patch')
      return {
        scope,
        files: visible.slice(0, 50),
        count: entries.length,
        omitted: entries.length - Math.min(50, visible.length),
      };

    const patchPaths = [
      ...new Set(visible.flatMap(({ file, original }) => (original ? [original, file] : [file]))),
    ];
    if (patchPaths.length > maxPaths)
      throw new Error('Select fewer files before requesting a patch.');
    if (!patchPaths.length) return { scope, patch: '', omitted: entries.length, truncated: false };
    const patch = await read(context, [
      'diff',
      ...flags,
      '--find-renames',
      ...revisionArgs,
      '--',
      ...patchPaths,
    ]);
    const buffer = Buffer.from(patch);
    return {
      scope,
      patch: buffer.subarray(0, patchBytes).toString(),
      omitted: entries.length - visible.length,
      truncated: buffer.length > patchBytes,
    };
  }

  async function history(context: DeliverGitContext, { limit = 10 }: { limit?: number } = {}) {
    const head = await checkout(context);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50)
      throw new Error('Git history requires a limit between 1 and 50.');
    const output = await read(context, [
      'log',
      '--no-show-signature',
      '-z',
      `--max-count=${limit}`,
      '--format=%H%x00%s',
      head,
      '--',
    ]);
    const fields = parsablePaths(output);
    if (fields.length % 2 !== 0) throw new Error('Git returned an incomplete commit history.');
    const commits = [];
    for (let index = 0; index < fields.length; index += 2)
      commits.push({
        revision: exactRevision(fields[index]!),
        subject: fields[index + 1]!.slice(0, 240),
      });
    return { commits };
  }

  async function reconcileCommit(
    context: DeliverGitContext,
    intent: DeliverGitCommitIntent,
  ): Promise<CommitResult> {
    const current = await checkout(context);
    if (current === exactRevision(intent.head))
      return {
        status: 'unknown',
        reason: 'Git has no new commit for this operation. Inspect the index before retrying.',
      };
    const parents = (
      await read(context, ['show', '--no-show-signature', '-s', '--format=%P', current])
    ).trim();
    const message = await read(context, [
      'show',
      '--no-show-signature',
      '-s',
      '--format=%B',
      current,
    ]);
    const files = parsablePaths(
      await read(context, [
        'diff-tree',
        '--no-commit-id',
        '-r',
        '-z',
        '--no-renames',
        '--name-only',
        intent.head,
        current,
        '--',
      ]),
    );
    if (
      parents !== intent.head ||
      digest(message) !== intent.messageDigest ||
      !files.length ||
      files.some((file) => !intent.paths.includes(file))
    )
      return {
        status: 'unknown',
        reason: 'The current commit cannot be attributed to this operation.',
        revision: current,
      };
    return { status: 'committed', revision: current };
  }

  async function commit(
    context: DeliverGitContext,
    input: DeliverGitCommit,
  ): Promise<CommitResult> {
    if (Boolean(input.staged) === (input.paths !== undefined))
      throw new Error('Choose explicit file paths or explicitly select staged changes.');
    if ((input.message !== undefined) === (input.messageFile !== undefined))
      throw new Error('Choose exactly one commit message source.');
    let message = input.message;
    if (input.messageFile !== undefined) {
      relativePaths([input.messageFile], true);
      const workspace = await openRepositoryWorkspace(context.worktree);
      const file = await workspace.resolvePath(input.messageFile, { kind: 'file' });
      const contents = await readBoundedFile(file.absolute, messageBytes);
      if (!contents) throw new Error('The commit message file could not be read within its limit.');
      message = new TextDecoder('utf-8', { fatal: true }).decode(contents);
    }
    if (!message?.trim() || Buffer.byteLength(message) > messageBytes || message.includes('\0'))
      throw new Error('The commit message is empty or outside its allowed limits.');

    const head = await checkout(context);
    const requestedPaths = relativePaths(input.paths ?? [], true);
    await checkFilters(context, { additionalPaths: requestedPaths });
    await requireIdleHistory(context);
    const files = await worktreeChanges(context);
    if (files.some(({ flags }) => unmerged.has(flags) || flags.includes('U')))
      return { status: 'blocked', reason: 'Resolve all unmerged index entries before committing.' };

    const paths = input.staged
      ? files.filter(({ flags }) => ![' ', '?', '!'].includes(flags[0]!)).map(({ file }) => file)
      : requestedPaths;
    relativePaths(paths, true);
    if (!paths.length) return { status: 'blocked', reason: 'No requested changes are available.' };
    const selected = paths.map((file) => files.find((item) => item.file === file));
    if (selected.some((entry) => !entry))
      return {
        status: 'blocked',
        reason: 'Select changed files by their exact repository-relative names.',
      };
    if (
      !input.staged &&
      selected.some(
        (entry) => entry?.flags !== '??' && entry?.flags[0] !== ' ' && entry?.flags[1] !== ' ',
      )
    )
      return {
        status: 'blocked',
        reason:
          'A selected file has both staged and unstaged changes. Select staged changes explicitly to preserve the split.',
      };

    const intent = { action: 'commit', head, paths, messageDigest: digest(message) } as const;
    const untracked = selected.flatMap((entry) => (entry?.flags === '??' ? [entry.file] : []));
    if (untracked.length) {
      await beforeMutation(context, intent, head);
      const added = await git(context, ['add', '--intent-to-add', '--', ...untracked], true).catch(
        () => undefined,
      );
      if (!added || added.code !== 0)
        return {
          status: 'partial',
          reason:
            'Git could not confirm preparation of the new paths. Inspect the index before retrying.',
        };
    }

    const args = ['commit', '--cleanup=verbatim', '-m', message];
    const selection = input.staged ? [] : ['--only', '--', ...paths];
    const indexArgs = [
      'diff',
      '--cached',
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '--no-ext-diff',
      '-z',
      head,
      '--',
    ];
    await beforeMutation(context, intent, head);
    const indexBefore = await read(context, indexArgs);
    const result = await git(context, [...args, ...selection], true).catch(() => undefined);
    const proof = await reconcileCommit(context, intent).catch((): CommitResult => ({
      status: 'unknown',
      reason: 'Git could not verify the outcome of the commit attempt.',
    }));
    if (proof.status === 'committed' || proof.revision) return proof;
    if (result?.code === 0 || !result) return proof;
    if (!context.allowUnsigned || !signerUnavailable(result.stderr))
      return {
        status: untracked.length ? 'partial' : 'blocked',
        reason: signerUnavailable(result.stderr)
          ? 'The configured signer is unavailable. An unsigned retry requires authorization.'
          : 'Git declined the commit. The configured hooks or commit preparation may need attention.',
      };

    await requireIdleHistory(context);
    await beforeMutation(context, intent, head);
    if ((await read(context, indexArgs)) !== indexBefore)
      return {
        status: 'partial',
        reason: 'Git staging changed after signing failed. Inspect the index before retrying.',
      };
    await git(context, [...args, '--no-gpg-sign', ...selection], true).catch(() => undefined);
    const fallback = await reconcileCommit(context, intent).catch((): CommitResult => ({
      status: 'unknown',
      reason: 'Git could not verify the outcome of the authorized unsigned attempt.',
    }));
    return fallback.status === 'committed' ? { ...fallback, unsigned: true } : fallback;
  }

  async function fastForward(context: DeliverGitContext, input: { from: string; to: string }) {
    const from = exactRevision(input.from);
    const to = exactRevision(input.to);
    if ((await checkout(context)) !== from)
      return {
        status: 'blocked' as const,
        reason: 'The local branch no longer matches its expected head.',
      };
    if (from === to) return { status: 'completed' as const, revision: to };
    if (!(await ancestor(context, from, to)))
      return {
        status: 'blocked' as const,
        reason: 'The requested synchronization is not a fast-forward.',
      };
    await checkFilters(context, { target: to });
    await requireIdleHistory(context);
    if ((await worktreeChanges(context)).length)
      return { status: 'blocked' as const, reason: 'Synchronization requires a clean checkout.' };

    await beforeMutation(context, { action: 'sync', from, to }, from);
    await git(context, ['-c', 'submodule.recurse=false', 'merge', '--ff-only', to], true).catch(
      () => undefined,
    );
    const verified = await checkout(context).catch(() => undefined);
    if (verified !== to)
      return {
        status: 'unknown' as const,
        reason: 'Git could not verify the expected fast-forward.',
      };
    return { status: 'completed' as const, revision: verified };
  }

  return { status, diff, history, commit, fastForward, reconcileCommit };
}
