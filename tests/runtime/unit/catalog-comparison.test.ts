import { expect, test } from 'bun:test';
import {
  compareCatalogSnapshots,
  type CatalogEquivalenceMapping,
} from '../../../runtime/src/paseo-plugin/shared/catalog-comparison.js';
import {
  managedPiRegistryDomain,
  type CatalogEntry,
  type CatalogObservation,
  type CatalogSnapshot,
} from '@ltcook/inspection-contracts/catalog';

const discoveredRead: CatalogEntry = {
  id: 'pi-read',
  category: 'tools',
  source: 'harness-pi',
  name: 'read',
  scopes: [{ kind: 'harness', harness: 'pi' }],
  provenance: [{ origin: 'Pi SDK built-in definition' }],
  observations: [],
};

function observation(
  agentId: string,
  claim: CatalogObservation['claim'],
  state: CatalogObservation['state'],
  freshness: CatalogObservation['freshness'] = 'current',
): CatalogObservation {
  return {
    claim,
    state,
    freshness,
    observedAt: 12,
    agentId,
    nativeSessionId: `${agentId}-native`,
    checkoutId: `${agentId}-checkout`,
    provenance: 'Pi native tool registry',
  };
}

function capture(
  agentId: string,
  entries: CatalogEntry[],
  harness: 'pi' | 'codex' = 'pi',
  coverage: CatalogSnapshot['coverage'] = [],
): CatalogSnapshot {
  return {
    id: `${agentId}-capture`,
    scope: { kind: 'agent', agentId },
    capturedAt: 15,
    session: {
      agentId,
      harness,
      live: true,
      nativeSessionId: `${agentId}-native`,
      checkoutId: `${agentId}-checkout`,
    },
    entries,
    coverage,
  };
}

const knownPiRegistration = {
  source: 'harness-pi',
  category: 'tools',
  claim: 'registered',
  domain: managedPiRegistryDomain,
  state: 'complete',
} satisfies CatalogSnapshot['coverage'][number];

const knownRead = {
  ...discoveredRead,
  observations: [
    observation('pi-a', 'registered', 'confirmed'),
    observation('pi-a', 'active', 'excluded'),
  ],
};

test('marks exclusivity only with confirmed coverage for the same claim in each other capture', () => {
  const available = capture('pi-a', [knownRead]);
  const excluded = capture('pi-b', [discoveredRead], 'pi', [knownPiRegistration]);
  const [piOnly] = compareCatalogSnapshots([available, excluded]);
  expect(piOnly).toMatchObject({
    presenceClaim: 'registered',
    shared: false,
    exclusiveAgentId: 'pi-a',
    differs: true,
    cells: [
      {
        agentId: 'pi-a',
        snapshotId: 'pi-a-capture',
        presence: 'present',
        claims: expect.arrayContaining([
          { claim: 'active', state: 'excluded' },
          { claim: 'exposed', state: 'unknown' },
          { claim: 'executable', state: 'unknown' },
        ]),
      },
      {
        agentId: 'pi-b',
        presence: 'absent',
        claims: expect.arrayContaining([
          { claim: 'registered', state: 'excluded' },
          { claim: 'active', state: 'unknown' },
        ]),
      },
    ],
  });
  const opaque = capture('codex', [], 'codex', [knownPiRegistration]);
  const [mixed] = compareCatalogSnapshots([available, excluded, opaque]);
  expect(mixed?.cells.map(({ presence }) => presence)).toEqual(['present', 'absent', 'unknown']);
  expect(mixed?.exclusiveAgentId).toBeUndefined();
});

test('excludes stale or misbound native evidence and rejects incomplete or unmatched domains', () => {
  const unavailable = [
    {
      ...discoveredRead,
      observations: [observation('pi-b', 'registered', 'confirmed', 'historical')],
    },
    { ...discoveredRead, observations: [observation('other-agent', 'registered', 'confirmed')] },
  ];
  const prior = capture('pi-a', [knownRead]);
  for (const candidate of unavailable) {
    const raced = capture('pi-b', [candidate], 'pi', [
      { ...knownPiRegistration, domain: 'Unrelated declaration registry' },
      { ...knownPiRegistration, state: 'partial' },
    ]);
    const [row] = compareCatalogSnapshots([prior, raced]);
    expect(row?.cells[1]?.presence).toBe('unknown');
    expect(row?.cells[1]?.claims).toContainEqual({ claim: 'registered', state: 'unknown' });
    expect(row?.exclusiveAgentId).toBeUndefined();
  }
});

test('compares matching workspace adapter offers separately from native exposure', () => {
  const tool = {
    ...discoveredRead,
    id: 'ltcook:tool:ltcook_ried',
    name: 'ltcook_ried',
    source: 'ltcook' as const,
  };
  const offered = (agentId: string, state: 'confirmed' | 'excluded') => ({
    ...tool,
    observations: [
      {
        ...observation(agentId, 'applicable', state),
        provenance: 'Workspace MCP adapter offer',
      },
    ],
  });
  const [row] = compareCatalogSnapshots([
    capture('eligible', [offered('eligible', 'confirmed')], 'codex'),
    capture('restricted', [offered('restricted', 'excluded')], 'codex'),
    capture('unverified', [offered('other-agent', 'confirmed')], 'codex'),
  ]);
  expect(row?.differs).toBe(true);
  expect(
    row?.cells.map(({ claims }) => claims.find(({ claim }) => claim === 'applicable')?.state),
  ).toEqual(['confirmed', 'excluded', 'unknown']);
  expect(
    row?.cells.map(({ claims }) => claims.find(({ claim }) => claim === 'exposed')?.state),
  ).toEqual(['unknown', 'unknown', 'unknown']);
});

test('preserves same-name variants and requires exact registration mappings across harnesses', () => {
  const pi = capture('pi-a', [
    { ...knownRead, restrictions: ['read-only'], parameters: { type: 'string' } },
  ]);
  const codexEntry = {
    ...discoveredRead,
    id: 'codex-read',
    source: 'harness-codex' as const,
    provenance: [{ origin: 'Codex fixture' }],
    restrictions: ['workspace-only'],
  };
  const codex = capture('b', [codexEntry], 'codex');
  expect(compareCatalogSnapshots([pi, codex])).toHaveLength(2);
  const mapping = {
    id: 'explicit-fixture',
    name: 'Read equivalent',
    category: 'tools',
    registrations: [
      { source: 'harness-pi', entryId: 'pi-read' },
      { source: 'harness-codex', entryId: 'codex-read' },
    ],
  } satisfies CatalogEquivalenceMapping;
  const [row] = compareCatalogSnapshots([pi, codex], [mapping]);
  expect(row).toMatchObject({
    name: 'Read equivalent',
    shared: true,
    differs: true,
    cells: [
      { entries: [{ restrictions: ['read-only'], parameters: { type: 'string' } }] },
      { entries: [{ restrictions: ['workspace-only'] }] },
    ],
  });
});

test('keeps one successful capture inspectable without shared or exclusive claims', () => {
  const skill: CatalogEntry = {
    ...discoveredRead,
    id: 'configured-skill',
    category: 'skills',
    observations: [observation('pi-a', 'configured', 'excluded')],
  };
  const [row] = compareCatalogSnapshots([capture('pi-a', [skill])]);
  expect(row).toMatchObject({ name: skill.name, shared: false, exclusiveAgentId: undefined });
  expect(row?.cells[0]?.entries).toEqual([skill]);
  expect(row?.cells[0]?.claims).toContainEqual({ claim: 'configured', state: 'excluded' });
  expect(row?.cells[0]?.claims).toContainEqual({ claim: 'active', state: 'unknown' });
});

test('compares instruction applicability and skill selection independently of loading and invocation', () => {
  for (const category of ['instructions', 'skills'] as const) {
    const first = {
      ...discoveredRead,
      category,
      source: 'repository' as const,
      id: `${category}-entry`,
      observations: [
        observation('a', 'applicable', 'confirmed'),
        observation('a', 'selected', 'confirmed'),
        observation('a', 'loaded', 'unknown'),
        observation('a', 'invoked', 'confirmed', 'stale'),
      ],
    };
    const other = {
      ...first,
      observations: [observation('b', 'applicable', 'excluded')],
      provenance: [{ origin: 'Other checkout' }],
    };
    const [row] = compareCatalogSnapshots([capture('a', [first]), capture('b', [other])]);
    expect(row).toMatchObject({ shared: true, differs: true, presenceClaim: 'discovered' });
    expect(row?.cells[0]?.claims).toEqual(
      expect.arrayContaining([
        { claim: 'selected', state: 'confirmed' },
        { claim: 'loaded', state: 'unknown' },
      ]),
    );
    expect(row?.cells[1]?.claims).toContainEqual({ claim: 'applicable', state: 'excluded' });
    if (category === 'skills')
      expect(row?.cells[0]?.claims).toContainEqual({ claim: 'invoked', state: 'unknown' });
  }
});
