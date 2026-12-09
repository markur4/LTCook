import { SessionNotFoundError } from '../storage/coordination.js';
import { commandFailureResult } from '../core/command-outcome.js';
import { redactDiagnosticText } from '../diagnostics/telemetry.js';
import type { Telemetry } from '../diagnostics/telemetry.js';
import { paseoDiagnosticEvent } from '../diagnostics/paseo.js';
import { paseoDiagnostic } from '../paseo-plugin/server/paseo-diagnostics.js';
import type { BugScanService } from '../services/bugscan.js';
import type { BugScanActivity } from './runtime-activity.js';
import process from 'node:process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { RuntimeActor, RuntimeController } from '../workflow-api/index.js';
import { handleAuditRoute, isAuditRoute } from './runtime-audit-routes.js';
import type { InstructionAuditService } from '../services/instruction-audit/service.js';
import {
  catalogRoutePolicy,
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
import type { MemoryScope, MemoryTaskContext } from '../session-memory/units.js';
import type { PastedDocuments } from '../session-memory/pasted-documents.js';
import type { WorkspaceMcp } from './mcp.js';
import {
  handleActivityRoute,
  handleBugFixAuthorization,
  handleSubagentLifecycle,
  isActivityRoute,
  type ActivityServices,
  type BugFixRoutes,
} from './runtime-activity.js';
import { handleToolRoute, isToolRoute, toolRoutePolicy } from './runtime-tool-routes.js';
import {
  handleSessionRoute,
  handleSessionWorktrees,
  handleWorkflowState,
  isSessionRoute,
  SESSION_OPEN_PATH,
  SessionRouteError,
  sessionRoutePolicy,
  type PrepareSession,
} from './runtime-session-routes.js';
import type { SessionActivation } from './session-activation.js';
import type { ToolCatalog } from '../tools/catalog.js';
import type { SessionWorktrees } from './session-worktrees.js';
import { z } from 'zod';
import type { ModelAliasSettings } from './model-alias-settings.js';
import {
  modelAliasRoutes,
  modelSelectionRoutes,
  type ModelSelectionHandlers,
} from './runtime-model-routes.js';
import { observeSessionMemory, pasteSessionDocument } from './runtime-memory-routes.js';
import { evaluationRoutes } from './runtime-eval-routes.js';
export interface RuntimeLifecycleIdentity {
  localInference?: import('./local-inference.js').LocalInferencePolicy;
  colgrepMode?: string;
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

const paseoDiagnosticsRequest = z.strictObject({
  observations: z.array(paseoDiagnostic).min(1).max(16),
});

export interface EvaluationExecutionScope {
  sessionId: string;
  passId: string;
}

function findRoute<T extends object>(
  routes: T,
  path: string | undefined,
): path is keyof T & string {
  return path !== undefined && Object.hasOwn(routes, path);
}

function equalToken(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function agentBearer(
  secret: string,
  nativeAgentId: string,
  teamBindingRevision = 0,
): string {
  const identity = teamBindingRevision
    ? JSON.stringify([nativeAgentId, teamBindingRevision])
    : nativeAgentId;
  return createHmac('sha256', secret).update(identity).digest('base64url');
}

interface RuntimeApiServices {
  activity?: ActivityServices;
  worktrees?: SessionWorktrees;
}

type RuntimeRequestBody = {
  sessionId?: string;
  workspaceRoot?: string;
  nativeAgentId?: string;
  requestId?: unknown;
  local?: unknown;
};

interface RouteRequest {
  input: RuntimeRequestBody;
  parsed: object;
  actor: RuntimeActor;
  response: ServerResponse;
}

interface RuntimeRoute {
  method: 'GET' | 'POST';
  authority: 'authenticated' | 'agent' | 'user' | 'early-user';
  handle(request: RouteRequest): void | Promise<void>;
  bodyLimit?: number;
  forbiddenMessage?: string;
}

function postRoute(
  authority: RuntimeRoute['authority'],
  handle: RuntimeRoute['handle'],
  bodyLimit?: number,
  forbiddenMessage?: string,
): RuntimeRoute {
  return { method: 'POST', authority, handle, bodyLimit, forbiddenMessage };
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
  private modelSelection?: ModelSelectionHandlers;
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
  private workspaceTools?: { catalog: ToolCatalog; mcp?: WorkspaceMcp };
  setConversationRecords(memory: ConversationRecords, context?: RuntimeApi['memoryContext']): void {
    this.memory = memory;
    this.memoryContext = context;
  }

  setPastedDocuments(documents: PastedDocuments): void {
    this.pastedDocuments = documents;
  }

  setWorkspaceMcp(mcp: WorkspaceMcp): void {
    mcp.setManagedCheckoutAuthorization((nativeAgentId, workspaceRoot, operation) => {
      try {
        const policy = this.runtime?.nativeWorkflowPolicy?.({
          nativeAgentId,
          workspaceRoot,
          operation,
        });
        return policy?.managed === true && policy.workspaceRoot === workspaceRoot;
      } catch {
        return false;
      }
    });
    this.workspaceTools = { catalog: mcp.catalog, mcp };
  }
  setWorkspaceTools(catalog: ToolCatalog): void {
    this.workspaceTools = { catalog };
  }
  private evals: EvalRunService | undefined;
  private instructionAudit?: InstructionAuditService;
  private catalog?: { service: CatalogService; acceptObservation?: AcceptCatalogObservation };
  private bugScan?: BugScanActivity;
  private bugHunterModelGate?: (sessionId: string, nativeAgentId: string) => boolean;
  private bugFix?: BugFixRoutes;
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

  setRuntime(runtime: RuntimeController): void {
    this.runtime = runtime;
  }
  setInstructionAudit(service: InstructionAuditService): void {
    this.instructionAudit = service;
  }
  setCatalog(service: CatalogService, acceptObservation?: AcceptCatalogObservation): void {
    service.setWorkspaceToolOffer(async (id) => this.workspaceTools?.mcp?.catalogToolOffer(id));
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

  private unavailable(response: ServerResponse, error = 'LTCook runtime is stopping'): void {
    response.writeHead(503).end(JSON.stringify({ error }));
  }

  private workflowServices() {
    return {
      runtime: () => this.runtime,
      activation: this.activation,
      worktrees: this.services.worktrees,
      shutdown: this.shutdownController.signal,
    };
  }

  private readonly localRoutes = {
    '/v1/status': {
      method: 'GET',
      authority: 'early-user',
      handle: ({ response }) => {
        if (this.stopping || !this.lifecycle || !this.activation.ready) {
          response.writeHead(503).end('{"error":"LTCook runtime is starting or stopping"}');
          return;
        }
        response.writeHead(200).end(JSON.stringify(this.lifecycle));
      },
    },
    '/v1/diagnostics/paseo': postRoute(
      'early-user',
      async ({ parsed, response }) => {
        const telemetry = this.telemetry;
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
      },
      8192,
    ),
    '/v1/runtime/stop': postRoute('early-user', async ({ parsed, response }) => {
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
    }),
    '/v1/workflow/native-policy': postRoute(
      'authenticated',
      async ({ parsed, response, actor, input }) => {
        const { nativeAgentId, workspaceRoot } = input;
        const operation = 'operation' in parsed ? parsed.operation : undefined;
        const admission =
          'admission' in parsed
            ? z
                .discriminatedUnion('action', [
                  z.object({
                    action: z.literal('admit'),
                    id: z.uuid(),
                    pid: z.number().int().positive(),
                    revision: z.number().int().nonnegative(),
                    workspaceIdentity: z.string().min(1),
                    accessKey: z.string().min(1),
                    purpose: z.literal('prompt').optional(),
                  }),
                  z.object({ action: z.literal('settle'), id: z.uuid() }),
                  z.object({
                    action: z.literal('acknowledge-documents'),
                    id: z.uuid(),
                    receipt: z.string().regex(/^[a-f0-9]{64}$/),
                  }),
                  z.object({
                    action: z.literal('acknowledge-questions'),
                    id: z.uuid(),
                    receipt: z.string().regex(/^[a-f0-9]{64}$/),
                  }),
                ])
                .parse(parsed.admission)
            : undefined;
        if (
          admission &&
          (operation !== 'turn' ||
            (actor.kind === 'agent' &&
              (actor.nativeAgentId !== nativeAgentId ||
                (typeof workspaceRoot === 'string' &&
                  this.runtime?.managedCodexAgent?.(actor.nativeAgentId, workspaceRoot)))))
        ) {
          response.writeHead(403).end('{"error":"Trusted native work admission is required"}');
          return;
        }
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
        const runtime = this.runtime;
        if (this.stopping || !runtime?.nativeWorkflowPolicy) {
          response.writeHead(503).end('{"error":"Native workflow policy is unavailable"}');
          return;
        }
        const request = { nativeAgentId, workspaceRoot, operation, admission } as const;
        let policy = runtime.nativeWorkflowPolicy(request);
        if (
          actor.kind === 'user' &&
          operation === 'resume' &&
          policy.managed &&
          runtime.managedSessionForAgent(nativeAgentId) === policy.sessionId &&
          runtime.managedCodexAgent?.(nativeAgentId, workspaceRoot)
        ) {
          const { session } = runtime.snapshot(policy.sessionId);
          try {
            await runtime.openSession({ id: session.id, workspaceRoot: session.workspaceRoot });
          } catch (error) {
            const reason =
              error instanceof Error ? error.message : 'Session reconciliation failed.';
            throw new SessionRouteError(409, `${reason} Reopen the managed conversation to retry.`);
          }
          if (runtime !== this.runtime || this.stopping)
            throw new SessionRouteError(409, 'LTCook restarted. Reopen the conversation to retry.');
          policy = runtime.nativeWorkflowPolicy(request);
        }
        response.writeHead(200).end(JSON.stringify(policy));
      },
    ),
    '/v1/workflow/editor': postRoute(
      'user',
      async ({ parsed, response }) => {
        if (this.stopping || !this.runtime?.userWorkflowFile)
          return this.unavailable(response, 'Managed document editing is unavailable');
        const file = z.string().min(1).max(4096);
        const expectedDigest = z.string().regex(/^[a-f0-9]{64}$/);
        const request = z
          .discriminatedUnion('action', [
            z.object({ action: z.literal('status'), file }),
            z.object({ action: z.literal('review'), file, expectedDigest }),
            z.object({
              action: z.literal('write'),
              file,
              expectedDigest,
              markdown: z.string(),
              expectedNativeRevision: z.string().regex(/^[0-9]+:[0-9]+:[0-9]+:-?[0-9]+$/),
            }),
          ])
          .parse(parsed);
        const result = await this.runtime.userWorkflowFile(request);
        response.writeHead(200).end(JSON.stringify(result));
      },
      1_600_000,
    ),
    '/v1/activity/bughunter-model-request': postRoute(
      'authenticated',
      ({ actor, input, response }) => {
        const allowed =
          actor.kind === 'agent' &&
          typeof input.sessionId === 'string' &&
          this.bugHunterModelGate?.(input.sessionId, actor.nativeAgentId);
        response.writeHead(allowed ? 204 : 403).end();
      },
    ),
    '/v1/activity/bugfix-authorization': postRoute(
      'user',
      ({ parsed, actor, response }) =>
        handleBugFixAuthorization(parsed, response, actor, {
          bugFix: this.bugFix,
          bugScan: this.bugScan?.service,
          shutdown: this.shutdownController.signal,
        }),
      undefined,
      'User authentication is required.',
    ),
    '/v1/session-memory/paste': postRoute(
      'user',
      async ({ parsed, response }) => {
        await pasteSessionDocument(parsed, response, this.pastedDocuments);
      },
      2_097_152,
    ),
    '/v1/session-memory/observe': postRoute('authenticated', ({ parsed, actor, response }) => {
      observeSessionMemory(parsed, response, actor, {
        records: this.memory,
        context: this.memoryContext,
        runtime: this.runtime,
      });
    }),
    '/v1/evaluation/observe': postRoute('authenticated', ({ parsed, actor, input, response }) => {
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
      const scope = this.evaluationObserver(actor.nativeAgentId, parsed as Record<string, unknown>);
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
    }),
    '/v1/tool-output-compression': postRoute(
      'authenticated',
      async ({ parsed, actor, input, response }) => {
        if (this.stopping) return this.unavailable(response);
        const runtime = this.runtime;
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
      },
    ),
    '/v1/session/worktrees': postRoute('user', async ({ parsed, response }) => {
      await handleSessionWorktrees(parsed, response, this.workflowServices());
    }),
    '/v1/session/workflow-state': postRoute('user', async ({ parsed, response }) => {
      await handleWorkflowState(parsed, response, this.workflowServices());
    }),
    '/v1/mcp/grant': postRoute('user', async ({ parsed, input, response }) => {
      if (typeof input.nativeAgentId !== 'string' || !input.nativeAgentId)
        throw new SessionRouteError(400, 'A native agent identity is required.');
      const mcp = this.workspaceTools?.mcp;
      if (!mcp || this.stopping) {
        response.writeHead(503).end('{}');
        return;
      }
      if (typeof input.workspaceRoot !== 'string')
        throw new SessionRouteError(400, 'A trusted launch workspace is required.');
      const provider = 'provider' in parsed ? parsed.provider : undefined;
      const managedSessionId = this.runtime?.managedSessionForAgent(input.nativeAgentId);
      const workflowManaged =
        provider === 'codex' &&
        this.runtime?.managedCodexAgent?.(input.nativeAgentId, input.workspaceRoot) === true;
      if ((provider === 'pi' || provider === 'codex') && !managedSessionId && !workflowManaged)
        throw new SessionRouteError(403, 'Start a new managed conversation to use LTCook tools.');
      if ((provider === 'pi' || provider === 'codex') && !workflowManaged) {
        const policy = this.runtime?.nativeWorkflowPolicy?.({
          nativeAgentId: input.nativeAgentId,
          workspaceRoot: input.workspaceRoot,
          operation: 'resume',
        });
        if (!policy?.managed)
          throw new SessionRouteError(403, 'The managed native checkout binding is unavailable.');
      }
      const deliveryOnly =
        ('deliveryOnly' in parsed && parsed.deliveryOnly === true) || Boolean(managedSessionId);
      const token = await mcp.grant(
        input.nativeAgentId,
        input.workspaceRoot,
        workflowManaged,
        workflowManaged,
        deliveryOnly || workflowManaged,
        workflowManaged,
      );
      const inspectGuidance = await mcp.inspectGuidance(token);
      this.catalog?.service.invalidate({ kind: 'agent', agentId: input.nativeAgentId });
      response.writeHead(200).end(JSON.stringify({ token, inspectGuidance }));
    }),
    '/v1/mcp/revoke': postRoute('user', async ({ input, response }) => {
      if (typeof input.nativeAgentId !== 'string' || !input.nativeAgentId)
        throw new SessionRouteError(400, 'A native agent identity is required.');
      const mcp = this.workspaceTools?.mcp;
      this.activation.revokeRepositoryIndex(input.nativeAgentId);
      await mcp?.revoke(input.nativeAgentId);
      this.catalog?.service.invalidate({ kind: 'agent', agentId: input.nativeAgentId });
      response.writeHead(200).end('{}');
    }),

    '/v1/activity/subagent-lifecycle/list': postRoute(
      'user',
      ({ parsed, response }) => this.handleSubagents(parsed, response, false),
      undefined,
      'User authentication required',
    ),
    '/v1/activity/subagent-lifecycle/archive': postRoute(
      'user',
      ({ parsed, response }) => this.handleSubagents(parsed, response, true),
      undefined,
      'User authentication required',
    ),
  } satisfies Record<string, RuntimeRoute>;

  private async handleSubagents(parsed: object, response: ServerResponse, archive: boolean) {
    if (this.stopping) return this.unavailable(response);
    const runtime = this.runtime;
    if (!runtime) return this.unavailable(response, 'LTCook runtime is not ready');
    return handleSubagentLifecycle(parsed, response, archive, runtime, this.subagentWorkspace);
  }

  private route(path: string): RuntimeRoute | undefined {
    if (findRoute(this.localRoutes, path)) return this.localRoutes[path];
    if (isActivityRoute(path))
      return postRoute('user', async ({ parsed, response }) => {
        await handleActivityRoute(path, parsed, response, {
          shutdownSignal: this.shutdownController.signal,
          activity: this.services.activity,
          bugScan: this.bugScan,
          bugFix: this.bugFix?.service,
          hasBugFixGrant: () => Boolean(this.bugFix?.authorization.current()),
          catalog: this.workspaceTools?.catalog,
          workspaceServices: this.workspaceServices,
          lastDelivered: (sessionId, agentId) => this.memory?.lastDelivered(sessionId, agentId),
          readSession: (id) => this.runtime?.snapshot(id),
          registeredWorkspace: (id) => this.activation.registeredWorkspace(id),
          readGrantedWorkspace: (id) => this.workspaceTools?.mcp?.repositorySearchWorkspace(id),
          worktrees: this.services.worktrees,
          managedSessionForAgent: (id) => this.runtime?.managedSessionForAgent?.(id),
          isAgentBound: (sessionId, id) => this.runtime?.isAgentBound(sessionId, id) ?? false,
          listProviderSubagents: (id) => this.providerSubagents?.(id),
        });
      });
    if (isCatalogRoute(path))
      return {
        ...catalogRoutePolicy(path),
        handle: async ({ parsed, response, actor }) => {
          if (!this.catalog || this.stopping) {
            response.writeHead(503).end('{"error":"Catalog is unavailable"}');
            return;
          }
          await handleCatalogRoute(
            path,
            parsed,
            response,
            actor,
            this.catalog.service,
            this.catalog.acceptObservation,
          );
        },
      };
    if (isAuditRoute(path))
      return postRoute(
        'user',
        async ({ parsed, response }) => {
          if (!this.instructionAudit || this.stopping) {
            response.writeHead(503).end('{"error":"Instruction Audit is unavailable"}');
            return;
          }
          await handleAuditRoute(path, parsed, response, this.instructionAudit);
        },
        undefined,
        'user authentication required',
      );
    if (findRoute(evaluationRoutes, path))
      return postRoute(
        'user',
        async ({ parsed, response }) => {
          if (!this.evals) {
            response.writeHead(503).end('{"error":"Agent Evals service is not ready"}');
            return;
          }
          const value = await evaluationRoutes[path](parsed, {
            evaluations: this.evals,
            runtime: this.runtime,
            registeredWorkspace: (id) => this.activation.registeredWorkspace(id),
          });
          response.writeHead(200).end(JSON.stringify(value));
        },
        undefined,
        'user authentication required',
      );
    if (findRoute(modelAliasRoutes, path))
      return postRoute(
        'user',
        async ({ parsed, response }) => {
          if (!this.modelAliasSettings || this.stopping) {
            response.writeHead(503).end('{"error":"Model alias settings are not ready."}');
            return;
          }
          const result = await modelAliasRoutes[path](parsed, this.modelAliasSettings);
          response.writeHead(200).end(JSON.stringify(result));
        },
        undefined,
        'User authentication is required.',
      );
    if (findRoute(modelSelectionRoutes, path))
      return postRoute(
        'user',
        async ({ parsed, response }) => {
          if (this.stopping) return this.unavailable(response);
          if (!this.runtime) return this.unavailable(response, 'LTCook runtime is not ready');
          if (!this.modelSelection) {
            response.writeHead(503).end('{"error":"Model selection is not ready"}');
            return;
          }
          const result = await modelSelectionRoutes[path](parsed, this.modelSelection);
          response.writeHead(200).end(JSON.stringify(result));
        },
        undefined,
        'user authentication required',
      );
    if (isSessionRoute(path))
      return {
        ...sessionRoutePolicy(path),
        bodyLimit: path === SESSION_OPEN_PATH ? 1_048_576 : undefined,
        handle: async ({ parsed, response, actor }) => {
          if (this.stopping) return this.unavailable(response);
          await handleSessionRoute(path, parsed, response, actor, {
            runtime: this.runtime,
            activation: this.activation,
            prepareSession: this.prepareSession,
          });
        },
      };
    if (isToolRoute(path))
      return {
        ...toolRoutePolicy(path),
        handle: async ({ parsed, response, actor }) => {
          if (this.stopping) return this.unavailable(response);
          const runtime = this.runtime;
          if (!runtime) return this.unavailable(response, 'LTCook runtime is not ready');
          await handleToolRoute(path, parsed, response, actor, {
            runtime,
            catalog: this.workspaceTools?.catalog,
            registeredWorkspace: (id) => this.activation.registeredWorkspace(id),
            inspectEnabled: (root) => this.workspaceTools?.mcp?.inspectEnabled(root),
          });
        },
      };
  }

  private async handle(
    request: IncomingMessage,
    response: import('node:http').ServerResponse,
  ): Promise<void> {
    if (request.url === '/mcp') {
      const mcp = this.workspaceTools?.mcp;
      if (this.stopping || !mcp) response.writeHead(503).end();
      else await mcp.handle(request, response);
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
    const route = request.url && this.route(request.url);
    if (!route || route.method !== request.method) {
      response.writeHead(404).end('{}');
      return;
    }
    const bearer = request.headers.authorization?.startsWith('Bearer ')
      ? request.headers.authorization.slice(7)
      : '';
    const isUser = equalToken(bearer, this.secret);
    if (route.authority === 'early-user' && !isUser) {
      const error = route.method === 'GET' ? 'unauthorized' : 'user authentication required';
      response.writeHead(401).end(JSON.stringify({ error }));
      return;
    }
    try {
      let parsed: object = {};
      if (route.method === 'POST') {
        let body = '';
        request.setEncoding('utf8');
        for await (const chunk of request) {
          body += chunk;
          if (body.length > (route.bodyLimit ?? 64_000))
            throw new SessionRouteError(400, 'Request too large');
        }
        let value: unknown;
        try {
          value = JSON.parse(body);
        } catch {
          throw new SessionRouteError(400, 'Valid JSON is required');
        }
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new SessionRouteError(400, 'Request must be a JSON object');
        parsed = value;
      }
      const input: RuntimeRequestBody = parsed;
      const nativeAgentId = input.nativeAgentId;
      const isGuidanceReceipt = request.url === '/v1/session/team-loaded';
      const credentialRevision =
        typeof nativeAgentId === 'string'
          ? isGuidanceReceipt
            ? typeof input.sessionId === 'string' &&
              typeof input.requestId === 'string' &&
              this.runtime?.managedSessionForAgent(nativeAgentId) === input.sessionId
              ? this.runtime.teamPreparation(input.sessionId, nativeAgentId, input.requestId)
                  ?.revision
              : undefined
            : this.runtime?.teamBindingRevision
              ? this.runtime.teamBindingRevision(nativeAgentId)
              : 0
          : undefined;
      const actor: RuntimeActor | undefined = isUser
        ? { kind: 'user' }
        : typeof nativeAgentId === 'string' &&
            nativeAgentId &&
            credentialRevision !== undefined &&
            equalToken(bearer, agentBearer(this.secret, nativeAgentId, credentialRevision))
          ? { kind: 'agent', nativeAgentId }
          : undefined;
      if (!actor) {
        response.writeHead(401).end('{"error":"unauthorized"}');
        return;
      }
      if (
        (route.authority === 'user' && actor.kind !== 'user') ||
        (route.authority === 'agent' && actor.kind !== 'agent')
      ) {
        response
          .writeHead(403)
          .end(JSON.stringify(route.forbiddenMessage ? { error: route.forbiddenMessage } : {}));
        return;
      }
      await route.handle({ parsed, input, actor, response });
    } catch (error) {
      if (response.headersSent || response.destroyed) {
        if (!response.destroyed) response.end();
        return;
      }
      const command = commandFailureResult(error);
      if (command) {
        const status = {
          'invalid-request': 400,
          forbidden: 403,
          'state-conflict': 409,
          unavailable: 503,
          'committed-follow-up-failed': 409,
          'external-outcome-uncertain': 409,
        }[command.code];
        response.writeHead(status).end(JSON.stringify(command));
      } else if (error instanceof SessionNotFoundError) {
        response.writeHead(404).end('{"error":"No session found","code":"SESSION_NOT_FOUND"}');
      } else if (error instanceof SessionRouteError) {
        response.writeHead(error.status).end(
          JSON.stringify({
            error: redactDiagnosticText(error.message),
            ...(error.code && { code: error.code }),
          }),
        );
      } else if (error instanceof z.ZodError) {
        response.writeHead(400).end(JSON.stringify({ error: redactDiagnosticText(error.message) }));
      } else {
        void telemetry
          ?.log('error', 'runtime-api.request-failed', {
            message:
              error instanceof Error
                ? redactDiagnosticText(error.message)
                : 'Unknown runtime failure',
          })
          .catch(() => undefined);
        response.writeHead(500).end('{"error":"LTCook could not complete the request."}');
      }
    }
  }
  async close(): Promise<void> {
    this.beginShutdown();
    await this.workspaceTools?.mcp?.close();
    if (this.server)
      await new Promise<void>((resolve, reject) =>
        this.server!.close((error) => (error ? reject(error) : resolve())),
      );
  }
}
