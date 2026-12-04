import { expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  managedDeliverTool,
  worktreeRetirementRunner,
} from '../../../runtime/src/integrations/deliver-runtime.js';
import { worktreeIncarnation } from '../../../runtime/src/integrations/pass-worktree-preparation.js';
import { SessionWorktrees } from '../../../runtime/src/integrations/session-worktrees.js';
import type {
  DeliverBinding,
  DeliverRecord,
} from '../../../runtime/src/operations/deliver-service.js';
import { archiveAndRetireWorktree } from '../../../runtime/src/integrations/worktree-retirement.js';

async function fixture() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-retirement-'));
  const repositoryRoot = path.join(root, 'repository');
  const checkout = path.join(root, 'linked checkout');
  await mkdir(repositoryRoot);
  const gitAt = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd();
  const git = (...args: string[]) => gitAt(repositoryRoot, ...args);
  git('init', '-b', 'main');
  await writeFile(path.join(repositoryRoot, '.gitignore'), 'ignored/\n');
  await writeFile(path.join(repositoryRoot, 'tracked.txt'), 'original\n');
  await writeFile(path.join(repositoryRoot, 'deleted.txt'), 'delete me\n');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--no-gpg-sign',
    '-m',
    'Fixture base',
  );
  git('worktree', 'add', '-b', 'historical', checkout);
  await writeFile(path.join(checkout, 'tracked.txt'), 'staged\n');
  await writeFile(path.join(checkout, 'binary'), Buffer.from([255, 0, 187]));
  gitAt(checkout, 'add', '--', 'tracked.txt', 'binary');
  await writeFile(path.join(checkout, 'tracked.txt'), 'unstaged\n');
  await rm(path.join(checkout, 'deleted.txt'));
  await writeFile(path.join(checkout, 'untracked.txt'), 'untracked\n');
  await mkdir(path.join(checkout, 'ignored'));
  await writeFile(path.join(checkout, 'ignored', 'notes'), 'ignored\n');
  const run = worktreeRetirementRunner(repositoryRoot, checkout);
  const cleanUp = () => rm(root, { recursive: true, force: true });
  const retire = (overrides: Partial<Parameters<typeof archiveAndRetireWorktree>[0]> = {}) =>
    archiveAndRetireWorktree({
      repositoryRoot,
      checkout,
      run,
      signal: AbortSignal.timeout(10_000),
      ...overrides,
    });
  return { root, repositoryRoot, checkout, git, gitAt, run, retire, cleanUp };
}

test('native retirement preserves the branch and restores staged and working changes at the recorded revision', async () => {
  const f = await fixture();
  try {
    await symlink('tracked.txt', path.join(f.checkout, 'link'));
    const processReports = new SessionWorktrees(process.env.PATH ?? '');
    const request = { agentId: 'native', workspaceRoot: f.repositoryRoot };
    await processReports.register(request, f.checkout);
    expect((await processReports.read(request)).resolution).toMatchObject({
      kind: 'assigned',
      path: f.checkout,
    });
    const status = f.gitAt(f.checkout, 'status', '--porcelain', '--ignored');
    const staged = f.gitAt(f.checkout, 'diff', '--cached', '--binary');
    const unstaged = f.gitAt(f.checkout, 'diff', '--binary');
    const native = spawnSync(
      process.execPath,
      [path.resolve('runtime/src/main.ts'), 'worktree-retire', f.repositoryRoot, f.checkout],
      { cwd: f.repositoryRoot, encoding: 'utf8' },
    );
    expect(native.stderr).toBe('');
    expect(native.status).toBe(0);
    const result = JSON.parse(native.stdout);
    expect(result).toMatchObject({
      removed: true,
      branch: 'historical',
      revision: f.git('rev-parse', 'historical'),
    });
    const archive = result.archive as string;
    expect(archive.startsWith(f.root + path.sep)).toBe(true);
    expect(f.git('worktree', 'list', '--porcelain')).not.toContain(f.checkout);
    await expect(realpath(f.checkout)).rejects.toThrow();
    expect((await processReports.read(request)).resolution.kind).toBe('invalid');
    await processReports.clear(request, f.checkout);
    expect((await processReports.read(request)).resolution).toMatchObject({
      kind: 'original',
      path: f.repositoryRoot,
    });
    expect(JSON.parse(await readFile(path.join(archive, 'manifest.json'), 'utf8'))).toMatchObject({
      checkout: f.checkout,
      revision: result.revision,
      branch: 'historical',
    });

    const recovery = path.join(f.root, 'restored');
    f.git('worktree', 'add', '--no-checkout', '-b', 'restored', recovery, result.revision);
    f.gitAt(recovery, 'read-tree', result.revision);
    f.gitAt(recovery, 'apply', '--cached', path.join(archive, 'staged.patch'));
    await cp(path.join(archive, 'checkout'), recovery, { recursive: true, verbatimSymlinks: true });
    expect(f.gitAt(recovery, 'status', '--porcelain', '--ignored')).toBe(status);
    expect(f.gitAt(recovery, 'diff', '--cached', '--binary')).toBe(staged);
    expect(f.gitAt(recovery, 'diff', '--binary')).toBe(unstaged);
    expect(await readFile(path.join(recovery, 'ignored', 'notes'), 'utf8')).toBe('ignored\n');
    expect(await readFile(path.join(recovery, 'untracked.txt'), 'utf8')).toBe('untracked\n');
    expect(await readFile(path.join(recovery, 'link'), 'utf8')).toBe('unstaged\n');
    expect(await readFile(path.join(recovery, 'binary'))).toEqual(Buffer.from([255, 0, 187]));
  } finally {
    await f.cleanUp();
  }
});

test('a late write prevents retirement and survives in the original registered checkout', async () => {
  const f = await fixture();
  try {
    const result = await f.retire({
      async beforeMove() {
        await writeFile(path.join(f.checkout, 'tracked.txt'), 'late save\n');
        return true;
      },
    });
    expect(result).toMatchObject({ removed: false, blocker: expect.stringContaining('changed') });
    expect(result.archive).toBeUndefined();
    expect(f.git('worktree', 'list', '--porcelain')).toContain(f.checkout);
    expect(await readFile(path.join(f.checkout, 'tracked.txt'), 'utf8')).toBe('late save\n');
  } finally {
    await f.cleanUp();
  }
});

test('an incomplete patch or a managed release denial preserves the checkout', async () => {
  const f = await fixture();
  try {
    const incomplete = await f.retire({
      async run(input) {
        const observed = await f.run(input);
        return input.args.includes('--cached') && input.args.includes('diff')
          ? { ...observed, stdout: '' }
          : observed;
      },
    });
    expect(incomplete).toMatchObject({
      removed: false,
      blocker: 'The archived patch does not reproduce the staged changes.',
    });
    const denied = await f.retire({ beforeMove: async () => false });
    expect(denied).toMatchObject({
      removed: false,
      blocker: 'The managed checkout is no longer eligible for release.',
    });
    expect(f.git('worktree', 'list', '--porcelain')).toContain(f.checkout);
    expect(f.gitAt(f.checkout, 'show', ':tracked.txt')).toBe('staged');
    expect(await readFile(path.join(f.checkout, 'tracked.txt'), 'utf8')).toBe('unstaged\n');
  } finally {
    await f.cleanUp();
  }
});

test('checked Git removal of a locked checkout fails and restores its files and registration', async () => {
  const f = await fixture();
  try {
    f.git('worktree', 'lock', '--reason', 'Fixture lock', f.checkout);
    const result = await f.retire();
    expect(result).toMatchObject({ removed: false, blocker: 'Git worktree remove failed.' });
    expect(result.archive).toBeUndefined();
    expect(f.git('worktree', 'list', '--porcelain')).toContain('locked Fixture lock');
    expect(await readFile(path.join(f.checkout, 'tracked.txt'), 'utf8')).toBe('unstaged\n');
    expect(f.gitAt(f.checkout, 'show', ':tracked.txt')).toBe('staged');
  } finally {
    await f.cleanUp();
  }
});

test('managed abandonment keeps the association on failure and records it only after Git removal', async () => {
  const f = await fixture();
  try {
    const operationId = randomUUID();
    const gitDirectory = f.git('rev-parse', '--absolute-git-dir');
    const binding: DeliverBinding = {
      sessionId: 'session',
      agentId: 'agent',
      passId: 'pass',
      taskId: 'task',
      planId: 'plan',
      phase: 'abandoned',
      repositoryRoot: f.repositoryRoot,
      repositoryIdentity: gitDirectory,
      gitDirectory,
      worktree: f.checkout,
      worktreeIncarnation: worktreeIncarnation(f.checkout),
      branch: 'historical',
      baseRevision: f.git('rev-parse', 'historical'),
      targetBranch: 'main',
    };
    let record: DeliverRecord = {
      ...binding,
      id: operationId,
      action: 'abandon',
      startedAt: new Date().toISOString(),
      checkpoint: { step: 'publication-observed' },
      outcome: { status: 'success' },
    };
    let released = false;
    let idle = false;
    const tool = managedDeliverTool(
      () => ({
        async finishAbandonedCheckout() {
          expect(f.git('worktree', 'list', '--porcelain')).not.toContain(f.checkout);
          released = true;
        },
        async requireAbandonedCheckoutIdle() {
          return idle;
        },
        deliverBinding: () => ({ ...binding, worktreeRetired: released }),
        deliverJournal: () => [record],
        saveDeliverRecord(_binding, updated) {
          record = updated;
        },
        retireDeliverDocuments() {},
        async requireDeliverCleanup() {
          throw new Error('Unexpected cleanup.');
        },
        async confirmDeliverCheckoutRemoval() {
          throw new Error('Unexpected cleanup.');
        },
        async finishDeliverCleanup() {},
        deliverIntegration: () => undefined,
        async deliverPublicationDocument() {
          return undefined;
        },
        async prepareDeliverCheckout() {},
        async observeDeliverCheckout() {
          return false;
        },
        deliverVerification: () => undefined,
        recordDeliverIntegration() {},
        deliveryScopes: () => [],
      }),
      f.root,
    );
    const recover = () =>
      tool.execute(
        { action: 'recover', operationId },
        {
          agentId: binding.agentId,
          sessionId: binding.sessionId,
          workspaceRoot: f.repositoryRoot,
          workspaceFileAccess: false,
          signal: AbortSignal.timeout(10_000),
        },
      );

    const denied = await recover();
    expect(denied).toMatchObject({
      status: 'success',
      worktreeRetired: false,
      retirement: { removed: false, blocker: 'The managed checkout is not eligible for release.' },
    });
    expect(released).toBe(false);
    expect(f.git('worktree', 'list', '--porcelain')).toContain(f.checkout);
    idle = true;
    const finished = await recover();
    expect(finished).toMatchObject({
      status: 'success',
      worktreeRetired: true,
      retirement: { removed: true, associationReleased: true, branch: binding.branch },
    });
    expect(released).toBe(true);
    expect(f.git('rev-parse', binding.branch)).toBe(binding.baseRevision);
    expect(record.outcome.retirement).toEqual(finished.retirement);
    expect((await recover()).retirement).toEqual(finished.retirement);
  } finally {
    await f.cleanUp();
  }
});

test('intent to add cannot silently become a staged empty file', async () => {
  const f = await fixture();
  try {
    f.gitAt(f.checkout, 'add', '-N', 'untracked.txt');
    const before = f.gitAt(f.checkout, 'status', '--porcelain', '--ignored');
    const result = await f.retire();
    expect(result).toMatchObject({
      removed: false,
      blocker: 'The archived patch does not reproduce the staged changes.',
    });
    expect(f.gitAt(f.checkout, 'status', '--porcelain', '--ignored')).toBe(before);
  } finally {
    await f.cleanUp();
  }
});

test('losing the original Git registration during retirement keeps the verified staged archive', async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const result = await f.retire({
      async run(input) {
        if (input.args.includes('worktree') && input.args.includes('list') && ++calls === 2)
          f.git('worktree', 'prune', '--expire', 'now');
        return f.run(input);
      },
    });
    expect(result.removed).toBe(false);
    expect(result.blocker).toContain('archive was kept');
    expect(result.archive).toBeDefined();
    await expect(realpath(f.checkout)).rejects.toThrow();
    expect(await readFile(path.join(result.archive!, 'staged.patch'), 'utf8')).toContain('+staged');
    expect(await readFile(path.join(result.archive!, 'checkout', 'tracked.txt'), 'utf8')).toBe(
      'unstaged\n',
    );
  } finally {
    await f.cleanUp();
  }
});

test('Git cannot overwrite the linked index during checked removal', async () => {
  const f = await fixture();
  try {
    const index = f.gitAt(f.checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    let checked = false;
    const result = await f.retire({
      async run(input) {
        if (input.args.includes('worktree') && input.args.includes('remove')) {
          const competing = spawnSync('git', ['read-tree', 'HEAD'], {
            cwd: f.repositoryRoot,
            env: { ...process.env, GIT_INDEX_FILE: index },
            encoding: 'utf8',
          });
          expect(competing.status).not.toBe(0);
          expect(competing.stderr).toContain('index.lock');
          checked = true;
        }
        return f.run(input);
      },
    });
    expect(checked).toBe(true);
    expect(result.removed).toBe(true);
    await expect(realpath(index + '.lock')).rejects.toThrow();
  } finally {
    await f.cleanUp();
  }
});
