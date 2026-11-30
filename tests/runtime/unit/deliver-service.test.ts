import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const remote = { remote: 'origin', repository: 'owner/repo' };
const commandResult = (stdout = '', code = 0) => ({ code, stdout, stderr: '' });

function localStatus(args: string[]) {
  if (args.includes('--show-toplevel')) return commandResult(binding.worktree);
  if (args.includes('symbolic-ref')) return commandResult(`refs/heads/${binding.branch}`);
  if (args.includes('config')) return commandResult('', 1);
  if (args.includes('--symbolic-full-name')) return commandResult('', 1);
  if (args.includes('rev-parse')) return commandResult(head);
  if (args.includes('status')) return commandResult();
  throw new Error('Unexpected mocked Git command.');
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
  const gitDirectory = await mkdtemp(join(tmpdir(), 'ltcook-deliver-service-'));
  try {
    await writeFile(join(gitDirectory, 'index'), 'fixture index');
    const committed = 'b'.repeat(40);
    let current = head;
    let pushes = 0;
    let commits = 0;
    const { deliver, journal } = fixture({
      remote: () => remote,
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
        if (args.includes('config')) return commandResult('', 1);
        if (args.includes('ls-remote')) return commandResult('', 2);
        let stdout = '';
        if (args.includes('--show-toplevel')) stdout = binding.worktree;
        else if (args.includes('symbolic-ref')) stdout = `refs/heads/${binding.branch}`;
        else if (args.includes('--git-path')) stdout = join(gitDirectory, args.at(-1)!);
        else if (args.includes('--shared-index-path')) stdout = '';
        else if (args.includes('rev-parse')) stdout = current;
        else if (args.includes('status')) stdout = ' M change.txt\0';
        else if (args.includes('--format=%P')) stdout = head;
        else if (args.includes('--format=%B')) stdout = 'Change one file\n';
        else if (args.includes('diff-tree')) stdout = 'change.txt\0';
        return commandResult(stdout);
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
  } finally {
    await rm(gitDirectory, { recursive: true, force: true });
  }
});

test('requires a fresh exact lease observation before permitting an explicit push retry', async () => {
  const unexpected = 'b'.repeat(40);
  let published: string | undefined;
  let pushes = 0;
  const { deliver, options, journal } = fixture({
    remote: () => remote,
    async run({ args }) {
      if (args.includes('ls-remote'))
        return published
          ? commandResult(`${published}\trefs/heads/${binding.branch}\n`)
          : commandResult('', 2);
      if (args.includes('push')) {
        pushes++;
        if (pushes === 1) throw new Error('Interrupted push');
        published = head;
        return commandResult();
      }
      if (args.includes('for-each-ref'))
        return commandResult(`refs/remotes/origin/${binding.branch}\n`);
      return localStatus(args);
    },
  });
  const interrupted = await deliver({ action: 'push' }, context);
  const operationId = interrupted.operationId!;
  expect(interrupted.status).toBe('unknown');
  expect(journal.get(operationId)?.checkpoint.remoteHead).toBeNull();

  const restarted = createDeliverService(options);
  published = unexpected;
  expect(await restarted({ action: 'recover', operationId }, context)).toMatchObject({
    status: 'unknown',
  });
  expect((await restarted({ action: 'push' }, context)).code).toBe('DELIVERY_RECOVERY_REQUIRED');

  published = undefined;
  expect(await restarted({ action: 'recover', operationId }, context)).toMatchObject({
    status: 'failure',
    code: 'PUSH_RETRY_ALLOWED',
    next: 'push',
  });
  expect(pushes).toBe(1);
  expect(await restarted({ action: 'push' }, context)).toMatchObject({
    status: 'success',
    remoteHead: head,
  });
  expect(pushes).toBe(2);
});

test('permits explicit synchronization retry after a journaled fetch interruption', async () => {
  let fetches = 0;
  const { deliver, options, journal } = fixture({
    remote: () => remote,
    async run({ args }) {
      if (args.includes('fetch')) {
        fetches++;
        throw new Error('Interrupted fetch');
      }
      return localStatus(args);
    },
  });
  const interrupted = await deliver({ action: 'sync' }, context);
  const operationId = interrupted.operationId!;
  expect(interrupted.status).toBe('unknown');
  expect(journal.get(operationId)?.checkpoint.step).toBe('fetch');

  const restarted = createDeliverService(options);
  expect(await restarted({ action: 'recover', operationId }, context)).toMatchObject({
    status: 'failure',
    code: 'SYNC_RETRY_ALLOWED',
    next: 'sync',
  });
  expect(fetches).toBe(1);
  expect((await restarted({ action: 'sync' }, context)).code).toBe('REMOTE_FETCH_UNCONFIRMED');
  expect(fetches).toBe(2);
});

test('a later Pass revision cannot recover the earlier integration as its own evidence', async () => {
  let observations = 0;
  const { deliver, journal } = fixture({
    authorize: () => ({ ...binding, passRevision: 3 }),
    remote: () => remote,
    async run() {
      observations++;
      throw new Error('No remote observation is needed for evidence from the wrong revision.');
    },
  });
  const operationId = 'earlier-integration';
  journal.set(operationId, {
    ...binding,
    id: operationId,
    passRevision: 2,
    action: 'integrate',
    startedAt: '2026-11-30T00:00:00.000Z',
    checkpoint: {
      step: 'observe-integration',
      integration: {
        head,
        target: 'b'.repeat(40),
        tree: 'c'.repeat(40),
        pullRequest: 1,
        mode: 'direct',
      },
      remote,
    },
    outcome: { status: 'pending' },
  });
  expect(await deliver({ action: 'recover', operationId }, context)).toMatchObject({
    status: 'failure',
    code: 'INTEGRATION_PASS_REVISION_CHANGED',
    next: 'verify',
  });
  expect(journal.get(operationId)?.outcome.status).toBe('failure');
  expect(await deliver({ action: 'prepare' }, context)).toMatchObject({ status: 'success' });
  expect(observations).toBe(0);
});

test('keeps partial local cleanup recoverable and reauthorizes the bounded resume', async () => {
  const target = 'b'.repeat(40);
  const tree = 'c'.repeat(40);
  const revision = 'd'.repeat(40);
  const pullRequest = 4;
  const proof = { head, target, tree, revision };
  let resumeApproved = false;
  let resumed = 0;
  const { deliver, journal, options } = fixture({
    remote: () => remote,
    authorize(_context, action, _expected, mutation) {
      if (mutation?.step === 'resume-local-cleanup') {
        expect(action).toBe('cleanup');
        expect(mutation.head).toBe(head);
        if (!resumeApproved) throw new Error('Cleanup approval is unavailable');
      }
      return binding;
    },
    async cleanup() {
      return { status: 'partial', code: 'LOCAL_BRANCH_REMOVAL_UNCONFIRMED' };
    },
    async recoverCleanup(actual, integration) {
      expect(actual).toEqual(binding);
      expect(integration).toEqual(proof);
      resumed++;
      return { status: 'success', revision };
    },
    async run({ args }) {
      if (args.includes('list'))
        return commandResult(
          JSON.stringify([
            {
              number: pullRequest,
              title: 'Delivery fixture',
              url: 'https://github.com/owner/repo/pull/4',
              state: 'MERGED',
              headRefOid: head,
              headRefName: binding.branch,
              baseRefName: binding.targetBranch,
              isDraft: false,
              isCrossRepository: false,
              mergeCommit: { oid: revision },
            },
          ]),
        );
      if (args.includes(`repos/owner/repo/commits/${revision}`))
        return commandResult(
          JSON.stringify({
            sha: revision,
            parents: [{ sha: target }, { sha: head }],
            commit: { tree: { sha: tree } },
          }),
        );
      if (args.includes(`refs/heads/${binding.targetBranch}`))
        return commandResult(`${revision}\trefs/heads/${binding.targetBranch}\n`);
      if (args.includes(`refs/heads/${binding.branch}`)) return commandResult('', 2);
      throw new Error('Cleanup recovery must not replay a remote change.');
    },
  });
  journal.set('finished-integration', {
    ...binding,
    id: 'finished-integration',
    action: 'integrate',
    startedAt: '2026-11-30T00:00:00.000Z',
    checkpoint: {
      step: 'record-integration',
      proof,
      integration: { head, target, tree, pullRequest, mode: 'direct' },
      remote,
    },
    outcome: { status: 'success', revision },
  });

  const result = await deliver({ action: 'cleanup' }, context);
  const operationId = result.operationId!;
  expect(result).toMatchObject({ status: 'partial', recoveryRequired: true });
  expect(journal.get(operationId)?.outcome.status).toBe('unknown');

  const restarted = createDeliverService(options);
  expect((await restarted({ action: 'recover', operationId }, context)).status).toBe('blocked');
  expect(resumed).toBe(0);
  resumeApproved = true;
  expect(await restarted({ action: 'recover', operationId }, context)).toMatchObject({
    status: 'success',
    revision,
  });
  expect(journal.get(operationId)?.outcome.status).toBe('success');
  expect(resumed).toBe(1);
});
