import {
  managedPiRegistryDomain,
  type CatalogCategory,
  type CatalogClaim,
  type CatalogEntry,
  type CatalogObservation,
  type CatalogSnapshot,
  type CatalogSource,
} from '@ltcook/inspection-contracts/catalog';

export interface CatalogEquivalenceMapping {
  readonly id: string;
  readonly category: CatalogCategory;
  readonly name: string;
  readonly registrations: readonly { source: CatalogSource; entryId: string }[];
}

export type CatalogComparisonClaim = 'confirmed' | 'excluded' | 'mixed' | 'unknown';

export interface CatalogComparisonCell {
  agentId: string;
  snapshotId: string;
  entries: CatalogEntry[];
  presence: 'present' | 'absent' | 'unknown';
  claims: { claim: CatalogClaim; state: CatalogComparisonClaim }[];
}

export interface CatalogComparisonRow {
  id: string;
  category: CatalogCategory;
  name: string;
  presenceClaim: 'discovered' | 'registered';
  cells: CatalogComparisonCell[];
  differs: boolean;
  shared: boolean;
  exclusiveAgentId?: string;
}

type AgentCapture = CatalogSnapshot & { scope: { kind: 'agent'; agentId: string } };

const claimsByCategory = {
  tools: ['configured', 'registered', 'applicable', 'active', 'exposed', 'executable'],
  instructions: ['applicable', 'selected', 'loaded'],
  skills: ['configured', 'applicable', 'active', 'selected', 'loaded', 'invoked'],
} satisfies Record<CatalogCategory, readonly CatalogClaim[]>;

function registrationKey(category: CatalogCategory, source: CatalogSource, entryId: string) {
  return JSON.stringify([category, source, entryId]);
}

function inManagedPiRegistry(entry: CatalogEntry): boolean {
  return (
    entry.category === 'tools' &&
    entry.provenance.some(
      ({ origin }) =>
        origin === 'Pi native tool registry' ||
        (entry.source === 'harness-pi' && origin === 'Pi SDK built-in definition'),
    )
  );
}

function matchingObservation(observation: CatalogObservation, capture: AgentCapture): boolean {
  return (
    observation.freshness === 'current' &&
    (!observation.agentId || observation.agentId === capture.scope.agentId) &&
    (!observation.nativeSessionId ||
      observation.nativeSessionId === capture.session?.nativeSessionId) &&
    (!observation.checkoutId || observation.checkoutId === capture.session?.checkoutId)
  );
}

function boundObservation(observation: CatalogObservation, capture: AgentCapture): boolean {
  const session = capture.session;
  return Boolean(
    session?.live &&
    session.nativeSessionId &&
    session.checkoutId &&
    observation.agentId === capture.scope.agentId &&
    observation.nativeSessionId === session.nativeSessionId &&
    observation.checkoutId === session.checkoutId &&
    matchingObservation(observation, capture),
  );
}

function piRegistryCoverage(capture: AgentCapture, claim: 'registered' | 'active'): boolean {
  const session = capture.session;
  if (session?.harness !== 'pi' || !session.live || !session.nativeSessionId || !session.checkoutId)
    return false;
  const domain = capture.coverage.filter(
    (item) =>
      item.source === 'harness-pi' &&
      item.category === 'tools' &&
      item.claim === claim &&
      item.domain === managedPiRegistryDomain,
  );
  return domain.length > 0 && domain.every((item) => item.state === 'complete');
}

function cellFor(
  capture: AgentCapture,
  entries: CatalogEntry[],
  category: CatalogCategory,
  presenceClaim: CatalogComparisonRow['presenceClaim'],
): CatalogComparisonCell {
  const piRegistry = presenceClaim === 'registered';
  const observations = entries.flatMap((entry) => entry.observations);
  let presence: CatalogComparisonCell['presence'] = entries.length ? 'present' : 'unknown';
  if (piRegistry) {
    const registrations = observations.filter(
      (observation) =>
        observation.claim === 'registered' && observation.provenance === 'Pi native tool registry',
    );
    const confirmed = registrations.some(
      (observation) => observation.state === 'confirmed' && boundObservation(observation, capture),
    );
    const uncertain = registrations.some((observation) => !boundObservation(observation, capture));
    presence = 'unknown';
    if (confirmed) presence = 'present';
    else if (!uncertain && piRegistryCoverage(capture, 'registered')) presence = 'absent';
  }
  const claims = (claimsByCategory[category] as readonly CatalogClaim[]).map((claim) => {
    const requiresBinding =
      (category === 'tools' && claim === 'applicable') ||
      claim === 'active' ||
      claim === 'exposed' ||
      claim === 'executable' ||
      claim === 'selected' ||
      claim === 'loaded' ||
      claim === 'invoked' ||
      (piRegistry && claim === 'registered');
    const states = new Set(
      observations
        .filter(
          (observation) =>
            observation.claim === claim &&
            observation.state !== 'unknown' &&
            (requiresBinding
              ? boundObservation(observation, capture)
              : matchingObservation(observation, capture)),
        )
        .map(({ state }) => state),
    );
    const directlyExcluded =
      presence === 'absent' &&
      (claim === 'registered' || (claim === 'active' && piRegistryCoverage(capture, 'active')));
    const state: CatalogComparisonClaim =
      states.size > 1
        ? 'mixed'
        : states.has('confirmed')
          ? 'confirmed'
          : states.has('excluded') || directlyExcluded
            ? 'excluded'
            : 'unknown';
    return { claim, state };
  });
  return { agentId: capture.scope.agentId, snapshotId: capture.id, entries, presence, claims };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([first], [second]) => first.localeCompare(second))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}

function fingerprint(cell: CatalogComparisonCell): string {
  const definitions = cell.entries
    .map((entry) =>
      JSON.stringify(
        canonical({
          id: entry.id,
          source: entry.source,
          description: entry.description,
          namespace: entry.namespace,
          transport: entry.transport,
          parameters: entry.parameters,
          provenance: entry.provenance.map((item) => JSON.stringify(canonical(item))).sort(),
          restrictions: entry.restrictions?.slice().sort(),
          dependencies: entry.dependencies?.slice().sort(),
          precedence: entry.precedence,
          instructionOrder: entry.instructionOrder,
        }),
      ),
    )
    .sort();
  return JSON.stringify([cell.presence, cell.claims, definitions]);
}

/** Compare as-captured evidence. Equivalences require exact reviewed registrations, never names. */
export function compareCatalogSnapshots(
  snapshots: readonly CatalogSnapshot[],
  mappings: readonly CatalogEquivalenceMapping[] = [],
): CatalogComparisonRow[] {
  const unique = new Map<string, AgentCapture>();
  for (const snapshot of snapshots) {
    const { scope } = snapshot;
    if (scope.kind === 'agent' && (!snapshot.session || snapshot.session.agentId === scope.agentId))
      unique.set(scope.agentId, { ...snapshot, scope });
  }
  const captures = [...unique.values()];
  if (captures.length === 0) return [];
  const keys = new Map<string, CatalogEquivalenceMapping | null>();
  for (const mapping of mappings) {
    for (const { source, entryId } of mapping.registrations) {
      const key = registrationKey(mapping.category, source, entryId);
      keys.set(key, keys.has(key) ? null : mapping);
    }
  }
  const groups = new Map<
    string,
    {
      category: CatalogCategory;
      name: string;
      byAgent: Map<string, CatalogEntry[]>;
    }
  >();
  for (const capture of captures) {
    for (const entry of capture.entries) {
      const exact = registrationKey(entry.category, entry.source, entry.id);
      const mapping = keys.get(exact);
      const id = mapping ? JSON.stringify(['equivalence', mapping.category, mapping.id]) : exact;
      let group = groups.get(id);
      if (!group) {
        group = { category: entry.category, name: mapping?.name ?? entry.name, byAgent: new Map() };
        groups.set(id, group);
      }
      const entries = group.byAgent.get(capture.scope.agentId);
      if (entries) entries.push(entry);
      else group.byAgent.set(capture.scope.agentId, [entry]);
    }
  }
  return [...groups]
    .map(([id, { category, name, byAgent }]): CatalogComparisonRow => {
      const presenceClaim = [...byAgent.values()].flat().every(inManagedPiRegistry)
        ? 'registered'
        : 'discovered';
      const cells = captures.map((capture) =>
        cellFor(capture, byAgent.get(capture.scope.agentId) ?? [], category, presenceClaim),
      );
      const present = cells.filter((cell) => cell.presence === 'present');
      return {
        id,
        category,
        name,
        presenceClaim,
        cells,
        differs: new Set(cells.map(fingerprint)).size > 1,
        shared: cells.length >= 2 && present.length === cells.length,
        exclusiveAgentId:
          cells.length >= 2 &&
          present.length === 1 &&
          cells.every((cell) => cell === present[0] || cell.presence === 'absent')
            ? present[0]!.agentId
            : undefined,
      };
    })
    .sort(
      (first, second) =>
        first.category.localeCompare(second.category) ||
        first.name.localeCompare(second.name) ||
        first.id.localeCompare(second.id),
    );
}
