import { afterEach, expect, test } from 'bun:test';
import { codexTest } from '../codex.js';
import { realpathSync, statSync } from 'node:fs';
import {
  guardCodexRequests,
  managedCodexConfig,
} from '../../../paseo-patches/idle-restart/workflow-policy.mjs';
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
      if (endpoint.endsWith('/native-policy')) return Response.json({ managed: true });
      return endpoint.endsWith('/open')
        ? Response.json({ sessionId: 'native-leader', leaderAgentId: 'native-leader' })
        : Response.json({ env: { LTCOOK_NATIVE_AGENT_ID: 'native-leader' } });
    }) as typeof fetch;
    const result = await hook({
      request: {
        ...openRequest,
        provider: 'pi',
        metadata: {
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
        metadata: { 'ltcook.workflowAgentId': 'native-leader' },
      },
    });
    expect(calls).toEqual([
      {
        endpoint: '/v1/workflow/native-policy',
        input: {
          nativeAgentId: 'native-leader',
          workspaceRoot: '/workspace',
          operation: 'resume',
        },
      },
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

test('unmanaged saved native conversations retain history and cannot execute', async () => {
  const hook = hooks()('agent.open.before');
  process.env.LTCOOK_RUNTIME_API_URL = 'http://runtime.invalid';
  process.env.LTCOOK_RUNTIME_USER_TOKEN = 'server-secret';
  const calls: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input));
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer server-secret');
    return Promise.resolve(Response.json({ managed: false }));
  }) as typeof fetch;
  for (const provider of ['pi', 'codex']) {
    const saved = { ...openRequest, reason: 'resume' as const, provider, metadata: {} };
    expect(await hook({ request: { ...saved, purpose: 'history' } })).toBeUndefined();
    await expect(hook({ request: saved })).rejects.toThrow('Start a new managed conversation.');
  }
  expect(calls).toEqual(Array(2).fill('http://runtime.invalid/v1/workflow/native-policy'));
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

codexTest(
  'binds a fresh regular managed Codex launch before requesting the workspace grant',
  async () => {
    const hook = hooks()('agent.open.before');
    process.env.LTCOOK_RUNTIME_API_URL = 'http://runtime.invalid';
    process.env.LTCOOK_RUNTIME_USER_TOKEN = 'server-secret';
    const calls: string[] = [];
    let accept = false;
    let bound = false;
    globalThis.fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer server-secret');
      const body = JSON.parse(String(init?.body));
      if (path === '/v1/workflow/native-policy') return Response.json({ managed: bound });
      if (path === '/v1/session/open') {
        expect(body).toEqual({
          workspaceRoot: '/workspace',
          sessionId: 'native-leader',
          codex: { nativeAgentId: 'native-leader' },
          teamSelection: { kind: 'none' },
        });
        bound = accept;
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
      metadata: {},
    };
    await expect(hook({ request })).rejects.toThrow('Native launch is unavailable');
    expect(calls.splice(0)).toEqual(['/v1/workflow/native-policy', '/v1/session/open']);
    accept = true;
    const opened = await hook({ request });
    expect(calls.splice(0)).toEqual([
      '/v1/workflow/native-policy',
      '/v1/session/open',
      '/v1/mcp/grant',
    ]);
    expect(opened?.mcpServers.ltcook_workspace).toMatchObject({
      headers: { Authorization: 'Bearer managed-workspace' },
    });
    await hook({ request: { ...request, reason: 'resume' } });
    await hook({ request: { ...request, reason: 'import' } });
    expect(calls).toEqual([
      '/v1/workflow/native-policy',
      '/v1/mcp/grant',
      '/v1/workflow/native-policy',
      '/v1/mcp/grant',
    ]);
  },
);

codexTest.each(['lost-admission', 'host-refused', 'unverified-mcp', 'new-host-mcp'] as const)(
  'managed Codex stops the client without fallback when %s',
  async (failure) => {
    const workspaceRoot = realpathSync(process.cwd());
    const { dev, ino } = statSync(workspaceRoot, { bigint: true });
    const restricted = failure === 'unverified-mcp' || failure === 'new-host-mcp';
    const policy = {
      managed: true,
      sessionId: 'native-leader',
      mode: restricted ? 'design' : 'chat',
      revision: 0,
      workspaceRoot,
      workspaceIdentity: `${dev}:${ino}`,
      access: { kind: restricted ? 'read-only' : 'full-access' },
      accessKey: 'full-access',
      reason: 'Writable Chat',
      guidance: 'Managed Chat',
    };
    process.env.LTCOOK_RUNTIME_API_URL = 'http://127.0.0.1:1';
    process.env.LTCOOK_RUNTIME_USER_TOKEN = 'fixture';
    let admissions = 0;
    globalThis.fetch = (async (_url, init) => {
      const admission = JSON.parse(String(init?.body)).admission;
      if (admission?.action === 'admit') admissions++;
      if (admission?.action === 'admit' && failure === 'lost-admission')
        throw new Error('Connection closed after Core accepted the admission');
      return Response.json(policy);
    }) as typeof fetch;
    let disposed = 0;
    let readConfig = 0;
    let recovered = false;
    const requested: { method: string; permissions?: string }[] = [];
    const session = {
      agentId: 'native-leader',
      config: { cwd: workspaceRoot, model: 'fixture' },
      providerOptions: {},
      ltcookLaunchPolicy: policy,
      ltcookPermissionProfiles: { read: 'read', chat: ':danger-full-access' },
      currentThreadId: null as string | null,
      savedCurrentThreadId: () => null,
      ltcookHostConfig: managedCodexConfig(
        { userAgent: 'codex/0.171.0' },
        { config: { mcp_servers: { configured: { enabled: true } } }, layers: [] },
      ),
      async disposeClient() {
        disposed++;
      },
    };
    const client = {
      child: { pid: process.pid },
      async request(
        method: string,
        params: { permissions?: string; threadId?: string; config?: unknown },
      ) {
        requested.push({ method, permissions: params.permissions });
        if (method === 'thread/start') {
          expect(params.config).toEqual(
            restricted
              ? {
                  mcp_servers: {
                    configured: { enabled: false },
                    beforeStart: { enabled: false },
                    ...(recovered && { added: { enabled: false } }),
                  },
                }
              : {},
          );
          return {
            thread: { id: recovered ? 'replacement' : 'thread' },
            activePermissionProfile: { id: 'read' },
            approvalPolicy: 'never',
            cwd: workspaceRoot,
            runtimeWorkspaceRoots: [workspaceRoot],
          };
        }
        if (method === 'config/read') {
          readConfig++;
          return {
            config: {
              mcp_servers: {
                configured: { enabled: true },
                beforeStart: { enabled: true },
                ...(readConfig > 1 && failure === 'new-host-mcp' && { added: { enabled: true } }),
              },
            },
          };
        }
        if (method === 'mcpServerStatus/list')
          return {
            data: [{ name: 'configured', runtimeStatus: recovered ? 'disabled' : 'connected' }],
            nextCursor: null,
          };
        if (recovered && method === 'turn/start') return { turn: { id: 'first-turn' } };
        throw new Error('The host refused Full Access');
      },
    };
    const nativeRequest = client.request;
    guardCodexRequests(session, client);
    await client.request('thread/start', {});
    session.currentThreadId = 'thread';
    await expect(client.request('turn/start', { threadId: 'thread' })).rejects.toThrow(
      restricted
        ? 'could not verify MCP isolation'
        : failure === 'lost-admission'
          ? 'safe managed Codex permissions'
          : 'host refused Full Access',
    );
    expect(admissions).toBe(restricted ? 0 : 1);
    expect(session.currentThreadId).toBe(failure === 'host-refused' ? 'thread' : null);
    expect(disposed).toBe(1);
    expect(requested).toEqual(
      restricted
        ? [
            { method: 'config/read', permissions: undefined },
            { method: 'thread/start', permissions: 'read' },
            { method: 'config/read', permissions: undefined },
            ...(failure === 'unverified-mcp'
              ? [{ method: 'mcpServerStatus/list', permissions: undefined }]
              : []),
          ]
        : failure === 'lost-admission'
          ? [
              { method: 'config/read', permissions: undefined },
              { method: 'thread/start', permissions: 'read' },
            ]
          : [
              { method: 'config/read', permissions: undefined },
              { method: 'thread/start', permissions: 'read' },
              { method: 'turn/start', permissions: ':danger-full-access' },
            ],
    );
    if (failure === 'new-host-mcp') {
      recovered = true;
      const replacement = { ...client, request: nativeRequest };
      guardCodexRequests(session, replacement);
      await replacement.request('thread/start', {});
      session.currentThreadId = 'replacement';
      expect(await replacement.request('turn/start', { threadId: 'replacement' })).toEqual({
        turn: { id: 'first-turn' },
      });
      expect(admissions).toBe(1);
    }
  },
);
