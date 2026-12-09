import { afterEach, expect, test } from 'bun:test';
import { codexTest } from '../codex.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createAgentSession,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { PaseoAgent, PaseoApi } from '@getpaseo/client';
import { catalogPaseoAgent } from '../../../runtime/src/integrations/paseo.js';
import {
  CatalogPiObservations,
  collectPiCatalogObservation,
  createCatalogHarnessAdapter,
  piCatalogObservationSchema,
  type CatalogPaseoAgent,
} from '../../../runtime/src/services/catalog/harnesses.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-catalog-native-'));
  directories.push(root);
  return root;
}

const emptySources = { roots: [], seeds: [], unavailable: [] };

function context(nativeAgent?: CatalogPaseoAgent) {
  return {
    identity: 'example-scope',
    workspaces: new Map<string, string>(),
    instructions: emptySources,
    nativeAgent,
    checkoutId: 'native-checkout',
  };
}

test('reads registered and active Pi SDK tool metadata without invoking a tool', async () => {
  const root = await directory();
  const manager = SessionManager.inMemory(root);
  const { session } = await createAgentSession({
    cwd: root,
    agentDir: root,
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory(),
  });
  try {
    session.setActiveToolsByName(['read']);
    const observation = piCatalogObservationSchema.parse(
      collectPiCatalogObservation({
        nativeSessionId: manager.getSessionId(),
        tools: session.getAllTools(),
        activeNames: session.getActiveToolNames(),
        ltcookNames: new Set(),
        now: () => 100,
      }),
    );
    expect(observation.tools.find(({ name }) => name === 'read')).toMatchObject({
      active: true,
      builtin: true,
      parameters: { type: 'object' },
    });
    expect(observation.tools.find(({ name }) => name === 'bash')).toMatchObject({ active: false });
    let now = 100;
    const observations = new CatalogPiObservations(() => now);
    const agent: CatalogPaseoAgent = {
      id: 'pi-agent',
      harness: 'pi',
      provider: 'pi',
      cwd: root,
      live: true,
      sessionId: 'ltcook-session',
      runtimeSessionId: observation.nativeSessionId,
    };
    expect(observations.record(agent, 'native-checkout', observation)).toBe(true);
    expect(observations.get(agent, 'another-checkout')).toBeUndefined();
    expect(
      observations.get({ ...agent, runtimeSessionId: 'different' }, 'native-checkout'),
    ).toBeUndefined();
    const adapter = createCatalogHarnessAdapter({
      observations,
      environment: { PI_CODING_AGENT_DIR: root },
    });
    const live = await adapter.collect({ kind: 'agent', agentId: agent.id }, context(agent));
    expect(
      live.entries.flatMap((entry) => (entry.name === 'read' ? entry.observations : [])),
    ).toContainEqual(
      expect.objectContaining({ claim: 'active', state: 'confirmed', freshness: 'current' }),
    );
    expect(
      live.entries.flatMap((entry) => (entry.name === 'bash' ? entry.observations : [])),
    ).toContainEqual(expect.objectContaining({ claim: 'executable', state: 'unknown' }));
    now = 120_100;
    expect(observations.get(agent, 'native-checkout')).toMatchObject({ freshness: 'stale' });
    expect(observations.get({ ...agent, live: false }, 'native-checkout')).toMatchObject({
      freshness: 'historical',
      observation: { observedAt: 100 },
    });
    expect(observations.get(agent, 'native-checkout')).toMatchObject({ freshness: 'historical' });
  } finally {
    session.dispose();
  }
});

codexTest(
  'reads Codex identity and MCP declarations without opening the provider or contacting a server',
  async () => {
    const codexHome = await directory();
    let requests = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        requests++;
        return new Response('Unexpected request');
      },
    });
    try {
      await writeFile(
        path.join(codexHome, 'config.toml'),
        [
          '[mcp_servers.docs]',
          `url = "http://127.0.0.1:${server.port}/secret-endpoint"`,
          'bearer_token_env_var = "PRIVATE_AUTH_VARIABLE"',
          'enabled = false',
        ].join('\n'),
      );
      const snapshot = {
        id: 'native-agent',
        provider: 'codex',
        cwd: codexHome,
        status: 'idle',
        labels: {},
        runtimeInfo: { provider: 'codex', sessionId: 'codex-thread', model: 'gpt-test' },
        capabilities: { supportsStreaming: true },
      } satisfies Partial<Omit<PaseoAgent, 'capabilities'>> & {
        capabilities: Pick<PaseoAgent['capabilities'], 'supportsStreaming'>;
      };
      const api = {
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: snapshot }),
            commands() {
              throw new Error('Catalog cannot open a provider command session');
            },
          }),
        },
      } as unknown as Pick<PaseoApi, 'agents'>;
      const agent = await catalogPaseoAgent(api, 'native-agent');
      expect(agent).toMatchObject({
        harness: 'codex',
        runtimeSessionId: 'codex-thread',
        live: true,
      });
      const adapter = createCatalogHarnessAdapter({
        observations: new CatalogPiObservations(),
        environment: { CODEX_HOME: codexHome, PI_CODING_AGENT_DIR: codexHome },
      });
      const global = await adapter.collect({ kind: 'global' }, context());
      expect(global.entries.find(({ name }) => name === 'docs')).toMatchObject({
        transport: 'mcp/http',
        observations: expect.arrayContaining([
          expect.objectContaining({ claim: 'configured', state: 'confirmed' }),
          expect.objectContaining({ claim: 'exposed', state: 'unknown' }),
          expect.objectContaining({ claim: 'executable', state: 'unknown' }),
        ]),
      });
      const selected = await adapter.collect(
        { kind: 'agent', agentId: 'native-agent' },
        context(agent),
      );
      expect(selected.coverage).toContainEqual(
        expect.objectContaining({
          source: 'harness-codex',
          category: 'instructions',
          claim: 'loaded',
          state: 'unknown',
        }),
      );
      expect(JSON.stringify(global)).not.toContain('secret-endpoint');
      expect(JSON.stringify(selected)).not.toContain('PRIVATE_AUTH_VARIABLE');
      expect(requests).toBe(0);
    } finally {
      await server.stop(true);
    }
  },
);
