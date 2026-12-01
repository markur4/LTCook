import type { ToolCall } from '../shared/activity';

export type ToolOccurrence = NonNullable<ToolCall['target']> & { kind: 'tool' };

export function sameToolOccurrence(left: ToolOccurrence, right: ToolOccurrence): boolean {
  if (left.epoch !== right.epoch || left.id !== right.id) return false;
  return left.turnId && right.turnId
    ? left.turnId === right.turnId
    : left.position === right.position;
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
