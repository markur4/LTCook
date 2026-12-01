import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DaemonConnectionError } from '@getpaseo/client/internal/daemon-client';
import type { PaseoAgentHandle } from '@getpaseo/client';
import { z } from 'zod';
import {
  createPaseoDiagnosticForwarder,
  paseoDiagnosticRequestId,
} from '../shared/paseo-diagnostic-forwarding.mjs';

const durationMs = z.number().finite().nonnegative();
const requestId = z.string().regex(paseoDiagnosticRequestId);
const workspaceId = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
const activityWindowMs = 5 * 60_000;
const activitySlowMs = 2_000;
export const paseoDiagnostic = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('handler-slow'),
    operation: z.enum([
      'fetch_agent_timeline_request',
      'plugin.rpc.invoke.request',
      'agent.provider_subagents.list.request',
      'list_commands_request',
      'checkout_status_request',
    ]),
    requestId: requestId.optional(),
    durationMs,
  }),
  z
    .strictObject({
      kind: z.literal('instruction-budget'),
      reportedBytes: z.number().int().positive().max(999_999_999),
      limitBytes: z.number().int().positive().max(999_999_999),
      nativeThreadId: z.guid().optional(),
    })
    .refine(({ reportedBytes, limitBytes }) => reportedBytes > limitBytes),
  z
    .strictObject({
      kind: z.literal('activity-timeline-window'),
      producerId: z.uuid(),
      paseoWorkspaceId: workspaceId.optional(),
      windowStartedAt: z.number().int().nonnegative(),
      requestCount: z.number().int().positive(),
      slowCount: z.number().int().nonnegative(),
      complete: z.boolean(),
    })
    .refine(
      ({ windowStartedAt, requestCount, slowCount }) =>
        windowStartedAt % activityWindowMs === 0 && slowCount <= requestCount,
    ),
  z.strictObject({ kind: z.literal('source-delivery') }),
  z.strictObject({ kind: z.literal('copilot-discovery') }),
  z.strictObject({
    kind: z.enum(['copilot-requested', 'copilot-launched']),
    paseoWorkspaceId: workspaceId.optional(),
  }),
  z.strictObject({
    kind: z.literal('timeline'),
    requestId,
    durationMs,
    outcome: z.enum(['slow', 'timeout', 'failed', 'unavailable']),
    deadlineMs: z.number().int().positive().optional(),
  }),
]);

export type PaseoDiagnostic = z.infer<typeof paseoDiagnostic>;
export type PaseoDiagnosticReporter = ((observation: PaseoDiagnostic) => void) & {
  recordActivityTimeline?: (workspaceId: string | null | undefined, durationMs: number) => void;
};

export function createActivityTimelineWindows(
  report: PaseoDiagnosticReporter,
  now = Date.now,
): NonNullable<PaseoDiagnosticReporter['recordActivityTimeline']> {
  const producerId = randomUUID();
  const firstObservation = now();
  const windows = new Map<string | undefined, { requestCount: number; slowCount: number }>();
  let windowStartedAt: number | undefined;
  let timer: AbortController | undefined;

  function finish() {
    timer?.abort();
    timer = undefined;
    if (windowStartedAt === undefined) return;
    for (const [paseoWorkspaceId, counts] of windows) {
      report({
        kind: 'activity-timeline-window',
        producerId,
        paseoWorkspaceId,
        windowStartedAt,
        ...counts,
        complete: paseoWorkspaceId !== undefined && windowStartedAt >= firstObservation,
      });
    }
    windows.clear();
    windowStartedAt = undefined;
  }

  return (selectedWorkspaceId, durationMs) => {
    const currentTime = now();
    const start = Math.floor(currentTime / activityWindowMs) * activityWindowMs;
    if (windowStartedAt !== undefined && start !== windowStartedAt) finish();
    if (windowStartedAt === undefined) {
      windowStartedAt = start;
      const scheduled = new AbortController();
      timer = scheduled;
      void delay(start + activityWindowMs - currentTime, undefined, {
        signal: scheduled.signal,
        ref: false,
      }).then(
        () => {
          if (timer === scheduled) finish();
        },
        () => {},
      );
    }
    const selected = workspaceId.safeParse(selectedWorkspaceId);
    const scope = selected.success ? selected.data : undefined;
    let counts = windows.get(scope);
    if (!counts) {
      if (windows.size >= 64) return;
      counts = { requestCount: 0, slowCount: 0 };
      windows.set(scope, counts);
    }
    counts.requestCount++;
    if (durationMs > activitySlowMs) counts.slowCount++;
  };
}

export function createPaseoDiagnosticReporter(
  endpoint: string,
  token: string,
): PaseoDiagnosticReporter {
  const report: PaseoDiagnosticReporter = createPaseoDiagnosticForwarder(endpoint, token);
  report.recordActivityTimeline = createActivityTimelineWindows(report);
  return report;
}

type Refetch = PaseoAgentHandle['timeline']['refetch'];

export async function observePaseoTimeline(
  timeline: Pick<PaseoAgentHandle['timeline'], 'refetch'>,
  options: Parameters<Refetch>[0],
  report?: PaseoDiagnosticReporter,
  context?: { signal?: AbortSignal; internal?: boolean; connected?: () => boolean },
): ReturnType<Refetch> {
  if (!report || context?.internal) return timeline.refetch(options);
  // > The pinned SDK preserves explicit IDs in fetch_agent_timeline_request.
  const requestedId = options?.requestId ?? `ltcook-diag-${randomUUID()}`;
  const requestId = paseoDiagnosticRequestId.test(requestedId)
    ? requestedId
    : `ltcook-diag-${randomUUID()}`;
  const connectedAtSend = context?.connected?.() === true;
  const started = performance.now();
  function record(outcome: 'slow' | 'timeout' | 'failed' | 'unavailable', deadlineMs?: number) {
    if (context?.signal?.aborted) return;
    try {
      report!({
        kind: 'timeline',
        requestId,
        durationMs: Math.round(performance.now() - started),
        outcome,
        deadlineMs,
      });
    } catch {
      // > Reporting cannot change the result of the observed request.
    }
  }
  try {
    const result = await timeline.refetch({ ...options, requestId: requestedId });
    if (result.error) record('failed');
    else if (performance.now() - started >= 500) record('slow');
    return result;
  } catch (error) {
    if (error instanceof DaemonConnectionError) {
      // > The SDK uses the same error code when the outbound connection wait times out.
      const deadline =
        error.code === 'DAEMON_REQUEST_TIMEOUT'
          ? /^Timeout waiting for message \(([1-9]\d*)ms\)$/.exec(error.message)?.[1]
          : undefined;
      if (deadline && connectedAtSend && context?.connected?.() === true)
        record('timeout', Number(deadline));
      else record('unavailable');
    } else {
      record('failed');
    }
    throw error;
  }
}
