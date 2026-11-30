import { randomUUID } from 'node:crypto';
import type { PaseoDiagnostic } from '../paseo-plugin/shared/paseo-diagnostics.js';
import type { DiagnosticEvent } from './telemetry.js';

export function paseoDiagnosticEvent(observation: PaseoDiagnostic): DiagnosticEvent {
  const base = {
    component: 'paseo',
    source: 'paseo',
    severity: 'warn',
    operationId: ('requestId' in observation && observation.requestId) || randomUUID(),
  } as const;
  switch (observation.kind) {
    case 'handler-slow':
      return {
        ...base,
        code: 'paseo.handler.slow',
        operation: observation.operation,
        durationMs: observation.durationMs,
        message: 'The Paseo handler ran slowly. Its reply outcome is unknown.',
      };
    case 'source-delivery':
      return {
        ...base,
        code: 'paseo.source.delivery',
        operation: 'source_frame_delivery',
        message: 'Paseo could not deliver a source frame. No request identity was available.',
      };
    case 'copilot-discovery':
      return {
        ...base,
        code: 'paseo.copilot.unavailable',
        operation: 'copilot_discovery',
        message: 'Paseo provider discovery could not find the optional GitHub Copilot CLI.',
      };
    case 'copilot-requested':
      return {
        ...base,
        code: 'paseo.copilot.configuration',
        operation: 'copilot_launch',
        outcome: 'blocked',
        message: 'GitHub Copilot was requested. Install its CLI or select another provider.',
      };
    case 'timeline': {
      const outcome = observation.outcome;
      return {
        ...base,
        code: `paseo.timeline.${outcome}`,
        operation: 'fetch_agent_timeline_request',
        durationMs: observation.durationMs,
        ...(outcome === 'timeout'
          ? {
              outcome: 'failure',
              context: { progressDeadlineMs: observation.deadlineMs },
              message: 'The connected Paseo timeline request exceeded its reply deadline.',
            }
          : outcome === 'slow'
            ? { outcome: 'success', message: 'The Paseo timeline reply arrived slowly.' }
            : {
                message:
                  outcome === 'unavailable'
                    ? 'No definitive Paseo timeline reply deadline was observed.'
                    : 'The Paseo timeline request failed without an observed reply deadline.',
              }),
      };
    }
  }
}
