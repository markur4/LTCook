import { expect, test } from 'bun:test';
import type { PaseoApi } from '@getpaseo/client';
import { createToolOutputRuntime } from '../../../runtime/src/integrations/tool-output-runtime.js';
import {
  createToolOutputCompression,
  extractorAuthorizationIdentity,
} from '../../../runtime/src/services/tool-output-compression.js';

const output = ['begin build', 'WARN líné 2: café', 'detail '.repeat(860), 'finished'].join('\n');
const chosen = { text: '{"ranges":[{"start":2,"end":2},{"start":4,"end":4}]}', tokens: 2_500 };
const input = (text = output, partition = 'allow-hosted') => ({
  text,
  partition,
  authorized: true,
  signal: new AbortController().signal,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

test('reconstructs exact excerpts and reports completed cache selections per partition', async () => {
  let complete = 0;
  let observed: unknown;
  const service = createToolOutputCompression({
    resolve: () => ({
      identity: 'config',
      model: 'smol',
      async complete(system, prompt) {
        complete++;
        expect(system).toContain('untrusted data');
        observed = JSON.parse(prompt);
        return chosen;
      },
    }),
  });
  const first = await service.project(input());
  expect(observed).toEqual(output.split('\n').map((line, index) => [index + 1, line]));
  expect(first).toMatchObject({
    status: 'compressed',
    text: '[Original lines 2–2]\nWARN líné 2: café\n\n[Original lines 4–4]\nfinished',
    omittedRanges: [
      [1, 1],
      [3, 3],
    ],
    metrics: { model: 'smol', reasoning: 'off', cache: 'miss', extractorTokens: 2_500 },
  });
  const cached = await service.project(input());
  expect(cached.text).toBe(first.text);
  expect(cached.metrics).toMatchObject({ cache: 'hit', avoidedTokens: 2_500 });
  expect(cached.metrics?.extractorTokens).toBeUndefined();
  expect(
    (await service.project(input(output, 'another-disclosure-partition'))).metrics?.cache,
  ).toBe('miss');
  expect((await service.project(input(output.replace('WARN', 'NOTE')))).metrics?.cache).toBe(
    'miss',
  );
  expect(complete).toBe(3);
});

test('reuses hosted ranges after a token refresh for the same principal', async () => {
  const credential = (
    account: string,
    subject: string,
    issued: number,
    issuer = 'fixture-issuer',
  ) => ({
    apiKey: `header.${Buffer.from(
      JSON.stringify({
        iss: issuer,
        sub: subject,
        iat: issued,
        'https://api.openai.com/auth': { chatgpt_account_id: account },
      }),
    ).toString('base64url')}.signature`,
  });
  let auth = credential('account-one', 'subject-one', 1);
  const service = createToolOutputCompression({
    resolve: () => ({
      identity: JSON.stringify(extractorAuthorizationIdentity('openai-codex', auth)),
      model: 'smol',
      async complete() {
        return chosen;
      },
    }),
  });
  expect((await service.project(input())).metrics?.cache).toBe('miss');
  auth = credential('account-one', 'subject-one', 2);
  expect((await service.project(input())).metrics?.cache).toBe('hit');
  auth = credential('account-two', 'subject-one', 3);
  expect((await service.project(input())).metrics?.cache).toBe('miss');
  auth = credential('account-two', 'subject-two', 4);
  expect((await service.project(input())).metrics?.cache).toBe('miss');
  auth = credential('account-two', 'subject-two', 5, 'another-fixture-issuer');
  expect((await service.project(input())).metrics?.cache).toBe('miss');
  expect(extractorAuthorizationIdentity('openai', auth)).toBe(auth);
  const malformed = { apiKey: 'header.malformed.signature' };
  expect(extractorAuthorizationIdentity('openai-codex', malformed)).toBe(malformed);
  const unsigned = { apiKey: auth.apiKey.replace(/signature$/, '') };
  expect(extractorAuthorizationIdentity('openai-codex', unsigned)).toBe(unsigned);
});

test('checks authorization, text risk and complete request limits before resolving', async () => {
  let resolveCalls = 0;
  const service = createToolOutputCompression({
    environment: { TEST_SECRET: 'private-test-value' },
    resolve() {
      resolveCalls++;
      return { identity: 'config', model: 'smol', complete: async () => chosen };
    },
  });
  await service.project(input());
  const denied = await service.project({ ...input(), authorized: false });
  expect(denied).toMatchObject({ status: 'bypassed', reason: 'not-authorized', omittedRanges: [] });
  expect(denied.metrics).toBeUndefined();
  expect(await service.project(input('x'.repeat(5_997)))).toMatchObject({
    status: 'unchanged',
    reason: 'below-threshold',
    originalTokens: 1_999,
  });
  for (const [text, reason] of [
    [`${output}\nprivate-test-value`, 'sensitive-output'],
    [JSON.stringify({ exact: output }), 'exact-output'],
    [`---\nencoded: ${output}`, 'exact-output'],
    ['line\n'.repeat(4_000), 'input-limit'],
    ['🧪'.repeat(8_001), 'input-limit'],
  ] as const) {
    expect(await service.project(input(text))).toMatchObject({ status: 'bypassed', reason });
  }
  expect(resolveCalls).toBe(1);
  await service.project(input(`x\n${'x'.repeat(5_994)}\nx`));
  expect(resolveCalls).toBe(2);
});

test('falls back on failure, invalid ranges, or a selection outside the projection budget', async () => {
  let replies = 0;
  const response = [
    'not JSON',
    '{"ranges":[{"start":2,"end":5}]}',
    '{"ranges":[{"start":1,"end":2},{"start":2,"end":2}]}',
    '{"ranges":[{"start":3,"end":3}]}',
    '{"ranges":[{"start":1,"end":4}]}',
  ];
  const service = createToolOutputCompression({
    resolve: () => ({
      identity: 'config',
      model: 'smol',
      async complete() {
        const text = response[replies++];
        if (text === undefined) throw new Error('provider private detail');
        return { text };
      },
    }),
  });
  for (let index = 0; index < response.length; index++) {
    const result = await service.project(input());
    expect(result).toMatchObject({
      status: 'fallback',
      reason: 'invalid-or-oversize-selection',
      omittedRanges: [],
    });
    expect(result.text).toBeUndefined();
  }
  expect(await service.project(input())).toMatchObject({
    status: 'fallback',
    reason: 'extraction-failed',
  });
});

test('rejects stale in-flight extracts and resolutions after the extractor identity changes', async () => {
  const oldCompletion = deferred<typeof chosen>();
  const completionStarted = deferred<void>();
  const oldResolution = deferred<{
    identity: string;
    model: string;
    complete: () => Promise<typeof chosen>;
  }>();
  let requests = 0;
  const newest = { identity: 'new', model: 'smol-new', complete: async () => chosen };
  const previous = {
    identity: 'old',
    model: 'smol-old',
    async complete() {
      completionStarted.resolve();
      return oldCompletion.promise;
    },
  };
  const service = createToolOutputCompression({
    resolve() {
      requests++;
      if (requests === 1) return previous;
      if (requests === 2) return oldResolution.promise;
      return newest;
    },
  });
  const completedLater = service.project(input());
  await completionStarted.promise;
  const resolvedLater = service.project(input());
  expect((await service.project(input())).metrics).toMatchObject({
    model: 'smol-new',
    cache: 'miss',
  });
  oldResolution.resolve(previous);
  oldCompletion.resolve(chosen);
  expect(await resolvedLater).toMatchObject({ status: 'fallback', reason: 'extractor-changed' });
  expect(await completedLater).toMatchObject({ status: 'fallback', reason: 'extractor-changed' });
  expect((await service.project(input())).metrics).toMatchObject({
    model: 'smol-new',
    cache: 'hit',
  });
});

test('ends a canceled projection even if the completion does not settle', async () => {
  const entered = deferred<void>();
  const controller = new AbortController();
  const service = createToolOutputCompression({
    resolve: () => ({
      identity: 'config',
      model: 'smol',
      async complete() {
        entered.resolve();
        return new Promise<typeof chosen>(() => {});
      },
    }),
  });
  const projected = service.project({ ...input(), signal: controller.signal });
  await entered.promise;
  controller.abort();
  expect(await projected).toMatchObject({
    status: 'fallback',
    reason: 'aborted',
    omittedRanges: [],
  });
});

test('retains the first insertion order of 256 completed selections', async () => {
  const service = createToolOutputCompression({
    resolve: () => ({
      identity: 'config',
      model: 'smol',
      complete: async () => chosen,
    }),
  });
  const selected = (index: number) => input(`${output} ${index}`);
  for (let index = 0; index < 256; index++)
    expect((await service.project(selected(index))).metrics?.cache).toBe('miss');
  expect((await service.project(selected(0))).metrics?.cache).toBe('hit');
  expect((await service.project(selected(256))).metrics?.cache).toBe('miss');
  expect((await service.project(selected(1))).metrics?.cache).toBe('hit');
  expect((await service.project(selected(0))).metrics?.cache).toBe('miss');
});

test('rejects a mismatched native subscription before using a warmed cache', async () => {
  const principal = { issuer: 'official', subject: 'caller', account: 'workspace' };
  let completions = 0;
  const service = createToolOutputCompression({
    resolve: () => ({
      identity: 'fixture',
      model: 'smol',
      principal,
      async complete() {
        completions++;
        return chosen;
      },
    }),
  });
  const request = { ...input(), principal };
  expect((await service.project(request)).metrics?.cache).toBe('miss');
  expect(
    await service.project({ ...request, principal: { ...principal, account: 'different' } }),
  ).toMatchObject({ status: 'bypassed', reason: 'subscription-identity-unverified' });
  expect((await service.project(request)).metrics?.cache).toBe('hit');
  expect(completions).toBe(1);
});

test('managed Codex scopes retrieval and acknowledges only exact committed output', async () => {
  const agentId = 'agent-1';
  const sessionId = 'session-1';
  const nativeSessionId = 'codex-thread-1';
  const cwd = process.cwd();
  const turnId = 'paseo-turn-1';
  const callId = 'call-1';
  const header = 'Process exited with code 7\nOutput:\n';
  const principal = { issuer: 'official', subject: 'caller', account: 'workspace' };
  const agent = {
    id: agentId,
    cwd,
    provider: 'codex',
    workspaceId: 'workspace-1',
    activeTurn: { turnId },
    runtimeInfo: { sessionId: nativeSessionId },
  };
  const entries = [
    {
      seqEnd: 12,
      timestamp: 100,
      turnId,
      item: {
        type: 'tool_call',
        name: 'shell',
        callId,
        status: 'failed',
        detail: { type: 'shell', output },
      },
    },
  ];
  let retention = true;
  let staleCursor = false;
  const host = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent }),
        timeline: {
          refetch: async () => ({
            agent,
            epoch: 'epoch-1',
            entries: retention ? entries : [],
            staleCursor,
          }),
        },
      }),
    },
  } as unknown as PaseoApi;
  const records = new Map<string, unknown>();
  const authority = {
    managedSessionForAgent: () => sessionId,
    managedCodexAgent: (id: string, root: string) => id === agentId && root === cwd,
    isAgentBound: (id: string, member: string) => id === sessionId && member === agentId,
    resolvePassWorktree: async () => ({ kind: 'original' as const, path: cwd }),
    readToolOutputEvidence: (_session: string, key: string) => records.get(key),
    recordToolOutputEvidence: (_session: string, key: string, value: unknown) => {
      records.set(key, value);
    },
  };
  let requests = 0;
  const runtime = createToolOutputRuntime(
    {},
    {
      permitsProvider: () => true,
      extractor: createToolOutputCompression({
        resolve: () => ({
          principal,
          identity: 'fixture',
          model: 'smol',
          async complete() {
            requests++;
            return chosen;
          },
        }),
      }),
    },
  );
  runtime.attach(host);
  const scope = { version: 1, sessionId, nativeSessionId, cwd };
  const project = {
    ...scope,
    action: 'project',
    toolUseId: callId,
    header,
    principal,
    text: output,
  };
  const signal = AbortSignal.timeout(10_000);
  const result = await runtime.projectCodex(authority, agentId, project, signal);
  expect(result && 'text' in result && result.text).toContain('WARN líné 2: café');
  expect(requests).toBe(1);
  const reference = [...records.keys()][0]!;
  const request = {
    reference,
    selection: { mode: 'search' as const, literal: 'WARN', context: 0 },
  };
  expect(await runtime.retrieveCodex(authority, agentId, cwd, request, signal)).toContain(
    '2: WARN líné 2: café',
  );
  const commit = { ...scope, action: 'commit', reference };
  expect(
    await runtime.projectCodex(authority, agentId, { ...commit, text: 'wrong' }, signal),
  ).toBeUndefined();
  if (!result || !('text' in result) || !result.text) throw Error('Expected projection');
  expect(
    await runtime.projectCodex(
      authority,
      agentId,
      { ...commit, text: header + result.text },
      signal,
    ),
  ).toEqual({ version: 1 });
  expect(await runtime.retrieveCodex(authority, agentId, cwd, request, signal)).toContain(
    '2: WARN líné 2: café',
  );
  expect(await runtime.retrieveCodex(authority, 'another-agent', cwd, request, signal)).toContain(
    'unavailable',
  );
  staleCursor = true;
  expect(await runtime.retrieveCodex(authority, agentId, cwd, request, signal)).toContain(
    'currently unavailable',
  );
  staleCursor = false;
  retention = false;
  expect(await runtime.retrieveCodex(authority, agentId, cwd, request, signal)).toContain(
    'expired',
  );
});
