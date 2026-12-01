import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import {
  usePaseo,
  useRpc,
  type PluginOpenScreenInput,
  type PluginScreenProps,
} from '@getpaseo/plugin/client';
import type { PaseoAgent, PaseoWorkspace } from '@getpaseo/client';
import { SettingsSelect, TextInput } from '@getpaseo/plugin/client/ui';
import {
  catalogCategorySchema,
  catalogDetailRpc,
  catalogScopeSchema,
  catalogSnapshotRpc,
  type CatalogCategory,
  type CatalogClaim,
  type CatalogDetail,
  type CatalogEntry,
  type CatalogScope,
  type CatalogScopeOption,
  type CatalogSnapshot,
  type CatalogSource,
  type CatalogCoverage,
} from '../../shared/catalog';
import { Action, Card, Label } from '../components/PanelChrome';
import type { Theme } from '../components/PanelChrome';
import { CatalogEntryDetails } from '../components/CatalogEntryDetails';
import { CatalogComparison } from '../components/CatalogComparison';
import { auditSourceNavigation } from '../audit-source-navigation';

export const CATALOG_SCREEN = 'catalog';

const categories: CatalogCategory[] = ['tools', 'instructions', 'skills'];
const claims: CatalogClaim[] = [
  'discovered',
  'registered',
  'configured',
  'applicable',
  'active',
  'exposed',
  'executable',
  'loaded',
  'selected',
  'invoked',
];
const sources: CatalogSource[] = [
  'harness-pi',
  'harness-codex',
  'model-provider',
  'ltcook',
  'ltcook-team',
  'paseo',
  'user',
  'repository',
  'third-party',
  'session',
];

type CoverageStatus = 'Complete' | 'Partial' | 'Unknown';
type AvailabilityFilter = 'all' | 'confirmed' | 'excluded' | 'unknown';
type CatalogViewState = {
  scope: CatalogScope;
  category: CatalogCategory;
  search: string;
  sourceFilter: 'all' | CatalogSource;
  scopeFilter: 'all' | string;
  claimFilter: 'all' | CatalogClaim;
  availabilityFilter: AvailabilityFilter;
  expandedCoverage: boolean;
  collapsedSources: string[];
  selectedEntryId?: string;
  supportingFile?: string;
};

// Store only navigation and filter choices. Inventory content stays in the server cache.
const viewStateByHost = new Map<string, CatalogViewState>();
const scopeOptionsByHost = new Map<string, CatalogScopeOption[]>();

function parseScope(value: string | undefined): CatalogScope | undefined {
  if (!value) return { kind: 'global' };
  try {
    const result = catalogScopeSchema.safeParse(JSON.parse(value));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function parseCategory(value: string | undefined): CatalogCategory | undefined {
  const result = catalogCategorySchema.safeParse(value);
  return result.success ? result.data : undefined;
}

function scopeLabel(scope: CatalogScope): string {
  switch (scope.kind) {
    case 'global':
      return 'Global';
    case 'agent':
      return `Agent · ${scope.agentId}`;
    case 'workspace':
      return `Workspace · ${scope.workspaceId}`;
    case 'harness':
      return `Harness · ${scope.harness}`;
    case 'team':
      return `Team · ${scope.teamId}`;
    case 'role':
      return `Role · ${scope.teamId} · ${scope.role}`;
  }
}

function categoryLabel(category: CatalogCategory): string {
  return category[0]!.toLocaleUpperCase() + category.slice(1);
}

function sourceLabel(source: CatalogSource): string {
  switch (source) {
    case 'harness-pi':
      return 'Harness · Pi';
    case 'harness-codex':
      return 'Harness · Codex';
    case 'model-provider':
      return 'Model provider';
    case 'ltcook':
      return 'LTCook';
    case 'ltcook-team':
      return 'LTCook Team';
    case 'paseo':
      return 'Paseo';
    case 'user':
      return 'User';
    case 'repository':
      return 'Repository';
    case 'third-party':
      return 'Third-party';
    case 'session':
      return 'Session';
  }
}

function claimLabel(claim: CatalogClaim): string {
  return claim[0]!.toLocaleUpperCase() + claim.slice(1);
}

function coverageFor(snapshot: CatalogSnapshot, category: CatalogCategory) {
  const coverage = snapshot.coverage.filter((item) => item.category === category);
  const status: CoverageStatus = !coverage.length
    ? 'Unknown'
    : coverage.some((item) => item.state === 'partial')
      ? 'Partial'
      : coverage.every((item) => item.state === 'complete')
        ? 'Complete'
        : 'Unknown';
  const detail = coverage.length
    ? coverage
        .map(
          (item) =>
            `${sourceLabel(item.source)} · ${claimLabel(item.claim)} · ${item.domain} · ${item.state}${item.reason ? ` · ${item.reason}` : ''}`,
        )
        .join('\n')
    : 'No adapter reported coverage for this category.';
  return { status, detail, coverage };
}

/** Shared category counts and coverage semantics for Catalog entry points. */
export function catalogCategorySummary(
  snapshot: CatalogSnapshot,
  category: CatalogCategory,
): { count: number; status: CoverageStatus } {
  return {
    count: snapshot.entries.filter((entry) => entry.category === category).length,
    status: coverageFor(snapshot, category).status,
  };
}

function entryEvidence(entry: CatalogEntry, historical: boolean): string {
  if (!entry.observations.length) return 'Evidence · Unknown · no observation';
  return entry.observations
    .map(
      ({ claim, state, freshness }) =>
        `${claimLabel(claim)} · ${state} · ${historical && freshness === 'current' ? 'current at capture' : freshness}`,
    )
    .join('  |  ');
}

function statusMatches(
  entry: CatalogEntry,
  claim: 'all' | CatalogClaim,
  status: AvailabilityFilter,
): boolean {
  const matching = entry.observations.filter(
    (observation) => claim === 'all' || observation.claim === claim,
  );
  if (status === 'all') return claim === 'all' || matching.length > 0;
  if (!matching.length) return status === 'unknown';
  return matching.some((observation) => observation.state === status);
}

function entrySearchText(entry: CatalogEntry): string {
  return [
    entry.name,
    entry.description,
    sourceLabel(entry.source),
    entry.source,
    ...entry.scopes.map(scopeLabel),
    ...entry.provenance.flatMap(({ origin, path, mechanism }) => [origin, path, mechanism]),
    ...(entry.supportingFiles ?? []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLocaleLowerCase();
}

function matchesScope(entry: CatalogEntry, scope: CatalogScope): boolean {
  const key = JSON.stringify(scope);
  return entry.scopes.some((candidate) => JSON.stringify(candidate) === key);
}

function rememberView(hostId: string, value: CatalogViewState): void {
  viewStateByHost.delete(hostId);
  viewStateByHost.set(hostId, value);
  while (viewStateByHost.size > 24) {
    const first = viewStateByHost.keys().next().value;
    if (first === undefined) break;
    viewStateByHost.delete(first);
  }
}

function storeScopeOptions(hostId: string, options: CatalogScopeOption[]): void {
  const byScope = new Map(options.map((option) => [JSON.stringify(option.scope), option]));
  const global: CatalogScopeOption = { scope: { kind: 'global' }, label: 'Global' };
  byScope.set(JSON.stringify(global.scope), global);
  scopeOptionsByHost.delete(hostId);
  scopeOptionsByHost.set(hostId, [...byScope.values()]);
}

function isAvailabilityFilter(value: string): value is AvailabilityFilter {
  return value === 'all' || value === 'confirmed' || value === 'excluded' || value === 'unknown';
}

function selectedScopeOptions(
  options: readonly CatalogScopeOption[],
  scope: CatalogScope,
): CatalogScopeOption[] {
  const result = new Map(options.map((option) => [JSON.stringify(option.scope), option]));
  result.set(JSON.stringify(scope), {
    scope,
    label: result.get(JSON.stringify(scope))?.label ?? scopeLabel(scope),
  });
  if (!result.has(JSON.stringify({ kind: 'global' }))) {
    result.set(JSON.stringify({ kind: 'global' }), {
      scope: { kind: 'global' },
      label: 'Global',
    });
  }
  return [...result.values()].sort((left, right) => left.label.localeCompare(right.label));
}

export function Catalog(
  props: PluginScreenProps & { openCatalogScreen?: (input: PluginOpenScreenInput) => void },
) {
  const snapshotRequest = useRpc(catalogSnapshotRpc);
  const detailRequest = useRpc(catalogDetailRpc);
  const requestedScope = parseScope(props.params.scope);
  const requestedCategory = parseCategory(props.params.category);
  const historicalSnapshotId = props.params.snapshotId;
  const routeEntryId = props.params.entryId;
  const saved = viewStateByHost.get(props.host.id);
  const restoreSelection =
    !historicalSnapshotId &&
    (!requestedScope || JSON.stringify(requestedScope) === JSON.stringify(saved?.scope)) &&
    (!requestedCategory || requestedCategory === saved?.category);
  const [scope, setScope] = useState<CatalogScope>(
    () => requestedScope ?? saved?.scope ?? { kind: 'global' },
  );
  const [category, setCategory] = useState<CatalogCategory>(
    () => requestedCategory ?? saved?.category ?? 'tools',
  );
  const [search, setSearch] = useState(() => saved?.search ?? '');
  const [sourceFilter, setSourceFilter] = useState<'all' | CatalogSource>(
    () => saved?.sourceFilter ?? 'all',
  );
  const [scopeFilter, setScopeFilter] = useState<'all' | string>(() => saved?.scopeFilter ?? 'all');
  const [claimFilter, setClaimFilter] = useState<'all' | CatalogClaim>(
    () => saved?.claimFilter ?? 'all',
  );
  const [availabilityFilter, setAvailabilityFilter] = useState<AvailabilityFilter>(
    () => saved?.availabilityFilter ?? 'all',
  );
  const [expandedCoverage, setExpandedCoverage] = useState(() => saved?.expandedCoverage ?? false);
  const [collapsedSources, setCollapsedSources] = useState<string[]>(
    () => saved?.collapsedSources ?? [],
  );
  const [selectedEntryId, setSelectedEntryId] = useState<string | undefined>(
    () => routeEntryId ?? (restoreSelection ? saved?.selectedEntryId : undefined),
  );
  const [supportingFile, setSupportingFile] = useState<string | undefined>(() =>
    restoreSelection ? saved?.supportingFile : undefined,
  );
  const [snapshotState, setSnapshotState] = useState<
    { key: string; snapshot: CatalogSnapshot } | undefined
  >();
  const [scopeOptionsRevision, setScopeOptionsRevision] = useState(0);
  const [loadingSnapshot, setLoadingSnapshot] = useState(true);
  const [snapshotError, setSnapshotError] = useState<string>();
  const [detailState, setDetailState] = useState<
    { key: string; detail: CatalogDetail } | undefined
  >();
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const snapshotSequence = useRef(0);
  const detailSequence = useRef(0);
  const scopeOptionsRequest = useRef(false);
  const lastRoute = useRef({
    scope: props.params.scope,
    category: props.params.category,
    snapshotId: props.params.snapshotId,
    entryId: props.params.entryId,
  });
  const scopeKey = JSON.stringify(scope);
  const snapshotViewKey = JSON.stringify([scopeKey, historicalSnapshotId ?? null]);
  const currentSnapshot =
    snapshotState?.key === snapshotViewKey ? snapshotState.snapshot : undefined;
  const currentDetailKey = currentSnapshot
    ? `${currentSnapshot.id}:${selectedEntryId ?? ''}:${supportingFile ?? ''}`
    : '';
  const detail = detailState?.key === currentDetailKey ? detailState.detail : undefined;

  const paseo = usePaseo();

  const loadSnapshot = useCallback(
    async (refresh = false) => {
      const requestScope = scope;
      const requestKey = JSON.stringify([
        JSON.stringify(requestScope),
        historicalSnapshotId ?? null,
      ]);
      const sequence = ++snapshotSequence.current;
      setLoadingSnapshot(true);
      setSnapshotError(undefined);
      try {
        const next = await snapshotRequest({
          scope: requestScope,
          ...(historicalSnapshotId
            ? { snapshotId: historicalSnapshotId }
            : refresh
              ? { refresh }
              : {}),
        });
        if (sequence !== snapshotSequence.current) return;
        setSnapshotState({ key: requestKey, snapshot: next });
        if (next.scopeOptions?.length) {
          storeScopeOptions(props.host.id, next.scopeOptions);
          setScopeOptionsRevision((revision) => revision + 1);
        }
      } catch (value) {
        if (sequence !== snapshotSequence.current) return;
        setSnapshotError(value instanceof Error ? value.message : String(value));
      } finally {
        if (sequence === snapshotSequence.current) setLoadingSnapshot(false);
      }
    },
    [historicalSnapshotId, props.host.id, scope, snapshotRequest],
  );

  useEffect(() => {
    const nextRoute = {
      scope: props.params.scope,
      category: props.params.category,
      snapshotId: props.params.snapshotId,
      entryId: props.params.entryId,
    };
    const previous = lastRoute.current;
    const routeScopeChanged = nextRoute.scope !== previous.scope;
    const routeCategoryChanged = nextRoute.category !== previous.category;
    const routeSnapshotChanged = nextRoute.snapshotId !== previous.snapshotId;
    const routeEntryChanged = nextRoute.entryId !== previous.entryId;
    lastRoute.current = nextRoute;
    if (routeScopeChanged) {
      const nextScope = parseScope(nextRoute.scope);
      if (nextScope) {
        setScope(nextScope);
      }
    }
    if (routeCategoryChanged) {
      const nextCategory = parseCategory(nextRoute.category);
      if (nextCategory) {
        setCategory(nextCategory);
      }
    }
    if (routeScopeChanged || routeCategoryChanged || routeSnapshotChanged || routeEntryChanged) {
      setSelectedEntryId(nextRoute.entryId);
      setSupportingFile(undefined);
      if (routeSnapshotChanged || nextRoute.entryId) setComparisonOpen(false);
    }
  }, [props.params.category, props.params.entryId, props.params.scope, props.params.snapshotId]);

  useEffect(() => {
    setSnapshotState(undefined);
    setDetailState(undefined);
    setLoadingDetail(false);
    setDetailError(undefined);
    setSnapshotError(undefined);
    setLoadingSnapshot(true);
    detailSequence.current++;
    void loadSnapshot();
    return () => {
      snapshotSequence.current++;
      detailSequence.current++;
    };
  }, [snapshotViewKey, loadSnapshot]);

  useEffect(() => {
    const cachedOptions = scopeOptionsByHost.get(props.host.id);
    if (cachedOptions?.length || scope.kind === 'global' || scopeOptionsRequest.current) return;
    scopeOptionsRequest.current = true;
    let active = true;
    void snapshotRequest({ scope: { kind: 'global' } })
      .then(
        (globalSnapshot) => {
          if (!active || !globalSnapshot.scopeOptions?.length) return;
          storeScopeOptions(props.host.id, globalSnapshot.scopeOptions);
          setScopeOptionsRevision((revision) => revision + 1);
        },
        () => undefined,
      )
      .finally(() => {
        scopeOptionsRequest.current = false;
      });
    return () => {
      active = false;
    };
  }, [props.host.id, scope.kind, snapshotRequest]);

  useEffect(() => {
    if (historicalSnapshotId) return;
    // > Plugin screens receive the SDK host API but not the workspace-panel state context.
    let active = true;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const signatures = new Map<string, string>();
    const releases: (() => void)[] = [];
    function refresh() {
      if (!active || pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        void loadSnapshot(true);
      }, 200);
    }
    function observe(key: string, value: string | undefined) {
      if (!active) return;
      const previous = signatures.get(key);
      if (value === undefined) signatures.delete(key);
      else signatures.set(key, value);
      if (previous !== value) refresh();
    }
    const agentApplies = (id: string) =>
      scope.kind === 'global' || (scope.kind === 'agent' && scope.agentId === id);
    const workspaceApplies = (id: string) =>
      scope.kind === 'global' || (scope.kind === 'workspace' && scope.workspaceId === id);
    const agentSignature = (agent: PaseoAgent) =>
      JSON.stringify(
        scope.kind === 'agent'
          ? [
              agent.cwd,
              agent.workspaceId,
              agent.model,
              agent.currentModeId,
              agent.status,
              agent.runtimeInfo?.sessionId,
            ]
          : [agent.title, agent.workspaceId, agent.archivedAt],
      );
    const workspaceSignature = (workspace: PaseoWorkspace) =>
      JSON.stringify([workspace.workspaceDirectory, workspace.title, workspace.archivingAt]);
    if (scope.kind === 'agent' || scope.kind === 'global') {
      releases.push(
        paseo.agents.subscribe((event) => {
          const id = event.kind === 'upsert' ? event.agent.id : event.agentId;
          if (agentApplies(id))
            observe(
              `agent:${id}`,
              event.kind === 'upsert' ? agentSignature(event.agent) : undefined,
            );
        }),
      );
      void paseo.agents.list({ subscribe: {}, filter: { includeBackground: true } }).then(
        ({ entries, subscription }) => {
          if (!active) {
            void subscription.release().catch(() => undefined);
            return;
          }
          releases.push(() => void subscription.release().catch(() => undefined));
          for (const { agent } of entries)
            if (agentApplies(agent.id)) signatures.set(`agent:${agent.id}`, agentSignature(agent));
        },
        () => undefined,
      );
    }
    if (scope.kind === 'workspace' || scope.kind === 'global') {
      releases.push(
        paseo.workspaces.subscribe((event) => {
          if (!event) return;
          const id = event.kind === 'upsert' ? event.workspace.id : event.id;
          if (workspaceApplies(id))
            observe(
              `workspace:${id}`,
              event.kind === 'upsert' ? workspaceSignature(event.workspace) : undefined,
            );
        }),
      );
      void paseo.workspaces.list({ subscribe: {}, filter: { includeBackground: true } }).then(
        ({ entries, subscription }) => {
          if (!active) {
            void subscription.release().catch(() => undefined);
            return;
          }
          releases.push(() => void subscription.release().catch(() => undefined));
          for (const workspace of entries)
            if (workspaceApplies(workspace.id))
              signatures.set(`workspace:${workspace.id}`, workspaceSignature(workspace));
        },
        () => undefined,
      );
    }
    return () => {
      active = false;
      clearTimeout(pending);
      releases.forEach((release) => release());
    };
  }, [historicalSnapshotId, loadSnapshot, paseo, scope]);

  useEffect(() => {
    rememberView(props.host.id, {
      scope,
      category,
      search,
      sourceFilter,
      scopeFilter,
      claimFilter,
      availabilityFilter,
      expandedCoverage,
      collapsedSources,
      selectedEntryId,
      supportingFile,
    });
  }, [
    availabilityFilter,
    category,
    claimFilter,
    collapsedSources,
    expandedCoverage,
    props.host.id,
    scope,
    scopeFilter,
    search,
    selectedEntryId,
    sourceFilter,
    supportingFile,
  ]);

  useEffect(() => {
    if (!currentSnapshot || !selectedEntryId) {
      setDetailState(undefined);
      setLoadingDetail(false);
      setDetailError(undefined);
      return;
    }
    const selected = currentSnapshot.entries.find((entry) => entry.id === selectedEntryId);
    if (!selected) {
      setDetailState(undefined);
      setLoadingDetail(false);
      setDetailError(
        'This entry is not present in the selected snapshot. Refresh Catalog to inspect current results.',
      );
      return;
    }
    const sequence = ++detailSequence.current;
    const key = `${currentSnapshot.id}:${selectedEntryId}:${supportingFile ?? ''}`;
    setDetailState(undefined);
    setLoadingDetail(true);
    setDetailError(undefined);
    void detailRequest({
      snapshotId: currentSnapshot.id,
      entryId: selectedEntryId,
      ...(supportingFile ? { supportingFile } : {}),
    })
      .then(
        (next) => {
          if (sequence !== detailSequence.current) return;
          if (next) setDetailState({ key, detail: next });
          else
            setDetailError(
              'This captured entry is no longer available. Refresh Catalog and select it again.',
            );
        },
        (value) => {
          if (sequence === detailSequence.current) {
            setDetailError(value instanceof Error ? value.message : String(value));
          }
        },
      )
      .finally(() => {
        if (sequence === detailSequence.current) setLoadingDetail(false);
      });
    return () => {
      detailSequence.current++;
    };
  }, [currentSnapshot, detailRequest, selectedEntryId, supportingFile]);

  const scopeOptions = useMemo(
    () =>
      selectedScopeOptions(
        [
          ...(scopeOptionsByHost.get(props.host.id) ?? []),
          ...(currentSnapshot?.scopeOptions ?? []),
        ],
        scope,
      ),
    [currentSnapshot?.scopeOptions, props.host.id, scope, scopeOptionsRevision],
  );

  const visibleEntries = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return (currentSnapshot?.entries ?? [])
      .filter((entry) => entry.category === category)
      .filter((entry) => sourceFilter === 'all' || entry.source === sourceFilter)
      .filter(
        (entry) =>
          scopeFilter === 'all' || matchesScope(entry, JSON.parse(scopeFilter) as CatalogScope),
      )
      .filter((entry) => statusMatches(entry, claimFilter, availabilityFilter))
      .filter((entry) => !query || entrySearchText(entry).includes(query))
      .sort(
        (left, right) =>
          left.source.localeCompare(right.source) || left.name.localeCompare(right.name),
      );
  }, [
    availabilityFilter,
    category,
    claimFilter,
    currentSnapshot,
    scopeFilter,
    search,
    sourceFilter,
  ]);

  const groupedEntries = useMemo(() => {
    const groups = new Map<CatalogSource, CatalogEntry[]>();
    for (const entry of visibleEntries) {
      const group = groups.get(entry.source) ?? [];
      group.push(entry);
      groups.set(entry.source, group);
    }
    return [...groups.entries()].sort(([left], [right]) =>
      sourceLabel(left).localeCompare(sourceLabel(right)),
    );
  }, [visibleEntries]);

  const optionScope = (value: string): CatalogScope | undefined => {
    try {
      const result = catalogScopeSchema.safeParse(JSON.parse(value));
      return result.success ? result.data : undefined;
    } catch {
      return undefined;
    }
  };

  function navigateToCatalog(
    nextScope: CatalogScope,
    nextCategory = category,
    snapshotId?: string,
    entryId?: string,
  ) {
    props.openCatalogScreen?.({
      screenId: CATALOG_SCREEN,
      params: {
        scope: JSON.stringify(nextScope),
        category: nextCategory,
        ...(snapshotId ? { snapshotId } : {}),
        ...(entryId ? { entryId } : {}),
      },
    });
  }

  function chooseScope(value: string) {
    const next = optionScope(value);
    if (!next || JSON.stringify(next) === scopeKey) return;
    setScope(next);
    setSelectedEntryId(undefined);
    setSupportingFile(undefined);
    setScopeFilter('all');
    navigateToCatalog(next);
  }

  function chooseCategory(next: CatalogCategory) {
    if (next === category) return;
    setCategory(next);
    setSelectedEntryId(undefined);
    setSupportingFile(undefined);
    navigateToCatalog(scope, next, historicalSnapshotId);
  }

  function openSource() {
    if (!detail?.sourceTarget) return;
    auditSourceNavigation(props)?.(detail.sourceTarget);
  }

  function toggleSource(source: string) {
    setCollapsedSources((current) =>
      current.includes(source) ? current.filter((value) => value !== source) : [...current, source],
    );
  }

  const sourceNavigationAvailable = Boolean(auditSourceNavigation(props));
  const categorySummary = currentSnapshot
    ? catalogCategorySummary(currentSnapshot, category)
    : undefined;
  const coverage = currentSnapshot ? coverageFor(currentSnapshot, category) : undefined;

  const browser = (
    <ScrollView
      testID="ltcook-catalog-browser-sidebar"
      style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
      contentContainerStyle={{ padding: 14, gap: 8 }}
    >
      <Label theme={props.theme} heading>
        Catalog
      </Label>
      <SettingsSelect
        testID="ltcook-catalog-scope"
        label="Catalog scope"
        value={scopeKey}
        options={scopeOptions.map(({ scope: optionScopeValue, label }) => ({
          value: JSON.stringify(optionScopeValue),
          label,
        }))}
        onValueChange={chooseScope}
      />
      <Label theme={props.theme} muted>
        {scopeLabel(scope)}
        {currentSnapshot
          ? ` · Snapshot ${currentSnapshot.id} · ${new Date(currentSnapshot.capturedAt).toLocaleString()}`
          : ''}
        {currentSnapshot?.session?.agentId ? ` · Agent · ${currentSnapshot.session.agentId}` : ''}
      </Label>
      {historicalSnapshotId && (
        <View testID="ltcook-catalog-historical-snapshot">
          <Label theme={props.theme} muted>
            Historical Catalog snapshot · {historicalSnapshotId}. Its capture time and evidence are
            retained as recorded; current source content may have changed or become unavailable.
          </Label>
        </View>
      )}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
        {categories.map((candidate) => {
          const summary = currentSnapshot
            ? catalogCategorySummary(currentSnapshot, candidate)
            : { count: 0, status: 'Unknown' as const };
          return (
            <View key={candidate} testID={`ltcook-catalog-category-${candidate}`}>
              <Action
                theme={props.theme}
                title={`${categoryLabel(candidate)} · ${summary.count} · ${summary.status}`}
                selected={category === candidate}
                onPress={() => chooseCategory(candidate)}
              />
            </View>
          );
        })}
        <View testID="ltcook-catalog-refresh">
          <Action
            theme={props.theme}
            title={historicalSnapshotId ? 'Open current Catalog' : 'Refresh Catalog'}
            disabled={loadingSnapshot}
            onPress={() =>
              historicalSnapshotId ? navigateToCatalog(scope, category) : void loadSnapshot(true)
            }
          />
        </View>
        <View testID="ltcook-catalog-compare-toggle">
          <Action
            theme={props.theme}
            title={comparisonOpen ? 'Browse entries' : 'Compare agents'}
            selected={comparisonOpen}
            onPress={() => setComparisonOpen((value) => !value)}
          />
        </View>
      </View>
      <TextInput
        testID="ltcook-catalog-search"
        accessibilityLabel="Search Catalog"
        placeholder="Search names, descriptions, sources, and paths"
        placeholderTextColor={props.theme.colors.foregroundMuted}
        value={search}
        onChangeText={setSearch}
        autoCapitalize="none"
        style={{
          color: props.theme.colors.foreground,
          borderWidth: 1,
          borderColor: props.theme.colors.border,
          borderRadius: 6,
          padding: 10,
          backgroundColor: props.theme.colors.surface1,
        }}
      />
      <View style={{ gap: 6 }}>
        <SettingsSelect
          testID="ltcook-catalog-source-filter"
          label="Source"
          value={sourceFilter}
          options={[
            { value: 'all', label: 'All sources' },
            ...sources.map((source) => ({ value: source, label: sourceLabel(source) })),
          ]}
          onValueChange={(value) => {
            if (value === 'all' || sources.includes(value as CatalogSource)) {
              setSourceFilter(value as 'all' | CatalogSource);
            }
          }}
        />
        <SettingsSelect
          testID="ltcook-catalog-scope-filter"
          label="Entry scope"
          value={scopeFilter}
          options={[
            { value: 'all', label: 'All entry scopes' },
            ...scopeOptions.map(({ scope: option, label }) => ({
              value: JSON.stringify(option),
              label,
            })),
          ]}
          onValueChange={(value) => setScopeFilter(value)}
        />
        <SettingsSelect
          testID="ltcook-catalog-claim-filter"
          label="Evidence claim"
          value={claimFilter}
          options={[
            { value: 'all', label: 'All claims' },
            ...claims.map((claim) => ({ value: claim, label: claimLabel(claim) })),
          ]}
          onValueChange={(value) => {
            if (value === 'all' || claims.includes(value as CatalogClaim)) {
              setClaimFilter(value as 'all' | CatalogClaim);
            }
          }}
        />
        <SettingsSelect
          testID="ltcook-catalog-evidence-filter"
          label="Availability evidence"
          value={availabilityFilter}
          options={[
            { value: 'all', label: 'All evidence states' },
            { value: 'confirmed', label: 'Confirmed' },
            { value: 'excluded', label: 'Excluded' },
            { value: 'unknown', label: 'Unknown' },
          ]}
          onValueChange={(value) => {
            if (isAvailabilityFilter(value)) setAvailabilityFilter(value);
          }}
        />
      </View>
      {loadingSnapshot && (
        <Label theme={props.theme} muted>
          Loading Catalog…
        </Label>
      )}
      {snapshotError && (
        <Label theme={props.theme}>
          {historicalSnapshotId
            ? `Historical Catalog snapshot ${historicalSnapshotId} could not be opened; it may have expired or its source access may have changed. ${snapshotError}`
            : snapshotError}
        </Label>
      )}
      {currentSnapshot && (
        <>
          <Card theme={props.theme}>
            <View testID="ltcook-catalog-coverage-breakdown">
              <Action
                theme={props.theme}
                title={`${categorySummary?.count ?? 0} discovered · ${coverage?.status ?? 'Unknown'} coverage · ${expandedCoverage ? 'Hide' : 'Explain'}`}
                onPress={() => setExpandedCoverage((value) => !value)}
              />
            </View>
            {expandedCoverage && (
              <View style={{ gap: 4 }}>
                {coverage?.coverage.length ? (
                  coverage.coverage.map((item, index) => (
                    <CoverageLine
                      key={`${item.source}-${item.claim}-${item.domain}-${index}`}
                      item={item}
                      theme={props.theme}
                    />
                  ))
                ) : (
                  <Label theme={props.theme} muted>
                    {coverage?.detail}
                  </Label>
                )}
                <Label theme={props.theme} muted>
                  Complete applies only to each listed source, scope, category, claim, and discovery
                  domain. Missing coverage remains unknown.
                </Label>
              </View>
            )}
          </Card>
          <Card theme={props.theme}>
            <Label theme={props.theme} heading>
              {categoryLabel(category)} · {visibleEntries.length}
            </Label>
            {groupedEntries.map(([source, entries]) => {
              const collapsed = collapsedSources.includes(source);
              return (
                <View key={source} testID={`ltcook-catalog-source-${source}`} style={{ gap: 6 }}>
                  <Action
                    theme={props.theme}
                    title={`${collapsed ? 'Show' : 'Hide'} ${sourceLabel(source)} · ${entries.length}`}
                    selected={!collapsed}
                    onPress={() => toggleSource(source)}
                  />
                  {!collapsed &&
                    entries.map((entry) => (
                      <View key={entry.id} testID={`ltcook-catalog-entry-${entry.id}`}>
                        <Action
                          theme={props.theme}
                          title={`${entry.name} · ${entryEvidence(entry, Boolean(historicalSnapshotId))}`}
                          selected={selectedEntryId === entry.id}
                          onPress={() => {
                            setSelectedEntryId(entry.id);
                            setSupportingFile(undefined);
                          }}
                        />
                        {entry.description && (
                          <Label theme={props.theme} muted>
                            {entry.description}
                          </Label>
                        )}
                      </View>
                    ))}
                </View>
              );
            })}
            {!visibleEntries.length && (
              <Label theme={props.theme} muted>
                No entries match these filters. Discovered count: {categorySummary?.count ?? 0}.
              </Label>
            )}
          </Card>
        </>
      )}
    </ScrollView>
  );
  const inspection = (
    <ScrollView
      testID="ltcook-catalog-main-pane"
      style={{ flex: 1 }}
      contentContainerStyle={{ padding: 14 }}
    >
      {selectedEntryId ? (
        <CatalogEntryDetails
          theme={props.theme}
          detail={detail}
          loading={loadingDetail}
          historical={Boolean(historicalSnapshotId)}
          error={detailError}
          scopeOptions={scopeOptions}
          sourceNavigationAvailable={sourceNavigationAvailable}
          onBack={() => {
            setSelectedEntryId(undefined);
            setSupportingFile(undefined);
            navigateToCatalog(scope, category, historicalSnapshotId);
          }}
          onOpenSource={openSource}
          onSelectSupportingFile={setSupportingFile}
        />
      ) : (
        <Label theme={props.theme} muted>
          Select a Catalog entry to inspect its evidence.
        </Label>
      )}
    </ScrollView>
  );
  const comparison = (
    <View
      testID="ltcook-catalog-comparison-main-pane"
      style={{ flex: 1, minWidth: 0, minHeight: 0, padding: 14 }}
    >
      <CatalogComparison
        theme={props.theme}
        scopeOptions={scopeOptions}
        onOpenEntry={(entryScope, snapshotId, entry) => {
          setComparisonOpen(false);
          setScope(entryScope);
          setCategory(entry.category);
          setSelectedEntryId(entry.id);
          setSupportingFile(undefined);
          navigateToCatalog(entryScope, entry.category, snapshotId, entry.id);
        }}
      />
    </View>
  );
  return (
    <View
      testID="ltcook-catalog"
      style={{
        flex: 1,
        flexDirection: props.layout.compact ? 'column' : 'row',
        backgroundColor: props.theme.colors.surface0,
      }}
    >
      {props.layout.compact ? (
        comparisonOpen ? (
          comparison
        ) : selectedEntryId ? (
          inspection
        ) : (
          browser
        )
      ) : (
        <>
          <View
            style={{
              width: '42%',
              minWidth: 280,
              maxWidth: 440,
              borderRightWidth: 1,
              borderRightColor: props.theme.colors.border,
            }}
          >
            {browser}
          </View>
          {comparisonOpen ? comparison : inspection}
        </>
      )}
    </View>
  );
}

function CoverageLine({ item, theme }: { item: CatalogCoverage; theme: Theme }) {
  return (
    <Label theme={theme} muted>
      {sourceLabel(item.source)} · {claimLabel(item.claim)} · {item.domain} · {item.state}
      {item.reason ? ` · ${item.reason}` : ''}
    </Label>
  );
}
