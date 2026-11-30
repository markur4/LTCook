import { randomUUID } from 'node:crypto';
import { DaemonConnectionError } from '@getpaseo/client/internal/daemon-client';
import type { PaseoAgentHandle } from '@getpaseo/client';
import { z } from 'zod';
import {
  createPaseoDiagnosticForwarder,
  paseoDiagnosticRequestId,
} from '../shared/paseo-diagnostic-forwarding.mjs';

const durationMs = z.number().finite().nonnegative();
const requestId = z.string().regex(paseoDiagnosticRequestId);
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
  z.strictObject({ kind: z.literal('source-delivery') }),
  z.strictObject({ kind: z.literal('copilot-discovery') }),
  z.strictObject({ kind: z.literal('copilot-requested'), requestId: requestId.optional() }),
  z.strictObject({
    kind: z.literal('timeline'),
    requestId,
    durationMs,
    outcome: z.enum(['slow', 'timeout', 'failed', 'unavailable']),
    deadlineMs: z.number().int().positive().optional(),
  }),
]);

export type PaseoDiagnostic = z.infer<typeof paseoDiagnostic>;
export type PaseoDiagnosticReporter = (observation: PaseoDiagnostic) => void;

export function createPaseoDiagnosticReporter(
  endpoint: string,
  token: string,
): PaseoDiagnosticReporter {
  return createPaseoDiagnosticForwarder(endpoint, token);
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
