import { expect, test } from 'bun:test';
import {
  createDeliverService,
  type DeliverBinding,
  type DeliverRecord,
  type DeliverServiceOptions,
} from '../../../runtime/src/operations/deliver-service.js';
import type { ToolContext } from '../../../runtime/src/tools/types.js';

const head = 'a'.repeat(40);
const binding: DeliverBinding = {
  sessionId: 'session',
  agentId: 'agent',
  passId: 'pass',
  taskId: 'task',
  repositoryRoot: '/repository',
  repositoryIdentity: 'repository-object',
  worktree: '/worktree',
  branch: 'pass/delivery',
  baseRevision: head,
  targetBranch: 'main',
};
const context: ToolContext = {
  sessionId: binding.sessionId,
  agentId: binding.agentId,
  workspaceRoot: '/untrusted-ui-selection',
  workspaceFileAccess: false,
  signal: new AbortController().signal,
};

function fixture(overrides: Partial<DeliverServiceOptions> = {}) {
  const journal = new Map<string, DeliverRecord>();
  const options: DeliverServiceOptions = {
    async run() {
      throw new Error('Unexpected subprocess call.');
    },
    authorize: () => binding,
    records: () => [...journal.values()],
    save(_binding, record) {
      journal.set(record.id, record);
    },
    remote: () => undefined,
    async prepare() {
      return { status: 'success' };
    },
    async verify() {
      return { result: { status: 'blocked' } };
    },
    async recordIntegration() {},
    async cleanup() {
      return { status: 'blocked' };
    },
    ...overrides,
  };
  return { journal, options, deliver: createDeliverService(options) };
}

test('rechecks the complete binding before preparing and preserves untrusted UI selection', async () => {
  let preparations = 0;
  const { deliver, journal } = fixture({
    authorize(_caller, _action, original) {
      return original ? { ...binding, taskId: 'changed-task' } : binding;
    },
    async prepare() {
      preparations++;
      return { status: 'success' };
    },
  });
  const result = await deliver({ action: 'prepare' }, context);
  expect(result.status).toBe('blocked');
  expect(preparations).toBe(0);
  expect(journal.size).toBe(0);
});

test('serializes competing delivery mutations before their first side effect', async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { deliver, journal } = fixture({
    async prepare(actual) {
      expect(actual.worktree).toBe('/worktree');
      started.resolve();
      await finish.promise;
      return { status: 'success' };
    },
  });
  const first = deliver({ action: 'prepare' }, context);
  await started.promise;
  try {
    expect(await deliver({ action: 'prepare' }, context)).toEqual({
      status: 'pending',
      code: 'DELIVERY_REPOSITORY_BUSY',
    });
    expect([...journal.values()][0]?.outcome.status).toBe('pending');
  } finally {
    finish.resolve();
  }
  expect((await first).status).toBe('success');
});

test('reconciles an interrupted preparation against durable state without replay', async () => {
  let preparations = 0;
  let observed = 0;
  const { deliver, journal, options } = fixture({
    async prepare() {
      preparations++;
      throw new Error('Private fixture output');
    },
    async observePrepare() {
      observed++;
      return { status: 'success' };
    },
  });
  const interrupted = await deliver({ action: 'prepare' }, context);
  expect(interrupted.status).toBe('unknown');
  const operationId = interrupted.operationId!;
  expect(journal.get(operationId)?.checkpoint.step).toBe('prepare');
  expect(JSON.stringify([...journal.values()])).not.toContain('Private fixture output');

  const restarted = createDeliverService(options);
  expect(await restarted({ action: 'prepare' }, context)).toEqual({
    status: 'blocked',
    code: 'DELIVERY_RECOVERY_REQUIRED',
    operationId,
  });
  expect(await restarted({ action: 'recover', operationId }, context)).toEqual({
    status: 'success',
    operationId,
  });
  expect(journal.get(operationId)?.outcome.status).toBe('success');
  expect(preparations).toBe(1);
  expect(observed).toBe(1);
});

test('keeps recovery scoped to the authorized Pass', async () => {
  const { deliver, options } = fixture({
    async prepare() {
      throw new Error('Interrupted');
    },
  });
  const first = await deliver({ action: 'prepare' }, context);
  const otherPass = createDeliverService({
    ...options,
    authorize: () => ({ ...binding, passId: 'different-pass' }),
  });
  expect(await otherPass({ action: 'recover', operationId: first.operationId }, context)).toEqual({
    status: 'blocked',
    code: 'DELIVERY_OPERATION_NOT_FOUND',
  });
});

test('retains the verified commit when its optional push is separately denied', async () => {
  const committed = 'b'.repeat(40);
  let current = head;
  let pushes = 0;
  let commits = 0;
  const { deliver, journal } = fixture({
    remote: () => ({ remote: 'origin', repository: 'owner/repo' }),
    authorize(_caller, action, _expected, mutation) {
      if (action === 'push' && mutation) throw new Error('Push is not approved');
      return binding;
    },
    async run({ args }) {
      if (args.includes('push')) {
        pushes++;
        throw new Error('Unexpected push');
      }
      if (args.includes('commit')) {
        commits++;
        current = committed;
      }
      if (args.includes('config')) return { code: 1, stdout: '', stderr: '' };
      if (args.includes('ls-remote')) return { code: 2, stdout: '', stderr: '' };
      let stdout = '';
      if (args.includes('--show-toplevel')) stdout = binding.worktree;
      else if (args.includes('symbolic-ref')) stdout = `refs/heads/${binding.branch}`;
      else if (args.includes('--git-path')) stdout = '/worktree/.git/absent-operation-marker';
      else if (args.includes('rev-parse')) stdout = current;
      else if (args.includes('status')) stdout = ' M change.txt\0';
      else if (args.includes('--format=%P')) stdout = head;
      else if (args.includes('--format=%B')) stdout = 'Change one file\n';
      else if (args.includes('diff-tree')) stdout = 'change.txt\0';
      return { code: 0, stdout, stderr: '' };
    },
  });
  const result = await deliver(
    {
      action: 'commit',
      paths: ['change.txt'],
      message: 'Change one file',
      push: true,
    },
    context,
  );
  expect(result).toMatchObject({ status: 'partial', revision: committed });
  expect(journal.get(result.operationId!)?.outcome).toMatchObject({
    status: 'partial',
    revision: committed,
  });
  expect(commits).toBe(1);
  expect(pushes).toBe(0);
});
