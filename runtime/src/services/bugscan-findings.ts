import { createHash } from 'node:crypto';

const maximumFindings = 128;
const maximumSamples = 32;
const windowMs = 5 * 60_000;

export interface DiagnosticFinding {
  id: string;
  code: string;
  component: string;
  source?: 'ltcook' | 'paseo';
  scope: 'installation' | 'workspace';
  ownerScope: string;
  firstAt: number;
  lastAt: number;
  count: number;
  status: 'open' | 'recovered';
  message: string;
  nextAction: string;
  recovery: string;
  huntId?: string;
  coverage?: 'complete' | 'incomplete';
  samples: string[];
  affectedWorkspaceIds?: string[];
  recoveredAt?: number;
}

export interface TimelineWindow {
  windowStartedAt: number;
  requestCount: number;
  slowCount: number;
  complete: boolean;
}

export function recordFinding(
  findings: Record<string, DiagnosticFinding>,
  key: string,
  at: number,
  operationId: string,
  details: Pick<
    DiagnosticFinding,
    | 'code'
    | 'component'
    | 'source'
    | 'scope'
    | 'ownerScope'
    | 'message'
    | 'nextAction'
    | 'recovery'
    | 'huntId'
    | 'coverage'
    | 'affectedWorkspaceIds'
  >,
): void {
  const prior = findings[key];
  if (
    prior?.samples.includes(operationId) ||
    at < (prior?.lastAt ?? 0) ||
    at <= (prior?.recoveredAt ?? -1)
  )
    return;
  if (!prior && Object.keys(findings).length >= maximumFindings) {
    const removable = Object.entries(findings)
      .filter(([, finding]) => finding.status === 'recovered')
      .sort(([, left], [, right]) => left.lastAt - right.lastAt)[0];
    if (!removable) return;
    delete findings[removable[0]];
  }
  const continued = prior?.status === 'open' ? prior : undefined;
  const samples = continued?.samples ?? [];
  const affectedWorkspaceIds = [
    ...new Set([
      ...(continued?.affectedWorkspaceIds ?? []),
      ...(details.affectedWorkspaceIds ?? []),
    ]),
  ].slice(-maximumFindings);
  findings[key] = {
    ...details,
    id: prior?.id ?? createHash('sha256').update(key).digest('hex'),
    firstAt: continued?.firstAt ?? at,
    lastAt: at,
    count: (continued?.count ?? 0) + 1,
    status: 'open',
    affectedWorkspaceIds: affectedWorkspaceIds.length ? affectedWorkspaceIds : undefined,
    samples:
      samples.length >= maximumSamples
        ? [samples[0]!, ...samples.slice(2), operationId]
        : [...samples, operationId],
  };
}

export function recoverFinding(
  findings: Record<string, DiagnosticFinding>,
  key: string,
  at: number,
  recovery: string,
): void {
  const prior = findings[key];
  if (!prior || prior.status !== 'open' || at <= prior.lastAt) return;
  findings[key] = { ...prior, status: 'recovered', recoveredAt: at, recovery };
}

export function hasRecentTimelineWindow(
  findingKey: string,
  windows: Record<string, TimelineWindow> | undefined,
  now: number,
): boolean {
  return Object.entries(windows ?? {}).some(([streamKey, window]) => {
    if (now >= window.windowStartedAt + 2 * windowMs) return false;
    const [, , ownerScope, scopeKey] = JSON.parse(streamKey) as unknown[];
    return JSON.stringify(['paseo.activity.timeline-latency', ownerScope, scopeKey]) === findingKey;
  });
}

export function recordTimelineWindow(
  findings: Record<string, DiagnosticFinding>,
  windows: Record<string, TimelineWindow>,
  scopeKey: string,
  ownerScope: string,
  streamKey: string,
  sample: TimelineWindow,
): void {
  const prior = windows[streamKey];
  if (prior && sample.windowStartedAt <= prior.windowStartedAt) return;
  windows[streamKey] = sample;
  for (const [other, window] of Object.entries(windows)) {
    if (sample.windowStartedAt - window.windowStartedAt > 2 * windowMs) delete windows[other];
  }
  if (Object.keys(windows).length > maximumFindings) {
    const oldest = Object.keys(windows).find((key) => key !== streamKey);
    if (oldest) delete windows[oldest];
  }
  const usable = (value: TimelineWindow) =>
    value.complete && value.requestCount >= 20 && value.slowCount <= value.requestCount;
  const adequate =
    prior &&
    sample.windowStartedAt - prior.windowStartedAt === windowMs &&
    usable(prior) &&
    usable(sample);
  const slow = (value: TimelineWindow) => value.slowCount * 5 >= value.requestCount;
  const key = JSON.stringify(['paseo.activity.timeline-latency', ownerScope, scopeKey]);
  const at = sample.windowStartedAt + windowMs;
  const finding = findings[key];
  if (!adequate) {
    if (finding?.status === 'open' && finding.coverage !== 'incomplete' && at > finding.lastAt)
      findings[key] = { ...finding, coverage: 'incomplete' };
    return;
  }
  if (slow(prior) && slow(sample)) {
    recordFinding(findings, key, at, JSON.stringify([streamKey, sample.windowStartedAt]), {
      code: 'paseo.activity.timeline-latency',
      component: 'paseo',
      source: 'paseo',
      scope: 'installation',
      ownerScope,
      message:
        'At least 20% of observed Activity timeline requests took more than two seconds in two consecutive windows.',
      nextAction: 'Inspect Activity timeline request frequency and Paseo response latency.',
      recovery: 'Requires two adequately observed windows below the trigger rate.',
      coverage: 'complete',
    });
  } else if (!slow(prior) && !slow(sample)) {
    recoverFinding(
      findings,
      key,
      at,
      'Two adequately observed windows were below the latency trigger rate.',
    );
  }
}
