import type { ServerResponse } from 'node:http';
import { literalNativeFile, openManagedNativeFile } from './native-policy.js';
import { canonicalWorkspace } from '../core/workspace.js';
import { RepositoryFilterError } from '../repository/filter.js';
import { redactDiagnosticText } from '../diagnostics/telemetry.js';
import { RiedAccessError, validateRiedRequest } from '../repository/requests.js';
import { openRepositoryWorkspace, RepositoryTargetError } from '../repository/workspace.js';
import { isManagedWorkspaceTool } from '../tools/capabilities.js';
import type { ToolCatalog } from '../tools/catalog.js';
import {
  INSPECT_TOOL_NAME,
  isRepositoryTool,
  REPO_SEARCH_TIMEOUT_MS,
  SESSION_MEMORY_TOOL_NAME,
} from '../tools/workspace-tools.js';
import type { RuntimeActor, RuntimeController } from '../workflow-api/index.js';

interface ToolRouteBody {
  sessionId?: string;
  nativeAgentId?: string;
  toolName?: unknown;
  toolArgs?: unknown;
  input?: unknown;
  cwd?: unknown;
  policyRevision?: unknown;
  accessKey?: unknown;
  workspaceIdentity?: unknown;
}

interface ToolRouteServices {
  runtime: Pick<
    RuntimeController,
    | 'authorizeTool'
    | 'authorizeWorkspaceTool'
    | 'isAgentBound'
    | 'managedCodexAgent'
    | 'ried'
    | 'snapshot'
  >;
  catalog: ToolCatalog | undefined;
  registeredWorkspace(sessionId: string): string | undefined;
  inspectEnabled?(root: string): Promise<boolean> | undefined;
}

type ToolHandler = (
  input: ToolRouteBody,
  response: ServerResponse,
  actor: RuntimeActor,
  services: ToolRouteServices,
) => void | Promise<void>;

function toolPost(authority: 'agent' | 'authenticated', handler: ToolHandler) {
  return { method: 'POST' as const, authority, handler };
}

const toolRoutes = {
  '/v1/inspect': toolPost('agent', async (input, response, actor, services) => {
    const { sessionId, toolArgs, cwd, policyRevision, accessKey, workspaceIdentity } = input;
    const { catalog, runtime, inspectEnabled } = services;
    if (
      actor.kind !== 'agent' ||
      !sessionId ||
      !catalog?.definitions.some(({ name }) => name === INSPECT_TOOL_NAME) ||
      process.platform !== 'linux' ||
      typeof cwd !== 'string' ||
      typeof policyRevision !== 'number' ||
      !Number.isSafeInteger(policyRevision) ||
      typeof accessKey !== 'string' ||
      typeof workspaceIdentity !== 'string'
    ) {
      response.writeHead(403).end('{"error":"Inspect requires a managed checkout read grant."}');
      return;
    }
    const context = { cwd, policyRevision, accessKey, workspaceIdentity };
    const authorized = () => {
      if (runtime.managedCodexAgent?.(actor.nativeAgentId, cwd)) return false;
      const grant = runtime.authorizeTool(
        sessionId,
        actor.nativeAgentId,
        INSPECT_TOOL_NAME,
        {},
        context,
      );
      return grant.allowed && grant.workspaceRoot === cwd;
    };
    if (!authorized() || !(await inspectEnabled?.(cwd))) {
      response.writeHead(403).end('{"error":"Inspect is unavailable for this checkout."}');
      return;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.once('close', cancel);
    try {
      const workspace = await openRepositoryWorkspace(cwd);
      const assertCurrent = async () => {
        await workspace.assertUnchanged();
        if (workspace.root !== cwd || workspace.identity !== workspaceIdentity || !authorized())
          throw new Error('The Inspect checkout or read grant changed.');
      };
      await assertCurrent();
      if (toolArgs === undefined) {
        response.writeHead(200).end('{}');
        return;
      }
      const result = await catalog.invoke(INSPECT_TOOL_NAME, toolArgs, {
        agentId: actor.nativeAgentId,
        sessionId,
        workspaceRoot: cwd,
        repositoryWorkspace: workspace,
        workspaceFileAccess: true,
        openWorkspaceFile: async (file) => {
          await assertCurrent();
          const literal = literalNativeFile(cwd, file);
          const readGrant = runtime.authorizeTool(
            sessionId,
            actor.nativeAgentId,
            'read',
            { path: literal },
            context,
          );
          if (!readGrant.allowed) throw new Error(readGrant.reason);
          return openManagedNativeFile(cwd, literal);
        },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
      });
      await assertCurrent();
      response.writeHead(200).end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400).end(
        JSON.stringify({
          error: error instanceof Error ? redactDiagnosticText(error.message) : 'Inspect failed.',
        }),
      );
    } finally {
      response.off('close', cancel);
    }
  }),
  '/v1/workspace-tool': toolPost('agent', async (input, response, actor, { catalog, runtime }) => {
    const toolName = input.toolName;
    if (
      actor.kind !== 'agent' ||
      !input.sessionId ||
      !catalog ||
      !isManagedWorkspaceTool(toolName) ||
      !input.toolArgs ||
      typeof input.toolArgs !== 'object' ||
      Array.isArray(input.toolArgs)
    ) {
      response.writeHead(403).end('{}');
      return;
    }
    const authorization = runtime.authorizeWorkspaceTool(
      input.sessionId,
      actor.nativeAgentId,
      toolName,
      input.toolArgs as Record<string, unknown>,
    );
    if (!authorization.allowed) {
      response
        .writeHead(403)
        .end(authorization.unbound ? '{}' : JSON.stringify({ error: authorization.reason }));
      return;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.once('close', cancel);
    try {
      const repositorySearch = isRepositoryTool(toolName);
      const repositoryWorkspace =
        repositorySearch && authorization.workspaceIdentity
          ? await openRepositoryWorkspace(authorization.workspaceRoot)
          : undefined;
      if (repositoryWorkspace && repositoryWorkspace.identity !== authorization.workspaceIdentity) {
        response.writeHead(409).end('{"error":"The assigned checkout changed."}');
        return;
      }
      const timeoutMs =
        toolName === SESSION_MEMORY_TOOL_NAME
          ? 5_000
          : repositorySearch
            ? REPO_SEARCH_TIMEOUT_MS + 5_000
            : 120_000;
      const result = await catalog.invoke(toolName, input.toolArgs, {
        agentId: actor.nativeAgentId,
        workspaceRoot: authorization.workspaceRoot,
        sessionId: input.sessionId,
        workspaceFileAccess: false,
        repositorySearchAccess: repositorySearch,
        repositoryWorkspace,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
      });
      if (repositoryWorkspace) {
        await repositoryWorkspace.assertUnchanged();
        const current = runtime.authorizeWorkspaceTool(
          input.sessionId,
          actor.nativeAgentId,
          toolName,
          input.toolArgs as Record<string, unknown>,
        );
        if (
          !current.allowed ||
          current.workspaceIdentity !== repositoryWorkspace.identity ||
          current.workspaceRoot !== repositoryWorkspace.root
        ) {
          response.writeHead(409).end('{"error":"The assigned checkout changed."}');
          return;
        }
      }
      response.writeHead(200).end(JSON.stringify(result));
    } finally {
      response.off('close', cancel);
    }
  }),
  '/v1/ried': toolPost(
    'authenticated',
    async (input, response, actor, { registeredWorkspace, runtime }) => {
      const { sessionId, nativeAgentId: _nativeAgentId, ...toolArgs } = input;
      if (!sessionId) {
        response.writeHead(400).end('{"error":"RIED requires a Session"}');
        return;
      }
      let inventoryRequest: ReturnType<typeof validateRiedRequest>;
      try {
        inventoryRequest = validateRiedRequest(toolArgs);
      } catch (error) {
        const message =
          error instanceof Error ? redactDiagnosticText(error.message) : 'Invalid RIED arguments';
        response.writeHead(400).end(JSON.stringify({ error: message }));
        return;
      }
      if (actor.kind === 'agent') {
        if (!runtime.isAgentBound(sessionId, actor.nativeAgentId)) {
          response.writeHead(403).end('{"error":"native agent is not bound to this session"}');
          return;
        }
      } else if (
        registeredWorkspace(sessionId) !==
        canonicalWorkspace(runtime.snapshot(sessionId).session.workspaceRoot)
      ) {
        response.writeHead(403).end('{"error":"session is not active in this runtime"}');
        return;
      }
      try {
        const value = await runtime.ried(
          sessionId,
          inventoryRequest,
          actor.kind === 'agent' ? actor.nativeAgentId : undefined,
        );
        response.writeHead(200).end(JSON.stringify({ value }));
      } catch (error) {
        if (error instanceof RepositoryTargetError || error instanceof RepositoryFilterError) {
          response
            .writeHead(400)
            .end(JSON.stringify({ error: redactDiagnosticText(error.message) }));
          return;
        }
        if (error instanceof RiedAccessError) {
          const status = {
            forbidden: 403,
            'checkout-changed': 409,
            unavailable: 503,
            'invalid-request': 400,
          }[error.kind];
          response
            .writeHead(status)
            .end(JSON.stringify({ error: redactDiagnosticText(error.message) }));
          return;
        }
        response.writeHead(500).end(JSON.stringify({ error: 'RIED could not read the workspace' }));
      }
    },
  ),
  '/v1/tool/authorize': toolPost('agent', (input, response, actor, { runtime }) => {
    if (actor.kind !== 'agent') {
      response.writeHead(403).end('{"error":"Bound agent authority required"}');
      return;
    }
    if (
      !input.sessionId ||
      typeof input.toolName !== 'string' ||
      !input.input ||
      typeof input.input !== 'object' ||
      Array.isArray(input.input)
    ) {
      response.writeHead(400).end('{"error":"Session, toolName and input mapping required"}');
      return;
    }
    const { cwd, policyRevision, accessKey, workspaceIdentity } = input;
    if (
      (cwd !== undefined || policyRevision !== undefined) &&
      (typeof cwd !== 'string' ||
        !cwd ||
        typeof policyRevision !== 'number' ||
        !Number.isSafeInteger(policyRevision) ||
        policyRevision < 0 ||
        (accessKey !== undefined && typeof accessKey !== 'string') ||
        (workspaceIdentity !== undefined && typeof workspaceIdentity !== 'string'))
    ) {
      response
        .writeHead(400)
        .end('{"error":"A managed native check requires cwd and policyRevision"}');
      return;
    }
    const authorization = runtime.authorizeTool(
      input.sessionId,
      actor.nativeAgentId,
      input.toolName,
      input.input as Record<string, unknown>,
      typeof cwd === 'string' && typeof policyRevision === 'number'
        ? {
            cwd,
            policyRevision,
            accessKey: typeof accessKey === 'string' ? accessKey : undefined,
            workspaceIdentity:
              typeof workspaceIdentity === 'string' ? workspaceIdentity : undefined,
          }
        : undefined,
    );
    response.writeHead(200).end(JSON.stringify(authorization));
  }),
};

type ToolRoute = keyof typeof toolRoutes;

export function isToolRoute(path: string | undefined): path is ToolRoute {
  return path !== undefined && Object.hasOwn(toolRoutes, path);
}

export function toolRoutePolicy(route: ToolRoute) {
  const { method, authority } = toolRoutes[route];
  return { method, authority };
}

export function handleToolRoute(
  route: ToolRoute,
  parsed: object,
  response: ServerResponse,
  actor: RuntimeActor,
  services: ToolRouteServices,
): void | Promise<void> {
  return toolRoutes[route].handler(parsed as ToolRouteBody, response, actor, services);
}
