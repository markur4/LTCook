import { afterEach, expect, test } from 'bun:test';
import type {
  PluginServerContext,
  PluginHookContext,
  PluginHooks,
  PluginHookPayload,
  PluginHookResult,
} from '@getpaseo/plugin/server';
import contribute from '../../../runtime/src/paseo-plugin/index.server.js';

type Hook<Name extends keyof PluginHooks> = (
  payload: PluginHookPayload<Name>,
  context?: PluginHookContext,
) => Promise<PluginHookResult<Name>>;
const originalFetch = globalThis.fetch;
const oldEndpoint = process.env.LTCOOK_RUNTIME_API_URL;
const oldToken = process.env.LTCOOK_RUNTIME_USER_TOKEN;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (oldEndpoint === undefined) delete process.env.LTCOOK_RUNTIME_API_URL;
  else process.env.LTCOOK_RUNTIME_API_URL = oldEndpoint;
  if (oldToken === undefined) delete process.env.LTCOOK_RUNTIME_USER_TOKEN;
  else process.env.LTCOOK_RUNTIME_USER_TOKEN = oldToken;
});
function hooks() {
  const registered = new Map<string, unknown>();
  contribute({
    addHook(name: string, handler: unknown) {
      registered.set(name, handler);
      return () => registered.delete(name);
    },
    handle() {},
  } as unknown as PluginServerContext);
  return <Name extends keyof PluginHooks>(name: Name) => registered.get(name) as Hook<Name>;
}
const savedModel = {
  alias: 'mid',
  provider: 'openai-codex',
  model: 'gpt-6.1-terra',
  reasoning: 'high',
  preset: 'high',
  reasoningSource: 'team',
} as const;
const openRequest = {
  agentId: 'native-leader',
  workspaceId: 'workspace',
  provider: 'ltcook',
  cwd: '/workspace',
  reason: 'create' as const,
  purpose: 'interactive' as const,
  title: 'Work title',
  background: false,
  labels: {},
  metadata: { 'ltcook.team': 'default', 'ltcook.resolved-model': savedModel },
  tools: [],
  env: {},
  mcpServers: {},
};
test('adopts the actual Leader before obtaining scoped environment without creating an agent', async () => {
  const hook = hooks()('agent.open.before');
  process.env.LTCOOK_RUNTIME_API_URL = 'http://runtime.invalid';
  process.env.LTCOOK_RUNTIME_USER_TOKEN = 'server-secret';
  const calls: Array<{ path: string; body: unknown }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ path: String(url), body: JSON.parse(String(init?.body)) });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer server-secret');
    return String(url).endsWith('/prepare')
      ? Response.json({
          env: { LTCOOK_NATIVE_AGENT_ID: 'native-leader', LTCOOK_MEMBER_KEY: 'leader' },
        })
      : Response.json({ sessionId: 'native-leader' });
  }) as typeof fetch;
  const result = await hook({ request: { ...openRequest, reason: 'resume' } });
  expect(calls.map((call) => call.path)).toEqual([
    'http://runtime.invalid/v1/session/open',
    'http://runtime.invalid/v1/session/prepare',
  ]);
  expect(calls[0]?.body).toEqual({
    sessionId: 'native-leader',
    leaderAgentId: 'native-leader',
    workspaceRoot: '/workspace',
    teamSelection: 'default',
  });
  expect(calls[1]?.body).toMatchObject({ savedModel });
  expect(result?.env.LTCOOK_NATIVE_AGENT_ID).toBe('native-leader');
  expect(result?.title).toBe('Work title');
});

test.each([{ kind: 'none' }, { kind: 'team', teamId: 'default' }])(
  'manages a native Pi draft with %o and keeps the selected native model',
  async (selection) => {
    const hook = hooks()('agent.open.before');
    process.env.LTCOOK_RUNTIME_API_URL = 'http://runtime.invalid';
    process.env.LTCOOK_RUNTIME_USER_TOKEN = 'server-secret';
    const calls: Array<{ endpoint: string; input: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const endpoint = new URL(String(input)).pathname;
      calls.push({ endpoint, input: JSON.parse(String(init?.body)) });
      return endpoint.endsWith('/open')
        ? Response.json({ sessionId: 'native-leader', leaderAgentId: 'native-leader' })
        : Response.json({ env: { LTCOOK_NATIVE_AGENT_ID: 'native-leader' } });
    }) as typeof fetch;
    const result = await hook({
      request: {
        ...openRequest,
        provider: 'pi',
        metadata: {
          'ltcook.piCreation': 'managed',
          ...(selection.kind === 'team' && { 'ltcook.piTeam': selection }),
        },
      },
    });
    const identity = {
      sessionId: 'native-leader',
      leaderAgentId: 'native-leader',
      workspaceRoot: '/workspace',
    };
    expect(calls).toEqual([
      { endpoint: '/v1/session/open', input: { ...identity, teamSelection: selection } },
      { endpoint: '/v1/session/prepare', input: { ...identity, useNativeModel: true } },
    ]);
    expect(result?.env).toMatchObject({
      LTCOOK_NATIVE_AGENT_ID: 'native-leader',
      LTCOOK_WORKFLOW_FRESH_PI: 'native-leader',
      LTCOOK_RESOLVED_MODEL: '',
    });

    calls.splice(0);
    await hook({
      request: {
        ...openRequest,
        provider: 'pi',
        reason: 'resume',
        metadata: { 'ltcook.piCreation': 'managed', 'ltcook.workflowAgentId': 'native-leader' },
      },
    });
    expect(calls).toEqual([
      { endpoint: '/v1/session/prepare', input: { ...identity, useNativeModel: true } },
    ]);
  },
);

test.each(['ltcook', 'pi'])(
  'applies the retired @medium check only to interactive %s opens',
  async (provider) => {
    const hook = hooks()('agent.open.before');
    process.env.LTCOOK_RUNTIME_API_URL = 'http://runtime.invalid';
    process.env.LTCOOK_RUNTIME_USER_TOKEN = 'server-secret';
    let runtimeCalls = 0;
    globalThis.fetch = (() => {
      runtimeCalls++;
      throw new Error('Unexpected runtime call');
    }) as unknown as typeof fetch;
    const labels: Record<string, string> =
      provider === 'pi' ? { 'ltcook.session': 'managed-session' } : {};
    const request = {
      ...openRequest,
      provider,
      labels,
      reason: 'resume' as const,
      metadata: {
        ...openRequest.metadata,
        'ltcook.resolved-model': { ...savedModel, alias: 'medium' },
      },
    };
    expect(await hook({ request: { ...request, purpose: 'history' } })).toBeUndefined();
    await expect(hook({ request })).rejects.toThrow(
      'The saved @medium model alias is now @mid. Start a new Session.',
    );
    expect(runtimeCalls).toBe(0);
  },
);

test('native Pi, Codex, and history access never activate a Team', async () => {
  const hook = hooks()('agent.open.before');
  process.env.LTCOOK_RUNTIME_API_URL = 'http://runtime.invalid';
  process.env.LTCOOK_RUNTIME_USER_TOKEN = 'server-secret';
  const calls: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input));
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer server-secret');
    return Promise.resolve(Response.json({ token: 'scoped-to-the-workspace' }));
  }) as typeof fetch;
  for (const provider of ['pi', 'codex']) {
    const prepared = await hook({
      request: { ...openRequest, provider, env: { LTCOOK_RUNTIME_USER_TOKEN: 'server-secret' } },
    });
    expect(prepared?.mcpServers.ltcook_workspace).toMatchObject({
      type: 'http',
      url: 'http://runtime.invalid/mcp',
      headers: { Authorization: 'Bearer scoped-to-the-workspace' },
    });
    expect(JSON.stringify(prepared)).not.toContain('server-secret');
  }
  expect(
    await hook({
      request: {
        ...openRequest,
        provider: 'pi',
        labels: { 'ltcook.session': 'managed-session' },
        metadata: {},
      },
    }),
  ).toBeUndefined();
  expect(await hook({ request: { ...openRequest, purpose: 'history' } })).toBeUndefined();
  expect(calls).toEqual(Array(2).fill('http://runtime.invalid/v1/mcp/grant'));
});
test('missing Team selection fails before opening native LTCook', async () => {
  const hook = hooks()('agent.create.before');
  await expect(
    hook({ request: { config: { provider: 'ltcook', cwd: '/workspace' }, metadata: {} } }),
  ).rejects.toThrow('Choose an installed Team');
  expect(
    await hook({ request: { config: { provider: 'pi', cwd: '/workspace' } } }),
  ).toBeUndefined();
});

test('records native turn receipts independently of timeline decoration', async () => {
  const hook = hooks()('agent.turn.after');
  process.env.LTCOOK_RUNTIME_API_URL = 'http://runtime.invalid';
  process.env.LTCOOK_RUNTIME_USER_TOKEN = 'server-secret';
  const receipts: unknown[] = [];
  globalThis.fetch = (async (_url, options) => {
    receipts.push(JSON.parse(String(options?.body)));
    return Response.json({});
  }) as typeof fetch;
  let appended = 0;
  const timeline = {
    async append() {
      appended++;
    },
    async refetch() {
      return { epoch: 'rewound', agent: { archivedAt: null }, reset: true, entries: [] };
    },
  };
  const context = {
    signal: new AbortController().signal,
    paseo: { agents: { ref: () => ({ timeline }) } } as unknown as PluginHookContext['paseo'],
  };
  const turn = {
    agent: {
      id: 'native-leader',
      workspaceId: 'workspace',
      parentAgentId: null,
      provider: 'pi',
      cwd: '/workspace',
      title: null,
      background: false,
      metadata: {},
    },
    turnId: 'turn',
    outcome: { kind: 'completed' as const },
    timeline: [],
  };
  await hook(turn, context);
  await hook({ ...turn, turnId: 'another' }, context);
  expect(receipts).toEqual([
    { nativeAgentId: 'native-leader', turnId: 'turn', outcome: 'completed' },
    { nativeAgentId: 'native-leader', turnId: 'another', outcome: 'completed' },
  ]);
  expect(appended).toBe(0);
});

test('a real turn fails before inference when native initialization is unavailable', async () => {
  const { createRuntime } = await import('../../../runtime/src/core/runtime.js');
  const { default: team } = await import('../../../teams/default-minimal/src/index.js');
  const runtime = createRuntime({
    databasePath: ':memory:',
    team,
    agents: {
      async list() {
        throw new Error('Native directory unavailable');
      },
      async create() {
        throw new Error('Unexpected native creation');
      },
      async inspect() {
        return null;
      },
      async send() {},
      async close() {},
    },
  });
  try {
    await runtime.openSession({
      id: 'leader-native',
      leaderAgentId: 'leader-native',
      workspaceRoot: '/workspace',
    });
    await expect(
      runtime.execute(
        'leader-native',
        { kind: 'agent', nativeAgentId: 'leader-native' },
        {
          type: 'guidance.loaded',
          inspection: { resources: [], diagnostics: [] },
          waitUntilReady: true,
        },
      ),
    ).rejects.toThrow('Native directory unavailable');
    await expect(
      runtime.execute(
        'leader-native',
        { kind: 'agent', nativeAgentId: 'unbound-native' },
        {
          type: 'guidance.loaded',
          inspection: { resources: [], diagnostics: [] },
          waitUntilReady: true,
        },
      ),
    ).rejects.toThrow('Session must be explicitly opened');
  } finally {
    await runtime.close();
  }
});

test('binds a fresh regular managed Codex launch before requesting the workspace grant', async () => {
  const hook = hooks()('agent.open.before');
  process.env.LTCOOK_RUNTIME_API_URL = 'http://runtime.invalid';
  process.env.LTCOOK_RUNTIME_USER_TOKEN = 'server-secret';
  const calls: string[] = [];
  let accept = false;
  globalThis.fetch = (async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer server-secret');
    const body = JSON.parse(String(init?.body));
    if (path === '/v1/session/open') {
      expect(body).toEqual({
        workspaceRoot: '/workspace',
        sessionId: 'native-leader',
        codex: { nativeAgentId: 'native-leader' },
        teamSelection: { kind: 'none' },
      });
      return accept
        ? Response.json({ sessionId: 'native-leader', leaderAgentId: 'native-leader' })
        : Response.json({ error: 'Native launch is unavailable' }, { status: 409 });
    }
    expect(body.nativeAgentId).toBe('native-leader');
    return Response.json({ token: 'managed-workspace' });
  }) as typeof fetch;
  const request = {
    ...openRequest,
    provider: 'codex',
    metadata: { 'ltcook.codexCreation': 'managed' },
  };
  await expect(hook({ request })).rejects.toThrow('Native launch is unavailable');
  expect(calls.splice(0)).toEqual(['/v1/session/open']);
  accept = true;
  const opened = await hook({ request });
  expect(calls.splice(0)).toEqual(['/v1/session/open', '/v1/mcp/grant']);
  expect(opened?.mcpServers.ltcook_workspace).toMatchObject({
    headers: { Authorization: 'Bearer managed-workspace' },
  });
  await hook({ request: { ...request, reason: 'resume' } });
  await hook({ request: { ...request, reason: 'import' } });
  await hook({ request: { ...request, metadata: { 'ltcook.codexCreation': 'unmanaged' } } });
  expect(calls).toEqual(Array(3).fill('/v1/mcp/grant'));
});
