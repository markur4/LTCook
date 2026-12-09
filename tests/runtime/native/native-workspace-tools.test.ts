import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { codexTest } from '../codex.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WorkspaceMcp } from '../../../runtime/src/integrations/mcp.js';
import type { RuntimeController } from '../../../runtime/src/workflow-api/index.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { ToolCatalog } from '../../../runtime/src/tools/catalog.js';
import { createColgrepProvider } from '../../../runtime/src/repository/providers/colgrep.js';
import { createRepoSearchTool } from '../../../runtime/src/tools/repo-search.js';
import { createRepoLocateTool } from '../../../runtime/src/tools/repo-locate.js';
import { createWebTools, type WebToolService } from '../../../runtime/src/tools/web.js';
import { RiedService } from '../../../runtime/src/repository/discovery.js';
import { RiedAccessError, type RiedRequest } from '../../../runtime/src/repository/requests.js';
import { freePort, snapshotFor } from './native-boundary-fixtures.js';

describe('native workspace tools', () => {
  codexTest(
    'a managed Codex grant exposes scoped repository reads and cannot admit its own writable turn',
    async () => {
      const secret = 'fixture-master';
      const nativeAgentId = 'managed-codex';
      const root = process.cwd();
      const controller = {
        managedSessionForAgent: (id: string) => (id === nativeAgentId ? 'session' : undefined),
        managedCodexAgent: (id: string, cwd: string) => id === nativeAgentId && cwd === root,
        nativeWorkflowPolicy: (input: { nativeAgentId: string; workspaceRoot: string }) =>
          input.nativeAgentId === nativeAgentId && input.workspaceRoot === root
            ? {
                managed: true,
                sessionId: 'session',
                mode: 'chat',
                revision: 0,
                workspaceRoot: root,
                guidance: 'Fixture scope.',
                workspaceIdentity: 'fixture',
                access: { kind: 'full-access' },
                accessKey: 'full-access',
                reason: 'Fixture scope.',
              }
            : { managed: false },
      } as RuntimeController;
      const authority = `127.0.0.1:${await freePort()}`;
      const catalog = new ToolCatalog([
        createRepoSearchTool(createColgrepProvider({ deploymentDirectory: '' })),
        ...createWebTools({
          call: async () => {
            throw new Error('Unscoped invocation');
          },
        } as unknown as WebToolService),
      ]);
      const api = new RuntimeApi(controller, secret, authority, new SessionActivation());
      const endpoint = await api.listen();
      api.setWorkspaceMcp(new WorkspaceMcp(catalog, authority));
      const client = new Client({ name: 'managed-chat-fixture', version: '1' });
      const post = (path: string, token: string, body: unknown) =>
        fetch(`${endpoint}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      try {
        const grant = await post('/v1/mcp/grant', secret, {
          nativeAgentId,
          workspaceRoot: root,
          provider: 'codex',
        });
        expect(grant.status).toBe(200);
        const { token } = await grant.json();
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${endpoint}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        );
        expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
          'ltcook_repo_search',
        ]);
        expect(
          await client.callTool({ name: 'ltcook_web_search', arguments: { query: 'fixture' } }),
        ).toMatchObject({ isError: true });
        const response = await post(
          '/v1/workflow/native-policy',
          agentBearer(secret, nativeAgentId),
          {
            nativeAgentId,
            workspaceRoot: root,
            operation: 'turn',
            admission: {
              action: 'admit',
              id: crypto.randomUUID(),
              pid: process.pid,
              revision: 0,
              workspaceIdentity: 'fixture',
              accessKey: 'full-access',
            },
          },
        );
        expect(response.status).toBe(403);
      } finally {
        await client.close();
        await api.close();
      }
    },
  );

  test('managed workspace tools enforce runtime authorization before invoking the catalog', async () => {
    const master = 'test-master';
    const nativeAgentId = 'bound-web-agent';
    let allowed = false;
    let authorized = 0;
    let invoked = 0;
    const controller = {
      snapshot() {
        throw new Error('Managed tool authorization must not read a Session snapshot');
      },
      authorizeWorkspaceTool(sessionId: string, agentId: string) {
        authorized++;
        if (sessionId !== 'session-1' || agentId !== nativeAgentId)
          return { allowed: false, unbound: true, reason: 'Native identity is not bound' };
        return allowed
          ? { allowed: true, workspaceRoot: process.cwd(), reason: 'Authorized' }
          : { allowed: false, reason: 'Tool budget exhausted' };
      },
    } as unknown as RuntimeController;
    const authority = `127.0.0.1:${await freePort()}`;
    const api = new RuntimeApi(undefined, master, authority, new SessionActivation());
    const searchResult = {
      content: 'Search result',
      responseId: 'search-result',
      queries: [
        {
          query: 'release evidence',
          sources: [{ title: 'Official release', url: 'https://example.org/release', snippet: '' }],
        },
      ],
    };
    const service = {
      async call() {
        invoked++;
        return searchResult;
      },
    } as unknown as WebToolService;
    const repositorySearch = createRepoSearchTool(
      createColgrepProvider({ deploymentDirectory: '' }),
    );
    const tools = new ToolCatalog([
      ...createWebTools(service),
      repositorySearch,
      createRepoLocateTool(repositorySearch),
    ]);
    const endpoint = await api.listen();
    const call = (agentId: string = nativeAgentId, toolName = 'ltcook_web_search') =>
      fetch(`${endpoint}/v1/workspace-tool`, {
        method: 'POST',
        headers: { authorization: `Bearer ${agentBearer(master, agentId)}` },
        body: JSON.stringify({
          sessionId: 'session-1',
          nativeAgentId: agentId,
          toolName,
          toolArgs: { query: 'release evidence' },
        }),
      });
    try {
      const preReady = await call();
      expect(preReady.status).toBe(503);
      expect(await preReady.json()).toEqual({ error: 'LTCook runtime is not ready' });
      api.setRuntime(controller);
      const noCatalog = await call();
      expect(noCatalog.status).toBe(403);
      expect(await noCatalog.text()).toBe('{}');
      expect(authorized).toBe(0);
      api.setWorkspaceTools(tools);

      const denied = await call();
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: 'Tool budget exhausted' });
      expect(authorized).toBe(1);
      expect(invoked).toBe(0);
      allowed = true;
      expect((await call('unbound')).status).toBe(403);
      expect(invoked).toBe(0);
      expect(await (await call()).json()).toEqual(searchResult);
      expect(authorized).toBe(3);
      expect(invoked).toBe(1);
      const search = await call(nativeAgentId, 'ltcook_repo_search');
      expect(search.status).toBe(200);
      expect(await search.json()).toMatchObject({
        status: 'unavailable',
        provider: 'colgrep',
        partial: true,
        diagnostics: [
          {
            source: 'colgrep',
            code: 'unavailable',
            message: expect.stringMatching(/ColGREP.*setup/i),
          },
        ],
      });
      expect(await (await call('unbound', 'ltcook_repo_search')).text()).toBe('{}');
      expect(authorized).toBe(5);
      const locate = await call(nativeAgentId, 'ltcook_repo_locate');
      expect(locate.status).toBe(200);
      expect(await locate.json()).toMatchObject({
        followUp: 'initial-unavailable',
        searches: [{ mode: 'hybrid', status: 'unavailable', provider: 'colgrep' }],
      });
      expect((await call('unbound', 'ltcook_repo_locate')).status).toBe(403);
      expect(authorized).toBe(7);
    } finally {
      await api.close();
    }
  });
  test('Session RIED requires a current agent binding or a registered user Session', async () => {
    const master = 'ried-user-secret';
    const nativeAgentId = 'ried-native-agent';
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'ltcook-ried-http-'));
    await writeFile(join(workspaceRoot, 'source.ts'), 'export const value = true;');
    const snapshot = snapshotFor(nativeAgentId, true, 'session-1', workspaceRoot);
    const ried = new RiedService(join(workspaceRoot, 'cache'), undefined, () => undefined);
    const scopedAgentId = 'ried-pass-agent';
    const calls: Array<{ sessionId: string; request: RiedRequest; agentId?: string }> = [];
    const inventory = { provider: 'ried' };
    let failure: Error | undefined;
    const controller = {
      snapshot: () => snapshot,
      isAgentBound: (sessionId: string, agentId: string) =>
        sessionId === snapshot.session.id &&
        (agentId === nativeAgentId || agentId === scopedAgentId),
      async ried(sessionId: string, request: RiedRequest, agentId?: string) {
        calls.push({ sessionId, request, agentId });
        if (failure) throw failure;
        return request.operation === 'summary'
          ? inventory
          : ried.get({ id: sessionId, workspaceRoot, boundWorkspace: true }, request);
      },
    } as RuntimeController;
    const activation = new SessionActivation();
    const api = new RuntimeApi(controller, master, `127.0.0.1:${await freePort()}`, activation);
    const endpoint = await api.listen();
    const call = (bearer: string, id = nativeAgentId, request: object = { operation: 'summary' }) =>
      fetch(`${endpoint}/v1/ried`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          sessionId: snapshot.session.id,
          nativeAgentId: id,
          ...request,
        }),
      });
    try {
      const inactive = await call(master);
      expect(inactive.status).toBe(403);
      expect(await inactive.json()).toEqual({ error: 'session is not active in this runtime' });
      const unbound = await call(agentBearer(master, 'unbound'), 'unbound');
      expect(unbound.status).toBe(403);
      expect(await unbound.json()).toEqual({ error: 'native agent is not bound to this session' });
      expect(calls).toEqual([]);

      const bearer = agentBearer(master, nativeAgentId);
      expect((await call(bearer, nativeAgentId, { operation: 'invalid' })).status).toBe(400);
      const agentResult = await call(bearer);
      expect(agentResult.status).toBe(200);
      expect(await agentResult.json()).toEqual({ value: inventory });
      const scopedResult = await call(agentBearer(master, scopedAgentId), scopedAgentId);
      expect(scopedResult.status).toBe(200);

      activation.register(snapshot.session.workspaceRoot, snapshot.session.id);
      const userResult = await call(master);
      expect(userResult.status).toBe(200);
      expect(await userResult.json()).toEqual({ value: inventory });
      expect(calls).toEqual([
        {
          sessionId: snapshot.session.id,
          request: { operation: 'summary' },
          agentId: nativeAgentId,
        },
        {
          sessionId: snapshot.session.id,
          request: { operation: 'summary' },
          agentId: scopedAgentId,
        },
        { sessionId: snapshot.session.id, request: { operation: 'summary' }, agentId: undefined },
      ]);
      for (const [request, reason] of [
        [{ operation: 'map', target: 'missing' }, /Repository target does not exist/],
        [{ operation: 'map', target: '../outside' }, /workspace-relative path/],
        [
          { operation: 'outline', target: 'source.ts', filter: { includePaths: ['*.ts'] } },
          /outline filters require a directory/,
        ],
        [
          { operation: 'section', section: 'workflows', filter: { includeRegex: ['['] } },
          /filter\.includeRegex/,
        ],
      ] as const) {
        const result = await call(bearer, nativeAgentId, request);
        expect(result.status).toBe(400);
        expect(await result.json()).toMatchObject({ error: expect.stringMatching(reason) });
      }
      for (const [kind, status] of [
        ['forbidden', 403],
        ['checkout-changed', 409],
        ['unavailable', 503],
      ] as const) {
        failure = new RiedAccessError(kind, 'RIED fixture reason');
        const result = await call(bearer);
        expect(result.status).toBe(status);
        expect(await result.json()).toEqual({ error: 'RIED fixture reason' });
      }
      failure = new Error('Untrusted process detail');
      const unexpected = await call(bearer);
      expect(unexpected.status).toBe(500);
      expect(await unexpected.json()).toEqual({ error: 'RIED could not read the workspace' });
    } finally {
      await api.close();
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
