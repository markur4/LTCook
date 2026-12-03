import { expect, test } from 'bun:test';
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from '@getpaseo/client';
import { observeActivity } from '../../../runtime/src/paseo-plugin/server/activity';
import {
  readToolCallDetails,
  summarizeToolCall,
  type ToolOutputCompressionLookup,
} from '../../../runtime/src/paseo-plugin/server/activity-tool-calls';
import type {
  Timeline,
  TimelineItem,
} from '../../../runtime/src/paseo-plugin/server/activity-uses';
import {
  groupActivityCalls,
  sameActivityCall,
} from '../../../runtime/src/paseo-plugin/client/activity-call-groups';
import type { ActivityAnchor, ToolCall } from '../../../runtime/src/paseo-plugin/shared/activity';

type NativeToolCall = Extract<TimelineItem, { type: 'tool_call' }>;
const at = Date.parse('2026-01-01T00:00:00.000Z');
const agent = { id: 'agent', workspaceId: 'workspace' } as PaseoAgent;
const occurrence = {
  kind: 'tool',
  id: 'reused',
  turnId: 'earlier',
  epoch: 'initial',
  position: 2,
  at,
} satisfies ActivityAnchor;

function command(command: string, output?: string): NativeToolCall {
  return {
    type: 'tool_call',
    name: 'shell',
    callId: 'reused',
    status: 'completed',
    error: null,
    detail: { type: 'shell', command, output, cwd: '/fixture', exitCode: 0 },
  };
}

function canonicalEntry(item: NativeToolCall, turnId: string, seqEnd: number, startSeq = seqEnd) {
  return {
    item,
    turnId,
    seqEnd,
    seqStart: startSeq,
    sourceSeqRanges: [
      { startSeq, endSeq: startSeq },
      { startSeq: seqEnd, endSeq: seqEnd },
    ],
    timestamp: new Date(at).toISOString(),
  };
}

function handle(page: Partial<Timeline>, snapshot = agent, position = occurrence.position) {
  return {
    refresh: async () => ({ agent: snapshot }),
    timeline: {
      refetch: async (options: Parameters<PaseoAgentHandle['timeline']['refetch']>[0]) => {
        expect(options?.cursor).toEqual({ epoch: 'initial', seq: position - 1 });
        expect(options?.direction).toBe('after');
        return { agent: snapshot, epoch: 'initial', entries: [], ...page };
      },
    },
  } as unknown as PaseoAgentHandle;
}

test('projects shell groups from the native call and keeps bodies out of Activity previews', () => {
  const tool = command('/usr/bin/jq -r .status results.json', 'private shell output');
  const summary = summarizeToolCall(tool);
  expect(summary).toMatchObject({ kind: 'shell', executable: 'jq' });
  expect(JSON.stringify(summary)).not.toContain('private shell output');
  expect(JSON.stringify(summary)).not.toContain('/usr/bin/jq -r .status results.json');
  expect(summarizeToolCall(command('jq -r .status results.json')).executable).toBe('jq');
  expect(summarizeToolCall(command("bash -lc 'jq . results.json'")).executable).toBe('jq');
  expect(summarizeToolCall(command('rg status results.json | jq .')).executable).toBe('rg | jq');
  expect(summarizeToolCall(command('jq . one.json && rm -f one.json')).executable).toBeUndefined();
  const read = summarizeToolCall({
    ...tool,
    name: 'read',
    detail: { type: 'read', filePath: '/private/report.json', content: 'private file contents' },
  });
  expect(read.kind).toBe('tool');
  expect(JSON.stringify(read)).not.toContain('private file contents');
});

test('Recent groups remain exclusive and filters search the recorded summaries', () => {
  const calls = [
    {
      kind: 'shell',
      name: 'shell',
      executable: 'jq',
      preview: 'jq … results.json',
      status: 'success',
    },
    { kind: 'shell', name: 'shell', executable: 'jq', preview: 'jq … old.json', status: 'failed' },
    { kind: 'tool', name: 'jq', status: 'success' },
  ].map((call, index) => ({ id: String(index), startedAt: at + index, ...call })) as ToolCall[];
  const grouped = groupActivityCalls(calls);
  expect(grouped.find(({ kind }) => kind === 'shell')?.groups).toMatchObject([
    { name: 'jq', count: 2, failedCount: 1, calls: [{ id: '1' }, { id: '0' }] },
  ]);
  expect(grouped.find(({ kind }) => kind === 'tool')?.groups).toMatchObject([
    { name: 'jq', count: 1, failedCount: 0, calls: [{ id: '2' }] },
  ]);
  expect(
    groupActivityCalls(calls, { search: 'OLD.JSON', status: 'failed' })
      .find(({ kind }) => kind === 'shell')
      ?.groups[0]?.calls.map(({ id }) => id),
  ).toEqual(['1']);
});

test('resolves an older exact shell occurrence with a repeated native call ID in another turn', async () => {
  const output = JSON.stringify({ rows: 'x'.repeat(80_000) });
  const archivedCall = canonicalEntry(command('jq . earlier.json', output), 'earlier', 45, 2);
  const duplicate = canonicalEntry(command('jq . later.json', 'later result'), 'later', 46);
  const entries = [archivedCall, duplicate];
  const lookups: Parameters<ToolOutputCompressionLookup>[0][] = [];
  const lookup: ToolOutputCompressionLookup = (address) => {
    lookups.push(address);
    const earlier = address.occurrence.position === 45;
    return {
      status: 'compressed',
      text: earlier ? 'earlier projection\n' : 'later projection\n',
      confirmation: earlier ? 'committed' : 'confirmed',
      retention: earlier ? 'expired' : 'retained',
      originalTokens: 2000,
      projectedTokens: 10,
      omittedRanges: [[2, 80]],
      metrics: { model: 'fixture', reasoning: 'off', latencyMs: 1, cache: 'hit', avoidedTokens: 8 },
    };
  };
  const input = { workspaceId: 'workspace', agentId: agent.id, occurrence };
  const result = await readToolCallDetails(handle({ entries }), input, lookup);
  expect(result.kind).toBe('available');
  if (result.kind !== 'available') return;
  expect(result.target).toMatchObject({ epoch: 'initial', turnId: 'earlier', position: 45 });
  expect(result.cwd).toBe('/fixture');
  expect(result.exitCode).toBe(0);
  expect(result.sections).toContainEqual({
    title: 'Command',
    text: 'jq . earlier.json',
    language: 'bash',
  });
  expect(result.sections).toContainEqual({ title: 'Output', text: output, language: 'json' });
  expect(result.sections.some(({ title }) => title === 'stderr')).toBe(false);
  expect(result.compression).toMatchObject({
    text: 'earlier projection\n',
    confirmation: 'committed',
    retention: 'expired',
    omittedRanges: [[2, 80]],
    metrics: { cache: 'hit', avoidedTokens: 8 },
  });

  const laterOccurrence = { ...occurrence, turnId: 'later', position: 46 };
  const later = await readToolCallDetails(
    handle({ entries }, agent, laterOccurrence.position),
    { ...input, occurrence: laterOccurrence },
    lookup,
  );
  expect(later).toMatchObject({
    kind: 'available',
    target: laterOccurrence,
    compression: { text: 'later projection\n', confirmation: 'confirmed', retention: 'retained' },
  });
  expect(lookups).toEqual([
    { ...input, occurrence: { ...occurrence, position: 45 } },
    { ...input, occurrence: laterOccurrence },
  ]);
});

test('rejects replaced, unrecorded, or out-of-scope occurrences', async () => {
  const entry = canonicalEntry(command('jq . earlier.json'), 'earlier', 2);
  const input = { workspaceId: 'workspace', agentId: agent.id, occurrence };
  let lookups = 0;
  const lookup: ToolOutputCompressionLookup = () => {
    lookups++;
    throw new Error('Fixture compression evidence unavailable.');
  };
  await expect(
    readToolCallDetails(handle({ epoch: 'replacement', entries: [entry] }), input, lookup),
  ).resolves.toEqual({ kind: 'unavailable' });
  await expect(
    readToolCallDetails(handle({ entries: [{ ...entry, turnId: 'later' }] }), input, lookup),
  ).resolves.toEqual({ kind: 'unavailable' });
  await expect(
    readToolCallDetails(handle({ entries: [entry] }), { ...input, workspaceId: 'other' }, lookup),
  ).resolves.toEqual({ kind: 'unavailable' });
  await expect(
    readToolCallDetails(handle({ entries: [entry] }), { ...input, agentId: 'other' }, lookup),
  ).resolves.toEqual({ kind: 'unavailable' });
  expect(lookups).toBe(0);

  const result = await readToolCallDetails(handle({ entries: [entry] }), input, lookup);
  expect(lookups).toBe(1);
  expect(result).toMatchObject({
    kind: 'available',
    outputUnavailable: true,
    sections: [{ title: 'Command' }],
  });
  expect(result).not.toHaveProperty('compression');
});

test('keeps selection across completion and excludes a reused call ID from a later turn', () => {
  expect(
    sameActivityCall({ target: occurrence }, { target: { ...occurrence, position: 11 } }),
  ).toBe(true);
  expect(
    sameActivityCall(
      { target: occurrence },
      { target: { ...occurrence, turnId: 'later', position: 12 } },
    ),
  ).toBe(false);
  expect(
    sameActivityCall({ target: occurrence }, { target: { ...occurrence, epoch: 'rewind' } }),
  ).toBe(false);
});

test('shows the native incomplete-diff flag while preserving the recorded diff', async () => {
  const unifiedDiff =
    'diff --git a/report.json b/report.json\n...[truncated]\n...[2 more files omitted]';
  const entry = canonicalEntry(
    {
      ...command('git diff'),
      name: 'apply_patch',
      detail: { type: 'edit', filePath: 'report.json', unifiedDiff },
    },
    'earlier',
    2,
  );
  const result = await readToolCallDetails(handle({ entries: [entry] }), {
    workspaceId: 'workspace',
    agentId: agent.id,
    occurrence,
  });
  expect(result).toMatchObject({
    kind: 'available',
    incomplete: true,
    sections: [
      { title: 'File', text: 'report.json' },
      { title: 'Diff', text: unifiedDiff, language: 'diff' },
    ],
  });
});

test.each([true, false])(
  'keeps bounded Recent call capability %s on a sparse timeline',
  async (supportsToolInvocations) => {
    const timestamp = new Date(at).toISOString();
    const nativeAgent = {
      ...agent,
      provider: 'pi',
      capabilities: { supportsToolInvocations },
      labels: {},
      pendingPermissions: [],
      status: 'idle',
      updatedAt: timestamp,
    } as PaseoAgent;
    const finished = Array.from({ length: 40 }, (_, index) =>
      canonicalEntry(
        { ...command('jq . report.json'), callId: String(index) },
        'earlier',
        index + 1,
      ),
    );
    const oldPage = { entries: finished, hasOlder: false };
    const tail = {
      entries: [
        {
          item: { type: 'user_message', text: 'Later conversation' },
          seqEnd: 200,
          timestamp,
          turnId: 'later',
        },
      ],
      hasOlder: true,
      startCursor: { epoch: 'initial', seq: 200 },
    };
    const ref = {
      refresh: async () => ({ agent: nativeAgent }),
      commands: async () => ({ commands: [] }),
      timeline: {
        subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        refetch: async (options: {
          direction: string;
          cursor?: { epoch: string; seq: number };
        }) => {
          if (options.direction === 'before') expect(options.cursor).toEqual(tail.startCursor);
          return {
            agent: nativeAgent,
            epoch: 'initial',
            gap: false,
            ...(options.direction === 'tail' ? tail : oldPage),
          };
        },
      },
    };
    const paseo = {
      agents: { ref: () => ref, list: async () => ({ entries: [] }) },
    } as unknown as PaseoApi;
    const controller = new AbortController();
    let calls: ToolCall[] | null | undefined;
    await observeActivity(
      paseo,
      nativeAgent.id,
      controller.signal,
      async (snapshot) => {
        calls = snapshot.agent.tools;
        controller.abort();
      },
      async () => ({
        rag: {
          worktree: null,
          provider: 'fixture',
          indexingEnabled: null,
          availability: 'unknown',
          activity: 'unknown',
        },
        lastHandoff: null,
        providerSubagents: [],
      }),
      async () => [],
    );
    if (supportsToolInvocations) {
      expect(calls?.map(({ id }) => id)).toEqual(finished.slice(8).map(({ item }) => item.callId));
    } else {
      expect(calls).toBeNull();
    }
  },
);
