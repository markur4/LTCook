export const paseoDiagnosticRequestId =
  /^ltcook-diag-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const maxQueued = 64;

export function createPaseoDiagnosticForwarder(endpoint, token) {
  const pending = [];
  let scheduled = false;
  async function flush() {
    const observations = pending.splice(0, 16);
    try {
      if (observations.length)
        await fetch(new URL('/v1/diagnostics/paseo', endpoint), {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ observations }),
          signal: AbortSignal.timeout(2_000),
        });
    } catch {
      // > Diagnostic delivery is best-effort and never reports its own failures.
    } finally {
      if (pending.length) setImmediate(() => void flush());
      else scheduled = false;
    }
  }
  return (observation) => {
    if (!endpoint || !token || pending.length >= maxQueued) return;
    pending.push(observation);
    if (!scheduled) {
      scheduled = true;
      setImmediate(() => void flush());
    }
  };
}

const observedHandlers = new Set([
  'fetch_agent_timeline_request',
  'plugin.rpc.invoke.request',
  'agent.provider_subagents.list.request',
  'list_commands_request',
  'checkout_status_request',
]);
export function createPaseoDaemonDiagnosticReporter(endpoint, token) {
  const report = createPaseoDiagnosticForwarder(endpoint, token);
  return {
    slowHandler(operation, durationMs, requestId) {
      if (!observedHandlers.has(operation)) return;
      report({
        kind: 'handler-slow',
        operation,
        durationMs,
        requestId: paseoDiagnosticRequestId.test(requestId) ? requestId : undefined,
      });
    },
    sourceDelivery() {
      report({ kind: 'source-delivery' });
    },
    copilotMissing(provider, error, requested) {
      if (provider !== 'copilot') return;
      const message = error instanceof Error ? error.message : error;
      if (
        typeof message === 'string' &&
        /GitHub Copilot CLI was not found|spawn copilot ENOENT/i.test(message)
      )
        report({ kind: requested ? 'copilot-requested' : 'copilot-discovery' });
    },
  };
}

export const paseoDaemonDiagnostics = createPaseoDaemonDiagnosticReporter(
  process.env.LTCOOK_RUNTIME_API_URL,
  process.env.LTCOOK_RUNTIME_USER_TOKEN,
);
