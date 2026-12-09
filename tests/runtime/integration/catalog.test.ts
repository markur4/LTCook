import { expect, test } from 'bun:test';
import { codexTest } from '../codex.js';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { WorkspaceMcp } from '../../../runtime/src/integrations/mcp.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { catalogDetailSchema, catalogSnapshotSchema } from '@ltcook/inspection-contracts/catalog';
import { RiedService } from '../../../runtime/src/repository/discovery.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';
import {
  CatalogPiObservations,
  createCatalogHarnessAdapter,
} from '../../../runtime/src/services/catalog/harnesses.js';
import { CatalogService } from '../../../runtime/src/services/catalog/service.js';
import { ToolCatalog } from '../../../runtime/src/tools/catalog.js';
import { createDeliverTool } from '../../../runtime/src/tools/deliver.js';
import { createRiedTool } from '../../../runtime/src/tools/ried.js';
import type { RuntimeController } from '../../../runtime/src/workflow-api/index.js';

async function unusedPort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === 'string') throw new Error('Loopback port is unavailable.');
  return address.port;
}

test('operator routes enforce authentication and disclose no historical source after removal', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-catalog-api-'));
  const token = 'catalog-fixture-operator';
  const api = new RuntimeApi(
    undefined,
    token,
    `127.0.0.1:${await unusedPort()}`,
    new SessionActivation(),
  );
  try {
    const file = path.join(root, 'AGENTS.md');
    await writeFile(file, '# Fixture\nRead the fixture instructions.\n');
    const skill = path.join(root, '.agents', 'skills', 'catalog-fixture');
    await mkdir(path.join(skill, 'references'), { recursive: true });
    await writeFile(
      path.join(skill, 'SKILL.md'),
      '---\nname: catalog-fixture\n---\n# Fixture skill\n',
    );
    await writeFile(path.join(skill, 'references', 'guide.md'), '# Real supporting content\n');
    const workspace = await openRepositoryWorkspace(root);
    const service = new CatalogService({
      resolve: async (scope) =>
        scope.kind === 'global'
          ? {
              identity: 'fixture-global',
              instructions: {
                roots: [{ id: 'fixture', kind: 'workspace', workspace }],
                seeds: [],
                unavailable: [],
              },
              workspaces: new Map([['fixture', 'fixture-workspace']]),
              scopeOptions: [
                {
                  scope: { kind: 'workspace', workspaceId: 'fixture-workspace' },
                  label: 'Fixture workspace',
                },
              ],
            }
          : undefined,
    });
    const observations: unknown[] = [];
    api.setCatalog(service, async (session, agent, value) => {
      if (session !== 'fixture-session' || agent !== 'alpha') return false;
      observations.push(value);
      return true;
    });
    const endpoint = await api.listen();
    const post = (route: string, body: Record<string, unknown>, bearer: string) =>
      fetch(`${endpoint}/v1/catalog/${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const read = { scope: { kind: 'global' } };
    const alpha = agentBearer(token, 'alpha');
    expect((await post('snapshot', read, 'wrong-token')).status).toBe(401);
    expect((await post('snapshot', { ...read, nativeAgentId: 'alpha' }, alpha)).status).toBe(403);
    const observation = {
      nativeAgentId: 'alpha',
      sessionId: 'fixture-session',
      observation: { marker: 'sanitized fixture' },
    };
    expect((await post('observe', observation, token)).status).toBe(403);
    expect((await post('observe', { ...observation, nativeAgentId: 'beta' }, alpha)).status).toBe(
      401,
    );
    expect((await post('observe', { ...observation, sessionId: 'other' }, alpha)).status).toBe(403);
    expect((await post('observe', observation, alpha)).status).toBe(204);
    expect(observations).toEqual([observation.observation]);

    const response = await post('snapshot', read, token);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const snapshot = catalogSnapshotSchema.parse(await response.json());
    const item = snapshot.entries.find(({ name }) => name === 'AGENTS.md');
    expect(item).toBeDefined();
    expect(snapshot.scopeOptions).toEqual([
      {
        scope: { kind: 'workspace', workspaceId: 'fixture-workspace' },
        label: 'Fixture workspace',
      },
    ]);
    const entryId = snapshot.entries.find(({ name }) => name === 'catalog-fixture')!.id;
    const support = { snapshotId: snapshot.id, entryId, supportingFile: 'references/guide.md' };
    const skillDetail = await post('detail', support, token);
    expect(catalogDetailSchema.parse(await skillDetail.json())).toMatchObject({
      supportingFile: 'references/guide.md',
      content: '# Real supporting content\n',
      entry: { supportingFiles: ['references/guide.md'] },
    });
    const outside = await post(
      'detail',
      { ...support, supportingFile: '../../../AGENTS.md' },
      token,
    );
    expect(await outside.json()).toBeNull();
    expect((await post('detail', { ...support, nativeAgentId: 'alpha' }, alpha)).status).toBe(403);
    const link = { snapshotId: snapshot.id, entryId: item!.id };
    const detail = await post('detail', link, token);
    expect(await detail.json()).toMatchObject({
      contentStatus: 'available',
      sourceTarget: { workspaceId: 'fixture-workspace', path: workspace.root + '/AGENTS.md' },
    });
    await rm(file);
    const historical = await post('detail', link, token);
    expect(await historical.json()).toMatchObject({ contentStatus: 'unavailable' });

    const latest = await post('snapshot', { ...read, refresh: true }, token);
    expect(catalogSnapshotSchema.parse(await latest.json()).entries).not.toContainEqual(item);
    const retained = await post('snapshot', { ...read, snapshotId: snapshot.id }, token);
    expect(retained.status).toBe(200);
    expect(catalogSnapshotSchema.parse(await retained.json())).toEqual(snapshot);
    const wrongScope = await post(
      'snapshot',
      {
        scope: { kind: 'workspace', workspaceId: 'fixture-workspace' },
        snapshotId: snapshot.id,
      },
      token,
    );
    expect(wrongScope.status).toBe(403);
    expect(await wrongScope.json()).toMatchObject({
      error: expect.stringContaining('another scope'),
    });
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Catalog reports matching MCP offers without claiming native model exposure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-catalog-offer-'));
  const workspace = await openRepositoryWorkspace(root);
  const scope = { kind: 'agent', agentId: 'fixture-agent' } as const;
  const authority = '127.0.0.1:8080';
  const api = new RuntimeApi(
    {
      nativeWorkflowPolicy: () => ({
        managed: true,
        sessionId: 'fixture-session',
        mode: 'chat',
        revision: 0,
        workspaceRoot: workspace.root,
        guidance: 'Fixture scope.',
        workspaceIdentity: 'fixture',
        access: { kind: 'read-only' },
        accessKey: 'read-only',
        reason: 'Fixture scope',
      }),
    } as RuntimeController,
    'catalog-fixture-operator',
    authority,
    new SessionActivation(),
  );
  const tools = new ToolCatalog([
    createRiedTool(new RiedService(path.join(root, 'cache'))),
    createDeliverTool(async () => {
      throw new Error('Catalog must not invoke Deliver.');
    }),
  ]);
  let deliverAvailable = true;
  const mcp = new WorkspaceMcp(
    tools,
    authority,
    undefined,
    undefined,
    undefined,
    undefined,
    () => (deliverAvailable ? 'fixture-session' : undefined),
    undefined,
    async () => {
      throw new Error('Catalog must not invoke workflow tools.');
    },
  );
  let checkoutId = workspace.cacheIdentity;
  let changeDeliverDuringCapture = false;
  const service = new CatalogService({
    now: () => 100,
    resolve: async () => ({
      identity: 'fixture-agent-checkout',
      instructions: { roots: [], seeds: [], unavailable: [] },
      workspaces: new Map(),
      nativeSessionId: 'native-session',
      checkoutId,
      harness: 'codex',
    }),
    adapters: [
      {
        unavailable: [],
        collect: () => {
          if (changeDeliverDuringCapture) deliverAvailable = true;
          return {
            coverage: [],
            entries: tools.definitions.map(({ name }) => ({
              id: `ltcook:tool:${name}`,
              name,
              category: 'tools',
              source: 'ltcook',
              scopes: [{ kind: 'global' }],
              provenance: [],
              observations: [
                {
                  claim: 'registered',
                  state: 'confirmed',
                  observedAt: 100,
                  freshness: 'current',
                  provenance: 'Runtime registry',
                },
              ],
            })),
          };
        },
      },
    ],
  });
  api.setWorkspaceMcp(mcp);
  api.setCatalog(service);
  try {
    const bearer = await mcp.grant(scope.agentId, workspace.root, true, true, true, true);
    const initial = catalogSnapshotSchema.parse(await service.snapshot(scope));
    const ried = initial.entries.find(({ name }) => name === 'ltcook_ried');
    expect(ried?.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ claim: 'registered', state: 'confirmed' }),
        expect.objectContaining({
          claim: 'applicable',
          state: 'confirmed',
          checkoutId,
          nativeSessionId: 'native-session',
        }),
      ]),
    );
    for (const name of ['ltcook_team', 'ltcook_workflow_document_write']) {
      expect(initial.entries.find((entry) => entry.name === name)).toMatchObject({
        transport: 'mcp',
        observations: expect.arrayContaining([
          expect.objectContaining({ claim: 'registered', state: 'confirmed' }),
          expect.objectContaining({ claim: 'applicable', state: 'confirmed' }),
        ]),
      });
    }
    expect(initial.entries.flatMap(({ observations }) => observations)).not.toContainEqual(
      expect.objectContaining({ claim: 'exposed' }),
    );
    expect(JSON.stringify(initial)).not.toContain(bearer);

    deliverAvailable = false;
    const previousDeliver = await service.detail(initial.id, 'ltcook:tool:ltcook_deliver');
    expect(previousDeliver?.entry.observations).toContainEqual(
      expect.objectContaining({ claim: 'applicable', state: 'confirmed', freshness: 'stale' }),
    );
    const updated = await service.snapshot(scope);
    expect(updated.id).not.toBe(initial.id);
    const updatedDeliver = updated.entries.find(({ name }) => name === 'ltcook_deliver');
    expect(updatedDeliver?.observations).toContainEqual(
      expect.objectContaining({
        claim: 'applicable',
        state: 'excluded',
        reason: expect.stringContaining('Requires an authorized managed preparation or Pass.'),
      }),
    );

    changeDeliverDuringCapture = true;
    await expect(service.snapshot(scope, true)).rejects.toThrow('Catalog scope changed');
    changeDeliverDuringCapture = false;

    checkoutId = 'different-checkout';
    const refreshed = await service.snapshot(scope);
    expect(
      refreshed.entries.find(({ name }) => name === 'ltcook_ried')?.observations,
    ).toMatchObject([{ claim: 'registered', state: 'confirmed' }]);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
});

codexTest(
  'manual Global refresh lists a configured Codex MCP server without contacting it',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ltcook-catalog-mcp-'));
    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      socket.end();
    }).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Loopback port is unavailable.');
      await writeFile(
        path.join(root, 'config.toml'),
        `[mcp_servers.fixture_disconnected]\nurl = "http://127.0.0.1:${address.port}/mcp"\nbearer_token_env_var = "PRIVATE_FIXTURE_NAME"\n`,
      );
      const service = new CatalogService({
        resolve: async () => ({
          identity: 'offline',
          instructions: { roots: [], seeds: [], unavailable: [] },
          workspaces: new Map(),
        }),
        adapters: [
          createCatalogHarnessAdapter({
            observations: new CatalogPiObservations(),
            environment: {
              CODEX_HOME: root,
              PI_CODING_AGENT_DIR: root,
              PRIVATE_FIXTURE_NAME: 'private-fixture-value',
            },
          }),
        ],
      });
      const initial = await service.snapshot({ kind: 'global' });
      const refreshed = await service.snapshot({ kind: 'global' }, true);
      for (const snapshot of [initial, refreshed]) {
        const fixture = snapshot.entries.find(({ name }) => name === 'fixture_disconnected');
        expect(fixture?.observations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ claim: 'configured', state: 'confirmed' }),
            expect.objectContaining({ claim: 'exposed', state: 'unknown' }),
          ]),
        );
        expect(JSON.stringify(snapshot)).not.toContain('private-fixture-value');
        expect(JSON.stringify(snapshot)).not.toContain('PRIVATE_FIXTURE_NAME');
      }
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
