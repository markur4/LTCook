import { useMemo, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useRpc } from '@getpaseo/plugin/client';
import { SettingsSelect } from '@getpaseo/plugin/client/ui';
import { catalogSnapshotRpc } from '../../shared/catalog';
import {
  type CatalogCategory,
  type CatalogEntry,
  type CatalogScope,
  type CatalogScopeOption,
  type CatalogSnapshot,
} from '@ltcook/inspection-contracts/catalog';
import {
  compareCatalogSnapshots,
  type CatalogComparisonRow,
} from '../../shared/catalog-comparison';
import {
  catalogCategorySummary,
  catalogCoverageFor,
  claimLabel,
  sourceLabel,
} from '../catalog-coverage';
import { Action, Card, Label } from './PanelChrome';
import type { Theme } from './PanelChrome';

type ComparisonFilter = 'all' | 'differences' | 'shared' | 'exclusive';
const categories: CatalogCategory[] = ['tools', 'instructions', 'skills'];

function displayClaim(claim: string): string {
  return claim[0]!.toLocaleUpperCase() + claim.slice(1);
}

function coverageExplanation(snapshot: CatalogSnapshot, row: CatalogComparisonRow): string {
  const relevant = snapshot.coverage.filter(
    (coverage) => coverage.category === row.category && coverage.claim === row.presenceClaim,
  );
  if (!relevant.length) return 'Coverage for this presence claim was not reported.';
  return relevant
    .map(
      ({ source, domain, state, reason }) =>
        `${source} · ${domain} · ${state}${reason ? ` · ${reason}` : ''}`,
    )
    .join('  |  ');
}

function entryVariant(entry: CatalogEntry): string[] {
  return [
    `${entry.source} · ${entry.id}`,
    ...(entry.namespace ? [`Namespace · ${entry.namespace}`] : []),
    ...(entry.transport ? [`Transport · ${entry.transport}`] : []),
    ...entry.provenance.map(
      ({ origin, path, mechanism }) =>
        `Provenance · ${origin}${path ? ` · ${path}` : ''}${mechanism ? ` · ${mechanism}` : ''}`,
    ),
    ...(entry.restrictions ?? []).map((restriction) => `Restriction · ${restriction}`),
    ...(entry.dependencies ?? []).map((dependency) => `Dependency · ${dependency}`),
  ];
}

function CaptureHeader({ snapshot, theme }: { snapshot: CatalogSnapshot; theme: Theme }) {
  return (
    <View style={{ gap: 3 }}>
      <Label theme={theme} heading>
        Agent ·{' '}
        {snapshot.session?.agentId ??
          (snapshot.scope.kind === 'agent' ? snapshot.scope.agentId : 'Unknown')}
      </Label>
      <Label theme={theme} muted>
        Snapshot · {snapshot.id} · Captured {new Date(snapshot.capturedAt).toLocaleString()}
      </Label>
      <Label theme={theme} muted>
        {snapshot.session
          ? [
              snapshot.session.harness ? `Harness · ${snapshot.session.harness}` : undefined,
              snapshot.session.model ? `Model · ${snapshot.session.model}` : undefined,
              snapshot.session.nativeSessionId
                ? `Native session · ${snapshot.session.nativeSessionId}`
                : 'Native session identity unavailable',
              snapshot.session.checkoutId
                ? `Checkout · ${snapshot.session.checkoutId}`
                : 'Checkout identity unavailable',
            ]
              .filter(Boolean)
              .join(' · ')
          : 'Native session and checkout metadata unavailable'}
      </Label>
    </View>
  );
}

function SnapshotCategoryCoverage({
  snapshot,
  category,
  theme,
}: {
  snapshot: CatalogSnapshot;
  category: CatalogCategory;
  theme: Theme;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = catalogCategorySummary(snapshot, category);
  const coverage = catalogCoverageFor(snapshot, category);
  const agentId = snapshot.scope.kind === 'agent' ? snapshot.scope.agentId : 'unknown';

  return (
    <View testID={`ltcook-catalog-comparison-coverage-${agentId}-${category}`} style={{ gap: 5 }}>
      <View>
        <Action
          theme={theme}
          title={`${category[0]!.toLocaleUpperCase()}${category.slice(1)} · ${summary.count} discovered · ${summary.status} coverage · ${expanded ? 'Hide' : 'Explain'}`}
          selected={expanded}
          onPress={() => setExpanded((value) => !value)}
        />
      </View>
      {expanded && (
        <View style={{ gap: 4, paddingLeft: 8 }}>
          {coverage.coverage.length ? (
            coverage.coverage.map((item, index) => (
              <Label
                key={`${item.source}-${item.claim}-${item.domain}-${index}`}
                theme={theme}
                muted
              >
                {sourceLabel(item.source)} · {claimLabel(item.claim)} · {item.domain} · {item.state}
                {item.reason ? ` · ${item.reason}` : ''}
              </Label>
            ))
          ) : (
            <Label theme={theme} muted>
              {coverage.detail}
            </Label>
          )}
          <Label theme={theme} muted>
            Complete applies only to the listed source, scope, category, claim, and domain.
            Unreported claims remain unknown.
          </Label>
        </View>
      )}
    </View>
  );
}

function ComparisonCell({
  row,
  snapshot,
  onOpenEntry,
  theme,
}: {
  row: CatalogComparisonRow;
  snapshot: CatalogSnapshot;
  onOpenEntry: (scope: CatalogScope, snapshotId: string, entry: CatalogEntry) => void;
  theme: Theme;
}) {
  const cell = row.cells.find(({ snapshotId }) => snapshotId === snapshot.id);
  if (!cell) {
    return (
      <Card theme={theme}>
        <Label theme={theme} muted>
          Snapshot cell is unavailable.
        </Label>
      </Card>
    );
  }
  const presence =
    cell.presence === 'present'
      ? `Present · ${displayClaim(row.presenceClaim)} · as captured`
      : cell.presence === 'absent'
        ? `Absent · ${displayClaim(row.presenceClaim)} · as captured`
        : `Unknown · ${displayClaim(row.presenceClaim)} · as captured`;

  return (
    <Card theme={theme}>
      <Label theme={theme} heading>
        {presence}
      </Label>
      {cell.presence === 'unknown' && (
        <Label theme={theme} muted>
          {coverageExplanation(snapshot, row)}
        </Label>
      )}
      {cell.claims.map(({ claim, state }) => (
        <Label key={claim} theme={theme} muted>
          {displayClaim(claim)} · {state}
        </Label>
      ))}
      {cell.entries.map((entry) => (
        <View key={entry.id} style={{ gap: 4 }}>
          {entryVariant(entry).map((line, index) => (
            <Label key={`${entry.id}-${index}`} theme={theme} muted>
              {line}
            </Label>
          ))}
          <View testID={`ltcook-catalog-comparison-entry-${cell.agentId}-${entry.id}`}>
            <Action
              theme={theme}
              title={`Inspect ${entry.name} · ${entry.source}`}
              onPress={() =>
                onOpenEntry({ kind: 'agent', agentId: cell.agentId }, cell.snapshotId, entry)
              }
            />
          </View>
        </View>
      ))}
      {!cell.entries.length && cell.presence === 'absent' && (
        <Label theme={theme} muted>
          No matching registration was discovered in the covered domain.
        </Label>
      )}
    </Card>
  );
}

function MissingComparisonCell({
  agentId,
  row,
  reason,
  theme,
}: {
  agentId: string;
  row: CatalogComparisonRow;
  reason?: string;
  theme: Theme;
}) {
  return (
    <Card theme={theme}>
      <Label theme={theme} heading>
        Capture unavailable · Agent {agentId}
      </Label>
      <Label theme={theme} muted>
        Unknown · {displayClaim(row.presenceClaim)} as captured. Missing capture cannot confirm
        absence or exclusivity.
        {reason ? ` ${reason}` : ''}
      </Label>
    </Card>
  );
}

export function CatalogComparison({
  theme,
  scopeOptions,
  onOpenEntry,
  onBackToBrowse,
}: {
  theme: Theme;
  scopeOptions: readonly CatalogScopeOption[];
  onOpenEntry: (scope: CatalogScope, snapshotId: string, entry: CatalogEntry) => void;
  onBackToBrowse: () => void;
}) {
  const requestSnapshot = useRpc(catalogSnapshotRpc);
  const agents = useMemo(
    () => scopeOptions.filter(({ scope }) => scope.kind === 'agent'),
    [scopeOptions],
  );
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [snapshots, setSnapshots] = useState<CatalogSnapshot[]>([]);
  const [captureFailures, setCaptureFailures] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState<ComparisonFilter>('all');
  const [exclusiveAgentId, setExclusiveAgentId] = useState('all');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const captureSequence = useRef(0);
  const rows = useMemo(() => compareCatalogSnapshots(snapshots), [snapshots]);
  const fullyCaptured =
    selectedAgentIds.length >= 2 &&
    selectedAgentIds.every((agentId) =>
      snapshots.some(
        (snapshot) => snapshot.scope.kind === 'agent' && snapshot.scope.agentId === agentId,
      ),
    );

  function toggleAgent(agentId: string) {
    captureSequence.current++;
    setLoading(false);
    setSelectedAgentIds((current) =>
      current.includes(agentId)
        ? current.filter((value) => value !== agentId)
        : [...current, agentId],
    );
    setSnapshots([]);
    setCaptureFailures({});
    setError(undefined);
  }

  async function capture() {
    if (selectedAgentIds.length < 2 || loading) return;
    const sequence = ++captureSequence.current;
    setLoading(true);
    setSnapshots([]);
    setCaptureFailures({});
    setError(undefined);
    try {
      const outcomes = await Promise.all(
        selectedAgentIds.map(async (agentId) => {
          const scope: CatalogScope = { kind: 'agent', agentId };
          try {
            const snapshot = await requestSnapshot({ scope, refresh: true });
            if (snapshot.scope.kind !== 'agent' || snapshot.scope.agentId !== agentId) {
              throw new Error(
                `Catalog returned a different session than the selected agent ${agentId}.`,
              );
            }
            if (snapshot.session && snapshot.session.agentId !== agentId) {
              throw new Error(`Catalog session identity did not match selected agent ${agentId}.`);
            }
            return { agentId, status: 'captured', snapshot } as const;
          } catch (failure) {
            return { agentId, status: 'failed', failure } as const;
          }
        }),
      );
      if (sequence !== captureSequence.current) return;
      const captures = outcomes.flatMap((outcome) =>
        outcome.status === 'captured' ? [outcome.snapshot] : [],
      );
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === 'failed'
          ? [
              `Agent ${outcome.agentId}: ${outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure)}`,
            ]
          : [],
      );
      const failuresByAgent: Array<[string, string]> = [];
      for (const outcome of outcomes) {
        if (outcome.status === 'failed') {
          failuresByAgent.push([
            outcome.agentId,
            outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure),
          ]);
        }
      }
      setCaptureFailures(Object.fromEntries(failuresByAgent));
      setSnapshots(captures);
      if (failures.length) {
        setError(
          `${failures.join(' · ')}. Successful snapshots remain available below. A missing capture remains unknown and cannot support an absence or exclusivity claim.`,
        );
      }
    } catch (failure) {
      if (sequence === captureSequence.current) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (sequence === captureSequence.current) setLoading(false);
    }
  }

  const visibleRows = rows.filter((row) => {
    if (filter === 'differences') return row.differs;
    if (filter === 'shared') return fullyCaptured && row.shared;
    if (filter === 'exclusive') {
      return (
        fullyCaptured &&
        row.exclusiveAgentId !== undefined &&
        (exclusiveAgentId === 'all' || row.exclusiveAgentId === exclusiveAgentId)
      );
    }
    return true;
  });

  const filterOptions = [
    { value: 'all', label: 'All entries' },
    { value: 'differences', label: 'Differences only' },
    { value: 'shared', label: 'Shared entries' },
    { value: 'exclusive', label: 'Exclusive entries' },
  ] as const;
  return (
    <ScrollView
      testID="ltcook-catalog-comparison"
      style={{ flex: 1, minHeight: 0 }}
      contentContainerStyle={{ gap: 8 }}
    >
      <Card theme={theme}>
        <View testID="ltcook-catalog-comparison-back">
          <Action theme={theme} title="Back to Catalog entries" onPress={onBackToBrowse} />
        </View>
        <Label theme={theme} heading>
          Compare agent snapshots
        </Label>
        <Label theme={theme} muted>
          Select two or more exact agent sessions. Capture times and evidence coverage stay attached
          to each comparison.
        </Label>
        {agents.length ? (
          agents.map(({ scope, label }) => {
            if (scope.kind !== 'agent') return null;
            const selected = selectedAgentIds.includes(scope.agentId);
            return (
              <View key={scope.agentId} testID={`ltcook-catalog-compare-agent-${scope.agentId}`}>
                <Action
                  theme={theme}
                  title={`${selected ? 'Selected' : 'Select'} agent session · ${label}`}
                  selected={selected}
                  disabled={loading}
                  onPress={() => toggleAgent(scope.agentId)}
                />
              </View>
            );
          })
        ) : (
          <Label theme={theme} muted>
            No discoverable agent sessions are available to compare.
          </Label>
        )}
        <View testID="ltcook-catalog-compare-capture">
          <Action
            theme={theme}
            title={
              loading ? 'Capturing snapshots…' : `Capture ${selectedAgentIds.length} snapshots`
            }
            disabled={loading || selectedAgentIds.length < 2}
            onPress={() => void capture()}
          />
        </View>
      </Card>
      {error && (
        <Card theme={theme}>
          <Label theme={theme}>{error}</Label>
        </Card>
      )}
      {snapshots.length > 0 && (
        <>
          {!fullyCaptured && (
            <Card theme={theme}>
              <Label theme={theme} heading>
                Partial comparison · {snapshots.length} of {selectedAgentIds.length} selected
                sessions captured
              </Label>
              <Label theme={theme} muted>
                Rows and variants below reflect successful captures only. Shared and exclusive
                filters are unavailable until every selected session has a snapshot.
              </Label>
            </Card>
          )}
          <View style={{ gap: 6 }}>
            <SettingsSelect
              testID="ltcook-catalog-comparison-filter"
              label="Comparison entries"
              options={filterOptions}
              value={filter}
              onValueChange={(value) => setFilter(value as ComparisonFilter)}
            />
            {filter === 'exclusive' && (
              <SettingsSelect
                label="Exclusive to agent"
                value={exclusiveAgentId}
                options={[
                  { value: 'all', label: 'Any agent' },
                  ...agents.flatMap(({ scope, label }) =>
                    scope.kind === 'agent' ? [{ value: scope.agentId, label }] : [],
                  ),
                ]}
                onValueChange={setExclusiveAgentId}
              />
            )}
          </View>
          {snapshots.map((snapshot) => (
            <Card key={snapshot.id} theme={theme}>
              <CaptureHeader snapshot={snapshot} theme={theme} />
              {categories.map((category) => (
                <SnapshotCategoryCoverage
                  key={`${snapshot.id}:${category}`}
                  snapshot={snapshot}
                  category={category}
                  theme={theme}
                />
              ))}
            </Card>
          ))}
          {Object.entries(captureFailures).map(([agentId, reason]) => (
            <Card key={`capture-failed:${agentId}`} theme={theme}>
              <Label theme={theme} heading>
                Agent · {agentId} · Capture unavailable
              </Label>
              <Label theme={theme} muted>
                {reason}. Presence and availability remain unknown for this selected session.
              </Label>
            </Card>
          ))}
          {visibleRows.map((row) => (
            <Card key={row.id} theme={theme}>
              <View testID={`ltcook-catalog-comparison-row-${row.id}`} style={{ gap: 8 }}>
                <Label theme={theme} heading>
                  {row.name} · {row.category}
                </Label>
                <Label theme={theme} muted>
                  Presence means {displayClaim(row.presenceClaim)} as captured.{' '}
                  {fullyCaptured && row.shared
                    ? 'Shared'
                    : fullyCaptured && row.exclusiveAgentId
                      ? `Exclusive to agent ${row.exclusiveAgentId}`
                      : !fullyCaptured
                        ? row.differs
                          ? 'Different evidence among captured snapshots; missing agents remain unknown'
                          : 'Shared or exclusive status remains unknown until every selected agent is captured'
                        : row.differs
                          ? 'Different evidence or variants'
                          : 'No confirmed difference'}
                </Label>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {selectedAgentIds.map((agentId) => {
                    const snapshot = snapshots.find(
                      (candidate) =>
                        candidate.scope.kind === 'agent' && candidate.scope.agentId === agentId,
                    );
                    return (
                      <View
                        key={`${row.id}:${agentId}`}
                        style={{ flexGrow: 1, flexBasis: 240, gap: 5 }}
                      >
                        {snapshot ? (
                          <>
                            <CaptureHeader snapshot={snapshot} theme={theme} />
                            <ComparisonCell
                              row={row}
                              snapshot={snapshot}
                              onOpenEntry={onOpenEntry}
                              theme={theme}
                            />
                          </>
                        ) : (
                          <MissingComparisonCell
                            agentId={agentId}
                            row={row}
                            reason={captureFailures[agentId]}
                            theme={theme}
                          />
                        )}
                      </View>
                    );
                  })}
                </View>
              </View>
            </Card>
          ))}
          {!visibleRows.length && (
            <Label theme={theme} muted>
              {filter === 'shared' && !fullyCaptured
                ? 'Shared status cannot be confirmed until every selected agent has a captured snapshot.'
                : filter === 'exclusive' && !fullyCaptured
                  ? 'Exclusive status cannot be confirmed until every selected agent has a captured snapshot.'
                  : 'No rows match this comparison filter. Unknown availability is not counted as shared or exclusive.'}
            </Label>
          )}
        </>
      )}
    </ScrollView>
  );
}
