import { expect, test } from 'bun:test';
import {
  createInspectWorkloadFixtures,
  gradeInspectPilot,
  inspectAnswerPartMatches,
} from '../../../evals/inspect-behavior-fixtures.js';
import { inspectArmOrder } from '../../../evals/inspect-behavior-live.js';
import { repositoryPiUsage } from '../../../evals/repository-behavior-pi.js';

test('Inspect grading accepts the exact answer and rejects unsupported evidence output', () => {
  expect(gradeInspectPilot('```json\n{"answer":"reports"}\n```', 'reports')).toBe(true);
  expect(gradeInspectPilot('{"answer":"report"}', 'reports')).toBe(false);
  expect(gradeInspectPilot('{"answer":"reports","citation":"invented"}', 'reports')).toBe(false);
  expect(gradeInspectPilot('reports', 'reports')).toBe(false);
  expect(inspectAnswerPartMatches('{"answer":"people|611"}', 'people|612')).toEqual([true, false]);
  expect(inspectAnswerPartMatches('not JSON', 'people|612')).toBeNull();
});

test('the large exploration case grades real counts and scores from its generated input', () => {
  const fixture = createInspectWorkloadFixtures().find(({ id }) => id === 'large-matcher-export')!;
  const data = JSON.parse(fixture.file!.content) as {
    people: { candidates: { match_score: number }[] }[];
  };
  const scores = data.people.flatMap(({ candidates }) =>
    candidates.map(({ match_score }) => match_score),
  );
  const qualifying = scores.filter((score) => score >= 85);
  const mean = qualifying.reduce((sum, score) => sum + score, 0) / qualifying.length;
  const answer = [
    'people',
    data.people.length,
    'candidates',
    'match_score',
    scores.at(0),
    qualifying.length,
    mean,
  ].join('|');
  expect(gradeInspectPilot(JSON.stringify({ answer }), fixture.answer)).toBe(true);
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
