import { expect, test } from 'bun:test';
import { z } from 'zod';
import {
  automaticAuditAdmission,
  automaticAuditDispatchSchema,
  continuousAuditLimitsSchema,
  defaultContinuousAuditLimits,
  pruneAutomaticAuditDispatches,
  selectAutomaticAudit,
  type AutomaticAuditDispatch,
} from '../../../runtime/src/services/instruction-audit/scheduler.js';

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const limits = defaultContinuousAuditLimits;

function dispatch(
  workspaceId: string,
  dispatchedAt: number,
  usage?: AutomaticAuditDispatch['usage'],
): AutomaticAuditDispatch {
  return { id: `${workspaceId}-${dispatchedAt}`, workspaceId, dispatchedAt, usage };
}

test('waits for the cooldown even when the last request did not report usage', () => {
  const input = {
    workspaceId: 'alpha',
    limits,
    dispatches: [dispatch('alpha', 1_000)],
    foregroundActive: false,
    manualPending: false,
  };

  expect(automaticAuditAdmission({ ...input, now: 1_001 })).toEqual({
    kind: 'deferred',
    reason: 'cooldown',
    retryAt: 61_000,
  });
  expect(automaticAuditAdmission({ ...input, now: 61_000 })).toEqual({ kind: 'ready' });
});

test('charges restored dispatches without usage against the per-workspace limit', () => {
  const beforeRestart = Array.from({ length: 6 }, (_, index) =>
    dispatch('alpha', (index + 1) * 60_000, index % 2 ? { input: 20, output: 4 } : undefined),
  );
  const dispatches = z
    .array(automaticAuditDispatchSchema)
    .parse(JSON.parse(JSON.stringify(beforeRestart)));
  const input = {
    limits,
    dispatches,
    foregroundActive: false,
    manualPending: false,
    now: 2_000_000,
  };

  expect(automaticAuditAdmission({ ...input, workspaceId: 'alpha' })).toEqual({
    kind: 'deferred',
    reason: 'budget',
    retryAt: hourMs + 60_000,
  });
  expect(automaticAuditAdmission({ ...input, workspaceId: 'beta' })).toEqual({ kind: 'ready' });
  expect(automaticAuditAdmission({ ...input, workspaceId: 'alpha', now: hourMs + 60_000 })).toEqual(
    { kind: 'ready' },
  );
});

test('per-runtime budgets account for all workspaces and use the latest blocking window', () => {
  const now = 2 * dayMs;
  const dispatches = Array.from({ length: 25 }, (_, index) =>
    dispatch(
      `other-${index}`,
      index < 13 ? now - 12 * hourMs + index * 60_000 : now - 20 * 60_000 + index * 1_000,
    ),
  );
  const input = {
    workspaceId: 'alpha',
    now,
    limits,
    dispatches: dispatches.toReversed(),
    foregroundActive: false,
    manualPending: false,
  };

  const retryAt = now + 12 * hourMs + 60_000;
  expect(automaticAuditAdmission(input)).toEqual({ kind: 'deferred', reason: 'budget', retryAt });
  expect(automaticAuditAdmission({ ...input, now: retryAt })).toEqual({ kind: 'ready' });
  expect(
    automaticAuditAdmission({
      ...input,
      dispatches: input.dispatches.filter(({ dispatchedAt }) => dispatchedAt > now - hourMs),
    }),
  ).toEqual({
    kind: 'deferred',
    reason: 'budget',
    retryAt: now + hourMs - 20 * 60_000 + 13_000,
  });
});

test('rotates through ready workspaces and skips workspaces that have a cooldown', () => {
  const input = {
    workspaceIds: ['gamma', 'alpha', 'beta'],
    now: 50_000,
    limits,
    dispatches: [dispatch('beta', 30_000)],
    foregroundActive: false,
    manualPending: false,
  };

  expect(selectAutomaticAudit({ ...input, afterWorkspaceId: 'alpha' })).toEqual({
    kind: 'ready',
    workspaceId: 'gamma',
  });
  expect(selectAutomaticAudit({ ...input, afterWorkspaceId: 'gamma' })).toEqual({
    kind: 'ready',
    workspaceId: 'alpha',
  });
  expect(selectAutomaticAudit({ ...input, afterWorkspaceId: 'beta', now: 100_000 })).toEqual({
    kind: 'ready',
    workspaceId: 'gamma',
  });
});

test('returns the earliest wake across dirty workspaces and pauses for foreground or Manual work', () => {
  const input = {
    workspaceIds: ['alpha', 'beta'],
    now: 50_000,
    limits,
    dispatches: [dispatch('alpha', 40_000), dispatch('beta', 20_000)],
    foregroundActive: false,
    manualPending: false,
  };

  expect(selectAutomaticAudit(input)).toEqual({
    kind: 'deferred',
    reason: 'cooldown',
    retryAt: 80_000,
  });
  expect(selectAutomaticAudit({ ...input, manualPending: true })).toEqual({
    kind: 'paused',
    reason: 'manual',
  });
  expect(selectAutomaticAudit({ ...input, manualPending: true, foregroundActive: true })).toEqual({
    kind: 'paused',
    reason: 'foreground',
  });
  expect(selectAutomaticAudit({ ...input, workspaceIds: [] })).toEqual({ kind: 'idle' });
});

test('retains active cooldown entries when the configured duration exceeds a day', () => {
  const now = 3 * dayMs;
  const expired = dispatch('alpha', now - 2 * dayMs);
  const retained = dispatch('alpha', now - 2 * dayMs + 1);
  const dispatches = [expired, retained, dispatch('beta', now - hourMs)];
  const customLimits = continuousAuditLimitsSchema.parse({ cooldownMs: 2 * dayMs });
  const pruned = pruneAutomaticAuditDispatches(dispatches, now, customLimits);

  expect(pruned).toEqual(dispatches.slice(1));
  expect(
    automaticAuditAdmission({
      workspaceId: 'alpha',
      now,
      limits: customLimits,
      dispatches: pruned,
      foregroundActive: false,
      manualPending: false,
    }),
  ).toEqual({ kind: 'deferred', reason: 'cooldown', retryAt: now + 1 });
});
