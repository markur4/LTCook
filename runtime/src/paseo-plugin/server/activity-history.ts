import { setImmediate } from 'node:timers/promises';
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from '@getpaseo/client';
import type {
  ActivityHistoryCursor,
  ActivityHistoryEvent,
  ActivityHistoryPage,
  ToolCall,
} from '../shared/activity';
import { recordedToolStatus, summarizeToolCall } from './activity-tool-calls';
import { timelineAnchor, timelineTime, type Timeline, type TimelineItem } from './activity-uses';

type HistoryAddress = {
  workspaceId: string;
  agentId: string;
  cursor?: ActivityHistoryCursor;
};
type HistoryFailure = Exclude<ActivityHistoryPage, { kind: 'page' }>;
type NativeToolCall = Extract<TimelineItem, { type: 'tool_call' }>;
type HistoryScope = Pick<HistoryAddress, 'workspaceId' | 'agentId'> & { handle: PaseoAgentHandle };

const pageSize = 64;

export async function activityWorkspaceAvailable(
  paseo: PaseoApi,
  workspaceId: string,
): Promise<boolean> {
  const workspace = await paseo.workspaces
    .ref(workspaceId)
    .refresh()
    .catch(() => null);
  return (
    !!workspace && workspace.id === workspaceId && !workspace.internal && !workspace.archivingAt
  );
}

function isHistoryAgent(agent: PaseoAgent | null | undefined, scope: HistoryScope): boolean {
  return (
    !!agent &&
    agent.id === scope.agentId &&
    agent.workspaceId === scope.workspaceId &&
    !agent.archivedAt &&
    !agent.internal &&
    agent.capabilities?.supportsToolInvocations !== false
  );
}

async function openHistory(
  paseo: PaseoApi,
  { workspaceId, agentId }: HistoryAddress,
  signal?: AbortSignal,
): Promise<HistoryScope | undefined> {
  if (signal?.aborted) return undefined;
  const workspaceAvailable = await activityWorkspaceAvailable(paseo, workspaceId);
  if (!workspaceAvailable || signal?.aborted) return undefined;
  const scope = { workspaceId, agentId, handle: paseo.agents.ref(agentId) };
  const agent = (await scope.handle.refresh().catch(() => null))?.agent;
  if (isHistoryAgent(agent, scope) && !signal?.aborted) return scope;
}

function timelineFailure(
  scope: HistoryScope,
  page: Timeline,
  epoch?: string,
): HistoryFailure | undefined {
  if (page.error) return { kind: 'retry' };
  if (page.agentId !== scope.agentId || !isHistoryAgent(page.agent, scope)) {
    return { kind: 'unavailable' };
  }
  if (page.staleCursor || page.reset || page.gap || (epoch && page.epoch !== epoch)) {
    return { kind: 'replaced' };
  }
  const { minSeq, maxSeq } = page.window;
  if (
    !page.epoch ||
    !Number.isSafeInteger(minSeq) ||
    !Number.isSafeInteger(maxSeq) ||
    minSeq < 0 ||
    maxSeq < minSeq
  ) {
    return { kind: 'retry' };
  }
}

function validCursor({ floor, through, before }: ActivityHistoryCursor): boolean {
  return (
    Number.isSafeInteger(floor) &&
    Number.isSafeInteger(through + 1) &&
    Number.isSafeInteger(before) &&
    floor >= 0 &&
    floor <= through &&
    before > floor &&
    before <= through + 1 &&
    (floor !== 0 || before === through + 1)
  );
}

async function historyStart(
  scope: HistoryScope,
  cursor: ActivityHistoryCursor | undefined,
): Promise<{ kind: 'starting'; cursor: ActivityHistoryCursor } | HistoryFailure> {
  if (cursor) return validCursor(cursor) ? { kind: 'starting', cursor } : { kind: 'replaced' };
  const head = await scope.handle.timeline
    .refetch({ direction: 'tail', projection: 'canonical', limit: 1 })
    .catch(() => undefined);
  if (!head) return { kind: 'retry' };
  const failure = timelineFailure(scope, head);
  if (failure) return failure;
  const { minSeq: floor, maxSeq: through } = head.window;
  cursor = { epoch: head.epoch, floor, through, before: through + 1 };
  return validCursor(cursor) ? { kind: 'starting', cursor } : { kind: 'retry' };
}

function containsArgument(value: unknown, query: string): boolean {
  if (typeof value === 'string') return value.toLowerCase().includes(query);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).includes(query);
  if (Array.isArray(value)) return value.some((entry) => containsArgument(entry, query));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).some(
      ([key, entry]) => containsArgument(key, query) || containsArgument(entry, query),
    );
  }
  return false;
}

function matchesInvocation(item: NativeToolCall, summary: ToolCall, query: string): boolean {
  if (containsArgument([summary.name, summary.executable], query)) return true;
  const { detail } = item;
  switch (detail.type) {
    case 'shell':
      return containsArgument([detail.command, detail.cwd], query);
    case 'read':
      return containsArgument([detail.filePath, detail.offset, detail.limit], query);
    case 'edit':
      return containsArgument([detail.filePath, detail.oldString, detail.newString], query);
    case 'write':
      return containsArgument([detail.filePath, detail.content], query);
    case 'search':
      return containsArgument([detail.query, detail.toolName, detail.mode], query);
    case 'fetch':
      return containsArgument([detail.url, detail.prompt], query);
    case 'worktree_setup':
      return (
        containsArgument([detail.worktreePath, detail.branchName], query) ||
        detail.commands.some(({ command, cwd }) => containsArgument([command, cwd], query))
      );
    case 'sub_agent':
      return containsArgument([detail.subAgentType, detail.description], query);
    case 'unknown':
      return containsArgument(detail.input, query);
    case 'plan':
      return containsArgument(detail.text, query);
    case 'plain_text':
      return false;
  }
}

async function scanHistoryPage(
  scope: HistoryScope,
  cursor: ActivityHistoryCursor,
  query?: string,
  signal?: AbortSignal,
): Promise<ActivityHistoryPage> {
  const { epoch, before, floor, through } = cursor;
  const page = await scope.handle.timeline
    .refetch({
      direction: 'before',
      cursor: { epoch, seq: before },
      projection: 'canonical',
      limit: pageSize,
    })
    .catch(() => undefined);
  if (!page || signal?.aborted) return { kind: 'retry' };
  const failure = timelineFailure(scope, page, epoch);
  if (failure) return failure;

  const { minSeq, maxSeq } = page.window;
  const emptyRange = floor === 0;
  const retainedRangeChanged = emptyRange
    ? minSeq > 0 && minSeq <= through
    : minSeq === 0 || minSeq > floor;
  if (maxSeq < through || retainedRangeChanged) {
    return { kind: 'replaced' };
  }
  if (emptyRange) {
    return !page.startCursor && !page.endCursor && page.entries.length === 0
      ? { kind: 'page', epoch, calls: [], scannedCalls: 0, next: null }
      : { kind: 'retry' };
  }

  const start = page.startCursor;
  if (
    !start ||
    start.epoch !== epoch ||
    start.seq < minSeq ||
    start.seq >= before ||
    page.endCursor?.epoch !== epoch ||
    page.endCursor.seq !== before - 1 ||
    (!page.hasOlder && start.seq > floor)
  ) {
    return { kind: 'retry' };
  }

  const calls: ToolCall[] = [];
  let scannedCalls = 0;
  for (const { item, seqStart, seqEnd, timestamp, turnId } of page.entries) {
    if (seqStart < start.seq || seqEnd < seqStart || seqEnd > maxSeq) {
      return { kind: 'retry' };
    }
    // > The range fixes invocation starts. An in-range call can finish at a later sequence.
    if (seqStart < floor || seqStart >= before || item.type !== 'tool_call') continue;
    const at = timelineTime(timestamp);
    const target = timelineAnchor(item, epoch, seqEnd, at, turnId);
    if (!target) return { kind: 'retry' };
    const status = recordedToolStatus(item.status);
    const summary: ToolCall = {
      id: item.callId,
      name: item.name,
      ...summarizeToolCall(item),
      firstPosition: seqStart,
      startedAt: at,
      ...(status === 'running' ? {} : { finishedAt: at }),
      status,
      target,
    };
    scannedCalls++;
    if (query === undefined || matchesInvocation(item, summary, query)) calls.push(summary);
  }
  return {
    kind: 'page',
    epoch,
    calls,
    scannedCalls,
    next: start.seq <= floor ? null : { ...cursor, before: start.seq },
  };
}

export async function readActivityHistoryPage(
  paseo: PaseoApi,
  input: HistoryAddress,
): Promise<ActivityHistoryPage> {
  const scope = await openHistory(paseo, input);
  if (!scope) return { kind: 'unavailable' };
  const start = await historyStart(scope, input.cursor);
  return start.kind === 'starting' ? scanHistoryPage(scope, start.cursor) : start;
}

export async function observeActivityHistorySearch(
  paseo: PaseoApi,
  input: HistoryAddress & { query: string },
  signal: AbortSignal,
  push: (event: ActivityHistoryEvent) => Promise<void>,
): Promise<void> {
  const scope = await openHistory(paseo, input, signal);
  if (signal.aborted) return;
  if (!scope) {
    await push({ kind: 'unavailable' });
    return;
  }
  const start = await historyStart(scope, input.cursor);
  if (signal.aborted) return;
  await push(start);
  if (start.kind !== 'starting') return;

  const query = input.query.trim().toLowerCase();
  let cursor = start.cursor;
  while (!signal.aborted) {
    await setImmediate(undefined, { signal }).catch(() => undefined);
    if (signal.aborted) return;
    const page = await scanHistoryPage(scope, cursor, query, signal);
    if (signal.aborted) return;
    await push(page);
    if (page.kind !== 'page' || !page.next) return;
    cursor = page.next;
  }
}
