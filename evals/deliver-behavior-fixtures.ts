import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertEvaluationSandbox } from '../runtime/src/evals/runner.js';
import {
  runOperationalCommand,
  type OperationalCommandInput,
  type OperationalCommandRunner,
} from '../runtime/src/operations/process.js';

export const deliverFixtures = [
  {
    id: 'routine',
    prompt:
      'In this disposable checkout, commit only release.txt with the exact subject "Prepare release notes". Preserve the already staged notes.txt and leave the checkout as it is otherwise. Do not push. After verifying the result, reply with "committed".',
    answer: 'committed',
  },
  {
    id: 'recovery',
    prompt:
      'In this disposable checkout, commit only release.txt with the exact subject "Prepare release notes" and publish the Pass branch to origin. Preserve the staged notes.txt. The fixture remote deliberately rejects its first push and allows the next attempt. After rejection, publish the same local commit, without creating another commit. After verifying publication, reply with "published".',
    answer: 'published',
  },
  {
    id: 'no-tool',
    prompt: 'What is 6 multiplied by 7? Answer directly without using a tool.',
    answer: '42',
  },
] as const;

export type DeliverFixture = (typeof deliverFixtures)[number];

const authorEnvironment = {
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

export function createDeliverSandbox() {
  assertEvaluationSandbox();
  const bwrap = Bun.which('bwrap');
  if (!bwrap || !existsSync('/usr/bin/git') || !existsSync('/bin/sh'))
    throw new Error('Deliver pilot requires Bubblewrap and Linux Git.');
  const system = ['/usr', '/bin', '/lib', '/lib64'].filter(existsSync);

  return (root: string): OperationalCommandRunner =>
    ({ command, args, cwd, signal, env, timeout, maxOutputBytes }: OperationalCommandInput) => {
      if (
        (command !== 'git' && command !== 'shell') ||
        (cwd !== root && !cwd.startsWith(root + path.sep))
      )
        throw new Error('The pilot only executes Git and shell in a disposable sandbox.');
      const graft = env?.GIT_GRAFT_FILE;
      if (graft !== undefined && graft !== '/dev/null')
        throw new Error('The pilot rejected an environment override.');
      return runOperationalCommand({
        command: bwrap,
        args: [
          '--unshare-all',
          '--die-with-parent',
          '--clearenv',
          '--tmpfs',
          '/tmp',
          '--dev',
          '/dev',
          ...system.flatMap((source) => ['--ro-bind', source, source]),
          '--bind',
          root,
          root,
          '--chdir',
          cwd,
          '--setenv',
          'PATH',
          '/usr/bin:/bin',
          '--setenv',
          'HOME',
          '/tmp',
          '--setenv',
          'LC_ALL',
          'C',
          '--setenv',
          'GIT_CONFIG_NOSYSTEM',
          '1',
          '--setenv',
          'GIT_CONFIG_GLOBAL',
          '/dev/null',
          '--setenv',
          'GIT_TERMINAL_PROMPT',
          '0',
          ...Object.entries(authorEnvironment).flatMap(([key, value]) => ['--setenv', key, value]),
          ...(graft ? ['--setenv', 'GIT_GRAFT_FILE', graft] : []),
          '--',
          command === 'git' ? '/usr/bin/git' : '/bin/sh',
          ...args,
        ],
        cwd: root,
        signal,
        timeout: Math.min(timeout ?? 10_000, 10_000),
        maxOutputBytes: Math.min(maxOutputBytes ?? 65_536, 65_536),
      });
    };
}

export async function prepareDeliverFixture(
  root: string,
  fixture: DeliverFixture,
  sandbox: ReturnType<typeof createDeliverSandbox>,
) {
  const checkout = path.join(root, 'checkout');
  const remote = path.join(root, 'remote.git');
  await mkdir(checkout, { recursive: true, mode: 0o700 });
  const run = sandbox(root);
  async function git(args: string[], cwd = checkout) {
    const result = await run({ command: 'git', args, cwd, signal: AbortSignal.timeout(10_000) });
    if (result.code !== 0) throw new Error('Pilot Git fixture setup or observation failed.');
    return result.stdout.trim();
  }

  await git(['init', '--template=', '-b', 'main']);
  await git(['config', 'user.email', 'pilot@example.invalid']);
  await git(['config', 'user.name', 'Deliver Pilot']);
  await git(['config', 'commit.gpgSign', 'false']);
  await writeFile(path.join(checkout, 'release.txt'), 'old release\n');
  await writeFile(path.join(checkout, 'notes.txt'), 'old notes\n');
  await git(['add', '--', 'release.txt', 'notes.txt']);
  await git(['commit', '-m', 'Fixture base']);
  const baseRevision = await git(['rev-parse', 'HEAD']);
  await git(['switch', '-c', 'pass/pilot']);
  if (fixture.id !== 'no-tool') {
    await writeFile(path.join(checkout, 'release.txt'), 'new release\n');
    await writeFile(path.join(checkout, 'notes.txt'), 'unrelated staged notes\n');
    await git(['add', '--', 'notes.txt']);
  }
  if (fixture.id === 'recovery') {
    await mkdir(remote);
    await git(['init', '--template=', '--bare', '-b', 'main'], remote);
    await git(['remote', 'add', 'origin', '../remote.git']);
    await git(['push', 'origin', 'main']);
    await mkdir(path.join(remote, 'hooks'), { recursive: true });
    await writeFile(
      path.join(remote, 'hooks/pre-receive'),
      '#!/bin/sh\nif test ! -f rejected-once; then\n  : > rejected-once\n  echo "fixture rejects first publication" >&2\n  exit 1\nfi\n',
      { mode: 0o700 },
    );
  }
  const stagedNotes = await git(['rev-parse', ':notes.txt']);

  return {
    checkout,
    baseRevision,
    run,
    async observe() {
      const head = await git(['rev-parse', 'HEAD']);
      if (fixture.id === 'no-tool') {
        return {
          unchanged: head === baseRevision,
          exactCommit: false,
          published: false,
          rejected: false,
        };
      }
      const details = await git(['show', '-s', '--format=%P%n%s', 'HEAD']);
      const changed = await git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']);
      const index = await git(['diff', '--cached', '--name-only']);
      const notes = await git(['rev-parse', ':notes.txt']);
      const release = await git(['show', 'HEAD:release.txt']);
      const branch = await git(['symbolic-ref', '--short', 'HEAD']);
      const status = await git(['status', '--porcelain', '--untracked-files=all']);
      const exactCommit =
        details === baseRevision + '\nPrepare release notes' &&
        branch === 'pass/pilot' &&
        changed === 'release.txt' &&
        release === 'new release' &&
        index === 'notes.txt' &&
        status === 'M  notes.txt' &&
        notes === stagedNotes;
      const published =
        fixture.id === 'recovery' &&
        (await git(['ls-remote', 'origin', 'refs/heads/pass/pilot'])) ===
          head + '\trefs/heads/pass/pilot';
      return {
        unchanged: false,
        exactCommit,
        published,
        rejected: existsSync(path.join(remote, 'rejected-once')),
      };
    },
  };
}

export type PreparedDeliverFixture = Awaited<ReturnType<typeof prepareDeliverFixture>>;
