import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDeliverGit,
  type DeliverGitContext,
  type DeliverGitIntent,
} from '../../../runtime/src/operations/deliver-git.js';
import {
  runOperationalCommand,
  type OperationalCommandInput,
} from '../../../runtime/src/operations/process.js';

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function fixture() {
  const worktree = realpathSync(mkdtempSync(join(tmpdir(), 'ltcook-deliver-git-')));
  fixtures.push(worktree);
  const env = {
    PATH: process.env.PATH,
    HOME: worktree,
    GIT_CONFIG_GLOBAL: join(worktree, 'no-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: worktree, env, encoding: 'utf8' }).trim();

  git('init', '-q', '-b', 'trunk');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  for (const name of ['selected.txt', 'other.txt'])
    writeFileSync(join(worktree, name), 'Initial\n');
  git('add', '--all');
  git('commit', '-qm', 'Initial revision');
  git('switch', '-qc', 'feature/selected');
  const baseRevision = git('rev-parse', 'HEAD');
  const intents: DeliverGitIntent[] = [];
  const context: DeliverGitContext = {
    worktree,
    branch: 'feature/selected',
    targetBranch: 'trunk',
    baseRevision,
    signal: AbortSignal.timeout(10_000),
    beforeMutation: (intent) => {
      intents.push(intent);
    },
  };
  const commands: OperationalCommandInput[] = [];
  const deliver = createDeliverGit((input) => {
    commands.push(input);
    return runOperationalCommand({ ...input, env: { ...env, ...input.env } });
  });
  const put = (name: string, value: string) => writeFileSync(join(worktree, name), value);
  return { deliver, context, git, put, intents, commands, env };
}

test('explicit path commits preserve unrelated staged changes and include exact new files', async () => {
  const { deliver, context, git, put, intents } = fixture();
  put('selected.txt', 'Selected work\n');
  put('other.txt', 'Must remain staged\n');
  git('add', 'other.txt');
  put('new.txt', 'New selection\n');
  const result = await deliver.commit(context, {
    paths: ['selected.txt', 'new.txt'],
    message: 'Deliver scoped change',
  });
  expect(result).toEqual({ status: 'committed', revision: git('rev-parse', 'HEAD') });
  expect(git('diff', '--cached', '--name-only')).toBe('other.txt');
  expect(git('show', 'HEAD:other.txt')).toBe('Initial');
  expect(git('show', 'HEAD:new.txt')).toBe('New selection');

  const intent = intents.find((item) => item.action === 'commit');
  expect(intent).toBeDefined();
  if (intent) expect(await deliver.reconcileCommit(context, intent)).toEqual(result);
});

test('detects tracked preparation artifacts on the exact candidate', async () => {
  const { deliver, context, git, put } = fixture();
  expect(await deliver.hasPreparationFiles(context, context.baseRevision)).toBe(false);
  mkdirSync(join(context.worktree, 'agents/draft-pr'), { recursive: true });
  put('agents/draft-pr/DESIGN.md', '# Design\n');
  git('add', 'agents/draft-pr/DESIGN.md');
  git('commit', '-qm', 'Temporary Design snapshot');
  const draft = git('rev-parse', 'HEAD');
  git('rm', '--cached', 'agents/draft-pr/DESIGN.md');
  expect(await deliver.hasPreparationFiles(context, draft)).toBe(true);
  git('commit', '-qm', 'Retire preparation artifacts');
  expect(await deliver.hasPreparationFiles(context, git('rev-parse', 'HEAD'))).toBe(false);
  put('agents/draft-pr/scratch.txt', 'Unrelated untracked data');
  expect(await deliver.status(context)).toMatchObject({ untracked: 2 });
  expect(await deliver.status(context, { allowUntrackedPreparationDocuments: true })).toMatchObject(
    {
      untracked: 1,
    },
  );
});

test('recognizes an already committed file and distinguishes a missing selection', async () => {
  const { deliver, context, git, intents } = fixture();
  expect(
    await deliver.commit(context, { paths: ['selected.txt'], message: 'Record a snapshot' }),
  ).toMatchObject({
    status: 'blocked',
    code: 'NOTHING_TO_COMMIT',
  });
  expect(
    await deliver.commit(context, { paths: ['missing.txt'], message: 'Record a snapshot' }),
  ).toMatchObject({
    status: 'blocked',
    reason: 'Select changed files by their exact repository-relative names.',
  });
  expect(git('rev-parse', 'HEAD')).toBe(context.baseRevision);
  expect(intents).toEqual([]);
});

test('preparation publication includes paths from experiments later removed', async () => {
  const { deliver, context, git, put } = fixture();
  put('temporary.txt', 'Experimental result\n');
  git('add', 'temporary.txt');
  git('commit', '-qm', 'Record experiment');
  git('rm', 'temporary.txt');
  put('selected.txt', 'Durable result\n');
  git('add', 'selected.txt');
  git('commit', '-qm', 'Remove experiment and keep result');
  const head = git('rev-parse', 'HEAD');
  expect(git('diff', '--name-only', context.baseRevision, head)).toBe('selected.txt');
  expect(await deliver.preparationHistoryPaths(context, head)).toEqual([
    'selected.txt',
    'temporary.txt',
  ]);
});

test('refuses selected partial index changes and preserves the exact staged variant when explicit', async () => {
  const { deliver, context, git, put, intents } = fixture();
  put('selected.txt', 'Staged snapshot\n');
  git('add', 'selected.txt');
  put('selected.txt', 'New worktree snapshot\n');

  expect(
    await deliver.commit(context, { paths: ['selected.txt'], message: 'Ambiguous' }),
  ).toMatchObject({
    status: 'blocked',
  });
  expect(intents).toEqual([]);
  expect(git('show', ':selected.txt')).toBe('Staged snapshot');

  put('message.txt', 'Commit the index only\n');
  const result = await deliver.commit(context, { staged: true, messageFile: 'message.txt' });
  expect(result).toMatchObject({ status: 'committed' });
  expect(git('show', 'HEAD:selected.txt')).toBe('Staged snapshot');
  expect(git('show', '-s', '--format=%s')).toBe('Commit the index only');
  expect(git('diff', '--name-only')).toBe('selected.txt');
});

test('status, scoped rename summaries, bounded history and explicit patches use the authorized checkout', async () => {
  const { deliver, context, git, put } = fixture();
  git('mv', 'selected.txt', 'renamed.txt');
  put('other.txt', 'Modified\n');
  expect(await deliver.status(context)).toMatchObject({ staged: 2, modified: 1, untracked: 0 });
  expect(await deliver.diff(context, { scope: 'staged' })).toMatchObject({
    files: [{ status: 'R100', file: 'renamed.txt', original: 'selected.txt' }],
  });
  expect(await deliver.diff(context, { paths: ['other.txt'], detail: 'patch' })).toMatchObject({
    patch: expect.stringContaining('+Modified'),
    omitted: 0,
    truncated: false,
  });
  expect(await deliver.history(context, { limit: 1 })).toEqual({
    commits: [{ revision: context.baseRevision, subject: 'Initial revision' }],
  });
  await expect(deliver.status({ ...context, branch: 'wrong' })).rejects.toThrow(
    'authorized branch',
  );
});

test('a sign failure permits an unsigned retry only after reconciliation and explicit authority', async () => {
  const { context, git, put, env } = fixture();
  put('selected.txt', 'Sign this\n');
  let attempts = 0;
  let signerUnavailable = true;
  const deliver = createDeliverGit(async (input) => {
    if (input.args.includes('commit')) {
      attempts += 1;
      if (!input.args.includes('--no-gpg-sign'))
        return {
          code: 1,
          stdout: '',
          stderr: signerUnavailable
            ? 'error: failed to sign, agent refused'
            : 'error: pre-commit hook failed',
        };
    }
    return runOperationalCommand({ ...input, env: { ...env, ...input.env } });
  });

  expect(await deliver.commit(context, { paths: ['selected.txt'], message: 'Sign' })).toMatchObject(
    {
      status: 'blocked',
    },
  );
  expect(attempts).toBe(1);
  signerUnavailable = false;
  expect(
    await deliver.commit(
      { ...context, allowUnsigned: true },
      { paths: ['selected.txt'], message: 'Sign' },
    ),
  ).toMatchObject({
    status: 'blocked',
  });
  expect(attempts).toBe(2);

  signerUnavailable = true;
  expect(
    await deliver.commit(
      { ...context, allowUnsigned: true },
      { paths: ['selected.txt'], message: 'Sign' },
    ),
  ).toEqual({
    status: 'committed',
    revision: git('rev-parse', 'HEAD'),
    unsigned: true,
  });
  expect(attempts).toBe(4);
});

test('fast-forward refuses dirty state and accepts only the expected descendant', async () => {
  const { deliver, context, git, put, intents } = fixture();
  git('switch', '-q', 'trunk');
  put('other.txt', 'Available on target\n');
  git('add', 'other.txt');
  git('commit', '-qm', 'Target advance');
  const to = git('rev-parse', 'HEAD');
  git('switch', '-q', context.branch);
  put('selected.txt', 'Uncommitted work\n');

  const input = { from: context.baseRevision, to };
  expect(await deliver.fastForward(context, input)).toMatchObject({ status: 'blocked' });
  expect(intents).toEqual([]);
  put('selected.txt', 'Initial\n');
  expect(await deliver.fastForward(context, input)).toEqual({ status: 'completed', revision: to });
  expect(intents).toEqual([{ action: 'sync', ...input }]);
  expect(git('show', 'HEAD:other.txt')).toBe('Available on target');
});

test.skipIf(process.platform === 'win32')(
  'runs configured commit hooks and preserves the branch on a declined commit',
  async () => {
    const { deliver, context, git, put } = fixture();
    put('selected.txt', 'Selected work\n');
    const hook = join(context.worktree, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    expect(
      await deliver.commit(context, { paths: ['selected.txt'], message: 'Declined' }),
    ).toMatchObject({
      status: 'blocked',
    });
    expect(git('rev-parse', 'HEAD')).toBe(context.baseRevision);
    expect(git('diff', '--name-only')).toBe('selected.txt');
  },
);

test('a lost commit reply is reconciled from Git and a timed-out attempt is never retried unsigned', async () => {
  const { context, git, put, env } = fixture();
  put('selected.txt', 'Changed\n');
  let execution: 'unconfirmed' | 'complete' = 'unconfirmed';
  let attempts = 0;
  const deliver = createDeliverGit(async (input) => {
    if (!input.args.includes('commit'))
      return runOperationalCommand({ ...input, env: { ...env, ...input.env } });
    attempts += 1;
    if (execution === 'complete')
      await runOperationalCommand({ ...input, env: { ...env, ...input.env } });
    throw new Error('Configured process deadline expired');
  });

  const intent = { paths: ['selected.txt'], message: 'Recover scoped commit' };
  const authorized = { ...context, allowUnsigned: true };
  expect(await deliver.commit(authorized, intent)).toMatchObject({
    status: 'blocked',
    retryable: true,
  });
  expect(attempts).toBe(1);
  expect(git('rev-parse', 'HEAD')).toBe(context.baseRevision);

  execution = 'complete';
  const verified = await deliver.commit(authorized, intent);
  expect(verified).toEqual({ status: 'committed', revision: git('rev-parse', 'HEAD') });
  expect(attempts).toBe(2);
});

test('unused global clean and process filter configuration does not block delivery', async () => {
  const { deliver, context, git, put } = fixture();
  git('config', '--global', 'filter.fixture.clean', 'exit 29');
  git('config', '--global', 'filter.fixture.process', 'exit 29');
  put('selected.txt', 'Changed\n');

  expect(await deliver.status(context)).toMatchObject({ modified: 1 });
  expect(await deliver.diff(context, { paths: ['selected.txt'] })).toMatchObject({ count: 1 });
  expect(
    await deliver.commit(context, { paths: ['selected.txt'], message: 'No filter assigned' }),
  ).toMatchObject({ status: 'committed' });
});

test('rejects active worktree and index filters and keeps scoped diffs independent', async () => {
  const { deliver, context, git, put, intents } = fixture();
  git('config', 'filter.fixture.clean', 'exit 29');
  put('.gitattributes', '[attr]fixture filter=fixture\nselected.txt fixture\n');
  put('selected.txt', 'Modified filtered file\n');
  put('other.txt', 'Modified unfiltered file\n');

  await expect(deliver.status(context)).rejects.toThrow('active Git process filters');
  await expect(deliver.diff(context, { paths: ['selected.txt'] })).rejects.toThrow(
    'active Git process filters',
  );
  expect(await deliver.diff(context, { paths: ['other.txt'] })).toMatchObject({ count: 1 });

  git('add', '.gitattributes');
  put('.gitattributes', '# Worktree removes the staged filter assignment\n');
  await expect(deliver.status(context)).rejects.toThrow('active Git process filters');
  expect(intents).toEqual([]);
});

test('checks selected new files before their intent-to-add mutation', async () => {
  const { deliver, context, git, put, intents } = fixture();
  git('config', 'filter.fixture.clean', 'exit 29');
  put('.gitattributes', 'new.txt filter=fixture\n');
  put('new.txt', 'Untracked data\n');

  await expect(
    deliver.commit(context, { paths: ['new.txt'], message: 'Untrusted filter' }),
  ).rejects.toThrow('active Git process filters');
  expect(intents).toEqual([]);
  expect(git('diff', '--cached', '--name-only')).toBe('');
});

test('checks incoming tree attributes before a fast-forward can invoke smudge', async () => {
  const { deliver, context, git, put, intents } = fixture();
  git('switch', '-q', 'trunk');
  put('.gitattributes', 'selected.txt filter=fixture\n');
  put('selected.txt', 'Snapshot with a newly assigned filter\n');
  git('add', '.gitattributes', 'selected.txt');
  git('commit', '-qm', 'Assign incoming filter');
  const to = git('rev-parse', 'HEAD');
  git('switch', '-q', context.branch);
  git('config', 'filter.fixture.smudge', 'exit 29');

  await expect(deliver.fastForward(context, { from: context.baseRevision, to })).rejects.toThrow(
    'active Git process filters',
  );
  expect(intents).toEqual([]);
  expect(git('rev-parse', 'HEAD')).toBe(context.baseRevision);
});

test('staged commits use the verified snapshot even if a concurrent writer changes the live index', async () => {
  const { context, git, put, env } = fixture();
  put('selected.txt', 'Staged snapshot\n');
  git('add', 'selected.txt');
  put('selected.txt', 'Unstaged selection\n');
  put('other.txt', 'Concurrent staging\n');
  const deliver = createDeliverGit(async (input) => {
    if (input.args.includes('commit')) git('add', 'other.txt');
    return runOperationalCommand({ ...input, env: { ...env, ...input.env } });
  });

  expect(
    await deliver.commit(context, { staged: true, message: 'Bound to the snapshot' }),
  ).toMatchObject({ status: 'committed' });
  expect(git('show', 'HEAD:selected.txt')).toBe('Staged snapshot');
  expect(git('show', 'HEAD:other.txt')).toBe('Initial');
  expect(git('show', ':other.txt')).toBe('Concurrent staging');
  expect(git('diff', '--name-only')).toBe('selected.txt');
});

test('refuses staged commits when a candidate-changing hook or index lock is present', async () => {
  const { context, deliver, git, put, intents } = fixture();
  put('selected.txt', 'Staged snapshot\n');
  git('add', 'selected.txt');
  put('.git/hooks/pre-commit', '#!/bin/sh\nexit 0\n');
  expect(await deliver.commit(context, { staged: true, message: 'Hook conflict' })).toMatchObject({
    status: 'blocked',
    reason: expect.stringContaining('configured Git hook'),
  });

  put('.git/index.lock', '');
  expect(await deliver.commit(context, { staged: true, message: 'Locked index' })).toMatchObject({
    status: 'blocked',
    reason: expect.stringContaining('unlocked Git index'),
  });
  expect(git('rev-parse', 'HEAD')).toBe(context.baseRevision);
  expect(intents).toEqual([]);
});

test('commit recovery releases only a checkpoint whose HEAD and exact live index still match', async () => {
  const { context, git, put, env, intents } = fixture();
  put('selected.txt', 'Changed\n');
  const deliver = createDeliverGit(async (input) => {
    if (input.args.includes('commit')) throw new Error('Unconfirmed commit reply');
    return runOperationalCommand({ ...input, env: { ...env, ...input.env } });
  });

  expect(
    await deliver.commit(context, { paths: ['selected.txt'], message: 'Interrupted' }),
  ).toMatchObject({ status: 'blocked', retryable: true });
  const checkpoint = intents.at(-1);
  if (!checkpoint || checkpoint.action !== 'commit') throw new Error('Commit intent missing');
  expect(await deliver.reconcileCommit(context, checkpoint)).toMatchObject({
    status: 'blocked',
    retryable: true,
  });

  put('other.txt', 'New staging\n');
  git('add', 'other.txt');
  expect(await deliver.reconcileCommit(context, checkpoint)).toMatchObject({ status: 'unknown' });
});

test('new-file checkpoints distinguish interrupted preparation from an established index', async () => {
  const { context, git, put, env, intents } = fixture();
  put('new.txt', 'New file\n');
  let losePreparation = true;
  const deliver = createDeliverGit(async (input) => {
    if (input.args.includes('commit')) throw new Error('Unconfirmed commit reply');
    const result = await runOperationalCommand({ ...input, env: { ...env, ...input.env } });
    if (losePreparation && input.args.includes('--intent-to-add'))
      throw new Error('Unconfirmed staging reply');
    return result;
  });

  const args = { paths: ['new.txt'], message: 'Interrupted new file' };
  expect(await deliver.commit(context, args)).toMatchObject({ status: 'partial' });
  const before = intents.at(-1);
  if (!before || before.action !== 'commit') throw new Error('Commit intent missing');
  expect(await deliver.reconcileCommit(context, before)).toMatchObject({ status: 'unknown' });
  expect(git('diff', '--name-only')).toBe('new.txt');

  losePreparation = false;
  expect(await deliver.commit(context, args)).toMatchObject({ status: 'blocked', retryable: true });
  const after = intents.at(-1);
  if (!after || after.action !== 'commit') throw new Error('Commit intent missing');
  expect(after.indexDigest).not.toBe(before.indexDigest);
  expect(await deliver.reconcileCommit(context, after)).toMatchObject({
    status: 'blocked',
    retryable: true,
  });
});
