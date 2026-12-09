import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  beginPassWorktree,
  preparePassWorktree,
} from '../../../runtime/src/integrations/pass-worktree-preparation.js';

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function repository() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ltcook-pass-worktree-')));
  fixtures.push(root);
  const main = join(root, 'ltcook');
  mkdirSync(main);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(main, 'init', '-q', '-b', 'main');
  git(
    main,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-q',
    '--no-gpg-sign',
    '--allow-empty',
    '-m',
    'Fixture',
  );
  return { root, main, git, startRevision: git(main, 'rev-parse', 'HEAD') };
}

test('creates a Pass checkout at a worktree root path with missing branch directories', async () => {
  const { root, main, git, startRevision } = repository();
  const branch = 'feat/central-worktrees';
  const checkout = join(root, '_WORKTREES', 'ltcook', branch);
  const record = await beginPassWorktree(main, 'pass-checkout', {
    kind: 'create',
    path: checkout,
    branch,
    startRevision,
    targetBranch: 'main',
  });

  const prepared = await preparePassWorktree(main, record);

  expect(prepared.state).toBe('ready');
  expect(git(main, 'worktree', 'list', '--porcelain')).toContain(`worktree ${checkout}\n`);
  expect(git(checkout, 'branch', '--show-current')).toBe(branch);
});

test('rejects a Pass checkout below a symbolic link or a file', async () => {
  const { root, main, startRevision } = repository();
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(root, 'linked'));
  writeFileSync(join(root, 'file'), '');
  for (const parent of ['linked', 'file'])
    await expect(
      beginPassWorktree(main, 'pass-checkout', {
        kind: 'create',
        path: join(root, parent, 'ltcook', 'feat', 'x'),
        branch: 'feat/x',
        startRevision,
        targetBranch: 'main',
      }),
    ).rejects.toThrow('An approved Pass needs a distinct canonical checkout and branch');
});
