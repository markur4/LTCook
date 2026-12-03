import type {
  CatalogCategory,
  CatalogClaim,
  CatalogSnapshot,
  CatalogSource,
} from '@ltcook/inspection-contracts/catalog';

export type CatalogCoverageStatus = 'Complete' | 'Partial' | 'Unknown';

export function sourceLabel(source: CatalogSource): string {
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

export function claimLabel(claim: CatalogClaim): string {
  return claim[0]!.toLocaleUpperCase() + claim.slice(1);
}

export function catalogCoverageFor(snapshot: CatalogSnapshot, category: CatalogCategory) {
  const coverage = snapshot.coverage.filter((item) => item.category === category);
  const status: CatalogCoverageStatus = !coverage.length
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
): { count: number; status: CatalogCoverageStatus } {
  return {
    count: snapshot.entries.filter((entry) => entry.category === category).length,
    status: catalogCoverageFor(snapshot, category).status,
  };
}
