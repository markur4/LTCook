import { test, expect } from 'bun:test';
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from '@getpaseo/client';
import {
  observeActivityHistorySearch,
  readActivityHistoryPage,
} from '../../../runtime/src/paseo-plugin/server/activity-history';
import {
  applyActivitySearchEvent,
  defaultActivityHistory,
  invalidateActivityHistory,
  pauseActivitySearch,
  type ActivityHistoryState,
} from '../../../runtime/src/paseo-plugin/client/activity-history-state';
import {
  mergeActivityCalls,
  refreshActivityCalls,
} from '../../../runtime/src/paseo-plugin/client/activity-call-groups';
import type { Timeline } from '../../../runtime/src/paseo-plugin/server/activity-uses';
import type {
  ActivityHistoryCursor,
  ActivityHistoryEvent,
  ToolCall,
} from '../../../runtime/src/paseo-plugin/shared/activity';

const address = { workspaceId: 'workspace', agentId: 'agent' };
const epoch = 'original';
const timestamp = '2026-01-01T00:00:00.000Z';
const agent = {
  id: address.agentId,
  workspaceId: address.workspaceId,
  capabilities: { supportsToolInvocations: true },
} as PaseoAgent;

type Entry = Timeline['entries'][number];
type ToolEntry = Entry & { item: Extract<Entry['item'], { type: 'tool_call' }> };
function call(seqStart: number, turnId: string, command: string, seqEnd = seqStart): ToolEntry {
  return {
    seqStart,
    seqEnd,
    timestamp,
    turnId,
    provider: 'pi',
    collapsed: [],
    item: {
      type: 'tool_call',
      name: 'bash',
      callId: 'repeated',
      status: 'failed',
      error: null,
      detail: { type: 'shell', command, output: 'private output body', exitCode: 2 },
    },
  };
}

const older = call(2, 'older', 'jq . unique-command.json', 12);
const newer = call(6, 'newer', 'echo secondary');
const cursor = { epoch, floor: 2, through: 9, before: 10 } satisfies ActivityHistoryCursor;
const beforeOlder = { ...cursor, before: 6 };

function fixture(
  latest: PaseoAgent | null = agent,
  adapt: (page: Partial<Timeline>) => Partial<Timeline> = (page) => page,
) {
  const requests: Parameters<PaseoAgentHandle['timeline']['refetch']>[0][] = [];
  const paseo = {
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => (id === address.workspaceId ? { id } : null),
      }),
    },
    agents: {
      ref: () => ({
        refresh: async () => (latest ? { agent: latest } : null),
        timeline: {
          refetch: async (options?: Parameters<PaseoAgentHandle['timeline']['refetch']>[0]) => {
            requests.push(options);
            const before = options?.cursor?.seq;
            const tail = options?.direction === 'tail';
            const start = tail || before === 10 ? 6 : 2;
            return adapt({
              agent: latest,
              agentId: address.agentId,
              epoch,
              window: { minSeq: 2, maxSeq: tail ? 9 : 13, nextSeq: tail ? 10 : 14 },
              entries: start === 2 ? [older] : [newer],
              startCursor: { epoch, seq: start },
              endCursor: { epoch, seq: tail ? 9 : (before ?? 1) - 1 },
              hasOlder: start > 2,
              hasNewer: false,
              reset: false,
              staleCursor: false,
              gap: false,
              error: null,
            });
          },
        },
      }),
    },
  } as unknown as PaseoApi;
  return { paseo, requests };
}

test('loads bounded pages and keeps repeated IDs in different turns distinct', async () => {
  const { paseo, requests } = fixture();
  const head = await readActivityHistoryPage(paseo, address);
  expect(head).toMatchObject({
    kind: 'page',
    next: beforeOlder,
    calls: [{ id: 'repeated', executable: 'echo', firstPosition: 6 }],
  });
  const previous = await readActivityHistoryPage(paseo, { ...address, cursor: beforeOlder });
  expect(previous).toMatchObject({
    kind: 'page',
    next: null,
    calls: [
      {
        id: 'repeated',
        executable: 'jq',
        firstPosition: 2,
        target: { epoch, position: 12, turnId: 'older' },
      },
    ],
  });
  expect(JSON.stringify(previous)).not.toContain('private output body');
  expect(JSON.stringify(previous)).not.toContain('jq . unique-command.json');
  expect(requests.map((options) => options?.direction)).toEqual(['tail', 'before', 'before']);
  expect(requests.slice(1).every((options) => (options?.limit ?? 0) <= 64)).toBe(true);
});

test('pauses an incomplete scan and resumes the same retained range', async () => {
  const { paseo, requests } = fixture();
  const controller = new AbortController();
  const canceled: ActivityHistoryEvent[] = [];
  await observeActivityHistorySearch(
    paseo,
    { ...address, query: 'UNIQUE-COMMAND' },
    controller.signal,
    async (event) => {
      canceled.push(event);
      if (event.kind === 'page') controller.abort();
    },
  );
  expect(canceled).toEqual([
    { kind: 'starting', cursor },
    { kind: 'page', epoch, calls: [], next: beforeOlder, scannedCalls: 1 },
  ]);
  expect(requests).toHaveLength(2);
  const resumed: ActivityHistoryEvent[] = [];
  await observeActivityHistorySearch(
    paseo,
    { ...address, cursor: beforeOlder, query: 'UNIQUE-COMMAND' },
    new AbortController().signal,
    async (event) => void resumed.push(event),
  );
  expect(resumed.filter((event) => event.kind === 'page')).toMatchObject([
    { scannedCalls: 1, next: null, calls: [{ target: { turnId: 'older', position: 12 } }] },
  ]);
  expect(requests).toHaveLength(3);
});

test('omits outputs from search and reports inability to establish or continue history', async () => {
  const events: ActivityHistoryEvent[] = [];
  await observeActivityHistorySearch(
    fixture().paseo,
    { ...address, query: 'private output body' },
    new AbortController().signal,
    async (event) => void events.push(event),
  );
  expect(events.filter((event) => event.kind === 'page')).toMatchObject([
    { calls: [], next: beforeOlder, scannedCalls: 1 },
    { calls: [], next: null, scannedCalls: 1 },
  ]);
  expect(
    await readActivityHistoryPage(fixture().paseo, { ...address, workspaceId: 'unrelated' }),
  ).toEqual({ kind: 'unavailable' });
  expect(await readActivityHistoryPage(fixture(null).paseo, address)).toEqual({
    kind: 'unavailable',
  });
  const unsupported = { ...agent, capabilities: { supportsToolInvocations: false } } as PaseoAgent;
  expect(await readActivityHistoryPage(fixture(unsupported).paseo, address)).toEqual({
    kind: 'unavailable',
  });
  expect(
    await readActivityHistoryPage(
      fixture(agent, (page) => ({ ...page, staleCursor: true })).paseo,
      {
        ...address,
        cursor: beforeOlder,
      },
    ),
  ).toEqual({ kind: 'replaced' });
  const trimmed = fixture(agent, (page) => ({
    ...page,
    window: { minSeq: 4, maxSeq: 13, nextSeq: 14 },
  }));
  expect(await readActivityHistoryPage(trimmed.paseo, { ...address, cursor: beforeOlder })).toEqual(
    {
      kind: 'replaced',
    },
  );
});

test('matches nested recorded arguments without exposing them in summaries', async () => {
  const structured = fixture(agent, (page) => ({
    ...page,
    entries: page.entries?.map((row) => ({
      ...row,
      item: {
        ...older.item,
        name: 'Inspect',
        detail: {
          type: 'unknown',
          input: { filter: ['needle-only-in-arguments'] },
          output: { value: 'needle-only-in-output' },
        },
      },
    })),
  }));
  const events: ActivityHistoryEvent[] = [];
  await observeActivityHistorySearch(
    structured.paseo,
    { ...address, query: 'needle-only-in-arguments', cursor: beforeOlder },
    new AbortController().signal,
    async (event) => void events.push(event),
  );
  expect(events).toMatchObject([
    { kind: 'starting' },
    { kind: 'page', next: null, calls: [{ kind: 'tool', name: 'Inspect' }] },
  ]);
  expect(JSON.stringify(events)).not.toContain('needle-only-in-arguments');
  expect(JSON.stringify(events)).not.toContain('needle-only-in-output');
});

function summary(turnId: string | undefined, firstPosition: number, position: number): ToolCall {
  return {
    id: 'repeated',
    name: 'bash',
    kind: 'shell',
    executable: 'jq',
    status: 'failed',
    startedAt: Date.parse(timestamp),
    firstPosition,
    target: {
      id: 'repeated',
      kind: 'tool',
      epoch,
      at: Date.parse(timestamp),
      position,
      ...(turnId ? { turnId } : {}),
    },
  };
}

test('migrates a verified unscoped live occurrence while retaining another turn', () => {
  const live = { ...summary(undefined, 2, 2), status: 'running' as const };
  const known = summary('older', 2, 12);
  const repeated = summary('newer', 6, 14);
  const merged = mergeActivityCalls([live, repeated], [known, repeated]);
  expect(merged).toHaveLength(2);
  expect(merged.map(({ status, target }) => [status, target?.position])).toEqual([
    ['failed', 12],
    ['failed', 14],
  ]);
});

test('refreshes only matched calls when a running history result completes', () => {
  const running = { ...summary(undefined, 2, 2), status: 'running' as const };
  const completed = summary('older', 2, 12);
  const anotherTurn = summary('newer', 6, 14);
  const updated = refreshActivityCalls([running], [completed, anotherTurn]);
  expect(updated).toEqual([completed]);
  expect(refreshActivityCalls(updated, [anotherTurn])).toBe(updated);
  expect(refreshActivityCalls(updated, [completed, anotherTurn])).toBe(updated);
});

test('keeps an empty partial search resumable and fences late events and replacements', () => {
  const run = 1;
  const starting: ActivityHistoryState = {
    ...defaultActivityHistory,
    search: { phase: 'running', query: 'first', run, calls: [], scannedCalls: 0 },
  };
  const foundBoundary = applyActivitySearchEvent(
    starting,
    run,
    { kind: 'starting', cursor },
    epoch,
  );
  const seen = applyActivitySearchEvent(
    foundBoundary,
    run,
    { kind: 'page', next: beforeOlder, calls: [], scannedCalls: 1, epoch },
    epoch,
  );
  const paused = pauseActivitySearch(seen, run);
  expect(paused.search).toMatchObject({
    phase: 'paused',
    calls: [],
    scannedCalls: 1,
    next: beforeOlder,
  });
  expect(
    applyActivitySearchEvent(
      paused,
      run,
      { kind: 'page', next: null, calls: [], scannedCalls: 1, epoch },
      epoch,
    ),
  ).toBe(paused);
  expect(invalidateActivityHistory(paused, 'replaced-epoch').search).toMatchObject({
    phase: 'replaced',
    calls: [],
    scannedCalls: 0,
  });
});
