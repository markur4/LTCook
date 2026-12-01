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
    instructionBudget(message, threadId) {
      if (typeof message !== 'string' || message.length > 300) return;
      const sizes =
        /^Combined user instructions use ([1-9]\d{0,8}) bytes, above the ([1-9]\d{0,8})-byte `project_doc_max_bytes` setting\. The total includes global and thread instructions\. The limit applies only to project files\.$/.exec(
          message,
        );
      if (!sizes) return;
      const reportedBytes = Number(sizes[1]);
      const limitBytes = Number(sizes[2]);
      if (reportedBytes <= limitBytes) return;
      const nativeThreadId =
        typeof threadId === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)
          ? threadId
          : undefined;
      report({ kind: 'instruction-budget', reportedBytes, limitBytes, nativeThreadId });
    },
    sourceDelivery() {
      report({ kind: 'source-delivery' });
    },
    copilotMissing(provider, error, requested, workspaceId) {
      if (provider !== 'copilot') return;
      const message = error instanceof Error ? error.message : error;
      if (
        typeof message === 'string' &&
        /GitHub Copilot CLI was not found|spawn copilot ENOENT/i.test(message)
      ) {
        const scope =
          typeof workspaceId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(workspaceId)
            ? workspaceId
            : undefined;
        report(
          requested
            ? { kind: 'copilot-requested', paseoWorkspaceId: scope }
            : { kind: 'copilot-discovery' },
        );
      }
    },
    copilotLaunched(provider, workspaceId) {
      if (provider !== 'copilot') return;
      const scope =
        typeof workspaceId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(workspaceId)
          ? workspaceId
          : undefined;
      report({ kind: 'copilot-launched', paseoWorkspaceId: scope });
    },
  };
}

export const paseoDaemonDiagnostics = createPaseoDaemonDiagnosticReporter(
  process.env.LTCOOK_RUNTIME_API_URL,
  process.env.LTCOOK_RUNTIME_USER_TOKEN,
);
