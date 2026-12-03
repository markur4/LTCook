import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
  ToolSchema,
  type RequestId,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { ToolCatalog } from '../tools/catalog.js';
import { WORKSPACE_MCP_SERVER } from '../paseo-plugin/shared/workspace-tools.js';
import {
  INSPECT_TOOL_NAME,
  isRepositoryTool,
  WORKTREE_TOOL_NAME,
} from '../tools/workspace-tools.js';
import { repositoryEvidenceText } from '../tools/repository-evidence-text.js';
import { openRepositoryWorkspace, repositoryWorkspaceIdentity } from '../repository/workspace.js';
import type { RepositoryIndexService } from '../services/repository-index.js';
import type { WebToolService } from '../tools/web.js';
import { DELIVER_TOOL_NAME } from '../tools/deliver.js';
import { readInspectGuidance } from './native-guidance.js';
import type { PlanningDialogEvent } from './planning-dialogs.js';
import { AgentRuntimeCommandInputSchema, type RuntimeCommand } from '../workflow-api/commands.js';

import {
  originalOutputDescription,
  originalOutputParameters,
  originalOutputToolName,
  type OriginalOutputRequest,
} from './tool-output-retrieval.js';

export type ManagedWorkspaceMcpOperation =
  | { kind: 'read-original-output'; input: OriginalOutputRequest; signal: AbortSignal }
  | { kind: 'command'; command: RuntimeCommand }
  | { kind: 'write-document'; path: string; text: string; expectedDigest?: string };

type Grant = {
  agentId: string;
  workspaceRoot: string;
  workspaceIdentity: string;
  workspaceFileAccess: boolean;
  repositorySearchAccess: boolean;
  inspectAccess: boolean;
  deliveryOnly: boolean;
  workflowManaged: boolean;
  token: string;
  stopIndexing?: () => void;
};

type Connection = {
  id: string;
  grant: Grant;
  server: Server;
  transport: StreamableHTTPServerTransport;
  deliverAvailable: boolean;
};

type RestartApproval = {
  message: string;
  permissionId?: string;
  resolve: (approved: boolean) => void;
};

const MAX_BODY_BYTES = 128 * 1024;
// > JSON can encode one UTF-8 byte in a document as a six-byte escape.
const MAX_WORKFLOW_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CONNECTIONS = 256;
const RESTART_APPROVAL_TIMEOUT_MS = 90_000;
const ORIGINAL_OUTPUT_TOOL: Tool = {
  name: originalOutputToolName,
  description: originalOutputDescription,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: ToolSchema.shape.inputSchema.parse(originalOutputParameters),
};
const TEAM_TOOL: Tool = {
  name: 'ltcook_team',
  description:
    'Submit a coordination command for the current LTCook Session. The runtime validates agent authority and Task scope.',
  inputSchema: ToolSchema.shape.inputSchema.parse(AgentRuntimeCommandInputSchema),
};
const DocumentWriteInputSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    text: Type.String(),
    expectedDigest: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$' })),
  },
  { additionalProperties: false },
);
const DOCUMENT_WRITE_TOOL: Tool = {
  name: 'ltcook_workflow_document_write',
  description:
    'Write permitted content to an exact registered preparation or validation path. For edits to existing documents, provide the expected content digest.',
  inputSchema: ToolSchema.shape.inputSchema.parse(DocumentWriteInputSchema),
};
const RESTART_TOOL: Tool = {
  name: 'ltcook_restart',
  description:
    'Ask the user to approve a restart of this local LTCook installation after active work ends. Use only when the user requests a restart. Set update to true if they also requested an update. Report the returned queue result and finish the turn so LTCook can become idle. If approval is unavailable, direct the user to ltcook restart --when-idle.',
  inputSchema: {
    type: 'object',
    properties: { update: { type: 'boolean', description: 'Update LTCook before restarting.' } },
    additionalProperties: false,
  },
};

function allowsWorkspaceTool(grant: Grant, name: string): boolean {
  if (grant.deliveryOnly) return name === DELIVER_TOOL_NAME;
  if (name === INSPECT_TOOL_NAME) return grant.inspectAccess;
  if (isRepositoryTool(name) || name === WORKTREE_TOOL_NAME) return grant.repositorySearchAccess;
  return true;
}

function directoryIdentity(directory: string): string {
  const stats = statSync(directory, { bigint: true });
  if (!stats.isDirectory()) throw new Error('MCP requires a workspace directory.');
  return repositoryWorkspaceIdentity(stats);
}

/** In-memory grants remain stable on warm resume and expire with the runtime. */
export class WorkspaceMcp {
  private readonly grants = new Map<string, Grant>();
  private readonly tokens = new Map<string, Grant>();
  private readonly connections = new Map<string, Connection>();
  private readonly restartApprovals = new Map<string, RestartApproval>();
  private readonly descriptors: Tool[];

  constructor(
    private readonly tools: ToolCatalog,
    private readonly authority: string,
    private readonly web?: WebToolService,
    private readonly requestRestart?: (update: boolean) => Promise<Record<string, unknown>>,
    private readonly repositoryIndex?: Pick<RepositoryIndexService, 'activate'>,
    private readonly resolveInspectEnabled?: (workspaceRoot: string) => Promise<boolean>,
    private readonly deliverSession?: (agentId: string) => string | undefined,
    private readonly inspectCue: () => string = readInspectGuidance,
    private readonly invokeWorkflow?: (
      agentId: string,
      workspaceRoot: string,
      operation: ManagedWorkspaceMcpOperation,
    ) => Promise<Record<string, unknown>>,
  ) {
    this.descriptors = tools.definitions.map(({ name, description, inputSchema, outputSchema }) =>
      ToolSchema.parse({
        name,
        description,
        inputSchema,
        outputSchema,
        ...(isRepositoryTool(name) || name === INSPECT_TOOL_NAME
          ? { annotations: { readOnlyHint: true, openWorldHint: false } }
          : {}),
      }),
    );
  }

  async grant(
    agentId: string,
    cwd: string,
    workspaceFileAccess: boolean,
    repositorySearchAccess = false,
    deliveryOnly = false,
    workflowManaged = false,
  ): Promise<string> {
    if (!isAbsolute(cwd)) throw new Error('MCP requires an absolute workspace directory.');
    const workspaceRoot = realpathSync(cwd);
    const workspaceIdentity = directoryIdentity(workspaceRoot);
    if (workflowManaged && (workspaceFileAccess || repositorySearchAccess || !deliveryOnly))
      throw new Error('Managed workflow MCP grants require restricted workspace access.');
    const inspectAccess =
      !deliveryOnly &&
      workspaceFileAccess &&
      this.descriptors.some(({ name }) => name === INSPECT_TOOL_NAME) &&
      ((await this.resolveInspectEnabled?.(workspaceRoot).catch(() => false)) ?? true);
    const existing = this.grants.get(agentId);
    if (
      existing?.workspaceRoot === workspaceRoot &&
      existing.workspaceIdentity === workspaceIdentity &&
      existing.workspaceFileAccess === workspaceFileAccess &&
      existing.repositorySearchAccess === repositorySearchAccess &&
      existing.inspectAccess === inspectAccess &&
      existing.deliveryOnly === deliveryOnly &&
      existing.workflowManaged === workflowManaged
    ) {
      await this.activateIndex(existing);
      return existing.token;
    }
    const previous = this.revoke(agentId);
    const grant: Grant = {
      agentId,
      workspaceRoot,
      workspaceIdentity,
      workspaceFileAccess,
      repositorySearchAccess,
      inspectAccess,
      deliveryOnly,
      workflowManaged,
      token: randomBytes(32).toString('base64url'),
    };
    this.grants.set(agentId, grant);
    this.tokens.set(grant.token, grant);
    await previous;
    await this.activateIndex(grant);
    return grant.token;
  }

  private async activateIndex(grant: Grant): Promise<void> {
    if (!this.repositoryIndex || !grant.repositorySearchAccess || grant.stopIndexing) return;
    const workspace = await this.repositorySearchWorkspace(grant.agentId);
    if (workspace && this.grants.get(grant.agentId) === grant && !grant.stopIndexing)
      grant.stopIndexing = this.repositoryIndex.activate(workspace);
  }

  async repositorySearchWorkspace(agentId: string) {
    const grant = this.grants.get(agentId);
    if (!grant?.repositorySearchAccess) return undefined;
    return this.workspaceForGrant(grant);
  }

  refreshDeliverAvailability(): void {
    if (!this.deliverSession) return;
    for (const connection of this.connections.values()) {
      const available = this.deliverSession(connection.grant.agentId) !== undefined;
      if (available === connection.deliverAvailable) continue;
      connection.deliverAvailable = available;
      void connection.server.sendToolListChanged().catch(() => undefined);
    }
  }

  private inspectWorkspace(grant: Grant) {
    if (grant.inspectAccess) return this.workspaceForGrant(grant);
  }

  private async workspaceForGrant(grant: Grant) {
    const workspace = await openRepositoryWorkspace(grant.workspaceRoot).catch(() => undefined);
    if (
      this.grants.get(grant.agentId) !== grant ||
      workspace?.root !== grant.workspaceRoot ||
      workspace.identity !== grant.workspaceIdentity
    )
      return undefined;
    return {
      ...workspace,
      assertUnchanged: async () => {
        await workspace.assertUnchanged();
        if (this.grants.get(grant.agentId) !== grant)
          throw new Error('The workspace grant is no longer active.');
      },
    };
  }

  async revoke(agentId: string): Promise<void> {
    const grant = this.grants.get(agentId);
    if (!grant) {
      await this.web?.disposeAgent(agentId);
      return;
    }
    this.grants.delete(agentId);
    this.tokens.delete(grant.token);
    grant.stopIndexing?.();
    await Promise.all([
      this.web?.disposeAgent(agentId),
      ...[...this.connections.values()]
        .filter((connection) => connection.grant === grant)
        .map((connection) => connection.server.close()),
    ]);
  }

  async close(): Promise<void> {
    for (const grant of this.grants.values()) grant.stopIndexing?.();
    this.grants.clear();
    this.tokens.clear();
    await Promise.all([
      this.web?.close(),
      ...[...this.connections.values()].map(({ server }) => server.close()),
    ]);
  }

  /** Authenticate consent through the parent host in addition to the MCP client. */
  observeRestartApproval(event: PlanningDialogEvent): void {
    const approval = this.restartApprovals.get(event.agentId);
    if (!approval) return;
    if (event.type === 'agent_permission_request') {
      const { request } = event;
      if (
        request.provider !== 'codex' ||
        request.kind !== 'tool' ||
        request.name !== 'CodexMcpElicitation' ||
        request.title !== `MCP approval: ${WORKSPACE_MCP_SERVER}` ||
        request.metadata?.serverName !== WORKSPACE_MCP_SERVER ||
        request.input?.mode !== 'form' ||
        request.description !== approval.message ||
        approval.permissionId !== undefined
      )
        return;
      approval.permissionId = request.id;
    } else if (approval.permissionId === event.requestId) {
      approval.resolve(event.resolution.behavior === 'allow');
    }
  }

  private assertWorkspaceGrant(grant: Grant): void {
    if (
      this.tokens.get(grant.token) !== grant ||
      realpathSync(grant.workspaceRoot) !== grant.workspaceRoot ||
      directoryIdentity(grant.workspaceRoot) !== grant.workspaceIdentity
    ) {
      throw new Error('The authorized workspace is no longer available.');
    }
  }

  private async approveRestart(
    args: Record<string, unknown>,
    connection: Connection,
    requestId: RequestId,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { grant, server } = connection;
    const requestRestart = this.requestRestart;
    if (!requestRestart || !server.getClientCapabilities()?.elicitation?.form)
      throw new Error('Restart approval is unavailable. Use ltcook restart --when-idle.');
    if (
      Object.keys(args).some((key) => key !== 'update') ||
      (Object.hasOwn(args, 'update') && typeof args.update !== 'boolean')
    )
      throw new Error('The restart tool accepts only an optional update boolean.');
    if (this.restartApprovals.has(grant.agentId))
      throw new Error('A restart approval is already pending for this conversation.');

    const update = args.update === true;
    const action = update ? 'update and restart' : 'restart';
    const message = `Allow LTCook to ${action} this local installation after active work ends? Request ${randomUUID()}.`;
    const approval = Promise.withResolvers<boolean>();
    this.restartApprovals.set(grant.agentId, { message, resolve: approval.resolve });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(RESTART_APPROVAL_TIMEOUT_MS)]);
    const cancelApproval = () => approval.resolve(false);
    deadline.addEventListener('abort', cancelApproval, { once: true });
    try {
      deadline.throwIfAborted();
      const result = await server.elicitInput(
        { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
        { relatedRequestId: requestId, signal: deadline, timeout: RESTART_APPROVAL_TIMEOUT_MS },
      );
      if (result.action !== 'accept' || !(await approval.promise))
        throw new Error('The user did not approve the restart. Use ltcook restart --when-idle.');
      deadline.throwIfAborted();
      this.assertWorkspaceGrant(grant);
      if (this.connections.get(connection.id) !== connection)
        throw new Error('The authorized MCP connection is no longer available.');
      return requestRestart(update);
    } finally {
      deadline.removeEventListener('abort', cancelApproval);
      this.restartApprovals.delete(grant.agentId);
    }
  }

  async inspectGuidance(token: string): Promise<string | undefined> {
    const grant = this.tokens.get(token);
    if (grant && (await this.inspectWorkspace(grant))) return this.inspectCue();
  }

  private callWorkflowTool(grant: Grant, name: string, input: unknown, signal: AbortSignal) {
    if (!grant.workflowManaged || !this.invokeWorkflow) throw new Error('Unknown LTCook tool.');
    let operation: ManagedWorkspaceMcpOperation;
    if (name === TEAM_TOOL.name) {
      if (!Value.Check(AgentRuntimeCommandInputSchema, input))
        throw new Error('An authorized LTCook agent command is required.');
      operation = { kind: 'command', command: input.command };
    } else if (name === originalOutputToolName) {
      if (!Value.Check(originalOutputParameters, input))
        throw new Error('An original-output reference and selection are required.');
      operation = { kind: 'read-original-output', input, signal };
    } else {
      if (!Value.Check(DocumentWriteInputSchema, input))
        throw new Error('A registered path and document content are required.');
      operation = { kind: 'write-document', ...input };
    }
    return this.invokeWorkflow(grant.agentId, grant.workspaceRoot, operation);
  }

  private createConnection(grant: Grant, inspectAvailable: boolean): Connection {
    const id = randomUUID();
    const server = new Server(
      { name: 'ltcook', version: '0.1.0' },
      {
        capabilities: { tools: { ...(this.deliverSession && { listChanged: true }) } },
        ...(inspectAvailable ? { instructions: this.inspectCue() } : {}),
      },
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
    });
    transport.onclose = () => {
      this.connections.delete(id);
    };
    const connection = {
      id,
      server,
      transport,
      grant,
      deliverAvailable: this.deliverSession?.(grant.agentId) !== undefined,
    };
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const inspectAvailable = Boolean(await this.inspectWorkspace(grant));
      connection.deliverAvailable = this.deliverSession?.(grant.agentId) !== undefined;
      const tools = this.descriptors.filter(({ name }) => {
        if (name === INSPECT_TOOL_NAME) return inspectAvailable;
        if (name === DELIVER_TOOL_NAME) return connection.deliverAvailable;
        return allowsWorkspaceTool(grant, name);
      });
      if (grant.workflowManaged && this.invokeWorkflow)
        tools.push(TEAM_TOOL, DOCUMENT_WRITE_TOOL, ORIGINAL_OUTPUT_TOOL);
      return {
        tools:
          !grant.deliveryOnly &&
          this.requestRestart &&
          server.getClientCapabilities()?.elicitation?.form
            ? [...tools, RESTART_TOOL]
            : tools,
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, requestId }) => {
      try {
        this.assertWorkspaceGrant(grant);
        let output: Record<string, unknown>;
        if (
          [TEAM_TOOL.name, DOCUMENT_WRITE_TOOL.name, originalOutputToolName].includes(params.name)
        ) {
          output = await this.callWorkflowTool(grant, params.name, params.arguments, signal);
          this.assertWorkspaceGrant(grant);
          if (params.name === originalOutputToolName && typeof output.text === 'string')
            return { content: [{ type: 'text', text: output.text }] };
        } else if (params.name === RESTART_TOOL.name) {
          if (grant.deliveryOnly) throw new Error('Unknown LTCook tool.');
          output = await this.approveRestart(params.arguments ?? {}, connection, requestId, signal);
        } else {
          if (!allowsWorkspaceTool(grant, params.name)) throw new Error('Unknown LTCook tool.');
          const deliver = params.name === DELIVER_TOOL_NAME;
          const sessionId = deliver ? this.deliverSession?.(grant.agentId) : undefined;
          if (deliver && !sessionId)
            throw new Error('Deliver requires authorized LTCook preparation or Pass work.');
          const inspect = params.name === INSPECT_TOOL_NAME;
          const repositoryWorkspace = inspect ? await this.inspectWorkspace(grant) : undefined;
          if (inspect && !repositoryWorkspace)
            throw new Error('The authorized workspace is no longer available.');
          output = await this.tools.invoke(params.name, params.arguments ?? {}, {
            agentId: grant.agentId,
            ...(sessionId && { sessionId }),
            workspaceRoot: grant.workspaceRoot,
            workspaceFileAccess: grant.workspaceFileAccess,
            repositorySearchAccess: grant.repositorySearchAccess,
            ...(repositoryWorkspace && { repositoryWorkspace }),
            signal,
          });
          if (inspect) this.assertWorkspaceGrant(grant);
        }
        const text = isRepositoryTool(params.name)
          ? repositoryEvidenceText(params.name, output)
          : JSON.stringify(output);
        return {
          content: [{ type: 'text', text }],
          structuredContent: output,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'LTCook tool failed.';
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    });
    return connection;
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.host !== this.authority || request.headers.origin !== undefined) {
      response.writeHead(403).end();
      return;
    }
    const token = request.headers.authorization?.match(/^Bearer ([\w-]+)$/)?.[1];
    const grant = token && this.tokens.get(token);
    if (!grant) {
      response.writeHead(401).end();
      return;
    }
    try {
      let body: unknown;
      if (request.method === 'POST') {
        const limit = grant.workflowManaged ? MAX_WORKFLOW_BODY_BYTES : MAX_BODY_BYTES;
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          bytes += chunk.length;
          if (bytes > limit) {
            request.resume();
            response.writeHead(413).end();
            return;
          }
          chunks.push(chunk);
        }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }

      const id = request.headers['mcp-session-id'];
      if (id !== undefined) {
        const connection = typeof id === 'string' ? this.connections.get(id) : undefined;
        if (!connection || connection.grant !== grant || this.tokens.get(grant.token) !== grant) {
          response.writeHead(404).end();
          return;
        }
        await connection.transport.handleRequest(request, response, body);
      } else if (
        request.method === 'POST' &&
        isInitializeRequest(body) &&
        this.tokens.get(grant.token) === grant
      ) {
        const inspectAvailable = Boolean(await this.inspectWorkspace(grant));
        if (this.tokens.get(grant.token) !== grant) {
          response.writeHead(401).end();
          return;
        }
        const previous = [...this.connections.values()].find(
          (connection) => connection.grant === grant,
        );
        if (!previous && this.connections.size >= MAX_CONNECTIONS) {
          response.writeHead(503).end();
          return;
        }
        const connection = this.createConnection(grant, inspectAvailable);
        this.connections.set(connection.id, connection);
        try {
          // > Paseo runs one provider session per agent. A reconnect replaces its old transport.
          await Promise.all([
            connection.server.connect(connection.transport),
            previous?.server.close(),
          ]);
          if (this.connections.get(connection.id) !== connection) {
            response.writeHead(404).end();
            return;
          }
          await connection.transport.handleRequest(request, response, body);
        } finally {
          if (!connection.transport.sessionId) await connection.server.close();
        }
      } else {
        response.writeHead(400).end();
      }
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  }
}
