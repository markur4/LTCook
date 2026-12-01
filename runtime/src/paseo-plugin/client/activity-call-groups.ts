import type { ToolCall } from '../shared/activity';

export type ToolOccurrence = NonNullable<ToolCall['target']> & { kind: 'tool' };

export type ActivityCallIdentity = Pick<ToolCall, 'target' | 'firstPosition'>;

function sequenceKey(call: ActivityCallIdentity): string | undefined {
  const { target, firstPosition } = call;
  if (target?.kind !== 'tool' || firstPosition === undefined) return undefined;
  return JSON.stringify([target.epoch, target.id, 'sequence', firstPosition]);
}

export function activityCallKey(call: ActivityCallIdentity): string | undefined {
  const target = call.target;
  if (target?.kind !== 'tool') return undefined;
  return target.turnId
    ? JSON.stringify([target.epoch, target.id, 'turn', target.turnId])
    : (sequenceKey(call) ?? JSON.stringify([target.epoch, target.id, 'sequence', target.position]));
}

export function sameActivityCall(left: ActivityCallIdentity, right: ActivityCallIdentity): boolean {
  const key = activityCallKey(left);
  if (!key) return false;
  if (key === activityCallKey(right)) return true;
  if (left.target?.turnId && right.target?.turnId) return false;
  const sequence = sequenceKey(left);
  return sequence !== undefined && sequence === sequenceKey(right);
}

/** Merge summaries only when the native occurrence identity proves they describe the same call. */
export function mergeActivityCalls(...sources: readonly (readonly ToolCall[])[]): ToolCall[] {
  return mergeCallSources(sources).calls;
}

/** Refresh existing matches using live lifecycle updates, preserving membership and order. */
export function refreshActivityCalls(
  calls: readonly ToolCall[],
  updates: readonly ToolCall[],
): readonly ToolCall[] {
  if (!calls.length || !updates.length) return calls;
  const merged = mergeCallSources([calls], updates);
  return merged.refreshed ? merged.calls : calls;
}

function mergeCallSources(
  sources: readonly (readonly ToolCall[])[],
  updates: readonly ToolCall[] = [],
) {
  const calls: ToolCall[] = [];
  const indices = new Map<string, number>();
  const sequenceIndices = new Map<string, Set<number>>();
  const knownTurns = new Map<number, string>();
  let refreshed = false;
  function add(call: ToolCall, existingOnly = false) {
    const key = activityCallKey(call);
    const sequence = sequenceKey(call);
    const aliases = sequence === undefined ? undefined : sequenceIndices.get(sequence);
    const turn = call.target?.turnId;
    let index = key === undefined ? undefined : indices.get(key);
    if (index === undefined && aliases?.size === 1) {
      const candidate = aliases.values().next().value;
      if (candidate !== undefined) {
        const knownTurn = knownTurns.get(candidate);
        if (
          (!turn || !knownTurn || turn === knownTurn) &&
          sameActivityCall(calls[candidate]!, call)
        ) {
          index = candidate;
        }
      }
    }

    if (index === undefined) {
      if (existingOnly) return;
      index = calls.length;
      calls.push(call);
    } else {
      const previous = calls[index]!;
      const position = call.target?.position ?? -1;
      const previousPosition = previous.target?.position ?? -1;
      if (existingOnly) {
        const completesCall = previous.status === 'running' && call.status !== 'running';
        if (position < previousPosition || (position === previousPosition && !completesCall)) {
          return;
        }
        refreshed = true;
      }
      const preferCall =
        position > previousPosition ||
        (position === previousPosition &&
          (call.status !== 'running' || previous.status === 'running'));
      const [current, earlier] = preferCall ? [call, previous] : [previous, call];
      calls[index] = {
        ...current,
        firstPosition: current.firstPosition ?? earlier.firstPosition,
        startedAt: Math.min(current.startedAt, earlier.startedAt),
        durationMs: current.durationMs ?? earlier.durationMs,
        skillId: current.skillId ?? earlier.skillId,
        skillDocumentAvailable: current.skillDocumentAvailable ?? earlier.skillDocumentAvailable,
      };
    }
    if (key !== undefined) indices.set(key, index);
    if (turn) knownTurns.set(index, turn);
    if (sequence !== undefined) {
      if (aliases) aliases.add(index);
      else sequenceIndices.set(sequence, new Set([index]));
    }
  }
  for (const source of sources) {
    for (const call of source) add(call);
  }
  for (const update of updates) add(update, true);
  return { calls, refreshed };
}

export type ActivityCallFilter = ToolCall['status'] | 'all';

export const ACTIVITY_CALL_FILTERS = [
  { value: 'all', label: 'All statuses' },
  { value: 'running', label: 'Running' },
  { value: 'success', label: 'Success' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'unknown', label: 'Unknown' },
] as const satisfies readonly { value: ActivityCallFilter; label: string }[];

export type ActivityCallGroup = {
  key: string;
  name: string;
  count: number;
  failedCount: number;
  calls: ToolCall[];
};

export type ActivityCallCategory = {
  kind: ToolCall['kind'];
  label: string;
  count: number;
  failedCount: number;
  groups: ActivityCallGroup[];
};

const categories = [
  { kind: 'tool', label: 'Tool Calls' },
  { kind: 'shell', label: 'Shell Calls' },
] as const;

function compareCalls(a: ToolCall, b: ToolCall): number {
  const runningOrder = Number(b.status === 'running') - Number(a.status === 'running');
  const timestamp = (call: ToolCall) =>
    call.status === 'running' ? call.startedAt : (call.finishedAt ?? call.startedAt);
  return (
    runningOrder ||
    timestamp(b) - timestamp(a) ||
    b.startedAt - a.startedAt ||
    a.id.localeCompare(b.id) ||
    (b.target?.position ?? -1) - (a.target?.position ?? -1)
  );
}

export function groupActivityCalls(
  calls: readonly ToolCall[],
  { search = '', status = 'all' }: { search?: string; status?: ActivityCallFilter } = {},
): ActivityCallCategory[] {
  const query = search.trim().toLowerCase();
  const ordered = calls
    .filter((call) => status === 'all' || call.status === status)
    .sort(compareCalls);

  return categories.map(({ kind, label }) => {
    const groupsByName = new Map<string, ActivityCallGroup>();
    let count = 0;
    let failedCount = 0;
    for (const call of ordered) {
      if (call.kind !== kind) continue;
      const name = kind === 'shell' ? (call.executable ?? 'Other shell') : call.name;
      if (
        query &&
        ![label, name, call.name, call.description, call.preview].some((value) =>
          value?.toLowerCase().includes(query),
        )
      ) {
        continue;
      }

      let group = groupsByName.get(name);
      if (!group) {
        group = { key: JSON.stringify([kind, name]), name, count: 0, failedCount: 0, calls: [] };
        groupsByName.set(name, group);
      }
      group.calls.push(call);
      group.count += 1;
      count += 1;
      if (call.status === 'failed') {
        group.failedCount += 1;
        failedCount += 1;
      }
    }
    const groups = [...groupsByName.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || (a.name < b.name ? -1 : Number(a.name > b.name)),
    );
    return { kind, label, count, failedCount, groups };
  });
}
