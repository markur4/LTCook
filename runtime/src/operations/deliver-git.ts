import { createHash } from 'node:crypto';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isRepositoryPathVisible, readBoundedFile } from '../repository/filesystem.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import type { OperationalCommandRunner } from './process.js';

export type DeliverGitCommitIntent = {
  head: string;
  paths: string[];
  messageDigest: string;
  indexDigest?: string;
  expectedTree?: string;
};

export type DeliverGitIntent =
  ({ action: 'commit' } & DeliverGitCommitIntent) | { action: 'sync'; from: string; to: string };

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
      retryable?: true;
      code?: 'NOTHING_TO_COMMIT';
    };

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const readOutputBytes = 512 * 1024;
const patchBytes = 24 * 1024;
const maxPaths = 100;
const messageBytes = 4096;
const maxIndexBytes = 16 * 1024 * 1024;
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

type GitProcessFilterScope = {
  paths?: string[];
  additionalPaths?: string[];
  target?: string;
  includeUntracked?: boolean;
  includeSmudge?: boolean;
};

export class ActiveGitProcessFilter extends Error {
  constructor() {
    super('Local Git delivery requires selected paths without active Git process filters.');
  }
}

/** Check all attribute sources used by an operation before it can invoke a filter. */
export async function checkGitProcessFilters(
  git: (args: string[]) => ReturnType<OperationalCommandRunner>,
  {
    paths = [],
    additionalPaths = [],
    target,
    includeUntracked = false,
    includeSmudge = Boolean(target),
  }: GitProcessFilterScope = {},
) {
  async function read(args: string[]) {
    const result = await git(args);
    if (result.code !== 0) throw new Error('Git could not establish the requested local state.');
    return result.stdout;
  }

  const kinds = includeSmudge ? 'clean|process|smudge' : 'clean|process';
  const result = await git([
    'config',
    '--null',
    '--name-only',
    '--get-regexp',
    `^filter\\..*\\.(${kinds})$`,
  ]);
  if (result.code === 1 && !result.stdout) return;
  if (result.code !== 0) throw new Error('Git could not establish the configured process filters.');

  const configured = new Set(
    parsablePaths(result.stdout).map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))),
  );
  if (!configured.size || configured.has(''))
    throw new Error('Git returned an invalid process filter configuration.');

  // > Enumerate paths and read attributes without opening file contents through Git filters.
  const tracked = parsablePaths(
    await read([
      'ls-files',
      '--cached',
      '-z',
      ...(includeUntracked ? ['--others', '--exclude-standard'] : []),
      '--',
      ...paths,
    ]),
  );
  const incoming = target
    ? parsablePaths(await read(['ls-tree', '-r', '--name-only', '-z', target, '--']))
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
        await read(['check-attr', '-z', ...source, 'filter', '--', ...batch]),
      );
      if (fields.length !== batch.length * 3)
        throw new Error('Git returned an incomplete process filter attribute report.');
      for (const [index, file] of batch.entries()) {
        const offset = index * 3;
        if (fields[offset] !== file || fields[offset + 1] !== 'filter' || !fields[offset + 2])
          throw new Error('Git returned an invalid process filter attribute report.');
        if (configured.has(fields[offset + 2]!)) throw new ActiveGitProcessFilter();
      }
    }
  }
}

export function createDeliverGit(run: OperationalCommandRunner) {
  function git(context: DeliverGitContext, args: string[], mutation = false) {
    return run({
      command: 'git',
      args: [
        ...(mutation ? [] : ['--no-optional-locks']),
        '--literal-pathspecs',
        '-c',
        'core.fsmonitor=false',
        ...args,
      ],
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

  function checkFilters(context: DeliverGitContext, scope?: GitProcessFilterScope) {
    return checkGitProcessFilters((args) => git(context, args), scope);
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

  async function exists(filename: string) {
    return lstat(filename).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        return false;
      },
    );
  }

  async function gitPath(context: DeliverGitContext, name: string) {
    const filename = (
      await read(context, ['rev-parse', '--path-format=absolute', '--git-path', name])
    ).replace(/\r?\n$/, '');
    if (!path.isAbsolute(filename)) throw new Error('Git did not identify an absolute local path.');
    return filename;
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
      if (await exists(await gitPath(context, marker)))
        throw new Error('Finish the existing Git history operation before delivery.');
    }
  }

  async function indexSnapshot(context: DeliverGitContext) {
    const filename = await gitPath(context, 'index');
    if (await exists(`${filename}.lock`))
      throw new Error('The Git index is locked. Finish the active Git operation before retrying.');
    if ((await read(context, ['rev-parse', '--shared-index-path'])).trim())
      throw new Error('Deliver cannot prove a stable snapshot of this split Git index.');
    const contents = await readBoundedFile(filename, maxIndexBytes);
    if (!contents || (await exists(`${filename}.lock`)))
      throw new Error('Deliver could not establish a bounded, unlocked Git index snapshot.');
    return { contents, hash: createHash('sha256').update(contents).digest('hex') };
  }

  async function requireStableCandidateHooks(context: DeliverGitContext) {
    const configured = await git(context, ['config', '--path', '--get', 'core.hooksPath']);
    if (configured.code !== 0 && configured.code !== 1)
      throw new Error('Deliver could not establish the configured Git hooks.');
    const hooksPath =
      configured.code === 1
        ? await gitPath(context, 'hooks')
        : path.resolve(context.worktree, configured.stdout.replace(/\r?\n$/, ''));
    // > Git commit hooks can edit the candidate index before the tree is recorded.
    // > Preserve those hooks by declining this staged operation instead of bypassing them.
    for (const name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-index-change']) {
      if (await exists(path.join(hooksPath, name)))
        throw new Error(
          'A configured Git hook may change the staged snapshot. Use explicit paths or the native Git workflow.',
        );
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

  async function status(
    context: DeliverGitContext,
    { allowUntrackedPreparationDocuments = false } = {},
  ) {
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
      untracked: files.filter(
        ({ flags, file }) =>
          flags === '??' &&
          (!allowUntrackedPreparationDocuments ||
            !/^agents\/draft-pr\/(?:DESIGN|PLAN|TODO|REPORT)\.md$/.test(file)),
      ).length,
      ...(tracking ? { upstream: tracking } : {}),
      ...aheadBehind,
    };
  }

  async function hasPreparationFiles(context: DeliverGitContext, head: string) {
    // > Inspect the immutable candidate, including trees removed from the working directory.
    return Boolean(
      await read(context, ['ls-tree', '-z', exactRevision(head), '--', 'agents/draft-pr']),
    );
  }

  async function preparationHistoryPaths(context: DeliverGitContext, head: string) {
    const revision = exactRevision(head);
    const base = exactRevision(context.baseRevision);
    if ((await checkout(context)) !== revision || !(await ancestor(context, base, revision)))
      throw new Error('Preparation history must extend the verified starting revision.');
    const files = await read(context, [
      'log',
      '--format=',
      '--name-only',
      '-z',
      '--diff-merges=separate',
      '--no-renames',
      '--no-ext-diff',
      `${base}..${revision}`,
      '--',
    ]);
    return [...new Set(parsablePaths(files).filter(Boolean))].sort();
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
    if (current === exactRevision(intent.head)) {
      if (intent.indexDigest) {
        const unchanged = await (async () => {
          await requireIdleHistory(context);
          return (
            (await indexSnapshot(context)).hash === intent.indexDigest &&
            (await checkout(context)) === current
          );
        })().catch(() => false);
        if (unchanged)
          return {
            status: 'blocked',
            retryable: true,
            reason: 'Git confirmed the expected HEAD and index. Retry the commit explicitly.',
          };
      }
      return {
        status: 'unknown',
        reason: 'Git has no confirmed new commit and the expected index is unproven.',
      };
    }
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
      (intent.expectedTree !== undefined &&
        exactRevision(await read(context, ['rev-parse', `${current}^{tree}`])) !==
          intent.expectedTree) ||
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

  async function attemptCommit(
    context: DeliverGitContext,
    execution: DeliverGitContext,
    intent: Extract<DeliverGitIntent, { action: 'commit' }>,
    args: string[],
    selection: string[],
    preparedNewFiles = false,
  ): Promise<CommitResult> {
    async function prepareAttempt() {
      await beforeMutation(context, intent, intent.head);
      await requireIdleHistory(context);
      if ((await indexSnapshot(context)).hash !== intent.indexDigest) return false;
      if (intent.expectedTree) {
        await requireStableCandidateHooks(context);
        const tree = await read(execution, ['-c', 'core.splitIndex=false', 'write-tree']);
        if (exactRevision(tree) !== intent.expectedTree) return false;
      }
      return true;
    }

    async function confirm(): Promise<CommitResult> {
      return reconcileCommit(context, intent).catch(() => ({
        status: 'unknown',
        reason: 'Git could not verify the outcome of the commit attempt.',
      }));
    }

    if (!(await prepareAttempt()))
      return {
        status: 'unknown',
        reason: 'Git staging changed before the commit. Reconcile the index before retrying.',
      };
    const result = await git(execution, [...args, ...selection], true).catch(() => undefined);
    const proof = await confirm();
    if (proof.status === 'committed' || proof.revision || !result) return proof;
    if (result.code === 0)
      return { status: 'unknown', reason: 'Git reported success without the expected commit.' };
    if (!proof.retryable) return proof;
    const signerFailed = signerUnavailable(result.stderr);
    if (!context.allowUnsigned || !signerFailed)
      return {
        status: preparedNewFiles ? 'partial' : 'blocked',
        reason: signerFailed
          ? 'The configured signer is unavailable. An unsigned retry requires authorization.'
          : 'Git declined the commit. The configured hooks or commit preparation may need attention.',
      };

    if (!(await prepareAttempt()))
      return {
        status: 'partial',
        reason: 'Git staging changed after signing failed. Inspect the index before retrying.',
      };
    await git(execution, [...args, '--no-gpg-sign', ...selection], true).catch(() => undefined);
    const fallback = await confirm();
    return fallback.status === 'committed' ? { ...fallback, unsigned: true } : fallback;
  }

  async function commitStaged(
    context: DeliverGitContext,
    intent: Extract<DeliverGitIntent, { action: 'commit' }>,
    snapshot: Awaited<ReturnType<typeof indexSnapshot>>,
    message: string,
  ): Promise<CommitResult> {
    try {
      await requireStableCandidateHooks(context);
    } catch (error) {
      return {
        status: 'blocked',
        reason:
          error instanceof Error && error.message.startsWith('A configured Git hook')
            ? error.message
            : 'Deliver could not establish whether configured hooks preserve the staged snapshot.',
      };
    }

    const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-deliver-index-'));
    const index = path.join(directory, 'index');
    try {
      await writeFile(index, snapshot.contents, { mode: 0o600, flag: 'wx' });
      const execution = { ...context, env: { ...context.env, GIT_INDEX_FILE: index } };
      const recordedPaths = parsablePaths(
        await read(execution, [
          'diff',
          '--cached',
          '--name-only',
          '--no-renames',
          '--no-ext-diff',
          '--ita-invisible-in-index',
          '-z',
          intent.head,
          '--',
        ]),
      );
      if (
        recordedPaths.length !== intent.paths.length ||
        recordedPaths.some((file) => !intent.paths.includes(file)) ||
        (await indexSnapshot(context)).hash !== snapshot.hash
      )
        return {
          status: 'blocked',
          reason: 'Git staging changed while preparing the commit. Retry explicitly.',
        };

      await beforeMutation(context, intent, intent.head);
      await requireStableCandidateHooks(context);
      const tree = exactRevision(
        await read(execution, ['-c', 'core.splitIndex=false', 'write-tree']),
      );
      return await attemptCommit(
        context,
        execution,
        { ...intent, expectedTree: tree },
        ['-c', 'core.splitIndex=false', 'commit', '--cleanup=verbatim', '-m', message],
        [],
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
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
    const snapshot = await indexSnapshot(context).catch(() => undefined);
    if (!snapshot)
      return {
        status: 'blocked',
        reason:
          'Deliver could not establish a bounded, unlocked Git index. Finish any active Git operation before retrying.',
      };
    const files = await worktreeChanges(context);
    if (files.some(({ flags }) => unmerged.has(flags) || flags.includes('U')))
      return { status: 'blocked', reason: 'Resolve all unmerged index entries before committing.' };

    const paths = input.staged
      ? files.filter(({ flags }) => ![' ', '?', '!'].includes(flags[0]!)).map(({ file }) => file)
      : requestedPaths;
    relativePaths(paths, true);
    if (!paths.length) return { status: 'blocked', reason: 'No requested changes are available.' };
    const selected = paths.map((file) => files.find((item) => item.file === file));
    if (selected.every((entry) => !entry)) {
      const tracked = parsablePaths(
        await read(context, ['ls-tree', '--name-only', '-z', head, '--', ...paths]),
      );
      if (paths.every((file) => tracked.includes(file)))
        return {
          status: 'blocked',
          code: 'NOTHING_TO_COMMIT',
          reason: 'The selected files already match the checked-out revision.',
        };
    }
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

    const intent = {
      action: 'commit',
      head,
      paths,
      messageDigest: digest(message),
      indexDigest: snapshot.hash,
    } as const;
    if (input.staged) return commitStaged(context, intent, snapshot, message);

    const untracked = selected.flatMap((entry) => (entry?.flags === '??' ? [entry.file] : []));
    let commitIntent = intent;
    if (untracked.length) {
      await beforeMutation(context, intent, head);
      if ((await indexSnapshot(context)).hash !== snapshot.hash)
        return { status: 'unknown', reason: 'Git staging changed before preparing new paths.' };
      const added = await git(context, ['add', '--intent-to-add', '--', ...untracked], true).catch(
        () => undefined,
      );
      if (!added || added.code !== 0)
        return {
          status: 'partial',
          reason:
            'Git could not confirm preparation of the new paths. Inspect the index before retrying.',
        };
      commitIntent = { ...intent, indexDigest: (await indexSnapshot(context)).hash };
    }

    return attemptCommit(
      context,
      context,
      commitIntent,
      ['commit', '--cleanup=verbatim', '-m', message],
      ['--only', '--', ...paths],
      untracked.length > 0,
    );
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

  return {
    status,
    diff,
    history,
    commit,
    fastForward,
    reconcileCommit,
    hasPreparationFiles,
    preparationHistoryPaths,
  };
}
