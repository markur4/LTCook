import { expect, test } from 'bun:test';
import { gradeInspectPilot } from '../../../evals/inspect-behavior-fixtures.js';
import { repositoryPiUsage } from '../../../evals/repository-behavior-pi.js';

test('Inspect grading accepts the exact answer and rejects unsupported evidence output', () => {
  expect(gradeInspectPilot('```json\n{"answer":"reports"}\n```', 'reports')).toBe(true);
  expect(gradeInspectPilot('{"answer":"report"}', 'reports')).toBe(false);
  expect(gradeInspectPilot('{"answer":"reports","citation":"invented"}', 'reports')).toBe(false);
  expect(gradeInspectPilot('reports', 'reports')).toBe(false);
});

test('Pi usage counts cached tokens once in the whole-task context', () => {
  expect(
    repositoryPiUsage([
      { usage: { input: 20, cacheRead: 30, cacheWrite: 50, output: 10 } },
      { usage: { input: 8, cacheRead: 60, cacheWrite: 0, output: 4 } },
    ]),
  ).toEqual({
    uncachedInputTokens: 28,
    cachedReadTokens: 90,
    cachedWriteTokens: 50,
    inputTokens: 168,
    outputTokens: 14,
    totalTokens: 182,
  });
});
