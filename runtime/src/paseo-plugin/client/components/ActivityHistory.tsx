import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useRpc, useSubscription } from '@getpaseo/plugin/client';
import {
  activityHistoryPageRpc,
  activityHistorySearch,
  type ActivityHistoryEvent,
  type ToolCall,
} from '../../shared/activity';
import {
  mergeActivityCalls,
  refreshActivityCalls,
  type ActivityCallIdentity,
} from '../activity-call-groups';
import {
  applyActivitySearchEvent,
  invalidateActivityHistory,
  pauseActivitySearch,
  replaceHistoryBrowse,
  type ActivityHistorySearch,
  type ActivityHistoryState,
} from '../activity-history-state';
import { ActivityButton, ActivityText } from './ActivityCard';
import {
  ActivityCalls,
  ActivitySearchInput,
  CallStatusFilter,
  type ActivityCallExpansion,
  type CallActions,
} from './ActivityCalls';
import type { Theme } from './PanelChrome';

type HistoryStateUpdate = (state: ActivityHistoryState) => ActivityHistoryState;

let searchRun = 0;

const searchLabel: Record<ActivityHistorySearch['phase'], string> = {
  running: 'Partial results. Searching…',
  paused: 'Partial results. Search paused.',
  complete: 'Search complete.',
  unavailable: 'Partial results. Search is unavailable.',
  replaced: 'Timeline changed. Start a new search.',
};

function SearchStream({
  workspaceId,
  agentId,
  search,
  onEvent,
  onClose,
}: {
  workspaceId: string;
  agentId: string;
  search: ActivityHistorySearch;
  onEvent: (event: ActivityHistoryEvent) => void;
  onClose: () => void;
}) {
  const stream = useSubscription(
    activityHistorySearch,
    { workspaceId, agentId, query: search.query, cursor: search.start },
    onEvent,
  );
  useLayoutEffect(() => {
    if (stream.status === 'closed' || stream.status === 'error') onClose();
  }, [stream.status, onClose]);
  return null;
}

export function ActivityHistory({
  theme,
  workspaceId,
  agentId,
  epoch,
  recent,
  state,
  onChange,
  expansion,
  onExpansion,
  selectedCall,
  scrollOffset,
  onScrollOffset,
  ...actions
}: CallActions & {
  theme: Theme;
  workspaceId: string;
  agentId: string;
  epoch?: string;
  recent: readonly ToolCall[];
  state: ActivityHistoryState;
  onChange: (update: HistoryStateUpdate) => void;
  expansion: ActivityCallExpansion;
  onExpansion: (expansion: ActivityCallExpansion) => void;
  selectedCall: ActivityCallIdentity | null;
  scrollOffset: number;
  onScrollOffset: (offset: number) => void;
}) {
  const readPage = useRpc(activityHistoryPageRpc);
  const [loading, setLoading] = useState(false);
  const request = useRef<symbol | null>(null);
  const current = invalidateActivityHistory(state, epoch);
  const { browse, search, draft, status } = current;
  const calls = useMemo(() => mergeActivityCalls(browse.calls, recent), [browse.calls, recent]);
  const shown = search?.calls ?? calls;
  const query = draft.trim();
  const statusExcludedMatches =
    search?.phase === 'complete' &&
    shown.length > 0 &&
    status !== 'all' &&
    !shown.some((call) => call.status === status);

  useLayoutEffect(() => {
    onChange((previous) => invalidateActivityHistory(previous, epoch));
    setLoading(false);
    return () => {
      request.current = null;
    };
  }, [epoch, onChange]);

  useLayoutEffect(
    () => () => {
      onChange(pauseActivitySearch);
    },
    [onChange],
  );

  const browseCalls = browse.calls;
  const searchCalls = search?.calls;
  useLayoutEffect(() => {
    if (!browseCalls.length && !searchCalls?.length) return;
    onChange((previous) => {
      const { browse, search } = previous;
      const refreshedBrowse = refreshActivityCalls(browse.calls, recent);
      const refreshedSearch = search && refreshActivityCalls(search.calls, recent);
      if (refreshedBrowse === browse.calls && refreshedSearch === search?.calls) return previous;
      return {
        ...previous,
        browse: refreshedBrowse === browse.calls ? browse : { ...browse, calls: refreshedBrowse },
        search:
          search && refreshedSearch !== undefined ? { ...search, calls: refreshedSearch } : search,
      };
    });
  }, [browseCalls, onChange, recent, searchCalls]);

  function startSearch() {
    if (!query || search?.phase === 'running') return;
    request.current = null;
    setLoading(false);
    onChange((previous) => ({
      ...previous,
      search: { phase: 'running', query, run: ++searchRun, calls: [], scannedCalls: 0 },
    }));
  }

  function continueSearch() {
    onChange((previous) => {
      const search = previous.search;
      return search?.phase === 'paused' || search?.phase === 'unavailable'
        ? {
            ...previous,
            draft: search.query,
            search: {
              ...search,
              phase: 'running',
              run: ++searchRun,
              start: search.next ?? undefined,
            },
          }
        : previous;
    });
  }

  async function loadOlder() {
    if (request.current || browse.next === null) return;
    const pending = Symbol();
    request.current = pending;
    setLoading(true);
    try {
      const result = await readPage({
        workspaceId,
        agentId,
        cursor: browse.next ?? undefined,
      });
      if (request.current !== pending) return;
      onChange((previous) => {
        if (
          result.kind === 'replaced' ||
          (result.kind === 'page' && epoch && result.epoch !== epoch)
        ) {
          return { ...previous, browse: replaceHistoryBrowse() };
        }
        if (result.kind === 'page') {
          return {
            ...previous,
            browse: {
              phase: 'idle',
              epoch: result.epoch,
              next: result.next,
              calls: mergeActivityCalls(previous.browse.calls, recent, result.calls),
            },
          };
        }
        return { ...previous, browse: { ...previous.browse, phase: result.kind } };
      });
    } catch {
      if (request.current === pending) {
        onChange((previous) => ({ ...previous, browse: { ...previous.browse, phase: 'retry' } }));
      }
    } finally {
      if (request.current === pending) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  const browseNotice = {
    replaced: 'Timeline changed. Reload older calls.',
    retry: 'Loading paused. Try again.',
    unavailable: 'Older calls are unavailable.',
    idle: browse.next === null ? 'Reached the start of retained history.' : undefined,
  }[browse.phase];

  return (
    <View testID="ltcook-activity-history" style={{ gap: 5, minWidth: 0 }}>
      <ActivitySearchInput
        theme={theme}
        testID="ltcook-activity-history-search"
        label="Search session history"
        value={draft}
        maxLength={256}
        editable={search?.phase !== 'running'}
        onChangeText={(draft) => onChange((previous) => ({ ...previous, draft }))}
        onSubmitEditing={startSearch}
      />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
        <ActivityButton
          theme={theme}
          label="Search history"
          onPress={startSearch}
          disabled={!query || search?.phase === 'running'}
          compact
        >
          <ActivityText theme={theme}>Search history</ActivityText>
        </ActivityButton>
        {search?.phase === 'running' && (
          <ActivityButton
            theme={theme}
            label="Cancel search"
            onPress={() => onChange(pauseActivitySearch)}
            compact
          >
            <ActivityText theme={theme}>Cancel search</ActivityText>
          </ActivityButton>
        )}
        {(search?.phase === 'paused' || search?.phase === 'unavailable') && (
          <ActivityButton theme={theme} label="Continue search" onPress={continueSearch} compact>
            <ActivityText theme={theme}>Continue search</ActivityText>
          </ActivityButton>
        )}
        {search && (
          <ActivityButton
            theme={theme}
            label="Clear history search"
            onPress={() => onChange((previous) => ({ ...previous, search: undefined, draft: '' }))}
            compact
          >
            <ActivityText theme={theme}>Clear search</ActivityText>
          </ActivityButton>
        )}
      </View>
      <CallStatusFilter
        status={status}
        onChange={(status) => onChange((previous) => ({ ...previous, status }))}
      />
      {search ? (
        <View style={{ gap: 3 }}>
          {search.phase !== 'replaced' && (
            <ActivityText theme={theme} tone="muted">
              {`${shown.length} ${shown.length === 1 ? 'match' : 'matches'} · ${search.scannedCalls} scanned ${search.scannedCalls === 1 ? 'call' : 'calls'}`}
            </ActivityText>
          )}
          <Text
            accessibilityLiveRegion="polite"
            style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
          >
            {searchLabel[search.phase]}
          </Text>
          {search.phase === 'complete' && shown.length === 0 && (
            <ActivityText theme={theme} tone="muted">
              No matches in retained history.
            </ActivityText>
          )}
          {statusExcludedMatches && (
            <ActivityText theme={theme} tone="muted">
              No results with this status.
            </ActivityText>
          )}
        </View>
      ) : (
        <ActivityText theme={theme} tone="muted">
          {`${calls.length} loaded ${calls.length === 1 ? 'call' : 'calls'}`}
        </ActivityText>
      )}
      <ActivityCalls
        theme={theme}
        calls={shown}
        filters={{ search: '', status }}
        expansion={expansion}
        onExpansion={onExpansion}
        selectedCall={selectedCall}
        initialScrollOffset={scrollOffset}
        onScrollOffset={onScrollOffset}
        emptyLabel={null}
        {...actions}
      />
      {!search && (
        <View style={{ alignItems: 'flex-start', gap: 3 }}>
          {browseNotice && (
            <ActivityText theme={theme} tone="muted">
              {browseNotice}
            </ActivityText>
          )}
          {browse.next !== null && (
            <ActivityButton
              theme={theme}
              label="Load older calls"
              onPress={() => void loadOlder()}
              disabled={loading}
              compact
            >
              <ActivityText theme={theme}>
                {loading ? 'Loading older calls…' : 'Load older calls'}
              </ActivityText>
            </ActivityButton>
          )}
        </View>
      )}
      {search?.phase === 'running' && (
        <SearchStream
          key={search.run}
          workspaceId={workspaceId}
          agentId={agentId}
          search={search}
          onEvent={(event) =>
            onChange((previous) => applyActivitySearchEvent(previous, search.run, event, epoch))
          }
          onClose={() => onChange((previous) => pauseActivitySearch(previous, search.run))}
        />
      )}
    </View>
  );
}
