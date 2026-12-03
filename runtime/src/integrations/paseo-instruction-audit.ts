import path from 'node:path';
import type { PaseoApi } from '@getpaseo/client';
import type { AgentBackend } from '../workflow-api/index.js';
import { redactDiagnosticText, type Telemetry } from '../diagnostics/telemetry.js';
import { InstructionAuditService } from '../services/instruction-audit/service.js';
import { InstructionAuditState } from '../services/instruction-audit/state.js';
import { continuousAuditLimitsFromEnvironment } from '../services/instruction-audit/scheduler.js';
import {
  resolveAuditWorkspaceSources,
  resolveInstructionSources,
} from '../services/instruction-audit/sources.js';
import { DELIVER_TOOL_NAME } from '../tools/deliver.js';
import { INSPECT_TOOL_NAME } from '../tools/workspace-tools.js';
import type { createPaseoCatalog } from './paseo.js';

type CatalogOptions = Parameters<typeof createPaseoCatalog>[0];
type CatalogBinding = Pick<
  ReturnType<typeof createPaseoCatalog>,
  'catalog' | 'resolveAuditSession'
>;

export async function startPaseoInstructionAudit(
  input: CatalogOptions &
    CatalogBinding & {
      backend: Pick<AgentBackend, 'subscribeLifecycle'>;
      stateDirectory: string;
      telemetry: Pick<Telemetry, 'record' | 'log'>;
      restartAvailable: boolean;
      foregroundAllowed: () => Promise<boolean>;
    },
) {
  const {
    api,
    appRoot,
    backend,
    catalog,
    environment,
    foregroundAllowed,
    resolveAuditSession,
    restartAvailable,
    runtime,
    stateDirectory,
    teams,
    teamSelection,
    telemetry,
    tools,
  } = input;
  const audit = new InstructionAuditService({
    session: resolveAuditSession,
    globalSources: () =>
      resolveInstructionSources({ appRoot, environment, teams, selectTeam: () => false }),
    captureCatalog: (scope, source) => catalog.auditCapture(scope, source),
    state: new InstructionAuditState(path.join(stateDirectory, 'instruction-audit.json')),
    continuous: continuousAuditLimitsFromEnvironment(environment),
    foregroundAllowed,
    environment,
    tools: new Set([
      ...tools.definitions
        .map(({ name }) => name)
        .filter((name) => name !== INSPECT_TOOL_NAME && name !== DELIVER_TOOL_NAME),
      'ltcook_team',
      ...(restartAvailable ? ['ltcook_restart'] : []),
    ]),
    record: (event) => telemetry.record(event),
    async workspace(id) {
      const native = await api.workspaces.ref(id).refresh();
      const directory = native?.workspaceDirectory ?? native?.projectRootPath;
      if (!directory || native?.internal || native?.archivingAt) return;
      return resolveAuditWorkspaceSources({
        id,
        directory,
        appRoot,
        environment,
        teams,
        listTeamIds: (root) =>
          new Set(runtime.listSessions(root).flatMap(({ teamId }) => (teamId ? [teamId] : []))),
        teamSelection,
      });
    },
  });
  let closed = false;
  let detachAgents: (() => void) | undefined;
  let detachWorkspaces: (() => void) | undefined;
  let workspaceSubscription: Awaited<ReturnType<PaseoApi['workspaces']['list']>>['subscription'];
  const disconnect = async () => {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => detachAgents?.()),
      Promise.resolve().then(() => detachWorkspaces?.()),
      Promise.resolve().then(() => workspaceSubscription?.release()),
    ]);
    results.push(...(await Promise.allSettled([audit.close()])));
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length) throw new AggregateError(failures, 'Instruction Audit shutdown failed.');
  };
  let closing: Promise<void> | undefined;
  const close = () => {
    closed = true;
    return (closing ??= disconnect());
  };
  try {
    audit.start();
    detachAgents = backend.subscribeLifecycle?.((agentId) => {
      if (closed) return;
      catalog.invalidate({ kind: 'agent', agentId });
      audit.foregroundChanged();
    });
    detachWorkspaces = api.workspaces.subscribe((event) => {
      if (closed) return;
      catalog.invalidate();
      audit.workspaceChanged(event?.kind === 'upsert' ? event.workspace.id : undefined);
    });
    void api.workspaces.list({ subscribe: {} }).then(
      ({ subscription }) => {
        if (closed) void subscription?.release().catch(() => undefined);
        else workspaceSubscription = subscription;
      },
      (error: unknown) => {
        if (!closed) {
          void telemetry
            .log('warn', 'instruction-audit.workspace-events-unavailable', {
              message:
                error instanceof Error
                  ? redactDiagnosticText(error.message)
                  : 'Unknown workspace subscription failure',
            })
            .catch(() => undefined);
        }
      },
    );
    return { audit, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
