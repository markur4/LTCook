export const behaviorColdTimeoutMs = 120_000;
const timingMultiplier = 3;
export const maxBehaviorElapsedMs = Math.floor(2_147_483_647 / timingMultiplier);

/** Input samples are comparable successful attempts, newest first. */
export function recentBehaviorBudget(samples: readonly { elapsedMs: number; runId: string }[]) {
  const recent = samples
    .filter(({ elapsedMs }) => elapsedMs > 0 && elapsedMs <= maxBehaviorElapsedMs)
    .slice(0, 5);
  return {
    timeoutMs: recent.length
      ? Math.ceil(Math.max(...recent.map(({ elapsedMs }) => elapsedMs)) * timingMultiplier)
      : behaviorColdTimeoutMs,
    referenceRuns: recent.map(({ runId }) => runId),
  };
}
