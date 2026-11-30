import { z } from 'zod';

const hourMs = 60 * 60 * 1_000;
const dayMs = 24 * hourMs;
const positiveInteger = z.number().int().positive();
const nonnegativeInteger = z.number().int().nonnegative();

export const continuousAuditLimitsSchema = z.strictObject({
  concurrentRequests: positiveInteger.default(1),
  cooldownMs: nonnegativeInteger.default(60_000),
  workspaceRequestsPerHour: positiveInteger.default(6),
  runtimeRequestsPerHour: positiveInteger.default(12),
  runtimeRequestsPerDay: positiveInteger.default(24),
  maxInputTokens: positiveInteger.default(16_384),
  maxOutputTokens: positiveInteger.default(4_096),
});

export type ContinuousAuditLimits = z.infer<typeof continuousAuditLimitsSchema>;
export const defaultContinuousAuditLimits = continuousAuditLimitsSchema.parse({});

export function continuousAuditLimitsFromEnvironment(
  environment: NodeJS.ProcessEnv,
): ContinuousAuditLimits {
  const configured = (key: string) => {
    const value = environment[`LTCOOK_INSTRUCTION_AUDIT_${key}`];
    return value === undefined ? undefined : Number(value);
  };
  return continuousAuditLimitsSchema.parse({
    concurrentRequests: configured('CONCURRENT_REQUESTS'),
    cooldownMs: configured('COOLDOWN_MS'),
    workspaceRequestsPerHour: configured('WORKSPACE_REQUESTS_PER_HOUR'),
    runtimeRequestsPerHour: configured('RUNTIME_REQUESTS_PER_HOUR'),
    runtimeRequestsPerDay: configured('RUNTIME_REQUESTS_PER_DAY'),
    maxInputTokens: configured('MAX_INPUT_TOKENS'),
    maxOutputTokens: configured('MAX_OUTPUT_TOKENS'),
  });
}

export const automaticAuditDispatchSchema = z.strictObject({
  id: z.string(),
  workspaceId: z.string(),
  dispatchedAt: nonnegativeInteger,
  usage: z.strictObject({ input: nonnegativeInteger, output: nonnegativeInteger }).optional(),
});

export type AutomaticAuditDispatch = z.infer<typeof automaticAuditDispatchSchema>;

interface SchedulingContext {
  now: number;
  dispatches: readonly AutomaticAuditDispatch[];
  limits: ContinuousAuditLimits;
  foregroundActive: boolean;
  manualPending: boolean;
}

type Paused = { kind: 'paused'; reason: 'foreground' | 'manual' };
type Deferred = { kind: 'deferred'; reason: 'cooldown' | 'budget'; retryAt: number };
type Admission = { kind: 'ready' } | Paused | Deferred;

function windowRetryAt(dispatchTimes: readonly number[], limit: number, window: number): number {
  const oldestBlocking = dispatchTimes[dispatchTimes.length - limit];
  return oldestBlocking === undefined ? 0 : oldestBlocking + window;
}

/** An admitted request consumes a slot at dispatch, even if it never returns usage. */
export function automaticAuditAdmission(
  input: SchedulingContext & { workspaceId: string },
): Admission {
  if (input.foregroundActive) return { kind: 'paused', reason: 'foreground' };
  if (input.manualPending) return { kind: 'paused', reason: 'manual' };

  const { dispatches, workspaceId, now, limits } = input;
  const runtimeDay = dispatches
    .map(({ dispatchedAt }) => dispatchedAt)
    .filter((time) => time > now - dayMs)
    .sort((first, second) => first - second);
  const runtimeHour = runtimeDay.filter((time) => time > now - hourMs);
  const workspaceTimes = dispatches
    .filter((entry) => entry.workspaceId === workspaceId)
    .map(({ dispatchedAt }) => dispatchedAt)
    .sort((first, second) => first - second);
  const workspaceHour = workspaceTimes.filter((time) => time > now - hourMs);
  const lastWorkspaceDispatch = workspaceTimes.at(-1);
  const cooldownUntil =
    lastWorkspaceDispatch === undefined ? 0 : lastWorkspaceDispatch + limits.cooldownMs;
  const budgetUntil = Math.max(
    windowRetryAt(workspaceHour, limits.workspaceRequestsPerHour, hourMs),
    windowRetryAt(runtimeHour, limits.runtimeRequestsPerHour, hourMs),
    windowRetryAt(runtimeDay, limits.runtimeRequestsPerDay, dayMs),
  );
  const retryAt = Math.max(cooldownUntil, budgetUntil);
  return retryAt > now
    ? { kind: 'deferred', reason: budgetUntil > now ? 'budget' : 'cooldown', retryAt }
    : { kind: 'ready' };
}

/** Select the next runnable workspace in rotation, or the first timed wake needed. */
export function selectAutomaticAudit(
  input: SchedulingContext & { workspaceIds: readonly string[]; afterWorkspaceId?: string },
): { kind: 'ready'; workspaceId: string } | Paused | Deferred | { kind: 'idle' } {
  const ordered = [...input.workspaceIds].sort();
  const cursor = input.afterWorkspaceId;
  const first = cursor === undefined ? 0 : ordered.findIndex((id) => id > cursor);
  const start = Math.max(first, 0);
  let earliest: Deferred | undefined;
  for (const workspaceId of [...ordered.slice(start), ...ordered.slice(0, start)]) {
    const admission = automaticAuditAdmission({ ...input, workspaceId });
    if (admission.kind === 'ready') return { kind: 'ready', workspaceId };
    if (admission.kind === 'paused') return admission;
    if (!earliest || admission.retryAt < earliest.retryAt) earliest = admission;
  }
  return earliest ?? { kind: 'idle' };
}

export function pruneAutomaticAuditDispatches(
  dispatches: readonly AutomaticAuditDispatch[],
  now: number,
  limits = defaultContinuousAuditLimits,
): AutomaticAuditDispatch[] {
  const oldest = now - Math.max(dayMs, limits.cooldownMs);
  return dispatches.filter(({ dispatchedAt }) => dispatchedAt > oldest);
}
