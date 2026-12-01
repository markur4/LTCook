import { expect, test } from 'bun:test';
import {
  inspectAttemptBudget,
  inspectTimingReportSchema,
  summarizeInspectWorkload,
  type InspectWorkloadFixture,
  type InspectWorkloadRow,
} from '../../../evals/inspect-behavior-report.js';

test('uses the slowest of the latest five comparable successful attempts for each arm', () => {
  const selection = { provider: 'openai-codex', model: 'gpt-6-luna', reasoning: 'high' };
  const setup = 'a'.repeat(64);
  const histories = [5_000, 20, 40, 30, 50, 10].map((elapsedMs, index) =>
    inspectTimingReportSchema.parse({
      selection,
      timing: {
        cohort: 'full',
        runId: '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
        recordedAt: index + 1,
        setup,
      },
      rows: [
        {
          arm: 'A',
          fixture: 'lookup',
          status: 'complete',
          complete: true,
          correct: true,
          elapsedMs,
        },
      ],
    }),
  );
  const latest = histories.at(-1)!;
  const failed = {
    ...latest,
    timing: { ...latest.timing, runId: '00000000-0000-4000-8000-000000000007', recordedAt: 7 },
    rows: [{ ...latest.rows[0]!, correct: false, elapsedMs: 120_000 }],
  };
  const wrongReasoning = {
    ...failed,
    selection: { ...selection, reasoning: 'low' },
    rows: [{ ...latest.rows[0]!, elapsedMs: 10_000 }],
  };
  const reports = [latest, failed, ...histories, wrongReasoning];
  const actual = inspectAttemptBudget(reports, selection, setup, 'lookup', 'A');
  expect(actual).toEqual({
    timeoutMs: 150,
    referenceRuns: histories
      .slice(1)
      .reverse()
      .map(({ timing }) => timing.runId),
  });
  expect(inspectAttemptBudget(reports, selection, setup, 'lookup', 'B')).toEqual({
    timeoutMs: 120_000,
    referenceRuns: [],
  });
  expect(inspectAttemptBudget(reports, selection, 'b'.repeat(64), 'lookup', 'A')).toEqual({
    timeoutMs: 120_000,
    referenceRuns: [],
  });
});

const fixtures: InspectWorkloadFixture[] = [
  { id: 'structure', workload: 'structural-exploration' },
  { id: 'lookup', workload: 'targeted-retrieval' },
  { id: 'unused', workload: 'no-use' },
];

function row(
  arm: InspectWorkloadRow['arm'],
  fixture: string,
  totalTokens: number,
  overrides: Partial<InspectWorkloadRow> = {},
): InspectWorkloadRow {
  return {
    arm,
    fixture,
    complete: true,
    correct: true,
    noToolUse: fixture === 'unused',
    firstTool: fixture === 'unused' ? null : arm === 'C' ? 'ltcook_explore_file' : 'bash',
    toolErrors: 0,
    usage: { totalTokens, inputTokens: totalTokens - 25 },
    elapsedMs: arm === 'C' ? 103 : 100,
    ...overrides,
  };
}

function measuredWorkload(): InspectWorkloadRow[] {
  return [
    row('A', 'structure', 1_200),
    row('B', 'structure', 1_000),
    row('C', 'structure', 700),
    row('A', 'lookup', 400),
    row('B', 'lookup', 500),
    row('C', 'lookup', 450),
    row('A', 'unused', 150),
    row('B', 'unused', 150),
    row('C', 'unused', 170),
  ];
}

test('qualifies complete evidence against the stronger baseline on each fixture', () => {
  const result = summarizeInspectWorkload(measuredWorkload(), fixtures);
  expect(result).toMatchObject({
    findings: [],
    cases: [
      { fixture: 'structure', bestBaseline: 'B', againstBest: { tokenSavings: 300 } },
      { fixture: 'lookup', bestBaseline: 'A', againstBest: { tokenSavings: -50 } },
      { fixture: 'unused', bestBaseline: 'B', againstBest: { tokenSavings: -20 } },
    ],
    againstBest: {
      cases: 3,
      paired: 3,
      structuralMedianTokenReduction: 0.3,
      mixedNetTokenSavings: 230,
      medianLatencyChange: 0.03,
    },
    againstB: { mixedNetTokenSavings: 330 },
    noUse: {
      againstBest: {
        pairedWithoutTools: 1,
        meanInputTokenOverhead: 20,
        meanTotalTokenOverhead: 20,
        meanStructuredTokenSavings: 125,
      },
      againstB: { meanStructuredTokenSavings: 175 },
    },
  });
  expect(result.noUse.againstBest.breakEvenUseFrequency).toBeCloseTo(20 / 145);
  expect(result.noUse.againstB.breakEvenUseFrequency).toBeCloseTo(20 / 195);
});

test('reports measured latency and token improvement targets as diagnostic findings', () => {
  const rows = measuredWorkload().map((attempt) => {
    if (attempt.arm !== 'C') return attempt;
    if (attempt.fixture === 'structure') return row('C', 'structure', 890, { elapsedMs: 130 });
    return { ...attempt, elapsedMs: 130 };
  });
  const result = summarizeInspectWorkload(rows, fixtures);
  expect(result.againstBest).toMatchObject({
    paired: 3,
    structuralMedianTokenReduction: 0.11,
    mixedNetTokenSavings: 40,
    medianLatencyChange: 0.3,
  });
  expect(result.findings).toEqual([
    'The median paired structural token reduction fell short of the 20% target.',
    'Paired latency is incomplete or exceeds the 10% median regression target.',
  ]);
});

test('accounts for missing, incomplete, and unmeasured runs without attributing zero tokens', () => {
  const rows = measuredWorkload()
    .filter(({ arm, fixture }) => !(arm === 'A' && fixture === 'lookup'))
    .map((attempt) => {
      if (attempt.arm === 'B' && attempt.fixture === 'unused')
        return { ...attempt, complete: false, noToolUse: false, firstTool: 'bash', toolErrors: 2 };
      if (attempt.arm === 'C' && attempt.fixture === 'structure')
        return { ...attempt, usage: null };
      return attempt;
    });
  const result = summarizeInspectWorkload(rows, fixtures);
  expect(result).toMatchObject({
    arms: {
      A: { missing: 1, completed: 2, toolErrors: 0, toolErrorsMeasured: 2 },
      B: { incomplete: 1, completed: 2, toolErrors: 2, toolErrorsMeasured: 3 },
      C: { usageMeasured: 2, completed: 3 },
    },
    cases: [
      {
        fixture: 'structure',
        arms: { C: { outcome: 'correct', usage: null } },
        againstBest: null,
        againstB: null,
      },
      { fixture: 'lookup', arms: { A: { outcome: 'missing', firstTool: null, toolErrors: null } } },
      {
        fixture: 'unused',
        arms: {
          B: {
            outcome: 'incomplete',
            usage: { totalTokens: 150 },
            firstTool: 'bash',
            toolErrors: 2,
          },
        },
      },
    ],
    againstBest: { cases: 3, paired: 2, structuralMedianTokenReduction: null },
    noUse: { againstB: { meanInputTokenOverhead: null, breakEvenUseFrequency: null } },
  });
});

test('excludes incorrect runs from efficiency and reports correctness regressions separately', () => {
  const rows = measuredWorkload().map((attempt) =>
    attempt.arm === 'C' && attempt.fixture === 'lookup'
      ? row('C', 'lookup', 100, { correct: false })
      : attempt,
  );
  const result = summarizeInspectWorkload(rows, fixtures);
  expect(result).toMatchObject({
    arms: { A: { correct: 3 }, B: { correct: 3 }, C: { correct: 2, incorrect: 1, completed: 3 } },
    againstBest: { paired: 2, mixedNetTokenSavings: 280 },
    noUse: { againstBest: { meanTotalTokenOverhead: 20, breakEvenUseFrequency: null } },
  });
  expect(result.findings).toContain(
    'Inspect completed fewer cases correctly than at least one baseline.',
  );
});

test('separates a no-use result from observed tool usage and handles nonnegative no-use savings', () => {
  const rows = measuredWorkload().map((attempt) =>
    attempt.arm === 'B' && attempt.fixture === 'unused' ? row('B', 'unused', 200) : attempt,
  );
  const result = summarizeInspectWorkload(rows, fixtures);
  expect(result.noUse.againstBest).toMatchObject({
    meanTotalTokenOverhead: 20,
    pairedWithoutTools: 1,
  });
  expect(result.noUse.againstB).toMatchObject({
    meanTotalTokenOverhead: -30,
    breakEvenUseFrequency: 0,
  });

  const calledTools = rows.map((attempt) =>
    attempt.arm === 'C' && attempt.fixture === 'unused'
      ? { ...attempt, noToolUse: false }
      : attempt,
  );
  const withTools = summarizeInspectWorkload(calledTools, fixtures);
  expect(withTools).toMatchObject({
    noUse: {
      againstB: {
        cases: 1,
        pairedWithoutTools: 0,
        meanInputTokenOverhead: null,
        meanTotalTokenOverhead: null,
        breakEvenUseFrequency: null,
      },
    },
  });
});
