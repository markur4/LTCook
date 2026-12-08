import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDeliverService,
  publishedDeliverDocument,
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
  if (args.includes('ls-tree')) return commandResult();
  throw new Error('Unexpected mocked Git command.');
}

test('workflow draft creation retries only after an exact no-draft observation', async () => {
  const workflow = { ...binding, followUpId: 'approved-publication' };
  const url = 'https://github.com/owner/repo/pull/12';
  let attempts = 0;
  let remoteHead = head;
  let draft: object | undefined;
  const { deliver, journal } = fixture({
    authorize: () => workflow,
    remote: () => remote,
    async run({ command, args }) {
      if (args.includes('ls-remote'))
        return commandResult(`${remoteHead}\trefs/heads/${binding.branch}\n`);
      if (command === 'git') return localStatus(args);
      if (args.includes('list')) return commandResult(JSON.stringify(draft ? [draft] : []));
      if (args.includes('POST')) {
        attempts++;
        if (attempts === 1) throw new Error('Request did not arrive');
        draft = {
          number: 12,
          title: 'Prepared change',
          url,
          state: 'OPEN',
          headRefOid: head,
          headRefName: binding.branch,
          baseRefName: binding.targetBranch,
          isDraft: true,
          isCrossRepository: false,
          mergeCommit: null,
        };
        throw new Error('Creation response was lost');
      }
      throw new Error('Unexpected mocked GitHub command.');
    },
  });
  const request = { action: 'pr', title: 'Prepared change' } as const;
  const first = await deliver(request, context);
  expect(first).toMatchObject({ status: 'unknown', code: 'REMOTE_PR_CREATION_UNCONFIRMED' });
  const recover = { action: 'recover', operationId: first.operationId! } as const;
  expect(await deliver(recover, context, () => binding)).toMatchObject({
    status: 'blocked',
    code: 'USER_WORKFLOW_RECOVERY_REQUIRES_USER_CONSENT',
  });
  remoteHead = 'b'.repeat(40);
  expect(await deliver(recover, context)).toMatchObject({ status: 'unknown' });
  expect(attempts).toBe(1);
  remoteHead = head;
  expect(await deliver(recover, context)).toMatchObject({
    status: 'failure',
    code: 'PR_RETRY_ALLOWED',
  });
  expect(journal.get(first.operationId!)?.outcome.status).toBe('failure');
  expect(await deliver(request, context)).toMatchObject({ status: 'success', url });
  expect(await deliver(request, context)).toMatchObject({ status: 'success', url });
  expect(attempts).toBe(2);
});

test('re-presenting a Plan observes an interrupted prior publication without sending its missing part', async () => {
  const older = { ...binding, followUpId: 'older-grant' };
  const newer = { ...binding, followUpId: 'newer-grant' };
  let approved = older;
  const url = 'https://github.com/owner/repo/pull/7';
  const actor = { id: 82 };
  const comments: { id: number; html_url: string; body: string; user: typeof actor }[] = [];
  let writes = 0;
  let offline = false;
  const { deliver, journal } = fixture({
    authorize: () => approved,
    remote: () => remote,
    async publicationDocument() {
      return approved === older
        ? { markdown: '# Older approved Plan\n' + 'x'.repeat(13_000), revision: 'plan-old' }
        : { markdown: '# Newly approved Plan', revision: 'plan-new' };
    },
    async run({ args }) {
      if (args.includes('user')) return commandResult(JSON.stringify(actor));
      if (args.includes('list'))
        return commandResult(
          JSON.stringify([
            {
              number: 7,
              title: 'Prepared change',
              url,
              state: 'OPEN',
              headRefOid: head,
              headRefName: binding.branch,
              baseRefName: binding.targetBranch,
              isDraft: true,
              isCrossRepository: false,
              mergeCommit: null,
            },
          ]),
        );
      if (offline) throw new Error('Lost readback');
      if (args.includes('--paginate')) {
        const filter = args[args.indexOf('--jq') + 1]!;
        const prefix = /startswith\("([^"]+)"\)/.exec(filter)?.[1];
        return commandResult(
          JSON.stringify(comments.filter(({ body }) => body.startsWith(prefix!))),
        );
      }
      if (args.includes('POST')) {
        writes++;
        if (writes === 2) {
          offline = true;
          throw new Error('Lost incomplete publication');
        }
        const { body } = JSON.parse(await readFile(args[args.indexOf('--input') + 1]!, 'utf8'));
        const id = 80 + comments.length;
        const comment = { id, html_url: `${url}#issuecomment-${id}`, body, user: actor };
        comments.push(comment);
        return commandResult(JSON.stringify(comment));
      }
      const observed = comments.find(({ id }) =>
        args.includes(`repos/owner/repo/issues/comments/${id}`),
      );
      if (observed) return commandResult(JSON.stringify(observed));
      throw new Error('Unexpected mocked GitHub command.');
    },
  });
  const publish = { action: 'publish-document', document: 'plan' } as const;
  const interrupted = await deliver(publish, context);
  expect(interrupted.status).toBe('unknown');
  expect(comments).toHaveLength(1);
  approved = newer;
  const recover = { action: 'recover', operationId: interrupted.operationId! } as const;
  expect(await deliver(recover, context)).toMatchObject({
    status: 'blocked',
    code: 'USER_WORKFLOW_RECOVERY_REQUIRES_USER_CONSENT',
  });
  expect(await deliver(recover, context, undefined, true)).toMatchObject({ status: 'unknown' });
  expect(writes).toBe(2);
  offline = false;
  expect(await deliver(recover, context, undefined, true)).toMatchObject({
    status: 'failure',
    code: 'SUPERSEDED_FOLLOW_UP_RECONCILED',
  });
  expect(journal.get(interrupted.operationId!)?.outcome.status).toBe('failure');
  expect(writes).toBe(2);
  expect(await deliver(publish, context)).toMatchObject({ status: 'success' });
  expect(comments).toHaveLength(2);
  expect(comments[1]?.body).toContain('# Newly approved Plan');
  expect(writes).toBe(3);
});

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

test('checks the exact checkout before recovering integration evidence', async () => {
  let observations = 0;
  const { deliver, journal } = fixture({
    authorize: () => ({ ...binding, passRevision: 3 }),
    remote: () => remote,
    async run({ command, args }) {
      if (command === 'gh') observations++;
      if (args.includes('rev-parse') && args.includes('HEAD')) return commandResult('e'.repeat(40));
      return localStatus(args);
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
    status: 'blocked',
    code: 'INTEGRATION_CANDIDATE_CHANGED',
  });
  expect(journal.get(operationId)?.outcome.status).toBe('pending');
  expect(observations).toBe(0);
});

test('a tracked preparation document blocks final verification before remote checks', async () => {
  let verifyCalls = 0;
  const { deliver } = fixture({
    async run({ args }) {
      if (args.includes('ls-tree')) return commandResult('040000 tree fixture\tagents/draft-pr\0');
      return localStatus(args);
    },
    async verify() {
      verifyCalls++;
      return { result: { status: 'success' } };
    },
  });
  expect(await deliver({ action: 'verify' }, context)).toEqual({
    status: 'blocked',
    code: 'TRACKED_PREPARATION_DOCUMENTS',
  });
  expect(verifyCalls).toBe(0);
});

test('keeps offline publication pending across worktree adoption without blocking local work', async () => {
  const publication = {
    kind: 'document',
    document: 'plan',
    markdown: '# Approved scope',
    revision: 'plan-4',
  };
  let active: DeliverBinding = {
    ...binding,
    phase: 'preparation',
    passId: 'preparation',
    scopeId: 'same-checkout',
    worktreeIncarnation: 'original-worktree',
  };
  const { deliver, journal, options } = fixture({
    authorize: () => active,
    async publicationDocument() {
      return { markdown: publication.markdown, revision: publication.revision };
    },
  });
  const deferred = await deliver({ action: 'publish-document', document: 'plan' }, context);
  expect(deferred).toMatchObject({ status: 'pending', code: 'PUBLICATION_DEFERRED' });
  expect(journal.get(deferred.operationId!)?.checkpoint).toMatchObject({
    step: 'publication-pending',
    publicationRequest: publication,
  });
  expect(await deliver({ action: 'prepare' }, context)).toMatchObject({ status: 'success' });

  active = { ...active, phase: 'execution', passId: 'approved-pass', taskId: 'execution-task' };
  const restarted = createDeliverService(options);
  expect(
    await restarted({ action: 'recover', operationId: deferred.operationId }, context),
  ).toEqual(deferred);
  expect(journal.get(deferred.operationId!)?.passId).toBe('approved-pass');
  expect(await restarted({ action: 'publish-document', document: 'plan' }, context)).toMatchObject({
    status: 'blocked',
    code: 'DELIVERY_RECOVERY_REQUIRED',
    operationId: deferred.operationId,
  });

  active = { ...active, worktreeIncarnation: 'different-worktree' };
  expect(
    await restarted({ action: 'recover', operationId: deferred.operationId }, context),
  ).toEqual({
    status: 'blocked',
    code: 'DELIVERY_OPERATION_NOT_FOUND',
  });
});

test('recovers the exact published comment from a retired checkout without replay', async () => {
  const url = 'https://github.com/owner/repo/pull/7';
  const commentId = 42;
  let connectionLost = false;
  let worktreeRetired = false;
  let writes = 0;
  const author = { id: 82 };
  let comment: { id: number; html_url: string; body: string; user: typeof author } | undefined;
  const { deliver, options, journal } = fixture({
    authorize(_caller, _action, _expected, _mutation, selection) {
      expect(selection).toBe(worktreeRetired ? 'anchor-scope' : undefined);
      return { ...binding, worktreeRetired };
    },
    remote: () => remote,
    async publicationDocument() {
      return { markdown: '# Approved scope', revision: 'plan-4' };
    },
    async run({ command, args, cwd }) {
      expect(command).toBe('gh');
      expect(cwd).toBe(worktreeRetired ? binding.repositoryRoot : binding.worktree);
      if (args.includes('user')) return commandResult(JSON.stringify(author));
      if (args.includes('list'))
        return commandResult(
          JSON.stringify([
            {
              number: 7,
              title: 'Prepared change',
              url,
              state: worktreeRetired ? 'MERGED' : 'OPEN',
              headRefOid: head,
              headRefName: binding.branch,
              baseRefName: binding.targetBranch,
              isDraft: !worktreeRetired,
              isCrossRepository: false,
              mergeCommit: worktreeRetired ? { oid: 'd'.repeat(40) } : null,
            },
          ]),
        );
      if (args.includes('POST')) {
        writes++;
        const { body } = JSON.parse(await readFile(args[args.indexOf('--input') + 1]!, 'utf8'));
        comment = {
          id: commentId,
          html_url: `${url}#issuecomment-${commentId}`,
          body,
          user: author,
        };
        connectionLost = true;
        throw new Error('Uncertain remote response');
      }
      if (args.includes('--paginate')) {
        if (connectionLost) throw new Error('Uncertain remote readback');
        return commandResult(JSON.stringify(comment ? [comment] : []));
      }
      throw new Error('Unexpected mocked GitHub command.');
    },
  });
  const first = await deliver({ action: 'publish-document', document: 'plan' }, context);
  expect(first).toMatchObject({ status: 'unknown', code: 'REMOTE_PUBLICATION_UNCONFIRMED' });
  expect(writes).toBe(1);
  expect(journal.get(first.operationId!)?.checkpoint).toMatchObject({ step: 'publish', remote });

  connectionLost = false;
  worktreeRetired = true;
  const restarted = createDeliverService(options);
  expect(
    await restarted(
      { action: 'recover', operationId: first.operationId, deliveryScopeId: 'anchor-scope' },
      context,
    ),
  ).toMatchObject({
    status: 'success',
    publication: {
      pullRequest: 7,
      url,
      documents: {
        plan: {
          revision: 'plan-4',
          parts: [{ id: commentId, url: `${url}#issuecomment-${commentId}` }],
        },
      },
    },
  });
  expect(journal.get(first.operationId!)?.outcome.status).toBe('success');
  expect(writes).toBe(1);
});

test('retains older exact Goal references while keeping the latest revision in Deliver status', async () => {
  const url = 'https://github.com/owner/repo/pull/7';
  const author = { id: 82 };
  const comments: { id: number; html_url: string; body: string; user: typeof author }[] = [];
  let content = { markdown: '# Initial objective', revision: 'goal-1' };
  const { deliver, journal } = fixture({
    remote: () => remote,
    async publicationDocument() {
      return content;
    },
    async run({ command, args }) {
      if (command === 'git')
        return args.includes('ls-remote') ? commandResult('', 2) : localStatus(args);
      if (args.includes('user')) return commandResult(JSON.stringify(author));
      if (args.includes('list'))
        return commandResult(
          JSON.stringify([
            {
              number: 7,
              title: 'Prepared change',
              url,
              state: 'OPEN',
              headRefOid: head,
              headRefName: binding.branch,
              baseRefName: binding.targetBranch,
              isDraft: true,
              isCrossRepository: false,
              mergeCommit: null,
            },
          ]),
        );
      if (args.includes('--paginate')) {
        const filter = args.join(' ');
        return commandResult(
          JSON.stringify(
            comments.filter(({ body }) => filter.includes(body.split(' -->', 1)[0]!.slice(0, -1))),
          ),
        );
      }
      if (args.includes('POST')) {
        const { body } = JSON.parse(await readFile(args[args.indexOf('--input') + 1]!, 'utf8'));
        const id = 42 + comments.length;
        const comment = { id, html_url: `${url}#issuecomment-${id}`, body, user: author };
        comments.push(comment);
        return commandResult(JSON.stringify(comment));
      }
      const existing = comments.find(({ id }) =>
        args.includes(`repos/owner/repo/issues/comments/${id}`),
      );
      if (existing) return commandResult(JSON.stringify(existing));
      if (args.includes('repos/owner/repo')) return commandResult('{"private":true}');
      throw new Error('Unexpected mocked GitHub command.');
    },
  });
  const command = { action: 'publish-document', document: 'goal' } as const;
  const first = await deliver(command, context);
  const original = content;
  content = { markdown: '# Newer objective', revision: 'goal-2' };
  const latest = await deliver(command, context);
  expect(first.status).toBe('success');
  expect(latest.status).toBe('success');
  content = original;
  const replayed = await deliver(command, context);
  expect(replayed).toMatchObject({
    status: 'success',
    publication: {
      documentRevision: { revision: 'goal-1', parts: [{ id: 42, url: `${url}#issuecomment-42` }] },
      documents: {
        goal: { revision: 'goal-2', parts: [{ id: 43, url: `${url}#issuecomment-43` }] },
      },
    },
  });
  expect(comments).toHaveLength(2);
  expect(journal.size).toBe(2);
  expect(publishedDeliverDocument(journal.get(first.operationId!)!)).toMatchObject({
    document: 'goal',
    revision: 'goal-1',
    parts: [{ id: 42 }],
  });
  expect(await deliver({ action: 'status' }, context)).toMatchObject({
    status: 'success',
    publication: { documents: { goal: { revision: 'goal-2' } } },
  });
});

test('settles an unwritten index whose link became private and permits a replacement', async () => {
  const url = 'https://github.com/owner/repo/pull/7';
  let body = 'Context from the user.';
  let writes = 0;
  const { deliver, journal } = fixture({
    remote: () => remote,
    async run({ args }) {
      if (args.includes('repos/other/repo')) return commandResult('{"private":true}');
      if (args.includes('list'))
        return commandResult(
          JSON.stringify([
            {
              number: 7,
              title: 'Prepared change',
              url,
              state: 'OPEN',
              headRefOid: head,
              headRefName: binding.branch,
              baseRefName: binding.targetBranch,
              isDraft: true,
              isCrossRepository: false,
              mergeCommit: null,
            },
          ]),
        );
      if (args.includes('PATCH')) {
        writes++;
        body = JSON.parse(await readFile(args[args.indexOf('--input') + 1]!, 'utf8')).body;
      }
      if (args.includes('repos/owner/repo/pulls/7')) return commandResult(JSON.stringify({ body }));
      throw new Error('Unexpected mocked GitHub request.');
    },
  });
  const operationId = 'interrupted-index';
  journal.set(operationId, {
    ...binding,
    id: operationId,
    action: 'publish-index',
    startedAt: '2026-12-03T12:00:00Z',
    checkpoint: {
      step: 'publish',
      remote,
      publication: { pullRequest: 7, url },
      publicationRequest: {
        kind: 'index',
        markdown: '[Pass](https://github.com/other/repo/pull/14)',
      },
    },
    outcome: { status: 'unknown' },
  });
  expect(await deliver({ action: 'recover', operationId }, context)).toMatchObject({
    status: 'failure',
    code: 'REMOTE_PUBLICATION_PUBLIC_LINK_NOT_WRITTEN',
    operationId,
  });
  expect(journal.get(operationId)?.outcome.status).toBe('failure');
  expect(writes).toBe(0);
  expect(
    await deliver({ action: 'publish-index', body: 'Repository scope and Tasks' }, context),
  ).toMatchObject({ status: 'success' });
  expect(writes).toBe(1);
  expect(body).toContain('Repository scope and Tasks');
});

test('retains an acknowledged part and blocks cleanup until the whole Goal publication is reconciled', async () => {
  const url = 'https://github.com/owner/repo/pull/7';
  const author = { id: 82 };
  const comments: { id: number; html_url: string; body: string; user: typeof author }[] = [];
  let disconnected = false;
  let privateRepository = true;
  let checkedCleanup = 0;
  const { deliver, options, journal } = fixture({
    authorize(_caller, action, _expected, mutation) {
      if (action === 'cleanup' && mutation) checkedCleanup++;
      return binding;
    },
    remote: () => remote,
    async publicationDocument() {
      return {
        markdown: '# Required Goal\n' + 'x'.repeat(13_000),
        revision: 'goal-1',
        requirePrivateRepository: true,
      };
    },
    async run({ args }) {
      if (args.includes('user')) return commandResult(JSON.stringify(author));
      if (args.includes('repos/owner/repo'))
        return commandResult(JSON.stringify({ private: privateRepository }));
      if (args.includes('list'))
        return commandResult(
          JSON.stringify([
            {
              number: 7,
              title: 'Prepared change',
              url,
              state: 'OPEN',
              headRefOid: head,
              headRefName: binding.branch,
              baseRefName: binding.targetBranch,
              isDraft: true,
              isCrossRepository: false,
              mergeCommit: null,
            },
          ]),
        );
      if (disconnected) throw new Error('Lost publication readback');
      if (args.includes('--paginate')) return commandResult(JSON.stringify(comments));
      if (args.includes('POST')) {
        const { body } = JSON.parse(await readFile(args[args.indexOf('--input') + 1]!, 'utf8'));
        const id = 42 + comments.length;
        const comment = { id, html_url: `${url}#issuecomment-${id}`, body, user: author };
        comments.push(comment);
        if (comments.length === 2) {
          disconnected = true;
          throw new Error('Lost the second write receipt');
        }
        return commandResult(JSON.stringify(comment));
      }
      const existing = comments.find(({ id }) =>
        args.includes(`repos/owner/repo/issues/comments/${id}`),
      );
      if (existing) return commandResult(JSON.stringify(existing));
      throw new Error('Unexpected mocked GitHub command.');
    },
  });
  const pending = await deliver({ action: 'publish-document', document: 'goal' }, context);
  expect(pending.status).toBe('unknown');
  const operationId = pending.operationId!;
  expect(journal.get(operationId)?.checkpoint).toMatchObject({
    publicationRequest: { requirePrivateRepository: true },
    publication: { documentRevision: { complete: false, actorId: author.id, parts: [{ id: 42 }] } },
  });
  const reopened = createDeliverService(options);
  expect(await reopened({ action: 'cleanup' }, context)).toMatchObject({
    status: 'blocked',
    code: 'DELIVERY_RECOVERY_REQUIRED',
    operationId,
  });
  expect(checkedCleanup).toBe(0);
  disconnected = false;
  privateRepository = false;
  expect(await reopened({ action: 'recover', operationId }, context)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_PUBLICATION_PRIVATE_REPOSITORY_REQUIRED',
    operationId,
  });
  expect(journal.get(operationId)?.outcome.status).toBe('unknown');
  privateRepository = true;
  const recovered = await reopened({ action: 'recover', operationId }, context);
  expect(recovered).toMatchObject({
    status: 'success',
    publication: {
      documentRevision: { complete: true, revision: 'goal-1', parts: [{ id: 42 }, { id: 43 }] },
    },
  });
  expect(comments).toHaveLength(2);
  expect(await reopened({ action: 'cleanup' }, context)).toMatchObject({
    status: 'blocked',
    code: 'INTEGRATION_EVIDENCE_REQUIRED',
  });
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
