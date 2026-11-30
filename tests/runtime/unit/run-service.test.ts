import { expect, test } from 'bun:test';
import {
  createRunService,
  type RunBinding,
  type RunRecord,
} from '../../../runtime/src/operations/run-service.js';
import { OperationalCommandError } from '../../../runtime/src/operations/process.js';
import type { ToolContext } from '../../../runtime/src/tools/types.js';

const binding: RunBinding = {
  sessionId: 'session',
  passId: 'pass',
  taskId: 'task',
  agentId: 'native',
  worktree: '/authorized',
  worktreeIncarnation: 'identity',
};
const context: ToolContext = {
  agentId: binding.agentId,
  sessionId: binding.sessionId,
  workspaceRoot: '/untrusted-selection',
  workspaceFileAccess: false,
  signal: new AbortController().signal,
};

function fixture(overrides: Partial<Parameters<typeof createRunService>[0]> = {}) {
  const records = new Map<string, RunRecord>();
  const captures = new Map<string, { stdout: string; stderr: string }>();
  const options: Parameters<typeof createRunService>[0] = {
    authorize(caller) {
      return {
        binding: { ...binding, agentId: caller.agentId },
        async execute() {
          return { code: 0, stdout: 'bounded', stderr: '' };
        },
      };
    },
    async tasks() {
      return { tasks: [{ id: 'just:lint' }] };
    },
    async plan(owner, request) {
      return {
        profile: 'project',
        steps: [request.argv ?? ['just', request.task ?? 'lint']],
        cwd: owner.worktree,
        env: { PATH: '/bin' },
        maxOutputBytes: 16_000,
        timeoutMs: 2000,
      };
    },
    records: () => [...records.values()],
    save(_binding, record) {
      records.set(record.id, record);
    },
    async writeLogs(run, output) {
      captures.set(run, { stdout: output.stdout, stderr: output.stderr });
    },
    async readLogs(run) {
      return { output: captures.get(run) };
    },
    summarize: () => ({}),
    ...overrides,
  };
  return { ...createRunService(options), options, records, captures };
}

test('Run uses only the bound execution port and scopes status and logs to the owner', async () => {
  const service = fixture({
    authorize(caller) {
      return {
        binding: { ...binding, agentId: caller.agentId },
        async execute(input) {
          expect(input.cwd).toBe(binding.worktree);
          expect(input.command).toBe('printf');
          expect(input.args).toEqual(['; literal', '$literal']);
          return { code: 0, stdout: 'stdout', stderr: 'stderr' };
        },
      };
    },
  });
  const done = await service.invoke(
    { action: 'exec', argv: ['printf', '; literal', '$literal'] },
    context,
  );
  expect(done).toMatchObject({ status: 'success', exitCode: 0, logs: done.run });
  expect(await service.invoke({ action: 'logs', run: done.run }, context)).toMatchObject({
    status: 'success',
    output: { stdout: 'stdout', stderr: 'stderr' },
  });
  expect(
    await service.invoke({ action: 'logs', run: done.run }, { ...context, agentId: 'other' }),
  ).toMatchObject({ status: 'blocked', code: 'RUN_NOT_FOUND' });
});

test('a caller wait timeout preserves the background run and cancellation records its outcome', async () => {
  const service = fixture({
    authorize() {
      return {
        binding,
        execute({ signal }) {
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      };
    },
  });
  const started = await service.invoke({ action: 'exec', task: 'lint', background: true }, context);
  expect(started.status).toBe('running');
  const waiting = await service.invoke({ action: 'wait', run: started.run, timeout: 1 }, context);
  expect(waiting).toMatchObject({ status: 'running', code: 'RUN_WAIT_DEADLINE' });
  expect(await service.invoke({ action: 'cancel', run: started.run }, context)).toMatchObject({
    status: 'failure',
    code: 'RUN_CANCELLED',
  });
});

test('native background Run reports running only after the native admission receipt', async () => {
  const accept = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const waitingForAdmission = Promise.withResolvers<void>();
  const service = fixture({
    authorize() {
      return {
        binding,
        nativeAdmission: true,
        async execute({ onStarted }) {
          waitingForAdmission.resolve();
          await accept.promise;
          onStarted?.();
          await finish.promise;
          return { code: 0, stdout: '', stderr: '' };
        },
      };
    },
  });
  let answered = false;
  const launch = service.invoke({ action: 'exec', task: 'lint', background: true }, context);
  void launch.then(() => {
    answered = true;
  });
  try {
    await waitingForAdmission.promise;
    expect(answered).toBe(false);
    accept.resolve();
    expect(await launch).toMatchObject({ status: 'running' });
  } finally {
    accept.resolve();
    finish.resolve();
  }
});

test('only explicit retryable declarations with a known unchanged invocation can retry', async () => {
  let contextFingerprint = 'initial';
  let runs = 0;
  const service = fixture({
    authorize: () => ({
      binding,
      async execute() {
        runs++;
        return { code: 1, stdout: '', stderr: 'a known failure' };
      },
    }),
    async plan() {
      return {
        cwd: binding.worktree,
        steps: [['just', 'lint']],
        profile: 'project',
        env: {},
        timeoutMs: 1000,
        maxOutputBytes: 1000,
        retryable: true,
        contextFingerprint,
      };
    },
  });
  const result = await service.invoke({ action: 'exec', task: 'lint' }, context);
  expect(result).toMatchObject({ status: 'failure', exitCode: 1 });
  contextFingerprint = 'changed';
  expect(await service.invoke({ action: 'retry', run: result.run }, context)).toMatchObject({
    status: 'blocked',
    code: 'RUN_RETRY_CONTEXT_CHANGED',
    changes: ['context'],
  });
  expect(runs).toBe(1);
  contextFingerprint = 'initial';
  expect(await service.invoke({ action: 'retry', run: result.run }, context)).toMatchObject({
    status: 'failure',
    exitCode: 1,
  });
  expect(runs).toBe(2);
});

test('restart reconciliation preserves uncertainty and retains bounded interrupted output', async () => {
  const service = fixture({
    authorize: () => ({
      binding,
      async execute(input) {
        input.capturePartial?.({ stdout: 'prior output', stderr: '' });
        throw new OperationalCommandError('timeout');
      },
    }),
  });
  const result = await service.invoke({ action: 'exec', argv: ['fixture'] }, context);
  expect(result).toMatchObject({ status: 'failure', code: 'RUN_DEADLINE_EXCEEDED' });
  expect(service.captures.get(result.run!)).toEqual({ stdout: 'prior output', stderr: '' });
  const observed = service.records.get(result.run!);
  if (!observed) throw new Error('The run journal is missing.');
  service.records.set(observed.id, { ...observed, state: 'running' });
  const restarted = createRunService(service.options);
  expect(await restarted.invoke({ action: 'status', run: observed.id }, context)).toMatchObject({
    status: 'unknown',
    code: 'RUN_INTERRUPTED_WITHOUT_RESULT',
  });
  expect(await restarted.invoke({ action: 'retry', run: observed.id }, context)).toMatchObject({
    status: 'blocked',
    code: 'RUN_RETRY_NOT_ALLOWED',
  });
});

test('bounded retained output preserves an independently confirmed exit', async () => {
  const service = fixture({
    authorize: () => ({
      binding,
      async execute() {
        return { code: 0, stdout: 'bounded prefix', stderr: '', truncated: true };
      },
    }),
  });
  expect(await service.invoke({ action: 'exec', argv: ['fixture'] }, context)).toMatchObject({
    status: 'success',
    exitCode: 0,
    outputTruncated: true,
  });
});

test('preparation has one mutation owner for the same physical environment', async () => {
  const finish = Promise.withResolvers<void>();
  const service = fixture({
    authorize: () => ({
      binding,
      async execute() {
        await finish.promise;
        return { code: 0, stdout: '', stderr: '' };
      },
    }),
    async plan() {
      return {
        cwd: binding.worktree,
        steps: [['uv', 'sync', '--locked']],
        profile: 'project',
        env: {},
        timeoutMs: 1000,
        maxOutputBytes: 1000,
        mutationKey: 'physical-project-environment',
      };
    },
  });
  const first = await service.invoke({ action: 'prepare_env', background: true }, context);
  try {
    expect(
      await service.invoke({ action: 'prepare_env', background: true }, context),
    ).toMatchObject({
      status: 'blocked',
      code: 'RUN_ENVIRONMENT_BUSY',
    });
  } finally {
    finish.resolve();
  }
  expect(
    await service.invoke({ action: 'wait', run: first.run, timeout: 1 }, context),
  ).toMatchObject({
    status: 'success',
  });
});
