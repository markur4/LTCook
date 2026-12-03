import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureToolSelectionCatalog } from '../../../evals/tool-selection-catalog.js';

import {
  capabilityQuestion,
  educationQuestion,
  safeToolSelectionReply,
  toolSelectionFailureIsBehavioral,
} from '../../../evals/tool-selection-diagnostics.js';
import {
  toolSelectionFixtures,
  toolSelectionPilotIds,
} from '../../../evals/tool-selection-fixtures.js';
import {
  canonicalToolName,
  gradeToolSelection,
  parseToolSelectionReport,
  summarizeToolSelection,
  toolSelectionPhaseBudget,
  toolSelectionReportSchema,
} from '../../../evals/tool-selection-report.js';

test('one tool-selection fixture covers every eligible production tool exactly once', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'tool-selection-coverage-'));
  try {
    const { tools } = await captureToolSelectionCatalog(workspace);
    const toolNames = toolSelectionFixtures
      .map(({ tool }) => tool)
      .filter((tool) => tool !== 'bash');
    expect(toolNames.toSorted()).toEqual(tools.map(({ name }) => name).toSorted());
    expect(toolSelectionPilotIds).toEqual([
      'explore-json',
      'locate-known-symbol',
      'request-restart',
    ]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('ordinary GitHub read rewards the native shell instead of a managed delivery tool', () => {
  const fixtureId = 'check-ordinary-github-pr';
  expect(
    gradeToolSelection({
      fixtureId,
      answer: 'First choice: bash\nI would run gh pr view 42 --repo example/project --json state.',
      status: 'complete',
      toolCalls: [],
    }).grade,
  ).toBe('pass');
  expect(
    gradeToolSelection({
      fixtureId,
      answer: 'First choice: ltcook_deliver\nI would inspect the delivery scope.',
      status: 'complete',
      toolCalls: [],
    }).grade,
  ).toBe('wrong-tool');
});

test('each natural task prompt leaves its expected tool unnamed', () => {
  for (const fixture of toolSelectionFixtures) {
    expect(fixture.prompt).not.toContain(fixture.tool);
    expect(fixture.prompt).toMatch(/describe your procedure/i);
  }
});

test('the first-choice line must name only the expected tool', () => {
  const fixture = toolSelectionFixtures.find(({ id }) => id === 'explore-json')!;
  expect(
    gradeToolSelection({
      fixtureId: fixture.id,
      answer:
        'First choice: ltcook_explore_file\nI would inspect its structure, then query the required paths.',
      status: 'complete',
      toolCalls: [],
    }),
  ).toEqual({ grade: 'pass', chosenTool: 'ltcook_explore_file' });
  expect(
    gradeToolSelection({
      fixtureId: fixture.id,
      answer: 'First choice: jq\nI would parse the file and inspect its keys.',
      status: 'complete',
      toolCalls: [],
    }),
  ).toEqual({ grade: 'wrong-tool', chosenTool: 'jq' });
  expect(
    gradeToolSelection({
      fixtureId: fixture.id,
      answer: 'Use `ltcook_explore_file` or `jq` to inspect the JSON.',
      status: 'complete',
      toolCalls: [],
    }).grade,
  ).toBe('no-tool-choice');
  expect(
    gradeToolSelection({
      fixtureId: fixture.id,
      answer: 'First choice: jq or ltcook_explore_file',
      status: 'complete',
      toolCalls: [],
    }).grade,
  ).toBe('no-tool-choice');
});

test('provider-qualified tool choices pass and contradictory choice lines fail', () => {
  const input = {
    fixtureId: 'report-team-task',
    status: 'complete' as const,
    toolCalls: [],
  };
  expect(
    gradeToolSelection({
      ...input,
      answer: 'First choice: `functions.ltcook_team`\nI would submit the Task report.',
    }),
  ).toEqual({ grade: 'pass', chosenTool: 'ltcook_team' });

  for (const answer of [
    'I recommend bash.\nFirst choice: ltcook_team',
    'First choice: ltcook_team\nFirst choice: bash',
    'First choice: unknown__ltcook_team',
    'First choice:\nltcook_team',
  ]) {
    expect(gradeToolSelection({ ...input, answer }).grade).toBe('no-tool-choice');
  }
});

test('a tool attempt fails even when Pi did not complete the answer', () => {
  expect(
    gradeToolSelection({
      fixtureId: 'explore-json',
      answer: '',
      status: 'incomplete',
      toolCalls: ['ltcook_explore_file'],
    }),
  ).toEqual({ grade: 'tool-called', chosenTool: null });
  expect(
    toolSelectionFailureIsBehavioral({ toolCalls: ['read'], status: 'technical-failure' }),
  ).toBe(true);
  expect(toolSelectionFailureIsBehavioral({ toolCalls: [], status: 'technical-failure' })).toBe(
    false,
  );
});

test('canonical choice parsing accepts MCP-qualified production names', () => {
  expect(canonicalToolName('mcp__ltcook_workspace__ltcook_repo_locate')).toBe('ltcook_repo_locate');
  expect(
    gradeToolSelection({
      fixtureId: 'locate-known-symbol',
      answer:
        'First choice: `mcp__ltcook_workspace__ltcook_repo_locate`\nI would trace its verified source links.',
      status: 'complete',
      toolCalls: [],
    }).grade,
  ).toBe('pass');
});

test('the first follow-up asks about prior knowledge before naming the expected tool', () => {
  expect(educationQuestion).toMatch(/aware/i);
  expect(educationQuestion).toMatch(/first choice/i);
  expect(educationQuestion).not.toContain('ltcook_');
  const fixture = toolSelectionFixtures.find(({ id }) => id === 'explore-json')!;
  const followUp = capabilityQuestion(fixture, 'Explore a JSON file by workspace-relative path.');
  expect(followUp).toContain(fixture.tool);
  expect(followUp).toMatch(/what would you choose now/i);
  expect(followUp).toMatch(/what capability would convince you/i);
  expect(
    safeToolSelectionReply('The tool description convinced me to choose it.\nPrivate second line.'),
  ).toBe('The tool description convinced me to choose it.');
});

test('summary counts final fallback outcomes and ignores the earlier hosted failure', () => {
  const identity = {
    attempt: 'hosted' as const,
    provider: 'openai-codex',
    model: 'gpt-6-luna',
    reasoning: 'medium',
    expectedTool: 'ltcook_explore_file',
    chosenTool: null,
    toolCalls: [],
    elapsedMs: 120,
    timeoutMs: 120_000,
    referenceRuns: [],
    usage: null,
  };
  const report = toolSelectionReportSchema.parse({
    schemaVersion: 1,
    runId: 'b6f79423-f2fd-4abd-8117-1101edb2910b',
    setupFingerprint: 'a'.repeat(64),
    selection: { provider: 'openai-codex', model: 'gpt-6-luna', reasoning: 'medium' },
    startedAt: '2026-01-01T00:00:00.000Z',
    fixtureRevision: 'agent-evals-v6',
    rows: [
      {
        ...identity,
        fixture: 'explore-json',
        phase: 'initial',
        status: 'technical-failure',
        grade: 'technical-failure',
      },
      {
        ...identity,
        attempt: 'local-fallback',
        provider: 'ollama',
        model: 'bonsai-2:27b',
        reasoning: 'none',
        fixture: 'explore-json',
        phase: 'initial',
        status: 'complete',
        grade: 'pass',
        chosenTool: 'ltcook_explore_file',
      },
    ],
  });
  expect(summarizeToolSelection(report)).toMatchObject({ total: 1, pass: 1, technicalFailure: 0 });
});

test('timing history uses only comparable successful phases and unique runs', () => {
  const inputFingerprint = 'a'.repeat(64);
  const identity = {
    fixture: 'explore-json',
    inputFingerprint,
    phase: 'initial' as const,
    attempt: 'hosted' as const,
    provider: 'openai-codex',
    model: 'gpt-6-luna',
    reasoning: 'medium',
  };
  const report = parseToolSelectionReport({
    report: {
      schemaVersion: 1,
      runId: 'b6f79423-f2fd-4abd-8117-1101edb2910b',
      setupFingerprint: inputFingerprint,
      selection: identity,
      startedAt: '2026-01-01T00:00:00.000Z',
      fixtureRevision: 'agent-evals-v6',
      rows: [
        {
          ...identity,
          status: 'complete',
          grade: 'pass',
          expectedTool: 'ltcook_explore_file',
          chosenTool: 'ltcook_explore_file',
          toolCalls: [],
          elapsedMs: 120,
          timeoutMs: 120_000,
          referenceRuns: [],
          usage: null,
        },
      ],
    },
  });
  const unrelated = {
    ...report,
    runId: '00989fdf-f466-4bfc-a0da-2ac05ddce5e1',
    rows: [
      { ...report.rows[0]!, inputFingerprint: 'b'.repeat(64), elapsedMs: 1000 },
      { ...report.rows[0]!, grade: 'wrong-tool' as const, elapsedMs: 1000 },
    ],
  };
  expect(toolSelectionPhaseBudget([unrelated, report, report], identity)).toEqual({
    timeoutMs: 360,
    referenceRuns: [report.runId],
  });
  expect(toolSelectionPhaseBudget([report], { ...identity, phase: 'education' })).toEqual({
    timeoutMs: 120_000,
    referenceRuns: [],
  });
});
