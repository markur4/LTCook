import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { TObject } from 'typebox';
import { WorkspaceMcp } from '../runtime/src/integrations/mcp.js';
import {
  NativeGuidance,
  readInspectGuidance,
} from '../runtime/src/integrations/native-guidance.js';
import { paseoWorkspacePrompt } from '../runtime/src/integrations/paseo.js';
import activateManagedPi from '../runtime/src/integrations/pi-extension.js';
import { SessionWorktrees } from '../runtime/src/integrations/session-worktrees.js';
import { loadTeam } from '../runtime/src/integrations/team-loader.js';
import { RiedService } from '../runtime/src/repository/discovery.js';
import { ConversationRecords } from '../runtime/src/session-memory/conversation.js';
import { createTools } from '../runtime/src/tools/catalog.js';
import { createDeliverTool, DELIVER_TOOL_NAME } from '../runtime/src/tools/deliver.js';
import { createInspectTool } from '../runtime/src/tools/inspect.js';
import { createSessionWorktreeTool } from '../runtime/src/tools/session-worktree.js';
import { INSPECT_TOOL_NAME } from '../runtime/src/tools/workspace-tools.js';
import { WebToolService } from '../runtime/src/tools/web.js';

const checkout = path.resolve(import.meta.dir, '..');
const core = path.join(checkout, 'runtime/resources');
const teamSelection = 'default-minimal';
const fixtureAgent = 'tool-selection-fixture';
const runFile = promisify(execFile);
const nativeFileAndShellTools = new Set(['read', 'write', 'edit', 'bash']);

export type ToolSelectionTool = {
  name: string;
  description: string;
  parameters: TObject;
};
type Exposure = 'workspace-mcp' | 'managed-pi' | 'delivery-mcp' | 'restart-mcp' | 'coverage';

function prohibitExecution(): never {
  throw new Error('The descriptor fixture cannot execute tools.');
}

function descriptor(tool: Tool): ToolSelectionTool {
  return {
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.inputSchema as unknown as TObject,
  };
}

async function captureManagedPi(teamId: string): Promise<ToolSelectionTool[]> {
  const { stdout } = await runFile(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: checkout,
    env: {
      LTCOOK_TEAM: teamSelection,
      LTCOOK_TEAM_ID: teamId,
      LTCOOK_MEMBER_KEY: 'leader',
      LTCOOK_NATIVE_AGENT_ID: fixtureAgent,
      LTCOOK_SESSION_ID: 'fixture-session',
      LTCOOK_TEAM_INSTANCE_ID: 'fixture-team',
      LTCOOK_RUNTIME_API_URL: 'http://127.0.0.1:1',
      LTCOOK_AGENT_API_TOKEN: 'descriptor-fixture',
    },
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  return ToolSchema.array().parse(JSON.parse(stdout)).map(descriptor);
}

async function captureWorkspaceMcp(
  workspace: string,
  eligibility: { deliver: boolean; restart: boolean },
) {
  const memory = new ConversationRecords({
    databasePath: ':memory:',
    source: {
      async read() {
        return prohibitExecution();
      },
    },
  });
  const catalog = createTools(
    new RiedService(path.join(workspace, '.ried-cache'), undefined, () => undefined),
    { endpoint: 'http://127.0.0.1:1', model: 'descriptor-fixture', keepAlive: 0 },
    new WebToolService('unused', { command: 'unused', entrypoint: 'unused' }, {}),
    memory,
    undefined,
    createSessionWorktreeTool(new SessionWorktrees('')),
    createInspectTool(),
    createDeliverTool(async () => prohibitExecution()),
  );
  let mcp: WorkspaceMcp | undefined;
  const server = createServer((request, response) => {
    void mcp?.handle(request, response);
  });
  const client = new Client(
    { name: fixtureAgent, version: '1' },
    eligibility.restart ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture port is unavailable.');
    const authority = `127.0.0.1:${address.port}`;
    mcp = new WorkspaceMcp(
      catalog,
      authority,
      undefined,
      eligibility.restart ? async () => prohibitExecution() : undefined,
      undefined,
      async () => true,
      (agentId) =>
        eligibility.deliver && agentId === fixtureAgent ? 'approved-fixture-pass' : undefined,
    );
    const token = await mcp.grant(fixtureAgent, workspace, true, true, eligibility.deliver);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://${authority}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
      { timeout: 5000 },
    );
    const response = await client.listTools(undefined, { timeout: 5000 });
    return { tools: response.tools.map(descriptor), instructions: client.getInstructions() };
  } finally {
    await Promise.allSettled([client.close(), mcp?.close(), memory.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Discover production descriptors in the applicable synthetic grant for a procedure-only turn. */
export async function captureToolSelectionCatalog(workspace: string, expectedTool?: string) {
  const team = await loadTeam(teamSelection, checkout);
  const guidance = new NativeGuidance(team, team.definition.leaderKey, workspace, core);
  const inspectCase = expectedTool === INSPECT_TOOL_NAME;
  const exposure: Exposure =
    expectedTool === undefined
      ? 'coverage'
      : expectedTool === 'ltcook_team' || inspectCase
        ? 'managed-pi'
        : expectedTool === DELIVER_TOOL_NAME
          ? 'delivery-mcp'
          : expectedTool === 'ltcook_restart'
            ? 'restart-mcp'
            : 'workspace-mcp';

  const captureNative = exposure === 'managed-pi' || exposure === 'coverage';
  const captureMcp = exposure !== 'managed-pi';
  const [nativeTools, ordinary, delivery] = await Promise.all([
    captureNative ? captureManagedPi(team.definition.id) : [],
    captureMcp && exposure !== 'delivery-mcp'
      ? captureWorkspaceMcp(workspace, {
          deliver: false,
          restart: exposure === 'restart-mcp' || exposure === 'coverage',
        })
      : undefined,
    exposure === 'delivery-mcp' || exposure === 'coverage'
      ? captureWorkspaceMcp(workspace, { deliver: true, restart: false })
      : undefined,
  ]);
  const tools = new Map(
    [...nativeTools, ...(ordinary?.tools ?? []), ...(delivery?.tools ?? [])].map((tool) => [
      tool.name,
      tool,
    ]),
  );
  if (
    expectedTool !== undefined &&
    !tools.has(expectedTool) &&
    !nativeFileAndShellTools.has(expectedTool)
  )
    throw new Error('The expected tool is unavailable in its selection fixture.');
  return {
    tools: [...tools.values()],
    instructions: [
      ...guidance.rules.map(({ path: rule, content }) =>
        path.basename(rule) === 'workspace-terminology.md'
          ? paseoWorkspacePrompt(content, exposure === 'restart-mcp' || exposure === 'coverage')
          : content,
      ),
      inspectCase ? readInspectGuidance(core) : undefined,
      ordinary?.instructions,
      delivery?.instructions,
    ]
      .filter(Boolean)
      .join('\n\n'),
    skillPaths: guidance.skillPaths,
    exposure,
  };
}

if (import.meta.main) {
  const tools: Tool[] = [];
  await activateManagedPi({
    on() {},
    registerTool({ name, description, parameters }: Parameters<ExtensionAPI['registerTool']>[0]) {
      if (nativeFileAndShellTools.has(name)) return;
      tools.push(ToolSchema.parse({ name, description, inputSchema: parameters }));
    },
  } as unknown as ExtensionAPI);
  console.log(JSON.stringify(tools));
}
