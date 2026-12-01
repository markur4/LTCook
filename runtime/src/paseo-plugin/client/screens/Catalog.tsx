import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useRpc, type PluginScreenProps } from '@getpaseo/plugin/client';
import {
  catalogCategorySchema,
  catalogDetailRpc,
  catalogScopeSchema,
  catalogSnapshotRpc,
  type CatalogCategory,
  type CatalogDetail,
  type CatalogEntry,
  type CatalogScope,
  type CatalogSnapshot,
} from '../../shared/catalog';
import { Action, Card, Label } from '../components/PanelChrome';
import type { Theme } from '../components/PanelChrome';
import { auditSourceNavigation } from '../audit-source-navigation';

export const CATALOG_SCREEN = 'catalog';

const categories: CatalogCategory[] = ['tools', 'instructions', 'skills'];

function parseScope(value: string | undefined): CatalogScope | undefined {
  if (!value) return { kind: 'global' };
  try {
    const result = catalogScopeSchema.safeParse(JSON.parse(value));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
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

function coverageFor(snapshot: CatalogSnapshot, category: CatalogCategory) {
  const coverage = snapshot.coverage.filter((item) => item.category === category);
  if (!coverage.length) return { status: 'Unknown', detail: 'No adapter reported coverage.' };
  const state = coverage.some((item) => item.state === 'partial')
    ? 'Partial'
    : coverage.every((item) => item.state === 'complete')
      ? 'Complete'
      : 'Unknown';
  const detail = coverage
    .map((item) => `${item.source} · ${item.claim} · ${item.domain}: ${item.reason ?? item.state}`)
    .join('\n');
  return { status: state, detail };
}

function observationLabel(entry: CatalogEntry): string[] {
  return entry.observations.map(
    ({ claim, state, freshness, reason }) =>
      `${claim}: ${state} · ${freshness}${reason ? ` · ${reason}` : ''}`,
  );
}

function CatalogEntryDetails({
  theme,
  detail,
  loading,
  onOpenSource,
}: {
  theme: Theme;
  detail?: CatalogDetail;
  loading: boolean;
  onOpenSource: () => void;
}) {
  if (loading) {
    return (
      <Card theme={theme}>
        <Label theme={theme}>Loading entry details…</Label>
      </Card>
    );
  }
  if (!detail) return null;

  const { entry } = detail;
  const sourcePath =
    detail.sourceTarget &&
    (entry.provenance.find(({ path }) => path)?.path ??
      detail.sourceTarget.path.split(/[\\/]/).pop());
  return (
    <Card theme={theme}>
      <Label theme={theme} heading>
        {entry.name}
      </Label>
      <Label theme={theme} muted>
        ID · {entry.id}
      </Label>
      {entry.description && <Label theme={theme}>{entry.description}</Label>}
      <Label theme={theme} muted>
        {entry.source} · {entry.category}
      </Label>
      {entry.provenance.map((source, index) => (
        <Label key={`${source.origin}-${index}`} theme={theme} muted>
          {source.origin}
          {source.path ? ` · ${source.path}` : ''}
          {source.mechanism ? ` · ${source.mechanism}` : ''}
        </Label>
      ))}
      {observationLabel(entry).map((observation, index) => (
        <Label key={`${entry.id}-observation-${index}`} theme={theme} muted>
          {observation}
        </Label>
      ))}
      {entry.restrictions?.map((restriction, index) => (
        <Label key={`${entry.id}-restriction-${index}`} theme={theme} muted>
          Restriction · {restriction}
        </Label>
      ))}
      {detail.contentStatus && (
        <Label theme={theme} muted>
          Source content · {detail.contentStatus}
          {detail.reason ? ` · ${detail.reason}` : ''}
        </Label>
      )}
      {detail.content && <Label theme={theme}>{detail.content}</Label>}
      {detail.sourceTarget && (
        <Action
          theme={theme}
          title={`Open source · ${sourcePath ?? 'source'}:${detail.sourceTarget.lineStart}–${detail.sourceTarget.lineEnd ?? detail.sourceTarget.lineStart}`}
          onPress={onOpenSource}
        />
      )}
    </Card>
  );
}

export function Catalog(props: PluginScreenProps) {
  const snapshotRequest = useRpc(catalogSnapshotRpc);
  const detailRequest = useRpc(catalogDetailRpc);
  const scopeParam = props.params.scope;
  const scope = useMemo(() => parseScope(scopeParam), [scopeParam]);
  const [snapshot, setSnapshot] = useState<CatalogSnapshot>();
  const [category, setCategory] = useState<CatalogCategory>('tools');
  const [detail, setDetail] = useState<CatalogDetail>();
  const [loadingSnapshot, setLoadingSnapshot] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [expandedCoverage, setExpandedCoverage] = useState<CatalogCategory>();
  const [error, setError] = useState<string>();
  const snapshotSequence = useRef(0);
  const detailSequence = useRef(0);

  const loadSnapshot = useCallback(
    async (refresh = false) => {
      if (!scope) {
        setSnapshot(undefined);
        setError('The selected Catalog scope is invalid.');
        setLoadingSnapshot(false);
        return;
      }
      const sequence = ++snapshotSequence.current;
      setLoadingSnapshot(true);
      setError(undefined);
      try {
        const next = await snapshotRequest({ scope, refresh });
        if (sequence !== snapshotSequence.current) return;
        setSnapshot(next);
        setDetail(undefined);
        setLoadingDetail(false);
        detailSequence.current++;
      } catch (value) {
        if (sequence !== snapshotSequence.current) return;
        setError(value instanceof Error ? value.message : String(value));
      } finally {
        if (sequence === snapshotSequence.current) setLoadingSnapshot(false);
      }
    },
    [scope, snapshotRequest],
  );

  useEffect(() => {
    setSnapshot(undefined);
    setDetail(undefined);
    setLoadingDetail(false);
    setCategory('tools');
    setExpandedCoverage(undefined);
    detailSequence.current++;
    void loadSnapshot();
    return () => {
      snapshotSequence.current++;
      detailSequence.current++;
    };
  }, [scopeParam, loadSnapshot]);

  useEffect(() => {
    const requestedCategory = catalogCategorySchema.safeParse(props.params.category);
    if (requestedCategory.success) setCategory(requestedCategory.data);
  }, [props.params.category]);

  async function openEntry(entryId: string) {
    if (!snapshot) return;
    const sequence = ++detailSequence.current;
    setDetail(undefined);
    setLoadingDetail(true);
    setError(undefined);
    try {
      const next = await detailRequest({ snapshotId: snapshot.id, entryId });
      if (sequence !== detailSequence.current) return;
      if (next) setDetail(next);
      else
        setError(
          'This captured entry is no longer available. Refresh Catalog and select it again.',
        );
    } catch (value) {
      if (sequence === detailSequence.current)
        setError(value instanceof Error ? value.message : String(value));
    } finally {
      if (sequence === detailSequence.current) setLoadingDetail(false);
    }
  }

  function openSource() {
    if (!detail?.sourceTarget) return;
    const openFile = auditSourceNavigation(props);
    openFile?.(detail.sourceTarget);
  }

  const entryCount = snapshot?.entries.filter((entry) => entry.category === category).length ?? 0;
  const openFile = auditSourceNavigation(props);

  return (
    <ScrollView
      testID="ltcook-catalog"
      style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
      contentContainerStyle={{ padding: 14, gap: 8 }}
    >
      <Label theme={props.theme} heading>
        Catalog
      </Label>
      <Label theme={props.theme} muted>
        {scope ? scopeLabel(scope) : 'Invalid scope'}
        {snapshot
          ? ` · Snapshot ${snapshot.id} · ${new Date(snapshot.capturedAt).toLocaleString()}`
          : ''}
      </Label>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
        {categories.map((candidate) => {
          const count =
            snapshot?.entries.filter((entry) => entry.category === candidate).length ?? 0;
          return (
            <Action
              key={candidate}
              theme={props.theme}
              title={`${categoryLabel(candidate)} · ${count}`}
              selected={category === candidate}
              onPress={() => setCategory(candidate)}
            />
          );
        })}
        <Action
          theme={props.theme}
          title="Refresh Catalog"
          disabled={loadingSnapshot}
          onPress={() => void loadSnapshot(true)}
        />
      </View>
      {loadingSnapshot && (
        <Label theme={props.theme} muted>
          Loading Catalog…
        </Label>
      )}
      {error && <Label theme={props.theme}>{error}</Label>}
      {snapshot && (
        <>
          <Card theme={props.theme}>
            <Label theme={props.theme} heading>
              {categoryLabel(category)} · {entryCount}
            </Label>
            <Action
              theme={props.theme}
              title={`${coverageFor(snapshot, category).status} coverage · Explain`}
              onPress={() =>
                setExpandedCoverage((current) => (current === category ? undefined : category))
              }
            />
            {expandedCoverage === category && (
              <Label theme={props.theme} muted>
                {coverageFor(snapshot, category).detail}
              </Label>
            )}
            {snapshot.entries
              .filter((entry) => entry.category === category)
              .map((entry) => (
                <View key={entry.id} testID={`ltcook-catalog-entry-${entry.id}`}>
                  <Action
                    theme={props.theme}
                    title={`${entry.name} · ${entry.source}`}
                    selected={detail?.entry.id === entry.id}
                    onPress={() => void openEntry(entry.id)}
                  />
                </View>
              ))}
            {!entryCount && (
              <Label theme={props.theme} muted>
                No entries were discovered in this scope.
              </Label>
            )}
          </Card>
          <CatalogEntryDetails
            theme={props.theme}
            detail={detail}
            loading={loadingDetail}
            onOpenSource={openSource}
          />
          {detail?.sourceTarget && !openFile && (
            <Label theme={props.theme} muted>
              Source navigation is unavailable on this Paseo client.
            </Label>
          )}
        </>
      )}
    </ScrollView>
  );
}
