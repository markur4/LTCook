import type { Telemetry } from '../diagnostics/telemetry.js';
import { paseoDiagnosticEvent } from '../diagnostics/paseo.js';
import { paseoDiagnostic } from '../paseo-plugin/server/paseo-diagnostics.js';
import type { BugScanService } from '../services/bugscan.js';
import type { BugFixService } from '../services/bugfix.js';
import type { BugFixAuthorization } from '../core/bugfix-authorization.js';
import type { createBugHunterIssueReporter } from '../services/bughunter-issues.js';
import type { BugScanActivity } from './runtime-activity.js';
import process from 'node:process';
import { once } from 'node:events';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { RuntimeActor, RuntimeController } from '../workflow-api/index.js';
import { canonicalWorkspace } from '../core/workspace.js';
import { handleAuditRoute, isAuditRoute } from './runtime-audit-routes.js';
import type { InstructionAuditService } from '../services/instruction-audit/service.js';
import {
  handleCatalogRoute,
  isCatalogRoute,
  type AcceptCatalogObservation,
} from './runtime-catalog-routes.js';
import type { CatalogService } from '../services/catalog/service.js';
import type { EvalRunService } from '../evals/service.js';
import type { PaseoHost } from './paseo.js';
import type { PaseoApi } from '@getpaseo/client';
import { createToolOutputRuntime, type ToolOutputDependencies } from './tool-output-runtime.js';
import type { PaseoWorkspaceServices } from './paseo-workspace-services.js';
import type { ConversationRecords } from '../session-memory/conversation.js';
import {
  subagentLifecycleArchiveRequest,
  subagentLifecycleListRequest,
  subagentLifecycleResponse,
} from '../paseo-plugin/shared/activity.js';
import type { MemoryScope, MemoryTaskContext } from '../session-memory/units.js';
import type { PastedDocuments } from '../session-memory/pasted-documents.js';
import type { WorkspaceMcp } from './mcp.js';
import { handleActivityRoute, isActivityRoute, type ActivityServices } from './runtime-activity.js';
import { handleToolRoute, isToolRoute } from './runtime-tool-routes.js';
import {
  handleSessionRoute,
  isSessionRoute,
  SESSION_OPEN_PATH,
  type PrepareSession,
} from './runtime-session-routes.js';
import type { SessionActivation } from './session-activation.js';
import type { ToolCatalog } from '../tools/catalog.js';
import type { SessionWorktrees } from './session-worktrees.js';
import {
  WorkflowControlCommandSchema,
  WorkflowControlStateSchema,
} from '../paseo-plugin/shared/workflow.js';
import { z } from 'zod';
import type { ResolvedModel } from '../models/aliases.js';
import type { ModelAliasSettings } from './model-alias-settings.js';
import {
  ModelAliasSettingsEditSchema,
  ModelAliasSettingsReadSchema,
  ModelCatalogRequestSchema,
  type ModelCatalogRequest,
  type ModelCatalogResponse,
} from '@ltcook/model-contracts';
import {
  EvalDeleteRequestSchema,
  EvalRunIdSchema,
  EvalStartRequestSchema,
  EvalStatusRequestSchema,
} from '../evals/contracts.js';
export interface RuntimeLifecycleIdentity {
  instanceId: string;
  deploymentRoot: string;
  databasePath: string;
  paseoListen: string;
  backendLogPath: string | null;
  paseoLogPath: string;
  telemetryLogPath: string;
  buildFingerprint?: string;
  idleRestart?: boolean;
}

import type { OriginalOutputRequest } from './tool-output-retrieval.js';

const codexProjectionPath = '/v1/tool-output-compression/codex';
const modelSelectionRequest = ModelCatalogRequestSchema.extend({
  workspaceRoot: z.string().min(1),
  alias: z.string().optional(),
  reasoning: z.string().optional(),
});

const paseoDiagnosticsRequest = z.strictObject({
  observations: z.array(paseoDiagnostic).min(1).max(16),
});

const worktreeRequest = z.object({
  nativeAgentId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  observe: z.boolean().optional(),
});

export interface EvaluationExecutionScope {
  sessionId: string;
  passId: string;
}

function equalToken(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function agentBearer(secret: string, nativeAgentId: string): string {
  return createHmac('sha256', secret).update(nativeAgentId).digest('base64url');
}

interface RuntimeApiServices {
  activity?: ActivityServices;
  worktrees?: SessionWorktrees;
}

async function streamSessionState(
  worktrees: SessionWorktrees,
  watchKey: string,
  response: ServerResponse,
  shutdown: AbortSignal,
  read: (signal: AbortSignal) => Promise<unknown> | unknown,
  fallback: object,
  refreshInterval?: number,
): Promise<void> {
  const connection = new AbortController();
  const closed = () => connection.abort();
  response.once('close', closed);
  if (response.destroyed) closed();
  const signal = AbortSignal.any([connection.signal, shutdown]);
  let changed = true;
  let resume: (() => void) | undefined;
  const stop = worktrees.observe(watchKey, () => {
    changed = true;
    resume?.();
  });
  try {
    if (signal.aborted) return;
    response.writeHead(200, {
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-store',
    });
    let lastFrame: string | undefined;
    while (!signal.aborted) {
      changed = false;
      const snapshot = await Promise.resolve()
        .then(() => read(AbortSignal.any([signal, AbortSignal.timeout(3500)])))
        .catch(() => undefined);
      if (signal.aborted) break;
      const frame = JSON.stringify(snapshot ?? fallback);
      if (frame !== lastFrame) {
        lastFrame = frame;
        if (!response.write(`${frame}\n`)) await once(response, 'drain', { signal });
      }
      if (changed) continue;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resume = undefined;
          resolve();
        };
        const timer =
          refreshInterval === undefined ? undefined : setTimeout(finish, refreshInterval);
        signal.addEventListener('abort', finish, { once: true });
        resume = finish;
        if (signal.aborted || changed) finish();
      });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    stop();
    response.off('close', closed);
    if (!response.destroyed) response.end();
  }
}

function readWorkflowState(
  runtime: RuntimeController | undefined,
  input: { nativeAgentId: string; workspaceRoot: string; sessionId?: string },
) {
  const sessionId = runtime?.managedSessionForAgent(input.nativeAgentId);
  if (!runtime || !sessionId || (input.sessionId !== undefined && input.sessionId !== sessionId))
    return;
  const snapshot = runtime.snapshot(sessionId);
  const leader = snapshot.members.find(
    ({ member }) => member.key === snapshot.definition.leaderKey,
  )?.binding;
  if (
    !snapshot.sessionMode ||
    leader?.state !== 'bound' ||
    leader.nativeAgentId !== input.nativeAgentId ||
    leader.workspaceRoot !== canonicalWorkspace(input.workspaceRoot)
  )
    return;
  const plan = snapshot.planning.find(({ id }) => id === snapshot.workflow?.planId);
  const approval = snapshot.approvals.findLast(
    ({ scope }) =>
      scope.action === 'plan.execute' &&
      scope.resourceId === plan?.id &&
      scope.revision === plan?.revision,
  );
  return WorkflowControlStateSchema.parse({
    sessionId,
    leaderAgentId: input.nativeAgentId,
    sessionMode: snapshot.sessionMode,
    blockingDecisions: snapshot.decisions.filter(
      ({ planId, blocking, answer }) => planId === plan?.id && blocking && answer === undefined,
    ),
    canRevise: plan?.stage === 'awaiting-approval' || plan?.stage === 'rejected',
    presentationId: plan?.presentationId,
    canContinue: plan?.stage === 'preparing' && plan.preparationOnly === true,
    goal: snapshot.goal,
    workflow: snapshot.workflow,
    approval:
      plan?.stage === 'approved'
        ? approval?.decision === 'approved'
          ? 'approved'
          : 'revoked'
        : plan?.stage === 'awaiting-approval'
          ? 'pending'
          : plan?.stage === 'rejected'
            ? 'rejected'
            : 'none',
    activePasses: snapshot.passes.filter(
      ({ id, status }) => status === 'running' && plan?.passIds?.includes(id),
    ),
  });
}

export class RuntimeApi {
  private toolOutput?: ReturnType<typeof createToolOutputRuntime>;

  setToolOutputHost(api: PaseoApi, dependencies?: ToolOutputDependencies): void {
    this.toolOutput ??= createToolOutputRuntime(this.environment, dependencies);
    this.toolOutput.attach(api);
  }
  private server: Server | undefined;
  private memory?: ConversationRecords;
  private memoryContext?: (
    agentId: string,
  ) => { scope?: MemoryScope; task?: MemoryTaskContext } | undefined;
  private pastedDocuments?: PastedDocuments;
  private providerSubagents?: PaseoHost['listProviderSubagents'];
  private subagentWorkspace?: (parentAgentId: string) => Promise<string | null>;
  private workspaceServices?: PaseoWorkspaceServices;
  private paseoDiagnosticWrites = 0;

  setWorkspaceServices(service: PaseoWorkspaceServices): void {
    this.workspaceServices = service;
  }

  setProviderSubagents(list: PaseoHost['listProviderSubagents']): void {
    this.providerSubagents = list;
  }

  setSubagentWorkspaceLookup(lookup: (parentAgentId: string) => Promise<string | null>): void {
    this.subagentWorkspace = lookup;
  }

  private runtime: RuntimeController | undefined;
  private prepareSession?: PrepareSession;
  setPrepareSessionHandler(handler: PrepareSession): void {
    this.prepareSession = handler;
  }
  private modelSelection:
    | {
        catalog(input: ModelCatalogRequest): ModelCatalogResponse | Promise<ModelCatalogResponse>;
        resolve(input: z.infer<typeof modelSelectionRequest>): Promise<ResolvedModel>;
      }
    | undefined;
  setModelSelectionHandlers(handlers: NonNullable<RuntimeApi['modelSelection']>): void {
    this.modelSelection = handlers;
  }

  private modelAliasSettings?: Pick<ModelAliasSettings, 'read' | 'edit'>;
  setModelAliasSettings(handlers: NonNullable<RuntimeApi['modelAliasSettings']>): void {
    this.modelAliasSettings = handlers;
  }
  private lifecycle: RuntimeLifecycleIdentity | undefined;
  private shutdown: (() => Promise<void>) | undefined;
  private reserveIdleRestart?: PaseoHost['reserveIdleRestart'];
  private reservingIdleRestart = false;
  private stopping = false;
  private readonly shutdownController = new AbortController();
  private workspaceMcp: WorkspaceMcp | undefined;
  private workspaceTools: ToolCatalog | undefined;
  setConversationRecords(memory: ConversationRecords, context?: RuntimeApi['memoryContext']): void {
    this.memory = memory;
    this.memoryContext = context;
  }

  setPastedDocuments(documents: PastedDocuments): void {
    this.pastedDocuments = documents;
  }

  setWorkspaceMcp(mcp: WorkspaceMcp): void {
    this.workspaceMcp = mcp;
  }
  setWorkspaceTools(catalog: ToolCatalog): void {
    this.workspaceTools = catalog;
  }
  private evals: EvalRunService | undefined;
  private instructionAudit?: InstructionAuditService;
  private catalog?: { service: CatalogService; acceptObservation?: AcceptCatalogObservation };
  private bugScan?: BugScanActivity;
  private bugHunterModelGate?: (sessionId: string, nativeAgentId: string) => boolean;
  private bugFix?: {
    authorization: BugFixAuthorization;
    service: BugFixService;
    issueReporter: ReturnType<typeof createBugHunterIssueReporter>;
  };
  private evaluationObserver:
    | ((agentId: string, value: Record<string, unknown>) => EvaluationExecutionScope | void)
    | undefined;
  setEvaluationObserver(
    observer: (agentId: string, value: Record<string, unknown>) => EvaluationExecutionScope | void,
  ): void {
    this.evaluationObserver = observer;
  }
  constructor(
    runtime: RuntimeController | undefined,
    private readonly secret: string,
    private readonly listenAddress: string,
    private readonly activation: SessionActivation,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly telemetry?: Telemetry,
    private readonly services: RuntimeApiServices = {},
  ) {
    this.runtime = runtime;
    const activity = services.activity;
    if (activity) activity.colgrep.setIndexingEnabled(activity.preferences.enabled('rag-index'));
  }

  async retrieveCodexOutput(
    agentId: string,
    cwd: string,
    input: OriginalOutputRequest,
    signal: AbortSignal,
  ) {
    if (!this.runtime || !this.toolOutput || this.stopping)
      return 'Original output is unavailable under the current authorization.';
    return this.toolOutput.retrieveCodex(this.runtime, agentId, cwd, input, signal);
  }

  setRuntime(runtime: RuntimeController): void {
    this.runtime = runtime;
  }
  setInstructionAudit(service: InstructionAuditService): void {
    this.instructionAudit = service;
  }
  setCatalog(service: CatalogService, acceptObservation?: AcceptCatalogObservation): void {
    this.catalog = { service, acceptObservation };
  }

  setEval(service: EvalRunService): void {
    this.evals = service;
  }

  setBugScan(
    service: BugScanService,
    scope: string,
    hasEditableCheckout: boolean,
    conversations?: BugScanActivity['conversations'],
    mode?: BugScanActivity['mode'],
    readIssuePublications?: BugScanActivity['readIssuePublications'],
  ): void {
    this.bugScan = {
      service,
      scope,
      hasEditableCheckout,
      conversations,
      mode,
      readIssuePublications,
    };
  }

  setBugFixSetupBlocker(reason: string): void {
    if (this.bugScan) this.bugScan.fixSetupBlocker = reason;
  }

  setBugHunterModelGate(gate: (sessionId: string, nativeAgentId: string) => boolean): void {
    this.bugHunterModelGate = gate;
  }

  setBugFix(bugFix: NonNullable<RuntimeApi['bugFix']>): void {
    this.bugFix = bugFix;
  }
  setLifecycle(
    identity: RuntimeLifecycleIdentity,
    shutdown: () => Promise<void>,
    reserveIdleRestart?: PaseoHost['reserveIdleRestart'],
  ): void {
    this.lifecycle = { ...identity, ...(reserveIdleRestart && { idleRestart: true }) };
    this.shutdown = shutdown;
    this.reserveIdleRestart = reserveIdleRestart;
  }
  private async canStopWhenIdle(response: ServerResponse): Promise<boolean> {
    const reserve = this.reserveIdleRestart;
    if (!reserve) {
      response.writeHead(503).end('{"error":"Paseo idle reservations are unavailable"}');
      return false;
    }
    this.reservingIdleRestart = true;
    try {
      const reservation = await reserve();
      if (reservation.status === 'busy') {
        response.writeHead(423).end(JSON.stringify(reservation));
        return false;
      }

      let committed = false;
      let resumeObservations: (() => void) | undefined;
      try {
        if (response.destroyed) return false;
        if (!this.stopping) resumeObservations = await this.memory?.suspendObservations();
        if (response.destroyed) return false;
        if (this.stopping) {
          response.writeHead(503).end('{"error":"LTCook runtime is stopping"}');
          return false;
        }
        const result = await reservation.commit();
        if (result.status === 'busy') {
          response.writeHead(423).end(JSON.stringify(result));
          return false;
        }
        committed = true;
        return true;
      } finally {
        if (!committed) {
          await reservation.release().catch(() => undefined);
          resumeObservations?.();
        }
      }
    } catch {
      if (!response.destroyed) {
        response.writeHead(503).end('{"error":"Paseo could not confirm the idle reservation"}');
      }
      return false;
    } finally {
      this.reservingIdleRestart = false;
    }
  }

  beginShutdown(): void {
    this.stopping = true;
    this.shutdownController.abort();
  }
  async listen(): Promise<string> {
    const [host, rawPort] = this.listenAddress.startsWith('[')
      ? [
          this.listenAddress.slice(1, this.listenAddress.indexOf(']')),
          this.listenAddress.slice(this.listenAddress.indexOf(']') + 2),
        ]
      : this.listenAddress.split(':');
    const port = Number(rawPort);
    if (
      !host ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      (host !== '127.0.0.1' && host !== '::1')
    )
      throw new Error('LTCOOK_API_LISTEN must be a loopback address with an explicit port');
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === 'string')
      throw new Error('Runtime API failed to bind a local TCP socket');
    return `http://${host.includes(':') ? `[${host}]` : host}:${address.port}`;
  }
  private async handle(
    request: IncomingMessage,
    response: import('node:http').ServerResponse,
  ): Promise<void> {
    if (request.url === '/mcp') {
      if (this.stopping || !this.workspaceMcp) response.writeHead(503).end();
      else await this.workspaceMcp.handle(request, response);
      return;
    }
    const operation = (
      {
        '/v1/team/catalog': 'team.catalog',
        '/v1/session/open': 'session.open',
        '/v1/session/prepare': 'leader.adopt',
        '/v1/snapshot': 'panel.refresh',
      } as Record<string, string>
    )[request.url ?? ''];
    const telemetry = this.telemetry;
    if (operation && telemetry) {
      const started = process.hrtime.bigint();
      let recorded = false;
      const finish = () => {
        if (recorded) return;
        recorded = true;
        telemetry.duration(
          operation,
          Number(process.hrtime.bigint() - started) / 1e6,
          'runtime-api',
        );
      };
      response.once('finish', finish);
      response.once('close', finish);
    }
    response.setHeader('content-type', 'application/json');
    const activityRoute = isActivityRoute(request.url) ? request.url : undefined;
    const toolRoute = isToolRoute(request.url) ? request.url : undefined;
    const sessionRoute = isSessionRoute(request.url) ? request.url : undefined;
    const auditRoute = isAuditRoute(request.url) ? request.url : undefined;
    const catalogRoute = isCatalogRoute(request.url) ? request.url : undefined;
    const isPostRoute =
      activityRoute !== undefined ||
      toolRoute !== undefined ||
      sessionRoute !== undefined ||
      auditRoute !== undefined ||
      catalogRoute !== undefined ||
      [
        '/v1/model/catalog',
        '/v1/tool-output-compression',
        codexProjectionPath,
        '/v1/workflow/native-policy',
        '/v1/model/resolve',
        '/v1/model/aliases/read',
        '/v1/model/aliases/edit',
        '/v1/activity/bughunter-model-request',
        '/v1/activity/bugfix-authorization',
        '/v1/activity/subagent-lifecycle/list',
        '/v1/activity/subagent-lifecycle/archive',
        '/v1/session/worktrees',
        '/v1/session/workflow-state',
        '/v1/runtime/stop',
        '/v1/diagnostics/paseo',
        '/v1/session-memory/observe',
        '/v1/session-memory/paste',
        '/v1/mcp/grant',
        '/v1/mcp/revoke',
        '/v1/evaluation/observe',
        '/v1/evals/start',
        '/v1/evals/status',
        '/v1/evals/list',
        '/v1/evals/report',
        '/v1/evals/cancel',
        '/v1/evals/delete',
      ].includes(request.url ?? '');
    if (
      !(request.method === 'POST' && isPostRoute) &&
      !(request.method === 'GET' && request.url === '/v1/status')
    ) {
      response.writeHead(404).end('{}');
      return;
    }
    const bearer = request.headers.authorization?.startsWith('Bearer ')
      ? request.headers.authorization.slice(7)
      : '';
    if (request.method === 'GET' && request.url === '/v1/status') {
      if (!equalToken(bearer, this.secret)) {
        response.writeHead(401).end('{"error":"unauthorized"}');
        return;
      }
      if (this.stopping || !this.lifecycle || !this.activation.ready) {
        response.writeHead(503).end('{"error":"LTCook runtime is starting or stopping"}');
        return;
      }
      response.writeHead(200).end(JSON.stringify(this.lifecycle));
      return;
    }
    if (
      (request.url === '/v1/runtime/stop' || request.url === '/v1/diagnostics/paseo') &&
      !equalToken(bearer, this.secret)
    ) {
      response.writeHead(401).end('{"error":"user authentication required"}');
      return;
    }
    try {
      const maxBodyLength =
        request.url === '/v1/session-memory/paste'
          ? 2_097_152
          : sessionRoute === SESSION_OPEN_PATH
            ? 1_048_576
            : request.url === '/v1/diagnostics/paseo'
              ? 8_192
              : 64_000;
      let body = '';
      request.setEncoding('utf8');
      for await (const chunk of request) {
        body += chunk;
        if (body.length > maxBodyLength) throw new Error('request too large');
      }
      const parsed: unknown = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('request must be a JSON object');
      }
      if (request.url === '/v1/diagnostics/paseo') {
        if (!telemetry || this.stopping || this.paseoDiagnosticWrites >= 4) {
          response.writeHead(503).end('{}');
          return;
        }
        const input = paseoDiagnosticsRequest.safeParse(parsed);
        if (!input.success) {
          response.writeHead(400).end('{}');
          return;
        }
        this.paseoDiagnosticWrites++;
        try {
          for (const observation of input.data.observations)
            await telemetry.record(paseoDiagnosticEvent(observation));
          response.writeHead(204).end();
        } catch {
          response.writeHead(503).end('{}');
        } finally {
          this.paseoDiagnosticWrites--;
        }
        return;
      }
      if (request.url === '/v1/runtime/stop') {
        if (
          !('instanceId' in parsed) ||
          typeof parsed.instanceId !== 'string' ||
          !parsed.instanceId
        ) {
          response.writeHead(400).end('{"error":"instanceId is required"}');
          return;
        }
        if (this.stopping || !this.lifecycle || !this.shutdown || !this.activation.ready) {
          response.writeHead(503).end('{"error":"LTCook runtime is starting or stopping"}');
          return;
        }
        if (parsed.instanceId !== this.lifecycle.instanceId) {
          response.writeHead(409).end('{"error":"Runtime instance changed; probe again"}');
          return;
        }
        const whenIdle = 'whenIdle' in parsed ? parsed.whenIdle : false;
        if (typeof whenIdle !== 'boolean') {
          response.writeHead(400).end('{"error":"whenIdle must be a boolean"}');
          return;
        }
        if (this.reservingIdleRestart) {
          response.writeHead(503).end('{"error":"An idle reservation is in progress"}');
          return;
        }
        const shutdown = this.shutdown;
        if (whenIdle && !(await this.canStopWhenIdle(response))) return;
        this.beginShutdown();
        let scheduled = false;
        const scheduleShutdown = () => {
          if (scheduled) return;
          scheduled = true;
          setImmediate(() => {
            void shutdown().catch((error: unknown) => {
              const message =
                error instanceof Error
                  ? error.message.replace(/(token|password|api.?key)=?[^\s]*/gi, '$1=<redacted>')
                  : 'unknown shutdown error';
              process.stderr.write(`LTCook runtime shutdown failed: ${message}\n`);
              process.exitCode = 1;
            });
          });
        };
        response.once('finish', scheduleShutdown);
        if (whenIdle) {
          response.once('close', scheduleShutdown);
          if (response.destroyed) {
            scheduleShutdown();
            return;
          }
        }
        response.writeHead(202).end('{"stopping":true}');
        return;
      }
      const input = parsed as {
        sessionId?: string;
        workspaceRoot?: string;
        nativeAgentId?: string;
        force?: unknown;
        turnId?: unknown;
        outcome?: unknown;
        local?: unknown;
        closed?: unknown;
      };
      if (request.url === codexProjectionPath) {
        const { nativeAgentId } = input;
        if (
          typeof nativeAgentId !== 'string' ||
          !equalToken(bearer, agentBearer(this.secret, `codex-projection:${nativeAgentId}`))
        ) {
          response.writeHead(401).end('{}');
          return;
        }
        const runtime = this.runtime;
        if (this.stopping || !runtime || !this.toolOutput) {
          response.writeHead(503).end('{}');
          return;
        }
        const disconnected = new AbortController();
        const close = () => disconnected.abort();
        response.once('close', close);
        try {
          const value = await this.toolOutput.projectCodex(
            runtime,
            nativeAgentId,
            parsed,
            AbortSignal.any([
              disconnected.signal,
              this.shutdownController.signal,
              AbortSignal.timeout(17_000),
            ]),
          );
          response.writeHead(value ? 200 : 204).end(value && JSON.stringify(value));
        } finally {
          response.removeListener('close', close);
        }
        return;
      }
      const isUser = equalToken(bearer, this.secret);
      const actor: RuntimeActor | undefined = isUser
        ? { kind: 'user' }
        : input.nativeAgentId && equalToken(bearer, agentBearer(this.secret, input.nativeAgentId))
          ? { kind: 'agent', nativeAgentId: input.nativeAgentId }
          : undefined;
      if (!actor) {
        response.writeHead(401).end('{"error":"unauthorized"}');
        return;
      }
      if (request.url === '/v1/workflow/native-policy') {
        const { nativeAgentId, workspaceRoot } = input;
        const operation = 'operation' in parsed ? parsed.operation : undefined;
        if (
          typeof nativeAgentId !== 'string' ||
          !nativeAgentId ||
          typeof workspaceRoot !== 'string' ||
          !workspaceRoot ||
          (operation !== 'create' && operation !== 'resume' && operation !== 'turn')
        ) {
          response.writeHead(400).end('{"error":"Native agent, workspace and operation required"}');
          return;
        }
        if (
          actor.kind === 'agent' &&
          (operation !== 'turn' ||
            actor.nativeAgentId !== nativeAgentId ||
            !this.runtime?.managedSessionForAgent(nativeAgentId))
        ) {
          response.writeHead(403).end('{"error":"Native agent has no managed Session"}');
          return;
        }
        if (this.stopping || !this.runtime?.nativeWorkflowPolicy) {
          response.writeHead(503).end('{"error":"Native workflow policy is unavailable"}');
          return;
        }
        const policy = this.runtime.nativeWorkflowPolicy({
          nativeAgentId,
          workspaceRoot,
          operation,
        });
        const projectionToken =
          actor.kind === 'user' &&
          policy.managed &&
          operation !== 'turn' &&
          this.environment.LTCOOK_TOOL_OUTPUT_COMPRESSION_ENABLED !== 'false' &&
          this.runtime.managedCodexAgent?.(nativeAgentId, workspaceRoot)
            ? agentBearer(this.secret, `codex-projection:${nativeAgentId}`)
            : undefined;
        response.writeHead(200).end(
          JSON.stringify({
            ...policy,
            ...(projectionToken && { projectionToken }),
          }),
        );
        return;
      }
      if (request.url === '/v1/model/aliases/read' || request.url === '/v1/model/aliases/edit') {
        if (actor.kind !== 'user') {
          response.writeHead(403).end('{"error":"User authentication is required."}');
          return;
        }
        if (!this.modelAliasSettings || this.stopping) {
          response.writeHead(503).end('{"error":"Model alias settings are not ready."}');
          return;
        }
        const result =
          request.url === '/v1/model/aliases/read'
            ? await this.modelAliasSettings.read(
                ModelAliasSettingsReadSchema.parse(parsed).workspaceRoot,
              )
            : await this.modelAliasSettings.edit(ModelAliasSettingsEditSchema.parse(parsed));
        response.writeHead(200).end(JSON.stringify(result));
        return;
      }
      if (request.url === '/v1/activity/bughunter-model-request') {
        const allowed =
          actor.kind === 'agent' &&
          typeof input.sessionId === 'string' &&
          this.bugHunterModelGate?.(input.sessionId, actor.nativeAgentId);
        response.writeHead(allowed ? 204 : 403).end();
        return;
      }
      if (request.url === '/v1/activity/bugfix-authorization') {
        if (actor.kind !== 'user') {
          response.writeHead(403).end('{"error":"User authentication is required."}');
          return;
        }
        const bugFix = this.bugFix;
        if (!bugFix) {
          response
            .writeHead(403)
            .end('{"error":"BugFix requires Dev mode and a verified repository."}');
          return;
        }
        const operation = z
          .discriminatedUnion('operation', [
            z.strictObject({ operation: z.literal('status') }),
            z.strictObject({ operation: z.literal('grant'), grant: z.unknown() }),
            z.strictObject({ operation: z.literal('revoke') }),
            z.strictObject({ operation: z.literal('prohibit'), prohibition: z.unknown() }),
            z.strictObject({ operation: z.literal('clear-prohibition'), id: z.string().min(1) }),
            z.strictObject({
              operation: z.literal('publish-issue'),
              issue: z.strictObject({
                id: z.string().min(1).max(128),
                title: z.string().min(1).max(256),
                body: z.string().min(1).max(16_384),
              }),
            }),
          ])
          .parse(parsed);
        const authorization = bugFix.authorization;
        switch (operation.operation) {
          case 'grant':
            authorization.grant(actor, operation.grant);
            break;
          case 'revoke':
            authorization.revoke(actor);
            break;
          case 'prohibit':
            authorization.prohibit(actor, operation.prohibition);
            break;
          case 'clear-prohibition':
            authorization.clearProhibition(actor, operation.id);
            break;
          case 'publish-issue':
            await bugFix.issueReporter.publish(operation.issue, {
              signal: AbortSignal.any([
                this.shutdownController.signal,
                AbortSignal.timeout(30_000),
              ]),
            });
            break;
        }
        response.writeHead(200).end(
          JSON.stringify({
            grant: authorization.current() ?? null,
            prohibitions: authorization.listProhibitions(),
            batches: bugFix.service.list(),
            issues: bugFix.issueReporter.list(),
            findings:
              this.bugScan?.service.list().flatMap((hunt) =>
                hunt.findings.map((finding, index) => ({
                  id: `${hunt.id}:${index + 1}`,
                  confidence: finding.confidence,
                  cause: finding.cause,
                  technicalDebt: finding.technicalDebt,
                })),
              ) ?? [],
          }),
        );
        return;
      }
      if (request.url === '/v1/session/worktrees') {
        if (!isUser) {
          response.writeHead(403).end('{}');
          return;
        }
        const { nativeAgentId, observe, ...requestScope } = worktreeRequest.parse(parsed);
        const service = this.services.worktrees;
        if (!service) {
          response.writeHead(503).end('{"error":"Session worktrees are unavailable."}');
          return;
        }
        const scope = { ...requestScope, agentId: nativeAgentId };
        if (observe) {
          const key =
            this.runtime?.managedSessionForAgent?.(nativeAgentId) ??
            scope.sessionId ??
            nativeAgentId;
          await streamSessionState(
            service,
            key,
            response,
            this.shutdownController.signal,
            (signal) => service.read(scope, signal),
            {
              agentId: scope.agentId,
              sessionId: key,
              original: scope.workspaceRoot,
              resolution: { kind: 'unavailable', reason: 'Worktree resolution did not respond.' },
              available: [],
            },
            1200,
          );
          return;
        }
        const snapshot = await service.read(scope, AbortSignal.timeout(3500));
        response.writeHead(200).end(JSON.stringify(snapshot));
        return;
      }
      if (request.url === '/v1/session/workflow-state') {
        if (!isUser) {
          response.writeHead(403).end('{}');
          return;
        }
        const scope = worktreeRequest
          .extend({ command: WorkflowControlCommandSchema.optional() })
          .parse(parsed);
        const runtime = this.runtime;
        const read = () => readWorkflowState(this.runtime, scope);
        let snapshot = read();
        if (!snapshot) {
          response.writeHead(404).end('{}');
          return;
        }
        const { command } = scope;
        if (command && runtime) {
          if (scope.observe) throw new Error('Workflow observation cannot carry a command.');
          const { session } = runtime.snapshot(snapshot.sessionId);
          this.activation.register(session.workspaceRoot, session.id);
          await runtime.openSession({
            id: session.id,
            teamSelection: session.teamId,
            workspaceRoot: session.workspaceRoot,
          });
          snapshot = read();
          if (runtime !== this.runtime || snapshot?.sessionId !== session.id)
            throw new Error('The active LTCook Session binding changed.');
          if ('planId' in command && command.planId && command.planId !== snapshot.workflow?.planId)
            throw new Error('The active Plan changed. Refresh the workflow before retrying.');
          const selectedGoal =
            'goalId' in command
              ? command.goalId
              : command.type === 'planning.approve'
                ? command.goal?.goalId
                : undefined;
          if (selectedGoal && selectedGoal !== snapshot.goal?.id)
            throw new Error('The active Goal changed. Refresh the workflow before retrying.');
          await runtime.execute(snapshot.sessionId, { kind: 'user' }, command);
          response.writeHead(200).end(JSON.stringify(read() ?? { kind: 'unavailable' }));
          return;
        }
        const service = this.services.worktrees;
        if (scope.observe && service) {
          await streamSessionState(
            service,
            snapshot.sessionId,
            response,
            this.shutdownController.signal,
            () => {
              const current = read();
              return current && { kind: 'snapshot', snapshot: current };
            },
            { kind: 'unavailable' },
          );
          return;
        }
        if (scope.observe) {
          response.writeHead(503).end('{}');
          return;
        }
        response.writeHead(200).end(JSON.stringify(snapshot));
        return;
      }
      if (activityRoute) {
        if (!isUser) {
          response.writeHead(403).end('{}');
          return;
        }
        await handleActivityRoute(activityRoute, parsed, response, {
          shutdownSignal: this.shutdownController.signal,
          activity: this.services.activity,
          bugScan: this.bugScan,
          bugFix: this.bugFix?.service,
          hasBugFixGrant: () => Boolean(this.bugFix?.authorization.current()),
          catalog: this.workspaceTools,
          workspaceServices: this.workspaceServices,
          lastDelivered: (sessionId, agentId) => this.memory?.lastDelivered(sessionId, agentId),
          readSession: (id) => this.runtime?.snapshot(id),
          registeredWorkspace: (id) => this.activation.registeredWorkspace(id),
          readGrantedWorkspace: (id) => this.workspaceMcp?.repositorySearchWorkspace(id),
          worktrees: this.services.worktrees,
          managedSessionForAgent: (id) => this.runtime?.managedSessionForAgent?.(id),
          isAgentBound: (sessionId, id) => this.runtime?.isAgentBound(sessionId, id) ?? false,
          listProviderSubagents: (id) => this.providerSubagents?.(id),
        });
        return;
      }
      if (request.url === '/v1/session-memory/paste') {
        if (!isUser) {
          response.writeHead(403).end('{}');
          return;
        }
        const input = z
          .union([
            z.object({ text: z.string().min(1).max(262_144) }),
            z.object({ discard: z.uuid() }),
          ])
          .parse(parsed);
        if (!this.pastedDocuments) {
          response.writeHead(503).end('{}');
          return;
        }
        if ('discard' in input) {
          await this.pastedDocuments.discard(input.discard);
          response.writeHead(200).end('{}');
        } else {
          response.writeHead(200).end(JSON.stringify(await this.pastedDocuments.draft(input.text)));
        }
        return;
      }
      if (request.url === '/v1/session-memory/observe') {
        const id = input.nativeAgentId;
        const session = input.sessionId;
        if (
          typeof id !== 'string' ||
          !id ||
          (actor.kind !== 'user' && (!session || !this.runtime?.isAgentBound(session, id)))
        ) {
          response.writeHead(403).end('{}');
          return;
        }
        const outcome = input.outcome;
        if (actor.kind === 'user' && input.closed === true) {
          this.memory?.agentClosed(id);
        } else if (
          actor.kind === 'user' &&
          typeof input.turnId === 'string' &&
          input.turnId &&
          (outcome === 'running' ||
            outcome === 'completed' ||
            outcome === 'failed' ||
            outcome === 'canceled')
        ) {
          this.memory?.turn(id, { turnId: input.turnId, outcome, ...this.memoryContext?.(id) });
        } else {
          this.memory?.observe(id, actor.kind === 'user' && input.force === true);
        }
        response.writeHead(202).end('{}');
        return;
      }
      if (request.url === '/v1/mcp/grant' || request.url === '/v1/mcp/revoke') {
        if (actor.kind !== 'user') {
          response.writeHead(403).end('{}');
          return;
        }
        if (typeof input.nativeAgentId !== 'string' || !input.nativeAgentId)
          throw new Error('A native agent identity is required.');
        if (request.url === '/v1/mcp/revoke') {
          this.activation.revokeRepositoryIndex(input.nativeAgentId);
          await this.workspaceMcp?.revoke(input.nativeAgentId);
          response.writeHead(200).end('{}');
          return;
        }
        if (!this.workspaceMcp || this.stopping) {
          response.writeHead(503).end('{}');
          return;
        }
        if (typeof input.workspaceRoot !== 'string')
          throw new Error('A trusted launch workspace is required.');
        // > The authenticated Paseo launch authorizes LTCook reads in its workspace.
        const provider = 'provider' in parsed ? parsed.provider : undefined;
        const deliveryOnly =
          ('deliveryOnly' in parsed && parsed.deliveryOnly === true) ||
          Boolean(this.runtime?.managedSessionForAgent(input.nativeAgentId));
        const workflowManaged =
          provider === 'codex' &&
          this.runtime?.managedCodexAgent?.(input.nativeAgentId, input.workspaceRoot) === true;
        const workspaceFileAccess =
          !deliveryOnly && !workflowManaged && (provider === 'pi' || provider === 'codex');
        const token = await this.workspaceMcp.grant(
          input.nativeAgentId,
          input.workspaceRoot,
          workspaceFileAccess,
          workspaceFileAccess,
          deliveryOnly || workflowManaged,
          workflowManaged,
        );
        const inspectGuidance = await this.workspaceMcp.inspectGuidance(token);
        response.writeHead(200).end(JSON.stringify({ token, inspectGuidance }));
        return;
      }
      if (request.url === '/v1/evaluation/observe') {
        if (
          !this.evaluationObserver ||
          actor.kind !== 'agent' ||
          !input.sessionId ||
          !this.runtime ||
          !this.runtime
            .snapshot(input.sessionId)
            .members.some(
              (member) =>
                member.binding?.nativeAgentId === actor.nativeAgentId &&
                member.binding.state === 'bound',
            )
        ) {
          response.writeHead(403).end('{}');
          return;
        }
        const scope = this.evaluationObserver(
          actor.nativeAgentId,
          parsed as Record<string, unknown>,
        );
        if ((parsed as Record<string, unknown>).kind === 'scope.request') {
          if (
            !scope ||
            scope.sessionId !== input.sessionId ||
            !this.runtime
              .snapshot(input.sessionId)
              .passes.some((pass) => pass.id === scope.passId && pass.status === 'running')
          ) {
            response.writeHead(403).end('{"error":"Evaluation execution scope is unavailable"}');
            return;
          }
          response.writeHead(200).end(JSON.stringify({ evaluationScope: scope }));
          return;
        }
        response.writeHead(200).end('{}');
        return;
      }
      if (catalogRoute) {
        if (!this.catalog || this.stopping) {
          response.writeHead(503).end('{"error":"Catalog is unavailable"}');
          return;
        }
        await handleCatalogRoute(
          catalogRoute,
          parsed,
          response,
          actor,
          this.catalog.service,
          this.catalog.acceptObservation,
        );
        return;
      }
      if (auditRoute) {
        if (actor.kind !== 'user') {
          response.writeHead(403).end('{"error":"user authentication required"}');
          return;
        }
        if (!this.instructionAudit || this.stopping) {
          response.writeHead(503).end('{"error":"Instruction Audit is unavailable"}');
          return;
        }
        await handleAuditRoute(auditRoute, parsed, response, this.instructionAudit);
        return;
      }
      if ((request.url ?? '').startsWith('/v1/evals/')) {
        if (actor.kind !== 'user') {
          response.writeHead(403).end('{"error":"user authentication required"}');
          return;
        }
        await this.handleEvals(request.url!, parsed, response);
        return;
      }
      if (sessionRoute === SESSION_OPEN_PATH && actor.kind !== 'user') {
        response.writeHead(403).end('{"error":"user authentication required"}');
        return;
      }
      if (this.stopping) {
        response.writeHead(503).end('{"error":"LTCook runtime is stopping"}');
        return;
      }
      const runtime = this.runtime;
      if (request.url === '/v1/tool-output-compression') {
        const cancel = new AbortController();
        const closed = () => cancel.abort();
        response.once('close', closed);
        try {
          const value =
            runtime &&
            (await this.toolOutput?.handle(
              runtime,
              actor,
              input.sessionId,
              parsed,
              AbortSignal.any([
                cancel.signal,
                this.shutdownController.signal,
                AbortSignal.timeout(20_000),
              ]),
            ));
          response.writeHead(value ? 200 : 403).end(JSON.stringify(value ?? {}));
        } finally {
          response.removeListener('close', closed);
        }
        return;
      }
      if (sessionRoute) {
        await handleSessionRoute(sessionRoute, parsed, response, actor, {
          runtime,
          activation: this.activation,
          prepareSession: this.prepareSession,
        });
        return;
      }
      if (!runtime) {
        response.writeHead(503).end('{"error":"LTCook runtime is not ready"}');
        return;
      }
      if (
        request.url === '/v1/activity/subagent-lifecycle/list' ||
        request.url === '/v1/activity/subagent-lifecycle/archive'
      ) {
        if (actor.kind !== 'user') {
          response.writeHead(403).end('{"error":"User authentication required"}');
          return;
        }
        const archive = request.url.endsWith('/archive');
        const input = archive
          ? subagentLifecycleArchiveRequest.parse(parsed)
          : { ...subagentLifecycleListRequest.parse(parsed), agentIds: undefined };
        if (
          archive &&
          (await this.subagentWorkspace?.(input.parentAgentId)) !== input.workspaceId
        ) {
          response
            .writeHead(403)
            .end('{"error":"The coordinator workspace could not be verified"}');
          return;
        }
        const members = await runtime.activitySubagents(
          input.parentAgentId,
          archive ? { agents: input.agentIds } : undefined,
        );
        response.writeHead(200).end(JSON.stringify(subagentLifecycleResponse.parse({ members })));
        return;
      }
      if (toolRoute) {
        await handleToolRoute(toolRoute, parsed, response, actor, {
          runtime,
          catalog: this.workspaceTools,
          registeredWorkspace: (id) => this.activation.registeredWorkspace(id),
        });
        return;
      }
      if (request.url === '/v1/model/catalog' || request.url === '/v1/model/resolve') {
        if (actor.kind !== 'user') {
          response.writeHead(403).end('{"error":"user authentication required"}');
          return;
        }
        if (!this.modelSelection) throw new Error('Model selection is not ready');
        const result =
          request.url === '/v1/model/catalog'
            ? await this.modelSelection.catalog(ModelCatalogRequestSchema.parse(parsed))
            : await this.modelSelection.resolve(modelSelectionRequest.parse(parsed));
        response.writeHead(200).end(JSON.stringify(result));
        return;
      }
    } catch (error) {
      response
        .writeHead(400)
        .end(JSON.stringify({ error: error instanceof Error ? error.message : 'request failed' }));
    }
  }
  private async handleEvals(
    url: string,
    parsed: object,
    response: import('node:http').ServerResponse,
  ): Promise<void> {
    if (!this.evals) {
      response.writeHead(503).end('{"error":"Agent Evals service is not ready"}');
      return;
    }
    let value: unknown;
    switch (url) {
      case '/v1/evals/start': {
        const request = EvalStartRequestSchema.parse(parsed);
        let teamSelection: string | undefined;
        const limitations: string[] = [];
        const requestedTeam = request.environmentOverrides?.LTCOOK_TEAM;
        const requestedEntry =
          requestedTeam === undefined
            ? undefined
            : this.runtime
                ?.teamCatalog()
                .find(
                  (entry) =>
                    entry.status === 'installed' &&
                    (entry.selection === requestedTeam || entry.teamId === requestedTeam),
                );
        if (requestedTeam !== undefined && !requestedEntry)
          throw new Error('The requested evaluation Team is not installed');
        if (request.sessionId) {
          if (request.setup !== 'current' || !request.workspaceRoot || !this.runtime)
            throw new Error('A Current Setup workspace and active Session are required');
          const session = this.runtime.snapshot(request.sessionId).session;
          if (
            canonicalWorkspace(session.workspaceRoot) !==
              canonicalWorkspace(request.workspaceRoot) ||
            this.activation.registeredWorkspace(request.sessionId) !==
              canonicalWorkspace(request.workspaceRoot)
          )
            throw new Error('Evaluation Session does not match the registered workspace');
          const team = this.runtime
            .teamCatalog()
            .find((entry) => entry.teamId === session.teamId && entry.status === 'installed');
          if (!team) throw new Error('The Session Team is not installed');
          if (requestedEntry && requestedEntry.teamId !== team.teamId)
            throw new Error('Evaluation Team does not match the selected Session');
          teamSelection = requestedTeam ?? team.selection;
        } else if (request.setup === 'current' && request.workspaceRoot && this.runtime) {
          const teamIds = new Set(
            this.runtime.listSessions(request.workspaceRoot).map((session) => session.teamId),
          );
          if (teamIds.size > 1 && !requestedEntry)
            limitations.push(
              'Multiple Teams have Sessions in this workspace; using the configured runtime Team.',
            );
        }
        if (!teamSelection && requestedEntry) teamSelection = requestedTeam;
        value = { runId: await this.evals.start(request, teamSelection, limitations) };
        break;
      }
      case '/v1/evals/status': {
        const { runId, after } = EvalStatusRequestSchema.parse(parsed);
        value = await this.evals.status(runId, after);
        break;
      }
      case '/v1/evals/list':
        value = { runs: this.evals.list() };
        break;
      case '/v1/evals/report': {
        const { runId } = EvalRunIdSchema.parse(parsed);
        value = this.evals.report(runId);
        break;
      }
      case '/v1/evals/cancel': {
        const { runId } = EvalRunIdSchema.parse(parsed);
        value = { summary: await this.evals.cancel(runId) };
        break;
      }
      case '/v1/evals/delete': {
        const { runId } = EvalDeleteRequestSchema.parse(parsed);
        await this.evals.delete(runId);
        value = { deleted: true };
        break;
      }
      default:
        response.writeHead(404).end('{}');
        return;
    }
    response.writeHead(200).end(JSON.stringify(value));
    return;
  }
  async close(): Promise<void> {
    this.beginShutdown();
    await this.workspaceMcp?.close();
    if (this.server)
      await new Promise<void>((resolve, reject) =>
        this.server!.close((error) => (error ? reject(error) : resolve())),
      );
  }
}
