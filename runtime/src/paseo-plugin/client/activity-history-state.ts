import type { ActivityHistoryCursor, ActivityHistoryEvent, ToolCall } from '../shared/activity';
import { mergeActivityCalls, type ActivityCallFilter } from './activity-call-groups';

export type ActivityScope = 'recent' | 'history';

export type ActivityHistoryBrowse = {
  phase: 'idle' | 'retry' | 'unavailable' | 'replaced';
  next?: ActivityHistoryCursor | null;
  epoch?: string;
  calls: readonly ToolCall[];
};

export type ActivityHistorySearch = {
  phase: 'running' | 'paused' | 'complete' | 'unavailable' | 'replaced';
  run: number;
  query: string;
  epoch?: string;
  start?: ActivityHistoryCursor;
  next?: ActivityHistoryCursor | null;
  calls: readonly ToolCall[];
  scannedCalls: number;
};

export type ActivityHistoryState = {
  browse: ActivityHistoryBrowse;
  draft: string;
  search?: ActivityHistorySearch;
  status: ActivityCallFilter;
};

const emptyBrowse: ActivityHistoryBrowse = { phase: 'idle', calls: [] };

export const defaultActivityHistory: ActivityHistoryState = {
  browse: emptyBrowse,
  draft: '',
  status: 'all',
};

export function replaceHistoryBrowse(): ActivityHistoryBrowse {
  return { ...emptyBrowse, phase: 'replaced' };
}

function replaceHistorySearch(search: ActivityHistorySearch): ActivityHistorySearch {
  return {
    query: search.query,
    run: search.run,
    phase: 'replaced',
    calls: [],
    scannedCalls: 0,
  };
}

export function invalidateActivityHistory(
  history: ActivityHistoryState,
  epoch: string | undefined,
): ActivityHistoryState {
  const { browse, search } = history;
  const searchEpoch = search?.epoch ?? search?.start?.epoch;
  const nextBrowse =
    epoch && browse.epoch && browse.epoch !== epoch ? replaceHistoryBrowse() : browse;
  const nextSearch =
    epoch && search && searchEpoch && searchEpoch !== epoch ? replaceHistorySearch(search) : search;
  return nextBrowse === browse && nextSearch === search
    ? history
    : { ...history, browse: nextBrowse, search: nextSearch };
}

export function pauseActivitySearch(
  history: ActivityHistoryState,
  run?: number,
): ActivityHistoryState {
  const { search } = history;
  if (search?.phase !== 'running' || (run !== undefined && search.run !== run)) return history;
  return { ...history, search: { ...search, phase: 'paused' } };
}

export function applyActivitySearchEvent(
  history: ActivityHistoryState,
  run: number,
  event: ActivityHistoryEvent,
  liveEpoch: string | undefined,
): ActivityHistoryState {
  const { search } = history;
  if (search?.phase !== 'running' || search.run !== run) return history;
  const cursor =
    event.kind === 'starting' ? event.cursor : event.kind === 'page' ? event.next : undefined;
  const epoch = event.kind === 'page' ? event.epoch : cursor?.epoch;
  const knownEpoch = search.epoch ?? search.start?.epoch ?? liveEpoch;
  const knownCursor = search.next ?? search.start;
  if (epoch && knownEpoch && knownEpoch !== epoch) {
    return { ...history, search: replaceHistorySearch(search) };
  }
  if (
    cursor &&
    knownCursor &&
    (cursor.floor !== knownCursor.floor || cursor.through !== knownCursor.through)
  ) {
    // -- A reconnect can start a fresh range when the original run had no cursor.
    return pauseActivitySearch(history, run);
  }

  switch (event.kind) {
    case 'starting':
      if (search.next) return history;
      return { ...history, search: { ...search, epoch: event.cursor.epoch, next: event.cursor } };
    case 'page':
      if (knownCursor && event.next && event.next.before >= knownCursor.before) return history;
      return {
        ...history,
        search: {
          ...search,
          phase: event.next ? 'running' : 'complete',
          epoch: event.epoch,
          next: event.next,
          calls: event.calls.length ? mergeActivityCalls(search.calls, event.calls) : search.calls,
          scannedCalls: search.scannedCalls + event.scannedCalls,
        },
      };
    case 'retry':
      return pauseActivitySearch(history, run);
    case 'unavailable':
      return { ...history, search: { ...search, phase: 'unavailable' } };
    case 'replaced':
      return { ...history, search: replaceHistorySearch(search) };
  }
}
