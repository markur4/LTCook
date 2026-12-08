import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import {
  createDeliverRemote,
  type DeliverIntegrationIntent,
  type DeliverPublicationRequest,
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

type Step = [
  match: string,
  result:
    | OperationalCommandResult
    | Error
    | ((input: OperationalCommandInput) => Promise<OperationalCommandResult>),
];

function backend(plan: Step[], options: Partial<Parameters<typeof createDeliverRemote>[0]> = {}) {
  const calls: OperationalCommandInput[] = [];
  const mutations: string[] = [];
  const run = async (input: OperationalCommandInput) => {
    calls.push(input);
    const step = plan.shift();
    if (!step || !input.args.join(' ').includes(step[0]))
      throw new Error('Unexpected mocked command.');
    if (step[1] instanceof Error) throw step[1];
    return typeof step[1] === 'function' ? step[1](input) : step[1];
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

test('existing remote tip advances with an ordinary push after fast-forward proof', async () => {
  const steps: Step[] = [
    ['ls-remote', at(previous)],
    [`merge-base --is-ancestor ${previous} ${head}`, ok()],
    ['push', ok()],
    ['ls-remote', at(head)],
  ];
  const observedHeads: (string | null | undefined)[] = [];
  const { service, calls } = backend(steps, {
    beforeMutation: (_, action, precondition) => {
      expect(action).toBe('push');
      observedHeads.push(precondition?.remoteHead);
    },
  });
  expect(await service.push(scope, head)).toEqual({ status: 'success', remoteHead: head });
  expect(calls[2]?.args).toEqual([
    'push',
    '--porcelain',
    '--',
    scope.remote,
    `${head}:${branchRef}`,
  ]);
  expect(observedHeads).toEqual([previous]);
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
  expect(creation.calls[1]?.args).toEqual([
    'push',
    '--porcelain',
    '--',
    scope.remote,
    `${head}:${branchRef}`,
  ]);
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

test('a feature request reconciles a lost response by its stable issue marker across pages', async () => {
  const id = 'a'.repeat(64);
  const body = `<!-- ltcook-feature-request:${id} -->\n\n# Frozen Design\n`;
  const request = { id, title: 'Add managed workflow', markdown: '# Frozen Design\n' };
  const observed = ok('[]\n[9]\n[]\n');
  let payload: string | undefined;
  let sent: unknown;
  const { service, calls, mutations } = backend([
    ['issues?state=all', ok('[]\n')],
    [
      'issues --method POST',
      async ({ args }) => {
        payload = args[args.indexOf('--input') + 1];
        if (payload) sent = JSON.parse(await readFile(payload, 'utf8'));
        throw new Error('lost response');
      },
    ],
    ['issues?state=all', observed],
    ['issues?state=all', observed],
  ]);
  const receipt = { status: 'success', url: 'https://github.com/example/project/issues/9' };
  expect(await service.featureRequest(scope, request)).toEqual(receipt);
  expect(await service.featureRequest(scope, request)).toEqual(receipt);
  expect(calls[0]?.args).toContain('--paginate');
  expect(calls[0]?.args.at(-1)).toContain(id);
  expect(calls[1]?.args).toContain('--input');
  expect(calls[1]?.args.join(' ')).not.toContain('Frozen Design');
  expect(sent).toEqual({ title: request.title, body });
  await expect(readFile(payload!, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(mutations).toEqual(['publish']);
});

test('workflow draft creation preserves an existing title and rejects a ready pull request', async () => {
  const request = { title: 'Desired title', operationId: 'draft-1', preserveDraft: true };
  const existing = backend([
    ['ls-remote', at(head)],
    ['pr list', ok(JSON.stringify([draft]))],
  ]);
  expect(await existing.service.pr(scope, head, request)).toMatchObject({
    status: 'success',
    pullRequest: draft.number,
  });
  expect(existing.mutations).toEqual([]);
  const ready = backend([
    ['ls-remote', at(head)],
    ['pr list', ok(JSON.stringify([{ ...draft, isDraft: false }]))],
  ]);
  expect(await ready.service.pr(scope, head, request)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_PR_CHANGED',
  });
  expect(ready.mutations).toEqual([]);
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

test('makes the exact draft ready and reads back the ordinary GitHub merge after a lost response', async () => {
  const integrated = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['ls-remote', at(target, 'refs/heads/main')],
    ['pr ready 12 --repo github.com/example/project', ok()],
    ['pr list', ok(JSON.stringify([{ ...draft, isDraft: false }]))],
    ['ls-remote', at(target, 'refs/heads/main')],
    [
      `pulls/12/merge --method PUT -f sha=${head} -f merge_method=merge`,
      new Error('lost response'),
    ],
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
  expect(await integrated.service.integrate(scope, intent)).toMatchObject({
    status: 'success',
    integration: { revision: merged, head, target, tree },
  });
  expect(integrated.mutations).toEqual(['integrate', 'integrate']);
  expect(
    integrated.calls.some(({ command, args }) => command === 'git' && args[0] === 'push'),
  ).toBe(false);
});

test('checks the target again after readiness and records actual parents if a concurrent merge changed it', async () => {
  const ready = { ...draft, isDraft: false };
  const changed = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['ls-remote', at(target, 'refs/heads/main')],
    ['pr ready', ok()],
    ['pr list', ok(JSON.stringify([ready]))],
    ['ls-remote', at(previous, 'refs/heads/main')],
  ]);
  expect(await changed.service.integrate(scope, intent)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_INTEGRATION_TARGET_CHANGED',
  });
  expect(changed.calls.some(({ args }) => args.some((arg) => arg.endsWith('/merge')))).toBe(false);
  const race = backend([
    ['pr list', ok(JSON.stringify([ready]))],
    ['ls-remote', at(target, 'refs/heads/main')],
    ['pulls/12/merge --method PUT', ok()],
    ['pr list', ok(JSON.stringify([{ ...ready, state: 'MERGED', mergeCommit: { oid: merged } }]))],
    [
      `commits/${merged}`,
      ok(
        JSON.stringify({
          sha: merged,
          parents: [{ sha: previous }, { sha: head }],
          commit: { tree: { sha: tree } },
        }),
      ),
    ],
  ]);
  expect(await race.service.integrate(scope, intent)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_INTEGRATION_REVISION_MISMATCH',
    observedMerge: { revision: merged, target: previous, head, tree },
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

const publishingActor = { id: 401 };

function comment(id: number, body: string) {
  return { id, html_url: `${draft.url}#issuecomment-${id}`, body, user: publishingActor };
}

async function publicationBody({ args }: OperationalCommandInput) {
  const file = args[args.indexOf('--input') + 1];
  if (!file) throw new Error('Missing publication request body.');
  return JSON.parse(await readFile(file, 'utf8')) as { body: string };
}

test('reconciles an uncertain Tasks comment and rejects conflicting external edits', async () => {
  const request: DeliverPublicationRequest = {
    kind: 'document',
    document: 'tasks',
    markdown: '- [ ] Review the combined Pass',
  };
  let created: ReturnType<typeof comment>;
  const repo = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['issues/12/comments?', ok('[]')],
    [
      'issues/12/comments --method POST',
      async (input) => {
        created = comment(21, (await publicationBody(input)).body);
        throw new Error('write response lost');
      },
    ],
    ['issues/12/comments?', async () => ok(JSON.stringify([created]))],
    ['pr list', ok(JSON.stringify([draft]))],
    ['issues/12/comments?', async () => ok(JSON.stringify([created]))],
    ['pr list', ok(JSON.stringify([draft]))],
    ['issues/12/comments?', async () => ok(JSON.stringify([created]))],
    [
      'issues/comments/21 --method PATCH',
      async (input) => {
        created = comment(21, (await publicationBody(input)).body);
        return ok(JSON.stringify(created));
      },
    ],
    ['issues/comments/21', async () => ok(JSON.stringify(created))],
    ['pr list', ok(JSON.stringify([draft]))],
    [
      'issues/12/comments?',
      async () => ok(JSON.stringify([{ ...created, body: created.body + '\nHuman edit' }])),
    ],
  ]);

  const first = await repo.service.publish(scope, request);
  const reference = first.publication?.documents?.tasks?.parts[0];
  expect(first).toMatchObject({ status: 'success', publication: { pullRequest: 12 } });
  expect(reference).toMatchObject({ id: 21, url: `${draft.url}#issuecomment-21` });
  expect(await repo.service.observePublication(scope, request)).toEqual(first);
  const updated = await repo.service.publish(
    scope,
    { ...request, markdown: '- [x] Review the combined Pass' },
    first.publication,
  );
  expect(updated.status).toBe('success');
  expect(updated.publication?.documents?.tasks?.parts[0]?.id).toBe(reference?.id);
  expect(updated.publication?.documents?.tasks?.parts[0]?.digest).not.toBe(reference?.digest);
  expect(await repo.service.publish(scope, request, updated.publication)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_PUBLICATION_CONFLICT',
  });
  expect(repo.mutations).toEqual(['publish', 'publish']);
});

test('publishes the whole oversized Plan revision and keeps each part addressable', async () => {
  const markdown = 'å🙂'.repeat(2500) + '\nDetails follow\n' + 'x'.repeat(9000);
  const rows: ReturnType<typeof comment>[] = [];
  const create = async (input: OperationalCommandInput) => {
    const row = comment(rows.length + 30, (await publicationBody(input)).body);
    rows.push(row);
    return ok(JSON.stringify(row));
  };
  const repo = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['github.com user', ok(JSON.stringify(publishingActor))],
    ['issues/12/comments?', ok('[]\n')],
    ['issues/12/comments --method POST', create],
    ['issues/comments/30', async () => ok(JSON.stringify(rows[0]))],
    ['issues/12/comments --method POST', create],
    ['issues/comments/31', async () => ok(JSON.stringify(rows[1]))],
    ['issues/12/comments --method POST', create],
    ['issues/comments/32', async () => ok(JSON.stringify(rows[2]))],
  ]);
  const result = await repo.service.publish(scope, {
    kind: 'document',
    document: 'plan',
    revision: 'plan-1',
    markdown,
  });
  expect(result).toMatchObject({ status: 'success' });
  expect(result.publication?.documents?.plan?.parts.map(({ id }) => id)).toEqual([30, 31, 32]);
  const published = rows
    .map(({ body }) =>
      body.slice(
        body.indexOf('</summary>\n\n') + '</summary>\n\n'.length,
        body.lastIndexOf('\n\n</details>'),
      ),
    )
    .join('');
  expect(published).toBe(markdown);
});

test('an exact Goal revision rejects changing its bytes and adopting a foreign receipt', async () => {
  const request = {
    kind: 'document',
    document: 'goal',
    revision: 'goal-1',
    markdown: '# Approved objective',
  } as const;
  let published: ReturnType<typeof comment>;
  const repo = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['github.com user', ok(JSON.stringify(publishingActor))],
    ['issues/12/comments?', ok('[]')],
    [
      'issues/12/comments --method POST',
      async (input) => {
        published = comment(44, (await publicationBody(input)).body);
        return ok(JSON.stringify(published));
      },
    ],
    ['issues/comments/44', async () => ok(JSON.stringify(published))],
    ['pr list', ok(JSON.stringify([draft]))],
    ['pr list', ok(JSON.stringify([draft]))],
    ['issues/12/comments?', async () => ok(JSON.stringify([{ ...published, user: { id: 12 } }]))],
  ]);
  const result = await repo.service.publish(scope, request);
  expect(result.publication?.documentRevision).toMatchObject({
    document: 'goal',
    revision: 'goal-1',
    complete: true,
    actorId: publishingActor.id,
    parts: [{ id: 44, url: `${draft.url}#issuecomment-44` }],
  });
  const conflicting = { status: 'blocked', code: 'REMOTE_PUBLICATION_CONFLICT' };
  expect(
    await repo.service.publish(
      scope,
      { ...request, markdown: '# Changed objective' },
      result.publication,
    ),
  ).toMatchObject(conflicting);
  expect(await repo.service.observePublication(scope, request, result.publication)).toMatchObject(
    conflicting,
  );
  expect(repo.mutations).toEqual(['publish']);
});

test('enforces repository privacy immediately before a guarded document write', async () => {
  const steps: Step[] = [
    ['repos/example/project', ok('{"private":true}')],
    ['pr list', ok(JSON.stringify([draft]))],
    ['github.com user', ok(JSON.stringify(publishingActor))],
    ['issues/12/comments?', ok('[]')],
    ['repos/example/project', ok('{"private":false}')],
  ];
  const repo = backend(steps);
  const result = await repo.service.publish(scope, {
    kind: 'document',
    document: 'goal',
    revision: 'goal-private',
    markdown: '# Private Goal',
    requirePrivateRepository: true,
  });
  expect(result).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_PUBLICATION_PRIVATE_REPOSITORY_REQUIRED',
  });
  expect(repo.mutations).toEqual([]);
  expect(steps).toHaveLength(0);
});

test('requires a cross-repository index link to remain public through writes', async () => {
  const steps: Step[] = [
    ['repos/other/project', ok('{"private":false}')],
    ['pr list', ok(JSON.stringify([draft]))],
    ['pulls/12', ok('{"body":"Human-written context."}')],
    ['repos/other/project', ok('{"private":true}')],
  ];
  const repo = backend(steps);
  const request = {
    kind: 'index',
    markdown: '[Pass](https://github.com/other/project/pull/42)',
  } as const;
  const blocked = { status: 'blocked', code: 'REMOTE_PUBLICATION_PUBLIC_LINK_REQUIRED' };
  expect(await repo.service.publish(scope, request)).toMatchObject(blocked);
  expect(repo.mutations).toEqual([]);
  expect(steps).toHaveLength(0);
});

test('reconciles an interrupted index without replaying a link that became private', async () => {
  const markdown = '[Pass](https://github.com/other/project/pull/42)';
  const request = { kind: 'index', markdown } as const;
  const visibleBody = 'Context from the user.';
  const appliedBody = `${visibleBody}\n\n<!-- ltcook-deliver-managed:index:start -->\n${markdown}\n<!-- ltcook-deliver-managed:index:end -->`;
  const repo = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['pulls/12', ok(JSON.stringify({ body: visibleBody }))],
    ['repos/other/project', ok('{"private":true}')],
    ['pr list', ok(JSON.stringify([draft]))],
    ['pulls/12', ok(JSON.stringify({ body: appliedBody }))],
    ['pr list', ok(JSON.stringify([draft]))],
    ['pulls/12', { code: 1, stdout: '', stderr: 'No observation' }],
  ]);
  const previous = { pullRequest: draft.number, url: draft.url };
  expect(await repo.service.observePublication(scope, request, previous)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_PUBLICATION_PUBLIC_LINK_NOT_WRITTEN',
  });
  expect(await repo.service.observePublication(scope, request, previous)).toMatchObject({
    status: 'success',
  });
  expect(await repo.service.observePublication(scope, request, previous)).toMatchObject({
    status: 'unknown',
  });
  expect(repo.mutations).toEqual([]);
});

test('updates only the managed description section and reads back after a lost reply', async () => {
  const start = '<!-- ltcook-deliver-managed:index:start -->';
  const end = '<!-- ltcook-deliver-managed:index:end -->';
  let body = 'Human introduction.';
  const edit = async (input: OperationalCommandInput) => {
    body = (await publicationBody(input)).body;
    throw new Error('write response lost');
  };
  const repo = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['pulls/12', async () => ok(JSON.stringify({ body }))],
    ['pulls/12 --method PATCH', edit],
    ['pulls/12', async () => ok(JSON.stringify({ body }))],
    ['pr list', ok(JSON.stringify([draft]))],
    ['pulls/12', async () => ok(JSON.stringify({ body }))],
    ['pulls/12 --method PATCH', edit],
    ['pulls/12', async () => ok(JSON.stringify({ body }))],
  ]);
  const first = await repo.service.publish(scope, { kind: 'index', markdown: 'Previous plan' });
  const human = '\n\nHuman follow-up.';
  body += human;
  expect(first.status).toBe('success');
  const next = await repo.service.publish(
    scope,
    { kind: 'index', markdown: 'Plan and [Pass 2](https://github.com/example/project/pull/13)' },
    first.publication,
  );
  expect(next.status).toBe('success');
  expect(body).toBe(
    `Human introduction.\n\n${start}\nPlan and [Pass 2](https://github.com/example/project/pull/13)\n${end}${human}`,
  );
});

test('provisions a missing lifecycle label and preserves unrelated labels while closing', async () => {
  const labels = (names: string[]) => ok(JSON.stringify(names.map((name) => ({ name }))));
  const definitions = [
    'preparing',
    'planned',
    'in-progress',
    'failed-implementation',
    'failed-integration',
  ];
  const closed = { ...draft, state: 'CLOSED' };
  const repo = backend([
    ['pr list', ok(JSON.stringify([draft]))],
    ['issues/12/labels?', labels(['planned', 'bug'])],
    ['labels?', labels(definitions)],
    ['labels --method POST', ok()],
    ['labels?', labels([...definitions, 'abandoned'])],
    ['issues/12/labels/planned --method DELETE', ok()],
    ['issues/12/labels --method POST', ok()],
    ['issues/12/labels?', labels(['abandoned', 'bug'])],
    ['pr list', ok(JSON.stringify([draft]))],
    ['pulls/12 --method PATCH', new Error('write response lost')],
    ['pr list', ok(JSON.stringify([closed]))],
    ['pr list', ok(JSON.stringify([closed]))],
    ['issues/12/labels?', labels(['abandoned', 'bug'])],
  ]);
  const result = await repo.service.publish(scope, { kind: 'abandon' });
  expect(result).toMatchObject({
    status: 'success',
    pullRequestState: 'CLOSED',
    publication: { lifecycle: 'abandoned' },
  });
  expect(
    await repo.service.observePublication(scope, { kind: 'abandon' }, result.publication),
  ).toMatchObject({ status: 'success', pullRequestState: 'CLOSED' });
  expect(repo.mutations).toEqual(['publish', 'publish', 'publish', 'publish']);
});
