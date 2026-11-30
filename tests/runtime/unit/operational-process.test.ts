import { expect, test } from 'bun:test';
import { runOperationalCommand } from '../../../runtime/src/operations/process.js';

const command = {
  command: process.execPath,
  cwd: process.cwd(),
  signal: new AbortController().signal,
};

test('captures both streams and returns a nonzero exit with only the supplied environment', async () => {
  const result = await runOperationalCommand({
    ...command,
    env: { LTCOOK_PROCESS_FIXTURE: 'fixture' },
    args: [
      '-e',
      'process.stdout.write(process.env.LTCOOK_PROCESS_FIXTURE); ' +
        'process.stderr.write(String(process.env.PATH)); process.exitCode = 7;',
    ],
  });
  expect(result).toEqual({ code: 7, stdout: 'fixture', stderr: 'undefined' });
});

test('distinguishes launch errors and redacts the executable and arguments', async () => {
  const result = runOperationalCommand({
    ...command,
    command: `${process.execPath}.unavailable-test-command`,
    args: ['private-fixture-input'],
  });
  await expect(result).rejects.toMatchObject({
    code: 'spawn-failed',
    message: 'The operation process could not start.',
  });
});

test('enforces a shared limit across stdout and stderr', async () => {
  await expect(
    runOperationalCommand({
      ...command,
      args: ['-e', 'process.stdout.write("abc"); process.stderr.write("def");'],
      maxOutputBytes: 5,
    }),
  ).rejects.toMatchObject({ code: 'output-limit' });
});

test('reports deadline expiry independently of cancellation', async () => {
  await expect(
    runOperationalCommand({
      ...command,
      args: ['-e', 'setInterval(() => {}, 1_000);'],
      timeout: 50,
    }),
  ).rejects.toMatchObject({ code: 'timeout' });

  const cancel = new AbortController();
  const running = runOperationalCommand({
    ...command,
    args: ['-e', 'setInterval(() => {}, 1_000);'],
    signal: cancel.signal,
  });
  cancel.abort('private-fixture-reason');
  await expect(running).rejects.toMatchObject({
    code: 'cancelled',
    message: 'The operation process was cancelled.',
  });
});

test('reports an already cancelled request before trying to start its command', async () => {
  await expect(
    runOperationalCommand({
      ...command,
      command: `${process.execPath}.unavailable-test-command`,
      args: [],
      signal: AbortSignal.abort(),
    }),
  ).rejects.toMatchObject({ code: 'cancelled' });
});

test.skipIf(process.platform === 'win32')(
  'does not report a numeric exit after a signal',
  async () => {
    await expect(
      runOperationalCommand({
        ...command,
        args: ['-e', 'process.kill(process.pid, "SIGKILL");'],
      }),
    ).rejects.toMatchObject({ code: 'interrupted' });
  },
);
