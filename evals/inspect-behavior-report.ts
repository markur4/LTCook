const arms = ['A', 'B', 'C'] as const;
type Arm = (typeof arms)[number];
type Baseline = 'A' | 'B';
type Outcome = 'missing' | 'duplicate' | 'incomplete' | 'incorrect' | 'correct';

export interface InspectWorkloadRow {
  arm: Arm;
  fixture: string;
  complete: boolean;
  correct: boolean;
  noToolUse: boolean;
  usage: { totalTokens: number; inputTokens: number } | null;
  elapsedMs: number;
}

export interface InspectWorkloadFixture {
  id: string;
  workload: 'structural-exploration' | 'targeted-retrieval' | 'recovery' | 'no-use';
}

const thresholds = {
  minimumStructuralMedianTokenReduction: 0.2,
  maximumMedianLatencyRegression: 0.1,
} as const;

const finitePositive = (value: number) => Number.isFinite(value) && value > 0;

function measuredUsage(row: InspectWorkloadRow) {
  const usage = row.usage;
  return usage &&
    finitePositive(usage.totalTokens) &&
    finitePositive(usage.inputTokens) &&
    usage.inputTokens <= usage.totalTokens
    ? usage
    : null;
}

function observation(rows: readonly InspectWorkloadRow[]) {
  const row = rows.length === 1 ? rows[0]! : null;
  const outcome: Outcome =
    rows.length === 0
      ? 'missing'
      : !row
        ? 'duplicate'
        : !row.complete
          ? 'incomplete'
          : row.correct
            ? 'correct'
            : 'incorrect';
  return {
    outcome,
    attempts: rows.length,
    usage: row ? measuredUsage(row) : null,
    elapsedMs: row && finitePositive(row.elapsedMs) ? row.elapsedMs : null,
    noToolUse: row ? row.noToolUse : null,
  };
}

type Observation = ReturnType<typeof observation>;

function compare(baselineArm: Baseline, baseline: Observation, inspect: Observation) {
  if (
    baseline.outcome !== 'correct' ||
    inspect.outcome !== 'correct' ||
    baseline.usage === null ||
    inspect.usage === null
  )
    return null;
  const tokenSavings = baseline.usage.totalTokens - inspect.usage.totalTokens;
  const latencyChange =
    baseline.elapsedMs === null || inspect.elapsedMs === null
      ? null
      : (inspect.elapsedMs - baseline.elapsedMs) / baseline.elapsedMs;
  return {
    baselineArm,
    tokenSavings,
    tokenReduction: tokenSavings / baseline.usage.totalTokens,
    baselineTotalTokens: baseline.usage.totalTokens,
    inspectTotalTokens: inspect.usage.totalTokens,
    inputTokenOverhead: inspect.usage.inputTokens - baseline.usage.inputTokens,
    baselineElapsedMs: baseline.elapsedMs,
    inspectElapsedMs: inspect.elapsedMs,
    latencyChange,
    neitherUsedTools: baseline.noToolUse === true && inspect.noToolUse === true,
  };
}

function bestBaseline(byArm: Record<Arm, Observation>): Baseline | null {
  const eligible = (arm: Baseline) =>
    byArm[arm].outcome === 'correct' ? byArm[arm].usage?.totalTokens : undefined;
  const a = eligible('A');
  const b = eligible('B');
  // > Prefer the controlled CLI arm on an exact token tie.
  if (b !== undefined && (a === undefined || b <= a)) return 'B';
  return a === undefined ? null : 'A';
}

type Pair = NonNullable<ReturnType<typeof compare>>;
type ComparisonCase = {
  workload: InspectWorkloadFixture['workload'];
  againstBest: Pair | null;
  againstB: Pair | null;
};
type Comparison = 'againstBest' | 'againstB';

function median(values: number[]): number | null {
  const sorted = values.sort((left, right) => left - right);
  const midpoint = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return null;
  return sorted.length % 2 ? sorted[midpoint]! : sorted[midpoint - 1]! / 2 + sorted[midpoint]! / 2;
}

function summarizePairs(cases: readonly ComparisonCase[], comparison: Comparison) {
  const paired = cases.flatMap((item) => item[comparison] ?? []);
  const structuralCases = cases.filter(({ workload }) => workload === 'structural-exploration');
  const reductions = structuralCases.flatMap((item) => item[comparison]?.tokenReduction ?? []);
  const latency = paired.flatMap(({ latencyChange }) => latencyChange ?? []);
  const net = paired.reduce((sum, pair) => sum + pair.tokenSavings, 0);
  const structuralMedian = median(reductions);
  const latencyMedian = median(latency);
  return {
    cases: cases.length,
    paired: paired.length,
    structuralCases: structuralCases.length,
    structuralPaired: reductions.length,
    structuralMedianTokenReduction: structuralMedian,
    structuralTokenReductionRange: reductions.length
      ? { min: reductions[0]!, max: reductions.at(-1)! }
      : null,
    mixedNetTokenSavings: paired.length ? net : null,
    mixedMeanTokenSavings: paired.length ? net / paired.length : null,
    latencyPaired: latency.length,
    medianLatencyChange: latencyMedian,
    latencyChangeRange: latency.length ? { min: latency[0]!, max: latency.at(-1)! } : null,
  };
}

function noUseCost(cases: readonly ComparisonCase[], comparison: Comparison) {
  const noUse = cases.filter(({ workload }) => workload === 'no-use');
  const structured = cases.filter(({ workload }) => workload !== 'no-use');
  const direct = noUse.flatMap((item) => {
    const pair = item[comparison];
    return pair?.neitherUsedTools ? [pair] : [];
  });
  const used = structured.flatMap((item) => item[comparison] ?? []);
  const meanInputTokenOverhead = direct.length
    ? direct.reduce((sum, pair) => sum + pair.inputTokenOverhead, 0) / direct.length
    : null;
  const meanTotalTokenOverhead = direct.length
    ? -direct.reduce((sum, pair) => sum + pair.tokenSavings, 0) / direct.length
    : null;
  const meanStructuredTokenSavings = used.length
    ? used.reduce((sum, pair) => sum + pair.tokenSavings, 0) / used.length
    : null;
  const breakEvenUseFrequency =
    direct.length === noUse.length &&
    used.length === structured.length &&
    meanTotalTokenOverhead !== null &&
    meanStructuredTokenSavings !== null &&
    meanStructuredTokenSavings > 0
      ? Math.max(0, meanTotalTokenOverhead) /
        (Math.max(0, meanTotalTokenOverhead) + meanStructuredTokenSavings)
      : null;
  return {
    cases: noUse.length,
    pairedWithoutTools: direct.length,
    structuredCases: structured.length,
    structuredPaired: used.length,
    meanInputTokenOverhead,
    meanTotalTokenOverhead,
    meanStructuredTokenSavings,
    breakEvenUseFrequency,
  };
}

function summarizeArm(observations: readonly Observation[]) {
  return {
    cases: observations.length,
    missing: observations.filter(({ outcome }) => outcome === 'missing').length,
    duplicate: observations.filter(({ outcome }) => outcome === 'duplicate').length,
    incomplete: observations.filter(({ outcome }) => outcome === 'incomplete').length,
    completed: observations.filter(
      ({ outcome }) => outcome === 'correct' || outcome === 'incorrect',
    ).length,
    correct: observations.filter(({ outcome }) => outcome === 'correct').length,
    incorrect: observations.filter(({ outcome }) => outcome === 'incorrect').length,
    usageMeasured: observations.filter(({ usage }) => usage !== null).length,
    timingMeasured: observations.filter(({ elapsedMs }) => elapsedMs !== null).length,
  };
}

/** Summarize whole-task outcomes. Efficiency denominators only include correct, measured pairs. */
export function summarizeInspectWorkload(
  rows: readonly InspectWorkloadRow[],
  fixtures: readonly InspectWorkloadFixture[],
) {
  const knownFixtures = new Set(fixtures.map(({ id }) => id));
  const unmatchedRows = rows.filter(({ fixture }) => !knownFixtures.has(fixture)).length;
  const cases = fixtures.map(({ id, workload }) => {
    const matching = rows.filter(({ fixture }) => fixture === id);
    const forArm = (arm: Arm) => observation(matching.filter((row) => row.arm === arm));
    const outcomes = { A: forArm('A'), B: forArm('B'), C: forArm('C') };
    const best = bestBaseline(outcomes);
    return {
      fixture: id,
      workload,
      arms: outcomes,
      bestBaseline: best,
      againstBest: best === null ? null : compare(best, outcomes[best], outcomes.C),
      againstB: compare('B', outcomes.B, outcomes.C),
    };
  });
  const byArm = {
    A: summarizeArm(cases.map((item) => item.arms.A)),
    B: summarizeArm(cases.map((item) => item.arms.B)),
    C: summarizeArm(cases.map((item) => item.arms.C)),
  };
  const againstBest = summarizePairs(cases, 'againstBest');
  const againstB = summarizePairs(cases, 'againstB');
  const noUse = {
    againstBest: noUseCost(cases, 'againstBest'),
    againstB: noUseCost(cases, 'againstB'),
  };
  const reasons: string[] = [];
  if (
    !cases.length ||
    knownFixtures.size !== fixtures.length ||
    unmatchedRows > 0 ||
    arms.some((arm) => {
      const { completed, usageMeasured, timingMeasured } = byArm[arm];
      return (
        completed !== cases.length ||
        usageMeasured !== cases.length ||
        timingMeasured !== cases.length
      );
    })
  )
    reasons.push(
      'The workload requires one completed run with measured usage and timing per fixture and arm.',
    );
  if (againstBest.paired !== cases.length)
    reasons.push('Some cases lack a correct and measured Inspect pair against either baseline.');
  if (byArm.C.correct < Math.max(byArm.A.correct, byArm.B.correct))
    reasons.push('Inspect completed fewer cases correctly than at least one baseline.');
  if (
    againstBest.structuralMedianTokenReduction === null ||
    againstBest.structuralMedianTokenReduction < thresholds.minimumStructuralMedianTokenReduction
  )
    reasons.push('The median paired structural token reduction must meet the 20% threshold.');
  if (againstBest.mixedNetTokenSavings === null || againstBest.mixedNetTokenSavings <= 0)
    reasons.push('The equal-weight mixed workload must show positive net token savings.');
  if (
    againstBest.medianLatencyChange === null ||
    againstBest.latencyPaired !== cases.length ||
    againstBest.medianLatencyChange > thresholds.maximumMedianLatencyRegression
  )
    reasons.push('Median paired latency must be measured and regress by at most 10%.');
  if (
    noUse.againstBest.cases === 0 ||
    noUse.againstBest.pairedWithoutTools !== noUse.againstBest.cases ||
    noUse.againstB.pairedWithoutTools !== noUse.againstB.cases
  )
    reasons.push('No-use overhead requires correct pairs where neither arm called tools.');

  return {
    recommendDefault: reasons.length === 0,
    reasons,
    arms: byArm,
    cases,
    againstBest,
    againstB,
    noUse,
    unmatchedRows,
    thresholds,
    limitations: [
      'One attempt per arm and fixture gives descriptive paired estimates. The ranges show observed variation, and the report makes no statistical inference about other workloads.',
      'The no-use input delta includes prompt, Core guidance, and schema together. The break-even estimate uses the measured whole-task no-use overhead and mean savings on the other cases.',
      'Review full-file reads, exploratory calls, and deterministic verification separately before enabling Inspect by default.',
    ],
  };
}
