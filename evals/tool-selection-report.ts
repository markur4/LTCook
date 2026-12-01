import { z } from 'zod';

import { toolSelectionFixtures } from './tool-selection-fixtures.js';

export const toolSelectionAttemptSchema = z.object({
  fixture: z.string(),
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

export function canonicalToolName(value: string): string {
  const suffix = value.trim().replace(/^`|`$/g, '').split('__').at(-1) ?? value.trim();
  return suffix.toLowerCase();
}

function parseFirstChoice(answer: string): string | null {
  const match = /^\s*first choice\s*:\s*([^\r\n]+)\s*$/im.exec(answer);
  if (!match) return null;
  const rawChoice = match[1]!.trim().replace(/^`|`$/g, '');
  if (!/^[\w-]+(?:__[\w-]+)*$/.test(rawChoice)) return null;
  return canonicalToolName(rawChoice);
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
