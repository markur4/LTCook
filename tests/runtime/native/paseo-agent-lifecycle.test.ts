import { expect, test } from 'bun:test';
import type { PaseoAgent, PaseoApi } from '@getpaseo/client';
import type { ProviderSubagentDescriptorPayload } from '@getpaseo/protocol/messages';
import path from 'node:path';
import { createPaseoAgentBackend } from '../../../runtime/src/integrations/paseo.js';

const checkout = path.resolve(import.meta.dir, '../../..');
const archivedAt = '2026-01-01T00:00:00.000Z';

function agent(overrides: Partial<PaseoAgent> = {}): PaseoAgent {
  return {
    id: 'child',
    cwd: checkout,
    status: 'idle',
    pendingPermissions: [],
    labels: {
      'paseo.parent-agent-id': 'leader',
      'paseo.parent-server-id': 'local-host',
    },
    ...overrides,
  } as PaseoAgent;
}

function page(entries: PaseoAgent[] = [], nextCursor: string | null = null) {
  return {
    entries: entries.map((value) => ({ agent: value })),
    pageInfo: { nextCursor, hasMore: nextCursor !== null },
  };
}

async function fixture({
  read = async (): Promise<PaseoAgent | null> => agent(),
  list = async (_options: Parameters<PaseoApi['agents']['list']>[0]) => page(),
  providerChildren = async (): Promise<ProviderSubagentDescriptorPayload[]> => [],
  receipt = { archivedAt },
}: {
  read?: () => Promise<PaseoAgent | null>;
  list?: (options: Parameters<PaseoApi['agents']['list']>[0]) => Promise<ReturnType<typeof page>>;
  providerChildren?: () => Promise<ProviderSubagentDescriptorPayload[]>;
  receipt?: { archivedAt: string };
} = {}) {
  const api = {
    agents: {
      ref: () => ({
        address: { serverId: 'local-host', agentId: 'child' },
        refresh: async () => {
          const value = await read();
          return value ? { agent: value } : null;
        },
        archive: async () => receipt,
      }),
      list,
    },
  } as unknown as PaseoApi;
  return createPaseoAgentBackend({
    api,
    listProviderSubagents: providerChildren,
    python: 'fixture-python',
    runtimeApiUrl: 'http://runtime.invalid',
    piHome: checkout,
    extensionPath: path.join(checkout, 'runtime/src/integrations/pi-extension.ts'),
    appNodeModules: path.join(checkout, 'node_modules'),
    deploymentNode: process.execPath,
    browserAvailable: false,
    identity: (agentId) => ({ agentId, token: 'fixture-token' }),
  });
}

test('exact lifecycle distinguishes positive archive, closed runtime, missing and unreachable', async () => {
  let read = async (): Promise<PaseoAgent | null> => agent({ archivedAt });
  let inventoryCalls = 0;
  const backend = await fixture({
    read: () => read(),
    providerChildren: async () => {
      inventoryCalls++;
      return [];
    },
  });
  expect(await backend.inspectLifecycle?.('child')).toEqual({
    state: 'archived',
    id: 'child',
    archivedAt,
  });
  read = async () => agent({ status: 'closed' });
  expect(await backend.inspectLifecycle?.('child')).toEqual({
    state: 'closed',
    id: 'child',
    parentAgentId: 'leader',
    workspaceRoot: checkout,
    pendingWork: false,
    descendants: 'clear',
  });
  expect(inventoryCalls).toBe(0);
  read = async () => null;
  expect(await backend.inspectLifecycle?.('child')).toEqual({ state: 'missing', id: 'child' });
  read = async () => {
    throw new Error('Fixture host disconnected.');
  };
  expect(await backend.inspectLifecycle?.('child')).toEqual({ state: 'unreachable', id: 'child' });
});

test('child inventory considers later pages and protects idle managed children from cascade', async () => {
  const cursors: Array<string | undefined> = [];
  const backend = await fixture({
    list: async (options) => {
      expect(options?.filter?.includeBackground).toBe(true);
      const cursor = options?.page?.cursor;
      cursors.push(cursor);
      return cursor
        ? page([agent({ id: 'grandchild', labels: { 'paseo.parent-agent-id': 'child' } })])
        : page([], 'next');
    },
  });
  expect(await backend.inspectLifecycle?.('child')).toMatchObject({
    pendingWork: false,
    descendants: 'active',
  });
  expect(cursors).toEqual([undefined, 'next']);
});

test('an unavailable provider inventory fails closed and a foreign parent does not verify ownership', async () => {
  const backend = await fixture({
    read: async () =>
      agent({ labels: { 'paseo.parent-agent-id': 'leader', 'paseo.parent-server-id': 'remote' } }),
    providerChildren: async () => {
      throw new Error('Fixture inventory failed.');
    },
  });
  expect(await backend.inspectLifecycle?.('child')).toMatchObject({
    parentAgentId: null,
    descendants: 'unknown',
  });
});

test('a running provider child blocks archive while completed provider history does not', async () => {
  let status: ProviderSubagentDescriptorPayload['status'] = 'running';
  const backend = await fixture({
    providerChildren: async () => [
      {
        id: 'provider-child',
        parentAgentId: 'child',
        provider: 'pi',
        title: null,
        description: null,
        status,
        createdAt: archivedAt,
        updatedAt: archivedAt,
        toolCallId: null,
      },
    ],
  });
  expect(await backend.inspectLifecycle?.('child')).toMatchObject({ descendants: 'active' });
  status = 'completed';
  expect(await backend.inspectLifecycle?.('child')).toMatchObject({ descendants: 'clear' });
});

test('lifecycle rechecks busy state after asynchronous descendant inspection', async () => {
  let state = agent();
  const backend = await fixture({
    read: async () => state,
    providerChildren: async () => {
      state = agent({ status: 'running' });
      return [];
    },
  });
  expect(await backend.inspectLifecycle?.('child')).toMatchObject({
    pendingWork: true,
    descendants: 'unknown',
  });
});

test('closing returns positive native archival evidence and rejects an invalid receipt', async () => {
  const backend = await fixture();
  expect(await backend.close('child')).toEqual({ archivedAt });
  const unconfirmed = await fixture({ receipt: { archivedAt: '' } });
  await expect(unconfirmed.close('child')).rejects.toThrow('did not confirm');
});
