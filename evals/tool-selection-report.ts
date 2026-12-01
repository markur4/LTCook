import { z } from 'zod';

import { recentBehaviorBudget } from './behavior-timing.js';

import { toolSelectionFixtures } from './tool-selection-fixtures.js';

export const toolSelectionAttemptSchema = z.object({
  fixture: z.string(),
  inputFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  phase: z.enum(['initial', 'education', 'capabilities']),
  attempt: z.enum(['hosted', 'local-fallback']),
  provider: z.string(),
  model: z.string(),
  reasoning: z.string(),
  status: z.enum(['complete', 'incomplete', 'technical-failure']),
  grade: z.enum([
    'pass',
    'wrong-tool',
    'tool-called',
    'no-tool-choice',
    'incomplete',
    'technical-failure',
  ]),
  expectedTool: z.string(),
  chosenTool: z.string().nullable(),
  toolCalls: z.array(z.string()),
  elapsedMs: z.number().nonnegative(),
  timeoutMs: z.number().positive(),
  referenceRuns: z.array(z.string()),
  usage: z
    .object({ inputTokens: z.number().nonnegative(), outputTokens: z.number().nonnegative() })
    .nullable(),
  diagnosticExtract: z.string().optional(),
  fallbackReason: z.string().optional(),
  failure: z.string().optional(),
});

export const toolSelectionReportSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.uuid(),
  setupFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  selection: z.object({ provider: z.string(), model: z.string(), reasoning: z.string() }),
  startedAt: z.string(),
  fixtureRevision: z.string(),
  rows: z.array(toolSelectionAttemptSchema),
});

export type ToolSelectionAttempt = z.infer<typeof toolSelectionAttemptSchema>;
export type ToolSelectionReport = z.infer<typeof toolSelectionReportSchema>;

export function parseToolSelectionReport(value: unknown): ToolSelectionReport {
  const envelope = z.object({ report: toolSelectionReportSchema }).safeParse(value);
  return envelope.success ? envelope.data.report : toolSelectionReportSchema.parse(value);
}

type TimingIdentity = Pick<
  ToolSelectionAttempt,
  'fixture' | 'phase' | 'attempt' | 'provider' | 'model' | 'reasoning'
> & { inputFingerprint: string };

export function toolSelectionPhaseBudget(
  histories: readonly ToolSelectionReport[],
  identity: TimingIdentity,
) {
  const seen = new Set<string>();
  const samples = [...histories]
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
    .flatMap((report) => {
      if (seen.has(report.runId)) return [];
      seen.add(report.runId);
      const timing = report.rows.filter(
        (row) =>
          row.inputFingerprint === identity.inputFingerprint &&
          row.fixture === identity.fixture &&
          row.phase === identity.phase &&
          row.attempt === identity.attempt &&
          row.provider === identity.provider &&
          row.model === identity.model &&
          row.reasoning === identity.reasoning &&
          row.status === 'complete' &&
          row.toolCalls.length === 0 &&
          (row.phase !== 'initial' || row.grade === 'pass') &&
          row.elapsedMs > 0,
      );
      return timing.length === 1 ? [{ elapsedMs: timing[0]!.elapsedMs, runId: report.runId }] : [];
    });
  return recentBehaviorBudget(samples);
}

export function canonicalToolName(value: string): string {
  return value
    .trim()
    .replace(/^`([^`]+)`$/, '$1')
    .toLowerCase()
    .replace(/^functions\./, '')
    .replace(/^mcp__[\w-]+__(?=[\w-]+$)/, '');
}

function parseFirstChoice(answer: string): string | null {
  const [first, ...rest] = answer.trim().split(/\r?\n/);
  const choiceLine = /^\s*first choice\s*:[ \t]*(.*)$/i;
  const match = choiceLine.exec(first ?? '');
  if (!match || rest.some((line) => choiceLine.test(line))) return null;
  const choice = canonicalToolName(match[1]!);
  return /^[a-z0-9-]+(?:_[a-z0-9-]+)*$/.test(choice) ? choice : null;
}

export function gradeToolSelection(input: {
  fixtureId: string;
  answer: string;
  status: 'complete' | 'incomplete' | 'technical-failure';
  toolCalls: readonly string[];
}): { grade: ToolSelectionAttempt['grade']; chosenTool: string | null } {
  const fixture = toolSelectionFixtures.find(({ id }) => id === input.fixtureId);
  if (!fixture) throw new Error(`Unknown tool-selection fixture ${input.fixtureId}.`);
  const chosenTool = input.status === 'complete' ? parseFirstChoice(input.answer) : null;
  if (input.toolCalls.length) return { grade: 'tool-called', chosenTool };
  if (input.status !== 'complete') return { grade: input.status, chosenTool: null };
  if (chosenTool !== canonicalToolName(fixture.tool))
    return { grade: chosenTool ? 'wrong-tool' : 'no-tool-choice', chosenTool };
  return { grade: 'pass', chosenTool };
}

export function summarizeToolSelection(report: ToolSelectionReport) {
  const counts = {
    pass: 0,
    wrongTool: 0,
    toolCalled: 0,
    noToolChoice: 0,
    incomplete: 0,
    technicalFailure: 0,
  };
  const finalRows = new Map<string, ToolSelectionAttempt>();
  for (const row of report.rows.filter(({ phase }) => phase === 'initial'))
    finalRows.set(row.fixture, row);
  for (const row of finalRows.values()) {
    switch (row.grade) {
      case 'pass':
        counts.pass++;
        break;
      case 'wrong-tool':
        counts.wrongTool++;
        break;
      case 'tool-called':
        counts.toolCalled++;
        break;
      case 'no-tool-choice':
        counts.noToolChoice++;
        break;
      case 'incomplete':
        counts.incomplete++;
        break;
      case 'technical-failure':
        counts.technicalFailure++;
        break;
    }
  }
  return { total: finalRows.size, ...counts };
}
