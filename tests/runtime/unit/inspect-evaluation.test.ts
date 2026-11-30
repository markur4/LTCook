import { expect, test } from 'bun:test';
import { gradeInspectPilot } from '../../../evals/inspect-behavior-fixtures.js';
import { inspectArmOrder } from '../../../evals/inspect-behavior-live.js';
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

test('Inspect rotates full-workload arm positions across all six possible orders', () => {
  const orders = Array.from({ length: 6 }, (_, index) => inspectArmOrder(index).join(''));
  expect(new Set(orders).size).toBe(6);
  for (const position of [0, 1, 2]) {
    for (const arm of ['A', 'B', 'C'])
      expect(orders.filter((order) => order[position] === arm)).toHaveLength(2);
  }
  expect(inspectArmOrder(6)).toEqual(inspectArmOrder(0));
});
