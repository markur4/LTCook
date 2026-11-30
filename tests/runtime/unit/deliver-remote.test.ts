import { expect, test } from 'bun:test';
import {
  createDeliverRemote,
  type DeliverIntegrationIntent,
  type DeliverRemoteScope,
} from '../../../runtime/src/operations/deliver-remote.js';
import type {
  OperationalCommandInput,
  OperationalCommandResult,
} from '../../../runtime/src/operations/process.js';

const previous = 'a'.repeat(40);
const head = 'b'.repeat(40);
const target = 'c'.repeat(40);
const tree = 'd'.repeat(40);
const merged = 'e'.repeat(40);
const branchRef = 'refs/heads/codex/deliver';
const scope: DeliverRemoteScope = {
  cwd: '/fixture/authorized-worktree',
  remote: 'origin',
  repository: 'example/project',
  branch: 'codex/deliver',
  targetBranch: 'main',
  signal: new AbortController().signal,
};
const intent: DeliverIntegrationIntent = { head, target, tree, pullRequest: 12, mode: 'direct' };
const draft = {
  number: 12,
  title: 'Deliver scoped change',
  url: 'https://github.com/example/project/pull/12',
  state: 'OPEN',
  headRefOid: head,
  headRefName: scope.branch,
  baseRefName: scope.targetBranch,
  isDraft: true,
  isCrossRepository: false,
  mergeCommit: null,
};
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const absent = { code: 2, stdout: '', stderr: '' };
const at = (revision: string, branch = branchRef) => ok(`${revision}\t${branch}\n`);

type Step = [match: string, result: OperationalCommandResult | Error];

function backend(plan: Step[], options: Partial<Parameters<typeof createDeliverRemote>[0]> = {}) {
  const calls: OperationalCommandInput[] = [];
  const mutations: string[] = [];
  const run = async (input: OperationalCommandInput) => {
    calls.push(input);
    const step = plan.shift();
    if (!step || !input.args.join(' ').includes(step[0]))
      throw new Error('Unexpected mocked command.');
    if (step[1] instanceof Error) throw step[1];
    return step[1];
  };
  return {
    service: createDeliverRemote({
      run,
      beforeMutation: (_, action) => {
        mutations.push(action);
      },
      ...options,
    }),
    calls,
    mutations,
  };
}

test('existing remote tip advances only after fast-forward proof and with the exact ref lease', async () => {
  const steps: Step[] = [
    ['ls-remote', at(previous)],
    [`merge-base --is-ancestor ${previous} ${head}`, ok()],
    ['push', ok()],
    ['ls-remote', at(head)],
  ];
  const leases: (string | null | undefined)[] = [];
  const { service, calls } = backend(steps, {
    beforeMutation: (_, action, precondition) => {
      expect(action).toBe('push');
      leases.push(precondition?.remoteHead);
    },
  });
  expect(await service.push(scope, head)).toEqual({ status: 'success', remoteHead: head });
  expect(calls[2]?.args).toContain(`--force-with-lease=${branchRef}:${previous}`);
  expect(calls[2]?.args).toContain(`${head}:${branchRef}`);
  expect(leases).toEqual([previous]);
  expect(steps).toHaveLength(0);
});

test('reports the Git ref and pull request head independently', async () => {
  const { service } = backend([
    ['ls-remote', at(head)],
    ['ls-remote', at(target, 'refs/heads/main')],
    ['pr list', ok(JSON.stringify([{ ...draft, headRefOid: previous }]))],
  ]);
  expect(await service.status(scope)).toMatchObject({
    status: 'success',
    remoteHead: head,
    remoteTarget: target,
    pullRequest: draft.number,
    prHead: previous,
  });
});

test('refuses a divergent ref and observes a lost reply after exact branch creation', async () => {
  const divergent = backend([
    ['ls-remote', at(previous)],
    ['merge-base', { ...ok(), code: 1 }],
  ]);
  expect(await divergent.service.push(scope, head)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_FAST_FORWARD_UNPROVEN',
  });
  expect(divergent.mutations).toEqual([]);

  const creation = backend([
    ['ls-remote', absent],
    ['push', new Error('transport interrupted')],
    ['ls-remote', at(head)],
  ]);
  expect(await creation.service.push(scope, head)).toMatchObject({
    status: 'success',
    remoteHead: head,
  });
  expect(creation.calls[1]?.args).toContain(`--force-with-lease=${branchRef}:`);
  expect(creation.calls[1]?.args).toContain(`${head}:${branchRef}`);
});

test('distinguishes a server rejection from an unverified push and cannot bypass authorization', async () => {
  const rejected = backend([
    ['ls-remote', absent],
    ['push', { ...ok(`!\t${head}:${branchRef}\t[rejected] (stale info)\n`), code: 1 }],
    ['ls-remote', at(previous)],
  ]);
  expect(await rejected.service.push(scope, head)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_PUSH_REJECTED',
  });
  const interrupted = backend([
    ['ls-remote', absent],
    ['push', new Error('transport interrupted')],
    ['ls-remote', absent],
  ]);
  expect(await interrupted.service.push(scope, head)).toMatchObject({
    status: 'unknown',
    code: 'REMOTE_PUSH_UNCONFIRMED',
  });
  const denied = backend([['ls-remote', absent]], {
    beforeMutation: () => {
      throw new Error('grant changed');
    },
  });
  await expect(denied.service.push(scope, head)).rejects.toThrow('grant changed');
  expect(denied.calls).toHaveLength(1);
});

test('preserves confirmed remote publication when upstream setup is denied or changed', async () => {
  const denied = backend(
    [
      ['ls-remote', at(head)],
      ['for-each-ref', ok('\n')],
    ],
    {
      beforeMutation: () => {
        throw new Error('grant changed');
      },
    },
  );
  expect(await denied.service.push(scope, head, { setUpstream: true })).toEqual({
    status: 'partial',
    remoteHead: head,
    code: 'UPSTREAM_DENIED',
  });
  const drift = backend([
    ['ls-remote', at(head)],
    ['for-each-ref', ok('\n')],
    ['for-each-ref', ok('refs/remotes/other/codex/deliver\n')],
  ]);
  expect(await drift.service.push(scope, head, { setUpstream: true })).toEqual({
    status: 'partial',
    remoteHead: head,
    code: 'UPSTREAM_CHANGED',
  });
  expect(drift.calls.some(({ args }) => args[0] === 'branch')).toBe(false);
  const upstream = 'refs/remotes/origin/codex/deliver';
  const configured = backend([
    ['ls-remote', at(head)],
    ['for-each-ref', ok('\n')],
    ['for-each-ref', ok('\n')],
    ['branch --set-upstream-to=', ok()],
    ['for-each-ref', ok(`${upstream}\n`)],
  ]);
  expect(await configured.service.push(scope, head, { setUpstream: true })).toEqual({
    status: 'success',
    remoteHead: head,
    upstream,
  });
});

test('creates a draft after finding no match and observes success despite a lost write response', async () => {
  const { service, calls, mutations } = backend([
    ['ls-remote', at(head)],
    ['pr list', ok('[]')],
    ['pulls --method POST', new Error('lost response')],
    ['pr list', ok(JSON.stringify([draft]))],
  ]);
  const result = await service.pr(scope, head, {
    title: 'Deliver scoped change',
    operationId: 'draft-1',
  });
  expect(result).toMatchObject({ status: 'success', pullRequest: 12, draft: true });
  expect(calls[2]?.args).toContain('draft=true');
  expect(mutations).toEqual(['pr']);
});

test('reuses managed comment evidence without rewriting an existing PR body', async () => {
  const comment = '<!-- ltcook-deliver:op-1 -->\n\nReady for review.';
  const { service, mutations } = backend([
    ['ls-remote', at(head)],
    ['pr list', ok(JSON.stringify([draft]))],
    ['issues/12/comments?', ok(JSON.stringify([{ body: comment }]))],
  ]);
  expect(
    await service.pr(scope, head, {
      body: 'Different body',
      comment: 'Ready for review.',
      operationId: 'op-1',
    }),
  ).toMatchObject({ status: 'success', pullRequest: 12 });
  expect(mutations).toEqual([]);
});

test('records an explicit title request without changing an existing pull request', async () => {
  const marker = '<!-- ltcook-deliver:op-title -->';
  const title = 'Suggested new title';
  const body = `${marker}\n\nRequested pull request title: ${title}\n\nChecks passed.`;
  const { service, calls, mutations } = backend([
    ['ls-remote', at(head)],
    ['pr list', ok(JSON.stringify([draft]))],
    ['issues/12/comments?', ok('[]')],
    ['issues/12/comments --method POST', ok()],
    ['issues/12/comments?', ok(JSON.stringify([{ body }]))],
  ]);
  expect(
    await service.pr(scope, head, { title, comment: 'Checks passed.', operationId: 'op-title' }),
  ).toMatchObject({
    status: 'partial',
    pullRequest: draft.number,
    code: 'REMOTE_PR_TITLE_CHANGE_REQUIRES_USER',
    next: 'update-pr-title',
  });
  expect(calls[3]?.args).toContain(`body=${body}`);
  expect(mutations).toEqual(['pr']);
});

test('a PR operation with no verified comment marker remains partial during recovery', async () => {
  const recovery = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['issues/12/comments?', ok('[]')],
  ]);
  expect(await recovery.service.observePr(scope, head, 'missing-operation')).toMatchObject({
    status: 'partial',
    pullRequest: 12,
    code: 'REMOTE_PR_COMMENT_UNCONFIRMED',
  });
  expect(recovery.mutations).toEqual([]);
});

test('a live reviewed PR is insufficient to initiate an exact merge, but integration can be observed', async () => {
  const candidate = backend([['pr list', ok(JSON.stringify([draft]))]]);
  expect(await candidate.service.integrate(scope, intent)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_EXACT_INTEGRATION_UNAVAILABLE',
  });
  expect(candidate.mutations).toEqual([]);

  const integrated = backend([
    ['pr list', ok(JSON.stringify([{ ...draft, state: 'MERGED', mergeCommit: { oid: merged } }]))],
    [
      `commits/${merged}`,
      ok(
        JSON.stringify({
          sha: merged,
          parents: [{ sha: target }, { sha: head }],
          commit: { tree: { sha: tree } },
        }),
      ),
    ],
    ['ls-remote', at(previous, 'refs/heads/main')],
    [`compare/${merged}...${previous}`, ok(JSON.stringify({ merge_base_commit: { sha: merged } }))],
  ]);
  expect(await integrated.service.integration(scope, intent)).toMatchObject({
    status: 'success',
    integration: { revision: merged, head, target, tree },
  });
});

test('an exact queue admission is pending and cleanup is conditional on the observed head', async () => {
  const queued = backend(
    [
      ['pr list', ok(JSON.stringify([draft]))],
      ['ls-remote', at(target, 'refs/heads/main')],
      ['pr list', ok(JSON.stringify([draft]))],
    ],
    { integrate: async () => 'queued' },
  );
  expect(await queued.service.integrate(scope, { ...intent, mode: 'queue' })).toMatchObject({
    status: 'pending',
    code: 'MERGE_QUEUED',
  });
  expect(queued.mutations).toEqual(['integrate']);

  const moved = backend([['ls-remote', at(previous)]]);
  expect(await moved.service.cleanup(scope, head)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_CLEANUP_BRANCH_CHANGED',
  });
  expect(moved.mutations).toEqual([]);
  const deletion = backend([
    ['ls-remote', at(head)],
    ['push', ok()],
    ['ls-remote', absent],
  ]);
  expect(await deletion.service.cleanup(scope, head)).toEqual({ status: 'success' });
  expect(deletion.calls[1]?.args).toContain(`--force-with-lease=${branchRef}:${head}`);
  expect(deletion.calls[1]?.args).toContain(`:${branchRef}`);
});

test('preserves verified PR readiness when the integration response goes missing', async () => {
  const instance = backend(
    [
      ['pr list', ok(JSON.stringify([draft]))],
      ['ls-remote', at(target, 'refs/heads/main')],
      ['pr list', ok(JSON.stringify([{ ...draft, isDraft: false }]))],
    ],
    {
      integrate: async () => {
        throw new Error('Merge response went missing after marking the PR ready.');
      },
    },
  );
  expect(await instance.service.integrate(scope, intent)).toMatchObject({
    status: 'partial',
    code: 'REMOTE_PR_READY_INTEGRATION_UNCONFIRMED',
    draft: false,
  });
});
