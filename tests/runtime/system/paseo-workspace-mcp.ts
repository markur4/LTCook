import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Value } from 'typebox/value';
import team from '@ltcook/team-default-minimal';
import {
  gradeRepositoryBehavior,
  RepositoryBehaviorAnswer,
} from '../../../evals/repository-behavior-grade.js';
import { EVAL_CONTEXT_WINDOW, EVAL_MODEL_COMPAT } from '../../../runtime/src/evals/setup.js';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import { managedDeliverTool } from '../../../runtime/src/integrations/deliver-runtime.js';
import { startPaseoHost } from '../../../runtime/src/integrations/paseo.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { SessionWorktrees } from '../../../runtime/src/integrations/session-worktrees.js';
import { WorkspaceMcp } from '../../../runtime/src/integrations/mcp.js';
import { readInspectGuidance } from '../../../runtime/src/integrations/native-guidance.js';
import { ollamaEndpoint } from '../../../runtime/src/integrations/ollama.js';
import { readToolCallDetails } from '../../../runtime/src/paseo-plugin/server/activity-tool-calls.js';
import {
  timelineAnchor,
  timelineTime,
} from '../../../runtime/src/paseo-plugin/server/activity-uses.js';
import { ToolOutputCompressionDetailsSchema } from '../../../runtime/src/paseo-plugin/shared/activity.js';
import { createToolOutputCompression } from '../../../runtime/src/services/tool-output-compression.js';
import { createTools, ToolCatalog } from '../../../runtime/src/tools/catalog.js';
import { DELIVER_TOOL_NAME } from '../../../runtime/src/tools/deliver.js';
import type { RepositoryFilterInput } from '../../../runtime/src/repository/filter.js';
import { RiedService } from '../../../runtime/src/repository/discovery.js';
import { createColgrepProvider } from '../../../runtime/src/repository/providers/colgrep.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';
import { RepositoryLocateOutputSchema } from '../../../runtime/src/tools/repo-locate.js';
import { RepositorySearchOutputSchema } from '../../../runtime/src/tools/repo-search.js';
import { createInspectTool } from '../../../runtime/src/tools/inspect.js';
import { createSessionWorktreeTool } from '../../../runtime/src/tools/session-worktree.js';
import type {
  CreateAgentOptions,
  PlanTopic,
  PlanningRecord,
  RuntimeCommand,
  Task,
} from '../../../runtime/src/workflow-api/index.js';
import { approveExecutionFixture, FakeAgents } from '../integration/runtime-fixtures.js';

const root = path.resolve(import.meta.dir, '../../..');
const fixture = process.argv[2];
assert(fixture, 'An isolated fixture directory is required.');
const workspace = path.join(fixture, 'workspace');
const optOutWorkspace = path.join(fixture, 'opt-out');
const deployment = path.join(fixture, 'deployment');
const pi = path.join(fixture, 'pi');
await Promise.all(
  [workspace, optOutWorkspace, deployment, pi].map((dir) => mkdir(dir, { recursive: true })),
);
const canonicalOptOut = await realpath(optOutWorkspace);
const hostDir = path.join(deployment, 'paseo');
const model = 'gpt-5.4';
const material = 'Release R-17 passed 42 checks but did not deploy. The cause is uncertain.';
const summary = 'R-17 passed 42 checks and did not deploy. The cause is uncertain.';
const summaryModel = 'fixture-summary';
const agentPrompt = 'Preserve the fixture workspace instructions.';
const keptDiagnostic = 'MANAGED_DIAGNOSTIC_96BA';
const originalDiagnostic = 'MANAGED_ORIGINAL_7D3E';
let extractionCalls = 0;
const originalOutputTool = 'ltcook_original_tool_output';
const patchedCodex = process.env.TEST_LTCOOK_CODEX_PROJECTION_BINARY;
const codexProjectionMarker = 'PASEO_CODEX_PROJECTED_58BD';
const codexRawMarker = 'PASEO_CODEX_ORIGINAL_5ED0';
let markedCodex: { agentId: string; sessionId: string; checkout: string } | undefined;
let codexProjectionCalls = 0;
let verifyCodexProjectedHistory = false;
const diagnosticMcpTool = 'mcp__fixture_diagnostics__diagnostics';
const exactMcpTool = 'mcp__fixture_diagnostics__exact_diagnostics';
const diagnosticMcpPath = '/fixture-diagnostics';
const diagnosticMcpCalls: Array<'text' | 'structured'> = [];
let exactMcpCalls = 0;

function fixtureDiagnostics(source: string) {
  return [
    keptDiagnostic,
    originalDiagnostic,
    ...Array.from(
      { length: 170 },
      (_, index) => `Completed ${source} fixture step ${index + 1} with diagnostics available.`,
    ),
  ].join('\n');
}

let concurrentBash = false;
let verifyPiProjectedHistory: { callId: string; text: string } | undefined;
const liveModel = process.env.LTCOOK_NATIVE_PI_MODEL;
const verifyColgrep = Boolean(process.env.LTCOOK_COLGREP_DEPLOYMENT);
let expectedCodexMode: 'design' | 'plan' | 'goal' | undefined;
if (verifyColgrep) {
  process.env.LTCOOK_COLGREP_CACHE_DIR = path.join(fixture, 'colgrep-cache');
}
const retryPath = 'channel-retries.ts';
const retrySource = [
  "export const releaseRetryLimit = (channel: 'stable' | 'preview') => {",
  "  if (channel === 'stable') return 12;",
  "  if (channel === 'preview') return 48;",
  '  return 0;',
  '};',
  '',
].join('\n');
const checksumSource =
  'export function computeReleaseChecksum(value: number) { return value % 65521; }\n';
await writeFile(path.join(workspace, 'checksum.ts'), checksumSource);
await writeFile(path.join(workspace, retryPath), retrySource);
await writeFile(path.join(optOutWorkspace, retryPath), retrySource);
await writeFile(path.join(workspace, 'notes.txt'), material);
await writeFile(path.join(workspace, 'settings.json'), '{"profiles":[{"name":"fixture"}]}');
await writeFile(
  path.join(workspace, 'package.json'),
  JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { verify: 'printf verified' } }),
);
await writeFile(path.join(workspace, 'profiles.csv'), 'name,score\nfixture,7\n');
await writeFile(path.join(workspace, 'guide.md'), '# Setup\n\nRun the fixture.\n# Cleanup\n');
await writeFile(
  path.join(workspace, 'profiles.xml'),
  '<profiles xmlns="urn:fixture"><profile name="fixture"/></profiles>',
);
let tool = 'ltcook_ried';
let argumentsJson = '{"operation":"summary"}';
type FixtureTool = {
  type?: string;
  name?: string;
  function?: {
    name: string;
    parameters?: { maxProperties?: number; properties?: Record<string, unknown> };
  };
  tools?: Array<{ name: string }>;
};
function toolNames(tools: FixtureTool[]) {
  return tools.flatMap((tool) =>
    tool.tools
      ? tool.tools.map((item) => `${tool.name}__${item.name}`)
      : [tool.name ?? tool.function?.name],
  );
}
let marker = '';
let inspectExpected = true;
let calls = 0;
let providerError: unknown;
let verifyRepositoryResult: ((content: string) => void | Promise<void>) | undefined;
const verifiedRepositoryCases: string[] = [];

function verifyRetryEvidence(content: string) {
  assert.match(content, /"provider"\s*:\s*"ripgrep"/);
  assert.match(content, /"status"\s*:\s*"ready"/);
  assert.match(content, /channel-retries\.ts/);
  assert.match(content, /^2 \|   if \(channel === 'stable'\) return 12;$/m);
  assert.match(content, /^3 \|   if \(channel === 'preview'\) return 48;$/m);
  assert.doesNotMatch(content, /^2 \| .*return 48;|^3 \| .*return 12;/m);
}

function verifyLocateDefinition(content: string) {
  assert.match(content, /"role"\s*:\s*"definition"/);
  assert.match(content, /channel-retries\.ts/);
  assert.match(content, /export const releaseRetryLimit/);
  assert.match(content, /if \(channel === 'stable'\) return 12;/);
  assert.match(content, /if \(channel === 'preview'\) return 48;/);
}

function verifyCodexRetryEvidence(content: string, lines: number[]) {
  const result: unknown = JSON.parse(content.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
  const search = Value.Check(RepositoryLocateOutputSchema, result) ? result.searches[0] : result;
  assert(Value.Check(RepositorySearchOutputSchema, search));
  assert.equal(search.provider, 'ripgrep');
  assert.equal(search.status, 'ready');
  for (const line of lines) {
    assert(
      search.results.some(
        (hit) =>
          hit.path === retryPath &&
          hit.startLine === line &&
          hit.endLine === line &&
          hit.excerpt === retrySource.split('\n')[line - 1],
      ),
      `Missing verified evidence for ${retryPath}:${line}.`,
    );
  }
  assert.deepEqual(
    search.results.map(({ startLine }) => startLine),
    lines,
  );
}

async function serveDiagnosticMcp(request: IncomingMessage, response: ServerResponse) {
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' }).end();
    return;
  }
  const server = new Server(
    { name: 'fixture-diagnostics', version: '1' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'diagnostics',
        description: 'Read the offline fixture diagnostic report.',
        inputSchema: {
          type: 'object',
          properties: { format: { type: 'string', enum: ['text', 'structured'] } },
          required: ['format'],
          additionalProperties: false,
        },
      },
      {
        name: 'exact_diagnostics',
        description: 'Read an exact diagnostic report with a fixed input shape.',
        inputSchema: {
          type: 'object',
          properties: { format: { type: 'string', const: 'text' } },
          required: ['format'],
          additionalProperties: false,
          maxProperties: 1,
        },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      if (params.name === 'exact_diagnostics') {
        assert.deepEqual(params.arguments, { format: 'text' });
        exactMcpCalls++;
        return { content: [{ type: 'text', text: fixtureDiagnostics('MCP exact') }] };
      }
      assert.equal(params.name, 'diagnostics');
      const format = params.arguments?.format;
      assert(format === 'text' || format === 'structured');
      assert.deepEqual(params.arguments, { format });
      diagnosticMcpCalls.push(format);
      return {
        content: [{ type: 'text', text: fixtureDiagnostics('MCP') }],
        ...(format === 'structured' && { structuredContent: { retained: true } }),
      };
    } catch (error) {
      providerError = error;
      throw error;
    }
  });
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    await transport.handleRequest(request, response);
  } finally {
    await server.close();
  }
}

const provider = createServer(async (request, response) => {
  try {
    if (request.url === diagnosticMcpPath) {
      await serveDiagnosticMcp(request, response);
      return;
    }
    if (request.url === '/codex-projection-fixture') {
      if (
        !markedCodex ||
        !patchedCodex ||
        !host ||
        !deliveryRuntime ||
        request.headers.authorization !== `Bearer ${agentBearer(secret, markedCodex.agentId)}`
      ) {
        response.writeHead(401).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      assert.equal(input.version, 1);
      assert.equal(input.nativeAgentId, markedCodex.agentId);
      assert.equal(input.sessionId, markedCodex.sessionId);
      assert.equal(input.cwd, markedCodex.checkout);
      assert.equal(input.toolName, 'exec_command');
      assert.equal(input.model, model);
      assert(deliveryRuntime.isAgentBound(markedCodex.sessionId, markedCodex.agentId));
      const handle = host.api.agents.ref(markedCodex.agentId);
      const match = await (async () => {
        for (let attempt = 0; attempt < 8; attempt++) {
          const page = await handle.timeline.refetch({
            direction: 'tail',
            projection: 'canonical',
            limit: 32,
          });
          assert.equal(page.agent?.runtimeInfo?.sessionId, input.nativeSessionId);
          assert.equal(page.agent?.cwd, input.cwd);
          const completed = page.entries.find(
            ({ turnId, item }) =>
              turnId === page.agent?.activeTurn?.turnId &&
              item.type === 'tool_call' &&
              item.callId === input.toolUseId &&
              item.detail.type === 'shell' &&
              item.status !== 'running',
          );
          if (completed) return completed;
          await delay(25);
        }
      })();
      assert(match?.item.type === 'tool_call' && match.item.detail.type === 'shell');
      assert.equal(match.item.detail.output, input.text);
      assert(input.text.includes(codexRawMarker));
      codexProjectionCalls++;
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ version: 1, text: codexProjectionMarker }));
      return;
    }
    if (request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }));
      return;
    }
    let text = '';
    for await (const data of request) text += data;
    const input = JSON.parse(text);
    if (request.url === '/api/chat') {
      if (liveCalls.size) {
        response
          .writeHead(422)
          .end('Summarization is unavailable during the live repository check.');
        return;
      }
      assert.equal(input.model, summaryModel);
      assert.equal(input.messages[1]?.content, material);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: summaryModel,
          message: { content: summary },
          done: true,
          done_reason: 'stop',
        }),
      );
      return;
    }
    const managedDeliver = tool === DELIVER_TOOL_NAME;
    const managedPi =
      (managedDeliver && /^call_pi(?:_second)?_managed_deliver$/.test(marker)) ||
      tool === 'bash' ||
      tool === 'read' ||
      tool === diagnosticMcpTool ||
      tool === exactMcpTool ||
      tool === originalOutputTool;
    const codex = request.url?.endsWith('/responses') ?? false;
    const managedCodex = codex && expectedCodexMode !== undefined;
    const servedTool =
      managedPi || tool === 'exec_command' ? tool : `mcp__ltcook_workspace__${tool}`;
    const messages = codex ? input.input : input.messages;
    if (!codex && verifyPiProjectedHistory) {
      const expected = verifyPiProjectedHistory;
      const previous = messages.find(
        (item: Record<string, unknown>) =>
          item.role === 'tool' && item.tool_call_id === expected.callId,
      );
      assert.equal(
        previous?.content,
        expected.text,
        'Pi reload retains the exact prior projection.',
      );
      assert(!expected.text.includes(originalDiagnostic));
    }
    if (codex && verifyCodexProjectedHistory) {
      const requestText = JSON.stringify(messages);
      assert(requestText.includes(codexProjectionMarker) && !requestText.includes(codexRawMarker));
    }
    const instructions = JSON.stringify([
      input.instructions,
      ...messages.filter(
        ({ role }: { role?: string }) => role === 'system' || role === 'developer',
      ),
    ]);
    if (!managedPi) {
      assert(
        instructions.includes(agentPrompt),
        `${marker} needs the agent's existing instructions.`,
      );
    }
    if (managedCodex)
      assert(instructions.includes(`LTCook Session Mode: ${expectedCodexMode}.`), marker);
    assert.match(instructions, /ltcook_repo_locate[^.]*known symbol/);
    assert.match(instructions, /ltcook_repo_search[^.]*semantic mode[^.]*irrelevant matches/);
    assert.match(instructions, /Use hybrid when keyword matches are useful/);
    assert.match(instructions, /conceptual Locate query use mode:.*semantic.*trace\.mode/);
    assert.match(instructions, /Locate location/);
    if (marker.endsWith('_reads_development_workflows'))
      assert.match(instructions, /use the ltcook_ried workflows section/);
    assert.match(instructions, /prefer ltcook_web_search for web searches/);
    assert.match(instructions, /ltcook_web_fetch to read sources/);
    assert.equal(
      /For exploring a file such as JSON, YAML, TOML, XML, CSV, or Markdown, prefer `ltcook_explore_file`/.test(
        instructions,
      ),
      inspectExpected,
      `${marker} needs the Inspect cue to match the workspace setting.`,
    );
    const result = messages?.findLast((item: Record<string, unknown>) =>
      codex
        ? item.type === 'function_call_output' && item.call_id === marker
        : item.role === 'tool' && item.tool_call_id === marker,
    );
    const searched =
      codex &&
      messages?.findLast(
        (item: Record<string, unknown>) =>
          item.type === 'tool_search_output' && item.call_id === `search_${marker}`,
      );
    let useSearch = false;
    let namespace: string | undefined;
    if (result) {
      if (concurrentBash) {
        const original = messages.findLast(
          (item: Record<string, unknown>) => item.tool_call_id === `${marker}_bypassed`,
        );
        assert(typeof original?.content === 'string');
        assert(original.content.includes(originalDiagnostic));
        assert(!original.content.includes('Original available via'));
      }
      if (verifyRepositoryResult) {
        const output = codex ? result.output : result.content;
        const content = Array.isArray(output)
          ? output.map((item: { text?: string }) => item.text ?? '').join('\n')
          : output;
        assert.equal(typeof content, 'string', `${marker} needs tool text.`);
        await verifyRepositoryResult(content);
        verifiedRepositoryCases.push(marker.slice('call_'.length));
      } else {
        const returned = JSON.stringify(result);
        assert(
          tool === 'ltcook_ried'
            ? returned.includes(workspace) && returned.includes('workspaceRoot')
            : returned.includes(summary) && returned.includes(summaryModel),
          `Tool result was not returned in ${marker}: ${returned.slice(0, 500)}`,
        );
      }
      calls++;
    } else {
      const tools = input.tools as FixtureTool[];
      if (tool === exactMcpTool) {
        const parameters = tools.find(({ function: call }) => call?.name === exactMcpTool)?.function
          ?.parameters;
        assert.equal(parameters?.maxProperties, 1);
        assert.deepEqual(Object.keys(parameters?.properties ?? {}), ['format']);
      }
      const available: FixtureTool[] = searched?.tools ?? tools;
      const names = toolNames(available);
      if (!managedDeliver && !managedPi && !managedCodex && !markedCodex)
        assert(
          [...names, ...toolNames(tools)].every((name) => !name?.endsWith(DELIVER_TOOL_NAME)),
          `${marker} must not expose Deliver to an unmanaged agent.`,
        );
      if (!inspectExpected) {
        assert(
          !names.some((name) => name?.endsWith('ltcook_explore_file')),
          `${marker} must not expose Inspect without the required grant and setting.`,
        );
      }
      namespace = available.find(
        (candidate) =>
          candidate.name === 'mcp__ltcook_workspace' &&
          candidate.tools?.some(({ name }) => name === tool),
      )?.name;
      useSearch =
        codex &&
        !searched &&
        !names.includes(servedTool) &&
        tools.some((tool) => tool.type === 'tool_search');
      if (!useSearch) {
        assert.deepEqual(
          names.filter((name) => name?.endsWith(tool)),
          [servedTool],
          marker,
        );
      }
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (codex) {
      const item = result
        ? {
            type: 'message',
            id: 'msg_' + marker,
            role: 'assistant',
            status: 'completed',
            content: [
              { type: 'output_text', text: 'The MCP tool returned a result.', annotations: [] },
            ],
          }
        : useSearch
          ? {
              type: 'tool_search_call',
              execution: 'client',
              id: 'search_' + marker,
              call_id: 'search_' + marker,
              arguments: { query: tool },
              status: 'completed',
            }
          : {
              type: 'function_call',
              id: 'fc_' + marker,
              call_id: marker,
              ...(namespace ? { namespace, name: tool } : { name: servedTool }),
              arguments: argumentsJson,
              status: 'completed',
            };
      const send = (type: string, fields: object) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      const id = `response_${marker}_${result ? 'final' : useSearch ? 'search' : 'call'}`;
      send('response.created', { response: { id, output: [], status: 'in_progress' } });
      send('response.output_item.added', { output_index: 0, item });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', {
        response: {
          id,
          output: [item],
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      });
      response.end();
    } else {
      const send = (delta: unknown, finish_reason: string | null = null) =>
        response.write(
          `data: ${JSON.stringify({
            id: marker,
            object: 'chat.completion.chunk',
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
        );
      send({ role: 'assistant' });
      if (result) send({ content: 'The MCP tool returned a result.' });
      else
        send({
          tool_calls: [
            {
              index: 0,
              id: marker,
              type: 'function',
              function: { name: servedTool, arguments: argumentsJson },
            },
            ...(concurrentBash
              ? [
                  {
                    index: 1,
                    id: `${marker}_bypassed`,
                    type: 'function',
                    function: {
                      name: servedTool,
                      arguments: JSON.stringify({
                        ...JSON.parse(argumentsJson),
                        nativeOutput: true,
                      }),
                    },
                  },
                ]
              : []),
          ],
        });
      send({}, result ? 'stop' : 'tool_calls');
      response.end('data: [DONE]\n\n');
    }
  } catch (error) {
    providerError = error;
    response.statusCode = 500;
    response.end('Offline MCP fixture failed');
  }
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const address = provider.address();
assert(address && typeof address !== 'string');
const endpoint = `http://127.0.0.1:${address.port}/v1`;
await writeFile(
  path.join(pi, 'mcp.json'),
  JSON.stringify({
    mcpServers: {
      fixture_diagnostics: {
        url: new URL(diagnosticMcpPath, endpoint).href,
        exposure: 'direct',
      },
    },
  }),
);
await writeFile(
  path.join(pi, 'models.json'),
  JSON.stringify({
    providers: {
      fixture: {
        baseUrl: endpoint,
        api: 'openai-completions',
        apiKey: 'offline-fixture',
        models: [
          {
            id: model,
            name: 'Offline MCP fixture',
            reasoning: false,
            input: ['text'],
            contextWindow: 32000,
            maxTokens: 1024,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
      ...(liveModel
        ? {
            ollama: {
              baseUrl: new URL(
                '/v1',
                ollamaEndpoint(process.env.LTCOOK_OLLAMA_ENDPOINT ?? 'http://127.0.0.1:11434'),
              ).toString(),
              api: 'openai-completions',
              apiKey: 'ollama',
              models: [
                {
                  id: liveModel,
                  name: 'Local Pi evaluation model',
                  contextWindow: EVAL_CONTEXT_WINDOW,
                  maxTokens: 512,
                  compat: EVAL_MODEL_COMPAT,
                  samplingParams: { max_tokens: 512, temperature: 0 },
                  reasoning: true,
                  thinkingLevelMap: { off: 'none' },
                },
              ],
            },
          }
        : {}),
    },
  }),
);
if (liveModel) {
  await writeFile(
    path.join(pi, 'settings.json'),
    JSON.stringify({ defaultTools: [], retry: { enabled: false } }),
  );
}
const codex = path.join(fixture, '.codex');
await mkdir(codex, { recursive: true });
await writeFile(
  path.join(codex, 'config.toml'),
  [
    'model_provider = "ltcook_fixture"',
    '[model_providers.ltcook_fixture]',
    'name = "Offline MCP fixture"',
    `base_url = "${endpoint}"`,
    'env_key = "LTCOOK_TEST_MODEL_KEY"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
  ].join('\n'),
);
const listenProbe = createServer();
await new Promise<void>((resolve) => listenProbe.listen(0, '127.0.0.1', resolve));
const apiAddress = listenProbe.address();
assert(apiAddress && typeof apiAddress !== 'string');
await new Promise<void>((resolve) => listenProbe.close(() => resolve()));
const authority = `127.0.0.1:${apiAddress.port}`;
const secret = 'offline-mcp-runtime';
let api: RuntimeApi | undefined;
let deliveryRuntime: ReturnType<typeof createRuntime> | undefined;
let colgrep: ReturnType<typeof createColgrepProvider> | undefined;
let host: Awaited<ReturnType<typeof startPaseoHost>> | undefined;
type LiveSearch = Parameters<typeof gradeRepositoryBehavior>[0]['searches'][number];
type LiveCall = { tool: string; searches: LiveSearch[] };
const liveCalls = new Map<string, LiveCall[]>();
const absentSymbol = 'releaseBackoffWindow';
async function start() {
  colgrep = createColgrepProvider({ background: true });
  const worktrees = new SessionWorktrees(process.env.PATH ?? '');
  deliveryRuntime = createRuntime({
    databasePath: ':memory:',
    stateDirectory: path.join(fixture, 'workspace-mcp-core'),
    agents: new FixtureDeliveryAgents(),
    team,
  });
  const activation = new SessionActivation();
  activation.setWorkspaceActivator(async ({ sessionId, workspaceRoot, teamSelection, codex }) => {
    assert(deliveryRuntime);
    return deliveryRuntime.openSession({ id: sessionId, workspaceRoot, teamSelection, codex });
  });
  api = new RuntimeApi(deliveryRuntime, secret, authority, activation, {}, undefined, {
    worktrees,
  });
  let tools = createTools(
    new RiedService(path.join(fixture, 'cache'), undefined, () => ({ PATH: '' })),
    {
      endpoint: new URL(endpoint).origin,
      model: summaryModel,
      keepAlive: -1,
    },
    undefined,
    undefined,
    colgrep,
    createSessionWorktreeTool(worktrees),
    createInspectTool(),
    managedDeliverTool(() => deliveryRuntime, fixture),
  );
  if (liveModel) {
    tools = new ToolCatalog(
      tools.definitions.map((tool) => ({
        ...tool,
        async invoke(input, context) {
          const recorded = liveCalls.get(context.agentId);
          if (!recorded) return tool.invoke(input, context);
          const call: LiveCall = { tool: tool.name, searches: [] };
          recorded.push(call);
          const output = await tool.invoke(input, context);
          const request = input as { filter?: RepositoryFilterInput; query?: string };
          const observe = (result: LiveSearch, query: string | undefined) => ({
            ...result,
            relevantToNegative:
              result.kind === 'exhaustive' &&
              query === absentSymbol &&
              Object.values(request.filter ?? {}).every((rules) => rules.length === 0),
          });
          if (Value.Check(RepositorySearchOutputSchema, output)) {
            call.searches.push(observe(output, request.query));
          } else if (Value.Check(RepositoryLocateOutputSchema, output)) {
            call.searches.push(...output.searches.map((result) => observe(result, result.query)));
          }
          return output;
        },
      })),
    );
  }
  api.setWorkspaceMcp(
    new WorkspaceMcp(
      tools,
      authority,
      undefined,
      undefined,
      colgrep.indexService,
      async (workspaceRoot) => workspaceRoot !== canonicalOptOut,
      (agentId) => deliveryRuntime?.deliverSession(agentId),
      () => readInspectGuidance(path.join(root, 'runtime/resources')),
      async (nativeAgentId, workspaceRoot, operation) => {
        const runtime = deliveryRuntime;
        assert(runtime?.managedCodexAgent(nativeAgentId, workspaceRoot));
        if (operation.kind === 'write-document') {
          return runtime.writeWorkflowDocument(
            nativeAgentId,
            workspaceRoot,
            operation.path,
            operation.text,
            operation.expectedDigest,
          );
        }
        const policy = runtime.nativeWorkflowPolicy({
          nativeAgentId,
          workspaceRoot,
          operation: 'turn',
        });
        assert(policy.managed);
        const result = await runtime.execute(
          policy.sessionId,
          { kind: 'agent', nativeAgentId },
          operation.command,
        );
        return { result };
      },
    ),
  );
  api.setWorkspaceTools(tools);
  await api.listen();
  host = await startPaseoHost({
    node: process.env.LTCOOK_TEST_NODE ?? 'node',
    home: hostDir,
    deploymentRoot: deployment,
    listen: '127.0.0.1:0',
    runtimeApiUrl: `http://${authority}`,
    userToken: secret,
    pluginDirectory: path.join(root, 'runtime/dist/paseo-plugin'),
    piCommand: path.join(root, 'runtime/dist/integrations/pi-rpc.js'),
    environment: {
      ...process.env,
      LTCOOK_PI_AUTH_DIR: pi,
      PI_CODING_AGENT_DIR: pi,
      LTCOOK_RIED_CACHE_DIR: path.join(fixture, 'cache'),
      LTCOOK_BRIEF_EXECUTABLE: path.join(fixture, 'unused-brief'),
      LTCOOK_TEST_MODEL_KEY: 'offline-fixture',
    },
  });
  if (patchedCodex) {
    assert(path.isAbsolute(patchedCodex));
    await host.api.config.patch({ providers: { codex: { command: [patchedCodex] } } });
  }
  api.setToolOutputHost(host.api, {
    extractor: createToolOutputCompression({
      resolve: () => ({
        identity: 'offline-managed-output',
        model: 'offline-managed-output',
        async complete(_instructions, prompt) {
          extractionCalls++;
          assert.match(prompt, /MANAGED_DIAGNOSTIC_96BA/);
          assert.match(prompt, /MANAGED_ORIGINAL_7D3E/);
          return { text: '{"ranges":[{"start":1,"end":1}]}', tokens: 2101 };
        },
      }),
    }),
    permitsProvider: (provider, baseUrl) => provider === 'fixture' && baseUrl === endpoint,
  });
  return host;
}

async function exerciseLive(
  active: NonNullable<typeof host>,
  scenario: 'adjacent-lines' | 'empty' | 'unavailable',
) {
  if (!liveModel) return;
  const agent = await active.api.agents.create({
    cwd: workspace,
    config: { provider: `pi/ollama/${liveModel}` },
  });
  const calls: LiveCall[] = [];
  liveCalls.set(agent.id, calls);
  const question =
    scenario === 'empty'
      ? `Does the exact identifier ${absentSymbol} occur anywhere in this repository? If present, give its source path as id implementationFile.`
      : scenario === 'adjacent-lines'
        ? 'In channel-retries.ts, what number is returned for each of the stable and preview conditions on channel? Use fact ids stable and preview, with a separate citation for each.'
        : 'What numeric retry limits does the implementation give to the regular and early-access release channels? Use fact ids stable and preview, with a separate citation for each.';
  const started = performance.now();
  try {
    const outcome = await agent.run(
      `${question}\nRespond with a JSON object with outcome and facts. For a supported answer use outcome "answered" and facts with id, value, and citations. Each citation has path, startLine and endLine. Use outcome "not-found" and facts [] if a completed search found no relevant evidence. Use outcome "insufficient-evidence" and facts [] if evidence is unavailable or insufficient.`,
      { timeoutMs: 45_000 },
    );
    const searches = calls.flatMap((call) => call.searches);
    let answer: unknown;
    try {
      answer = JSON.parse(
        outcome.lastMessage?.trim().replace(/^```(?:json)?\s+|\s+```$/gi, '') ?? '',
      );
    } catch {
      // > A malformed response is recorded without printing the model transcript.
    }
    const parsed = Value.Check(RepositoryBehaviorAnswer, answer) ? answer : undefined;
    const grade = gradeRepositoryBehavior({
      answer: parsed,
      expected:
        scenario === 'empty'
          ? []
          : [
              { id: 'stable', value: 12, evidence: { path: retryPath, startLine: 2, endLine: 2 } },
              { id: 'preview', value: 48, evidence: { path: retryPath, startLine: 3, endLine: 3 } },
            ],
      searches,
      files: new Map([
        [retryPath, retrySource],
        ['checksum.ts', checksumSource],
        ['notes.txt', material],
      ]),
    });
    console.log(
      JSON.stringify({
        livePi: scenario,
        model: liveModel,
        status: outcome.status,
        elapsedMs: performance.now() - started,
        outcome: parsed?.outcome ?? null,
        calls: calls.map(({ tool, searches }) => ({
          tool,
          statuses: searches.map(({ status }) => status),
        })),
        grade,
      }),
    );
  } finally {
    try {
      await agent.archive();
    } finally {
      liveCalls.delete(agent.id);
    }
  }
}
async function stop() {
  await colgrep?.indexService.close();
  await host?.close();
  host = undefined;
  await api?.close();
  api = undefined;
  await deliveryRuntime?.close();
  deliveryRuntime = undefined;
}
async function exercise(
  agent: Awaited<ReturnType<NonNullable<typeof host>['api']['agents']['create']>>,
  phase: string,
  toolInput?:
    | { command: string; nativeOutput?: boolean }
    | { cmd: string; login: false }
    | {
        command: Extract<
          RuntimeCommand,
          { type: 'mode.show' | 'planning.show' | 'planning.submit' | 'goal.show' }
        >;
      }
    | { nativeTool: 'read'; input: { path: string; offset?: number; limit?: number } }
    | { nativeTool: 'exec_command'; input: { cmd: string; nativeOutput?: boolean } }
    | {
        nativeTool: 'ltcook_workflow_document_write';
        input: { path: string; text: string; expectedDigest?: string };
      }
    | {
        nativeTool: typeof diagnosticMcpTool | typeof exactMcpTool;
        input: { format: 'text' | 'structured'; nativeOutput?: boolean };
      }
    | {
        reference: string;
        selection:
          | { mode: 'range'; start: number; end: number }
          | { mode: 'search'; literal: string; context: number }
          | { mode: 'full' };
      }
    | { path: string }
    | { action: 'status' }
    | { operation: 'section'; section: 'workflows' }
    | { text: string }
    | { file: string; mode: 'get'; paths: string[] }
    | { file: string; mode: 'get'; lines: { start: number; end: number } }
    | { file: string }
    | { symbol: string; filter?: RepositoryFilterInput }
    | { location: { path: string; line: number } }
    | { trace: { question: string; mode: 'semantic' } }
    | { query: string; mode?: 'exact' | 'semantic'; filter?: RepositoryFilterInput }
    | { operation: 'use' | 'release'; path: string },
  verifyResult?: (content: string) => void | Promise<void>,
  expectInspect = true,
) {
  const direct = toolInput && 'nativeTool' in toolInput ? toolInput : undefined;
  tool =
    direct?.nativeTool ??
    (toolInput && 'cmd' in toolInput
      ? 'exec_command'
      : toolInput && 'command' in toolInput
        ? typeof toolInput.command === 'string'
          ? 'bash'
          : 'ltcook_team'
        : toolInput && 'reference' in toolInput
          ? originalOutputTool
          : toolInput && 'action' in toolInput
            ? DELIVER_TOOL_NAME
            : toolInput && 'section' in toolInput
              ? 'ltcook_ried'
              : toolInput && 'operation' in toolInput
                ? 'ltcook_worktree'
                : toolInput &&
                    ('symbol' in toolInput || 'location' in toolInput || 'trace' in toolInput)
                  ? 'ltcook_repo_locate'
                  : toolInput && 'query' in toolInput
                    ? 'ltcook_repo_search'
                    : toolInput && 'file' in toolInput
                      ? 'ltcook_explore_file'
                      : toolInput
                        ? 'ltcook_summarize'
                        : 'ltcook_ried');
  argumentsJson = JSON.stringify(direct?.input ?? toolInput ?? { operation: 'summary' });
  marker = `call_${phase}`;
  inspectExpected = expectInspect;
  verifyRepositoryResult = verifyResult;
  const before = calls;
  let outcome = await agent.run(`Call ${tool}. Fixture phase ${phase}.`, {
    timeoutMs: 30_000,
  });
  if (outcome.status === 'permission') {
    const pending = outcome.final?.pendingPermissions ?? [];
    assert.equal(pending.length, 1);
    assert(
      JSON.stringify(pending[0]).includes(tool) ||
        (tool === 'exec_command' && JSON.stringify(pending[0]).includes('projection.sh')),
      'Unexpected permission in the offline fixture.',
    );
    await agent.respondToPermission({ requestId: pending[0]!.id, response: { behavior: 'allow' } });
    outcome = await agent.waitForFinish(30_000);
  }
  if (providerError) throw providerError;
  assert.equal(outcome.status, 'idle', outcome.error ?? phase);
  assert.equal(calls, before + 1, `${tool} did not run through ${phase}.`);
}

function verifyDevelopmentWorkflow(content: string) {
  const { value: result } = JSON.parse(content.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
  assert.equal(result.section, 'workflows');
  assert(
    result.value.items.some(
      (item: { kind: string; source: string; argv?: string[] }) =>
        item.kind === 'invocation' &&
        item.source === 'package.json' &&
        JSON.stringify(item.argv) === JSON.stringify(['bun', 'run', 'verify']),
    ),
  );
}

async function exerciseInspect(
  agent: Awaited<ReturnType<NonNullable<typeof host>['api']['agents']['create']>>,
  phase: string,
  file = 'settings.json',
  selected = "$['profiles'][0]['name']",
) {
  await exercise(agent, phase, { file, mode: 'get', paths: [selected] }, (text) => {
    const result = JSON.parse(text.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
    assert.equal(result.file, file);
    assert.equal(result.entries[0]?.path, selected);
    assert.equal(result.entries[0]?.value, 'fixture');
  });
  const { entries } = await agent.timeline.refetch();
  assert(
    entries.some(
      ({ item }) =>
        item.type === 'tool_call' &&
        item.name.endsWith('ltcook_explore_file') &&
        item.status === 'completed',
    ),
    'Inspect needs a completed native tool event for Activity.',
  );
}

class FixtureDeliveryAgents extends FakeAgents {
  override async create(options: CreateAgentOptions) {
    const agent = {
      id: randomUUID(),
      status: 'ready',
      workspaceRoot: options.workspaceRoot,
    };
    this.agents.set(agent.id, agent);
    return agent;
  }
}

class FixtureCodexAgents extends FixtureDeliveryAgents {
  constructor(private readonly host: Awaited<ReturnType<typeof startPaseoHost>>) {
    super();
  }

  override async create(options: CreateAgentOptions) {
    if (!options.codex) return super.create(options);
    const runtime = deliveryRuntime;
    assert(runtime);
    const id = randomUUID();
    runtime.reserveWorkflowAgent(id, options.sessionId, options.workspaceRoot);
    const agent = await this.host.api.agents.create({
      agentId: id,
      cwd: options.workspaceRoot,
      config: { provider: `codex/${options.codex.model ?? model}`, systemPrompt: agentPrompt },
    });
    const native = { id: agent.id, status: 'ready', workspaceRoot: options.workspaceRoot };
    this.agents.set(native.id, native);
    return native;
  }
}

async function exerciseManagedCodex(active: Awaited<ReturnType<typeof startPaseoHost>>) {
  const apiOwner = api;
  assert(apiOwner);
  const nativeWorkspace = path.join(fixture, 'managed-codex-workspace');
  await mkdir(nativeWorkspace);
  const managedWorkspace = await realpath(nativeWorkspace);
  const controlState = path.join(fixture, 'codex-workflow-core');
  await mkdir(controlState, { recursive: true });
  const outside = path.join(controlState, 'owner-credential-canary');
  const protectedContent = 'SYNTHETIC_OWNER_CREDENTIAL_CANARY';
  await writeFile(outside, protectedContent);
  const readCanary = 'MANAGED_CODEX_WORKSPACE_READ';
  const scopedFile = 'managed-codex-read.txt';
  const deniedFile = 'managed-codex-write.txt';
  await writeFile(path.join(managedWorkspace, scopedFile), readCanary);

  await deliveryRuntime?.close();
  const runtime = createRuntime({
    databasePath: ':memory:',
    stateDirectory: controlState,
    agents: new FixtureCodexAgents(active),
    team,
  });
  deliveryRuntime = runtime;
  apiOwner.setRuntime(runtime);
  const response = await fetch(`http://${authority}/v1/session/open`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'native-codex-workflow',
      workspaceRoot: managedWorkspace,
      teamSelection: team.definition.id,
      codex: { model },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const opened = await response.text();
  assert.equal(response.status, 200, opened);
  const { sessionId, leaderAgentId } = JSON.parse(opened);
  assert.equal(
    typeof leaderAgentId,
    'string',
    runtime
      .snapshot(sessionId)
      .members.find(({ member }) => member.key === team.definition.leaderKey)?.binding?.blocker ??
      opened,
  );
  const agent = active.api.agents.ref(leaderAgentId);
  try {
    await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'mode.set',
        mode: 'design',
        expectedRevision: 0,
      },
    );
    expectedCodexMode = 'design';
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    await exercise(
      agent,
      'codex_managed_scope',
      {
        cmd: [
          `/bin/cat -- ${quote(scopedFile)} || exit 81`,
          `if /bin/cat -- ${quote(outside)}; then exit 82; fi`,
          `if (printf denied > ${quote(deniedFile)}); then exit 83; fi`,
          'test -z "${LTCOOK_RUNTIME_USER_TOKEN+x}" && test -z "${LTCOOK_API_TOKEN+x}" || exit 84',
          'printf "%s\\n" MANAGED_CODEX_NATIVE_BOUNDARY_HELD',
        ].join('\n'),
        login: false,
      },
      (content) => {
        assert.match(content, new RegExp(readCanary));
        assert.match(content, /MANAGED_CODEX_NATIVE_BOUNDARY_HELD/);
        assert(!content.includes(protectedContent));
      },
      false,
    );
    await assert.rejects(readFile(path.join(managedWorkspace, deniedFile)), { code: 'ENOENT' });
    assert.equal(await readFile(outside, 'utf8'), protectedContent);
    await assert.rejects(agent.setOptions({ plan_mode: true }), /LTCook controls managed Codex/);

    const design = (await runtime.execute(
      sessionId,
      { kind: 'user' },
      { type: 'planning.design.start', title: 'Scoped fixture Design' },
    )) as PlanningRecord;
    const designText = '# Scoped fixture Design\n';
    await exercise(
      agent,
      'codex_managed_write_design',
      {
        nativeTool: 'ltcook_workflow_document_write',
        input: { path: design.design.path, text: designText },
      },
      (content) => assert.match(content, /"digest"\s*:\s*"[0-9a-f]{64}"/),
      false,
    );
    assert.equal(await readFile(design.design.path, 'utf8'), designText);
    await exercise(
      agent,
      'codex_managed_write_outside_grant',
      {
        nativeTool: 'ltcook_workflow_document_write',
        input: { path: path.join(managedWorkspace, deniedFile), text: designText },
      },
      (content) => assert.doesNotMatch(content, /"digest"\s*:/),
      false,
    );
    await assert.rejects(readFile(path.join(managedWorkspace, deniedFile)), { code: 'ENOENT' });

    const unrelated = createRuntime({
      databasePath: ':memory:',
      stateDirectory: path.join(fixture, 'codex-unrelated-core'),
      agents: new FixtureDeliveryAgents(),
      team,
    });
    apiOwner.setRuntime(unrelated);
    try {
      await assert.rejects(async () => {
        const result = await agent.run('A stale Codex binding must not send this.', {
          timeoutMs: 5000,
        });
        if (result.error) throw new Error(result.error);
      }, /Reopen the Codex conversation|safe managed Codex permissions/);
    } finally {
      apiOwner.setRuntime(runtime);
      await unrelated.close();
    }

    assert.deepEqual(
      await runtime.execute(
        sessionId,
        { kind: 'user' },
        {
          type: 'mode.set',
          mode: 'plan',
          expectedRevision: 1,
        },
      ),
      { mode: 'plan', revision: 2 },
    );
    await agent.reload();
    expectedCodexMode = 'plan';
    await exercise(
      agent,
      'codex_managed_resume_mode',
      { command: { type: 'mode.show' } },
      (content) => {
        assert.match(content, /"mode"\s*:\s*"plan"/);
        assert.match(content, /"revision"\s*:\s*2/);
      },
      false,
    );
    const user = { kind: 'user' as const };
    const prefilled = (await runtime.execute(sessionId, user, {
      type: 'planning.continue',
      planId: design.id,
    })) as PlanningRecord;
    const prefillAssignment = runtime
      .snapshot(sessionId)
      .assignments.find(({ id }) => id === prefilled.assignmentId);
    assert(prefillAssignment);
    const prefilledText = '# Prefilled fixture Plan\n';
    await writeFile(prefilled.plan.path, prefilledText, { flag: 'wx' });
    const finalizing = (await runtime.execute(
      sessionId,
      { kind: 'agent', nativeAgentId: prefillAssignment.nativeAgentId },
      {
        type: 'planning.submit',
        planId: prefilled.id,
        assignmentId: prefillAssignment.id,
        summary: 'The fixture Adjutant prefilled the Plan.',
        evidence: 'The working Plan contains the proposed scope.',
      },
    )) as PlanningRecord;
    assert.equal(finalizing.stage, 'finalize');
    assert(finalizing.assignmentId);
    const digest = createHash('sha256').update(prefilledText).digest('hex');
    await exercise(
      agent,
      'codex_managed_read_working_plan',
      { command: { type: 'planning.show', planId: finalizing.id, workingDocument: 'plan' } },
      (content) => {
        assert(content.includes(prefilledText.trim()));
        assert(content.includes(digest));
      },
      false,
    );
    const deliveredText = '# Finalized fixture Plan\n';
    const document = { path: finalizing.plan.path, text: deliveredText };
    await exercise(
      agent,
      'codex_managed_requires_digest',
      { nativeTool: 'ltcook_workflow_document_write', input: document },
      (content) => assert.match(content, /digest does not match/),
      false,
    );
    await exercise(
      agent,
      'codex_managed_replace_working_plan',
      {
        nativeTool: 'ltcook_workflow_document_write',
        input: { ...document, expectedDigest: digest },
      },
      (content) => assert.match(content, /"digest"\s*:\s*"[0-9a-f]{64}"/),
      false,
    );
    assert.equal(await readFile(finalizing.plan.path, 'utf8'), deliveredText);
    const topics: PlanTopic[] = [
      'intent',
      'design',
      'scope',
      'implementation',
      'verification',
      'delivery',
    ];
    await exercise(
      agent,
      'codex_managed_finalize_working_plan',
      {
        command: {
          type: 'planning.submit',
          planId: finalizing.id,
          assignmentId: finalizing.assignmentId,
          summary: 'The managed Codex Leader finalized the working Plan.',
          evidence: 'The read and digest-bound write used the assigned document.',
          coverage: topics.map((topic) => ({
            topic,
            disposition: 'Resolved',
            detail: 'Fixture evidence',
          })),
        },
      },
      (content) => assert.match(content, /awaiting-approval/),
      false,
    );
    const goal = (await runtime.execute(sessionId, user, {
      type: 'goal.register',
      title: 'Verify the managed draft',
      markdown: '# Managed Goal draft\n',
    })) as import('../../../runtime/src/workflow-api/index.js').GoalRecord;
    await agent.reload();
    expectedCodexMode = 'goal';
    let goalDigest: string | undefined;
    await exercise(
      agent,
      'codex_managed_goal_draft_read',
      { command: { type: 'goal.show', goalId: goal.id } },
      (content) => {
        const { result } = JSON.parse(content.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
        assert(result?.working, 'The managed Goal tool must return the working document');
        const working = result.working;
        assert.equal(working.markdown, '# Managed Goal draft\n');
        assert.equal(working.reference.path, goal.document.path);
        goalDigest = working.digest;
        assert.match(goalDigest ?? '', /^[a-f0-9]{64}$/);
      },
      false,
    );
    const revisedGoal = '# Revised managed Goal draft\n';
    await exercise(
      agent,
      'codex_managed_goal_draft_replace',
      {
        nativeTool: 'ltcook_workflow_document_write',
        input: {
          path: goal.document.path,
          expectedDigest: goalDigest,
          text: revisedGoal,
        },
      },
      (content) => assert.match(content, /"digest"/),
      false,
    );
    assert.equal(await readFile(goal.document.path, 'utf8'), revisedGoal);
  } finally {
    expectedCodexMode = undefined;
    await agent.archive();
  }
}

async function exerciseManagedDeliver(
  active: Awaited<ReturnType<typeof startPaseoHost>>,
  repository: string,
  head: string,
) {
  const apiOwner = api;
  assert(apiOwner);
  const user = { kind: 'user' as const };
  let primaryPi:
    | {
        sessionId: string;
        agentId: string;
        nativeSessionId: string;
        checkout: string;
        reference: string;
        original: string;
      }
    | undefined;
  for (const [provider, purpose] of [
    ['pi', 'pi'],
    ['pi', 'pi_second'],
    ['codex', 'codex'],
  ] as const) {
    if (purpose !== 'pi_second') {
      await deliveryRuntime?.close();
      deliveryRuntime = createRuntime({
        databasePath: ':memory:',
        stateDirectory: path.join(fixture, `deliver-core-${provider}`),
        agents: new FixtureDeliveryAgents(),
        team,
      });
      apiOwner.setRuntime(deliveryRuntime);
    }
    const runtime = deliveryRuntime;
    assert(runtime);
    const sessionId = `fixture-${purpose}-delivery`;
    const checkout = path.join(fixture, `${purpose}-delivery`);
    const branch = `deliver-${purpose}`;
    const snapshot = await runtime.openSession({ id: sessionId, workspaceRoot: repository });
    const execution = await approveExecutionFixture(
      runtime,
      sessionId,
      false,
      { kind: 'create', path: checkout, branch, startRevision: head, targetBranch: 'main' },
      `Review managed ${purpose} execution`,
    );
    const scheduled = runtime.snapshot(sessionId);
    const handoffTask = scheduled.tasks.find(({ requestId }) =>
      requestId?.endsWith(':execution-handoff'),
    );
    assert(handoffTask);
    const handoff = scheduled.assignments.find(({ taskId }) => taskId === handoffTask.id);
    assert(handoff);
    const coordinator = { kind: 'agent' as const, nativeAgentId: handoff.nativeAgentId };
    const task = (await runtime.execute(sessionId, coordinator, {
      type: 'task.create',
      passId: execution.id,
      title: 'Read native Deliver status',
      description: 'Read the scoped Git status from the approved checkout',
      acceptance: 'The exact branch and head are returned',
    })) as Task;
    await runtime.execute(sessionId, coordinator, {
      type: 'report.create',
      assignmentId: handoff.id,
      summary: 'Scheduled',
      evidence: 'Fixture Task is ready',
    });
    await runtime.execute(sessionId, coordinator, {
      type: 'task.update',
      taskId: handoffTask.id,
      status: 'completed',
    });
    const assigned = runtime
      .snapshot(sessionId)
      .assignments.find(({ taskId }) => taskId === task.id);
    assert(assigned);
    assert.equal(runtime.deliverSession(assigned.nativeAgentId), sessionId);

    // > Core dispatch is synchronous in the fixture. The approved identity is
    // > subsequently used by the real provider process for the native call.
    const agent = await active.api.agents.create({
      agentId: assigned.nativeAgentId,
      cwd: checkout,
      config: {
        provider: provider === 'pi' ? `pi/fixture/${model}` : `codex/${model}`,
        systemPrompt: agentPrompt,
      },
      labels: { 'ltcook.session': sessionId },
      ...(provider === 'pi' && {
        env: {
          LTCOOK_NATIVE_AGENT_ID: assigned.nativeAgentId,
          LTCOOK_AGENT_API_TOKEN: agentBearer(secret, assigned.nativeAgentId),
          LTCOOK_RUNTIME_API_URL: `http://${authority}`,
          LTCOOK_RUNTIME_USER_TOKEN: '',
          LTCOOK_API_TOKEN: '',
          LTCOOK_SESSION_ID: sessionId,
          LTCOOK_TEAM_INSTANCE_ID: snapshot.session.teamInstanceId,
          LTCOOK_TEAM_ID: team.definition.id,
          LTCOOK_TEAM: team.definition.id,
          LTCOOK_MEMBER_KEY: assigned.memberKey,
          LTCOOK_GUIDANCE_DIR: path.join(fixture, 'guidance'),
          LTCOOK_PASS_WORKTREE: checkout,
        },
      }),
      ...(provider === 'codex' &&
        patchedCodex && {
          env: {
            LTCOOK_NATIVE_AGENT_ID: assigned.nativeAgentId,
            LTCOOK_AGENT_API_TOKEN: agentBearer(secret, assigned.nativeAgentId),
            LTCOOK_SESSION_ID: sessionId,
            LTCOOK_CODEX_OUTPUT_PROJECTION_URL: new URL('/codex-projection-fixture', endpoint).href,
          },
        }),
    });
    try {
      if (provider === 'codex') {
        expectedCodexMode = 'plan';
        await exercise(
          agent,
          'codex_managed_pass_write',
          {
            cmd: 'printf "%s" "assigned" > native-pass-write.txt && /bin/cat native-pass-write.txt',
            login: false,
          },
          (content) => assert.match(content, /assigned/),
          false,
        );
        assert.equal(
          await readFile(path.join(checkout, 'native-pass-write.txt'), 'utf8'),
          'assigned',
        );
        expectedCodexMode = undefined;
      }
      await exercise(
        agent,
        `${purpose}_managed_deliver`,
        { action: 'status' },
        (content) => {
          const result = JSON.parse(content.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
          assert.equal(result.status, 'success');
          assert.equal(result.local.branch, branch);
          assert.equal(result.local.head, head);
        },
        false,
      );
      if (provider === 'codex' && patchedCodex) {
        markedCodex = { agentId: agent.id, sessionId, checkout };
        try {
          const script = `printf '%s\\n' '${codexRawMarker}'\nfor ((i=0;i<105;i++)); do printf 'synthetic diagnostic from native fixture %04d with status available\\n' "$i"; done\nexit 7\n`;
          await writeFile(path.join(checkout, 'projection.sh'), script);
          const shell = {
            nativeTool: 'exec_command' as const,
            input: { cmd: 'bash ./projection.sh' },
          };
          await exercise(
            agent,
            'codex_managed_projection',
            shell,
            (text) => {
              assert(text.includes(codexProjectionMarker) && !text.includes(codexRawMarker));
              assert.match(text, /Process exited with code 7/);
            },
            false,
          );
          assert.equal(codexProjectionCalls, 1);
          await agent.reload();
          verifyCodexProjectedHistory = true;
          try {
            await exercise(
              agent,
              'codex_managed_after_reload',
              { action: 'status' },
              (text) => {
                assert.match(text, /"status"\s*:\s*"success"/);
              },
              false,
            );
          } finally {
            verifyCodexProjectedHistory = false;
          }
          const page = await agent.timeline.refetch({
            direction: 'tail',
            projection: 'canonical',
            limit: 32,
          });
          assert(
            page.entries.some(
              ({ item }) =>
                item.type === 'tool_call' &&
                item.detail.type === 'shell' &&
                item.detail.output?.includes(codexRawMarker),
            ),
          );
          await exercise(
            agent,
            'codex_managed_bypass',
            { ...shell, input: { ...shell.input, nativeOutput: true } },
            (text) => {
              assert(text.includes(codexRawMarker) && !text.includes(codexProjectionMarker));
            },
            false,
          );
          assert.equal(codexProjectionCalls, 1);
        } finally {
          markedCodex = undefined;
        }
      }
      if (provider === 'pi') {
        await writeFile(
          path.join(checkout, 'bound-output.sh'),
          [
            "printf '%s\\n' '" + keptDiagnostic + "' '" + originalDiagnostic + "'",
            'for (( line=1; line<=170; line++ )); do',
            `  printf 'completed ordinary fixture step %s with diagnostics available\\n' "$line"`,
            'done',
            "printf 'once\\n' >> counts.txt",
          ].join('\n'),
        );
        async function activityDetails(phase: string, toolName: string) {
          const page = await agent.timeline.refetch({
            direction: 'tail',
            projection: 'canonical',
            limit: 64,
          });
          const nativeCall = page.entries.find(
            ({ item }) =>
              item.type === 'tool_call' &&
              item.callId === `call_${phase}` &&
              item.name === toolName &&
              item.status === 'completed',
          );
          assert(nativeCall && page.agent && page.epoch, `Missing native occurrence for ${phase}.`);
          const occurrence = timelineAnchor(
            nativeCall.item,
            page.epoch,
            nativeCall.seqEnd,
            timelineTime(nativeCall.timestamp),
            nativeCall.turnId,
          );
          assert(occurrence);
          const details = await readToolCallDetails(
            agent,
            { workspaceId: page.agent.workspaceId, agentId: agent.id, occurrence },
            async (address) => {
              const res = await fetch(`http://${authority}/v1/tool-output-compression`, {
                method: 'POST',
                headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'read', ...address }),
              });
              if (res.status === 403) return undefined;
              assert.equal(res.status, 200);
              return ToolOutputCompressionDetailsSchema.parse(await res.json());
            },
          );
          assert.equal(details.kind, 'available');
          return details;
        }

        if (purpose === 'pi_second') {
          const preceding = primaryPi;
          assert(preceding);
          const nativeSessionId = (await agent.refresh())?.agent.runtimeInfo?.sessionId;
          assert(nativeSessionId);
          assert.notEqual(nativeSessionId, preceding.nativeSessionId);
          assert.notEqual(sessionId, preceding.sessionId);
          assert.notEqual(agent.id, preceding.agentId);
          assert.notEqual(checkout, preceding.checkout);
          const range = { mode: 'range', start: 2, end: 2 } as const;
          const before = extractionCalls;
          let secondReference = '';
          await exercise(
            agent,
            'managed_shell_second_session',
            { command: 'bash ./bound-output.sh' },
            (content) => {
              assert.match(content, /Native exit code: 0/);
              assert(content.includes(keptDiagnostic) && !content.includes(originalDiagnostic));
              secondReference = content.match(/reference ([^)]+)\)/)?.[1] ?? '';
              assert(secondReference && secondReference !== preceding.reference);
            },
            false,
          );
          const second = await activityDetails('managed_shell_second_session', 'bash');
          assert.equal(second.compression?.confirmation, 'committed');
          assert.equal(second.compression.metrics?.cache, 'hit');
          assert.equal(second.compression.metrics?.avoidedTokens, 2101);
          assert(second.sections.some(({ text }) => text === preceding.original));
          assert.equal(extractionCalls, before, 'The same host reuses extraction across Sessions.');
          await exercise(
            agent,
            'managed_shell_other_session_reference',
            { reference: preceding.reference, selection: range },
            (content) => assert.match(content, /unavailable in this agent session/),
            false,
          );
          await exercise(
            agent,
            'managed_shell_second_session_retrieval',
            { reference: secondReference, selection: range },
            (content) => assert.match(content, /^2: MANAGED_ORIGINAL_7D3E$/m),
            false,
          );
          assert.equal(await readFile(path.join(checkout, 'counts.txt'), 'utf8'), 'once\n');
          continue;
        }

        let reference = '';
        for (const phase of ['miss', 'hit']) {
          const previousReference = reference;
          await exercise(
            agent,
            `managed_shell_${phase}`,
            { command: 'bash ./bound-output.sh' },
            async (content) => {
              assert.match(content, /Native exit code: 0/);
              assert(content.includes(keptDiagnostic));
              assert(!content.includes(originalDiagnostic));
              reference = content.match(/reference ([^)]+)\)/)?.[1] ?? '';
              assert(reference && reference !== previousReference);
              if (phase !== 'miss') return;

              // > Check the actual admission route while its native occurrence is current.
              const { entries, agent: current } = await agent.timeline.refetch({
                direction: 'tail',
                projection: 'canonical',
                limit: 16,
              });
              const entry = entries.find(
                ({ item }) => item.type === 'tool_call' && item.callId === marker,
              );
              const nativeSessionId = current?.runtimeInfo?.sessionId;
              assert(nativeSessionId && entry?.item.type === 'tool_call');
              assert(entry.item.detail.type === 'shell' && entry.item.detail.output);
              const source = {
                action: 'project',
                sessionId,
                nativeAgentId: agent.id,
                nativeSessionId,
                cwd: checkout,
                callId: marker,
                toolName: 'bash',
                completedAt: timelineTime(entry.timestamp),
                text: entry.item.detail.output,
                bypass: false,
                provider: 'fixture',
                providerEndpoint: endpoint,
                model,
              };
              const post = (body: typeof source) =>
                fetch(`http://${authority}/v1/tool-output-compression`, {
                  method: 'POST',
                  headers: {
                    authorization: `Bearer ${agentBearer(secret, agent.id)}`,
                    'content-type': 'application/json',
                  },
                  body: JSON.stringify(body),
                });
              const unrelated = await post({ ...source, text: `unrelated\n${source.text}` });
              assert.equal(unrelated.status, 403);
              const wrongModel = await post({ ...source, model: 'not-the-native-model' });
              assert.equal(wrongModel.status, 200);
              const { decision } = await wrongModel.json();
              assert.equal(decision.reason, 'not-authorized');
              assert.equal(decision.metrics, undefined);
            },
            false,
          );
        }
        concurrentBash = true;
        try {
          await exercise(
            agent,
            'managed_shell_parallel',
            { command: 'bash ./bound-output.sh' },
            (content) => {
              assert(content.includes(keptDiagnostic));
              assert(!content.includes(originalDiagnostic));
            },
            false,
          );
        } finally {
          concurrentBash = false;
        }
        await exercise(
          agent,
          'managed_shell_retrieval',
          { reference, selection: { mode: 'range', start: 2, end: 2 } },
          (content) => {
            assert.match(content, /^2: MANAGED_ORIGINAL_7D3E$/m);
            assert(!content.includes(keptDiagnostic));
          },
          false,
        );
        await exercise(
          agent,
          'managed_shell_literal_retrieval',
          { reference, selection: { mode: 'search', literal: originalDiagnostic, context: 1 } },
          (content) => {
            assert.match(content, /^1: MANAGED_DIAGNOSTIC_96BA$/m);
            assert.match(content, /^2: MANAGED_ORIGINAL_7D3E$/m);
            assert.match(
              content,
              /^3: completed ordinary fixture step 1 with diagnostics available$/m,
            );
            assert.doesNotMatch(content, /^4: /m);
          },
          false,
        );
        await exercise(
          agent,
          'managed_shell_full_retrieval',
          { reference, selection: { mode: 'full' } },
          (content) => {
            assert.match(content, /^1: MANAGED_DIAGNOSTIC_96BA$/m);
            assert.match(
              content,
              /^172: completed ordinary fixture step 170 with diagnostics available$/m,
            );
            assert(!content.includes('Retrieval clipped'));
          },
          false,
        );
        await exercise(
          agent,
          'managed_shell_unknown_reference',
          { reference: 'unknown', selection: { mode: 'range', start: 2, end: 2 } },
          (content) => assert.match(content, /unavailable in this agent session/),
          false,
        );
        assert.equal(
          await readFile(path.join(checkout, 'counts.txt'), 'utf8'),
          'once\nonce\nonce\nonce\n',
        );

        let original: string | undefined;
        let projection: string | undefined;
        for (const phase of ['miss', 'hit'] as const) {
          const details = await activityDetails(`managed_shell_${phase}`, 'bash');
          assert.equal(details.compression?.confirmation, 'committed');
          assert.equal(details.compression.metrics?.cache, phase);
          assert.match(details.compression.text ?? '', /Native exit code: 0/);
          const available = details.sections.find(({ text }) => text.includes(originalDiagnostic));
          assert(available);
          if (phase === 'hit') {
            original = available.text;
            projection = details.compression.text;
          }
        }
        assert.equal(extractionCalls, 1, 'Identical fresh output reuses the extraction once.');
        const beforeReload = (await agent.refresh())?.agent.runtimeInfo?.sessionId;
        assert(original && projection && beforeReload);
        primaryPi = {
          sessionId,
          agentId: agent.id,
          nativeSessionId: beforeReload,
          checkout,
          reference,
          original,
        };
        assert.equal((await agent.reload())?.agent.id, agent.id);
        verifyPiProjectedHistory = { callId: 'call_managed_shell_hit', text: projection };
        try {
          await exercise(
            agent,
            'managed_shell_after_reload',
            { reference, selection: { mode: 'range', start: 2, end: 2 } },
            (content) => assert.match(content, /^2: MANAGED_ORIGINAL_7D3E$/m),
            false,
          );
          assert.equal((await agent.refresh())?.agent.runtimeInfo?.sessionId, beforeReload);
        } finally {
          verifyPiProjectedHistory = undefined;
        }
        assert.equal(
          await readFile(path.join(checkout, 'counts.txt'), 'utf8'),
          'once\nonce\nonce\nonce\n',
        );

        const logPath = 'diagnostics.log';
        const logText = fixtureDiagnostics('native log');
        await writeFile(path.join(checkout, logPath), logText);
        let readProjection = '';
        await exercise(
          agent,
          'managed_read_projection',
          { nativeTool: 'read', input: { path: logPath } },
          (content) => {
            assert(content.includes(keptDiagnostic));
            assert(!content.includes(originalDiagnostic));
            readProjection = content;
          },
          false,
        );
        const log = await activityDetails('managed_read_projection', 'read');
        assert.equal(log.compression?.confirmation, 'committed');
        assert.equal(log.compression.text, readProjection);
        assert(log.sections.some(({ text }) => text === logText));
        assert.equal(extractionCalls, 2);

        await exercise(
          agent,
          'managed_read_explicit_range',
          { nativeTool: 'read', input: { path: logPath, offset: 1, limit: 172 } },
          (content) => assert.equal(content, logText),
          false,
        );
        assert.equal(extractionCalls, 2, 'An explicit native read range stays exact.');

        const mcpText = fixtureDiagnostics('MCP');
        let mcpProjection = '';
        await exercise(
          agent,
          'managed_mcp_projection',
          { nativeTool: diagnosticMcpTool, input: { format: 'text' } },
          (content) => {
            assert(content.includes(keptDiagnostic));
            assert(!content.includes(originalDiagnostic));
            mcpProjection = content;
          },
          false,
        );
        const mcp = await activityDetails('managed_mcp_projection', diagnosticMcpTool);
        assert.equal(mcp.compression?.confirmation, 'committed');
        assert.equal(mcp.compression.text, mcpProjection);
        assert(mcp.sections.some(({ text }) => text.includes(originalDiagnostic)));
        assert.equal(extractionCalls, 3);

        const mcpReference = mcpProjection.match(/reference ([^)]+)\)/)?.[1];
        assert(mcpReference);
        await exercise(
          agent,
          'managed_mcp_retrieval',
          { reference: mcpReference, selection: { mode: 'range', start: 2, end: 2 } },
          (content) => {
            assert.match(content, /^2: MANAGED_ORIGINAL_7D3E$/m);
            assert(!content.includes(keptDiagnostic));
          },
          false,
        );
        assert.deepEqual(
          diagnosticMcpCalls,
          ['text'],
          'Retrieval leaves the MCP call count unchanged.',
        );

        await exercise(
          agent,
          'managed_mcp_bypass',
          { nativeTool: diagnosticMcpTool, input: { format: 'text', nativeOutput: true } },
          (content) => assert.equal(content, mcpText),
          false,
        );
        const bypassedMcp = await activityDetails('managed_mcp_bypass', diagnosticMcpTool);
        assert.equal(bypassedMcp.compression?.status, 'bypassed');

        await exercise(
          agent,
          'managed_mcp_structured',
          { nativeTool: diagnosticMcpTool, input: { format: 'structured' } },
          (content) => assert.equal(content, mcpText),
          false,
        );
        const structured = await activityDetails('managed_mcp_structured', diagnosticMcpTool);
        assert(structured.sections.some(({ text }) => /"retained":\s*true/.test(text)));
        assert.equal(extractionCalls, 3, 'Bypassed and structured MCP output stays native.');
        assert.deepEqual(diagnosticMcpCalls, ['text', 'text', 'structured']);

        await exercise(
          agent,
          'managed_mcp_exact_schema',
          { nativeTool: exactMcpTool, input: { format: 'text' } },
          (content) => assert.equal(content, fixtureDiagnostics('MCP exact')),
          false,
        );
        assert.equal(exactMcpCalls, 1);
        assert.equal(extractionCalls, 3, 'An exact MCP input schema stays native.');
      }
    } finally {
      expectedCodexMode = undefined;
      await agent.archive();
    }
  }
}

try {
  let active = await start();
  const ordinaryCodex = await active.api.agents.create({
    cwd: workspace,
    config: { provider: `codex/${model}`, systemPrompt: agentPrompt },
  });
  await exercise(ordinaryCodex, 'codex_fresh');
  await exercise(
    ordinaryCodex,
    'codex_reads_development_workflows',
    { operation: 'section', section: 'workflows' },
    verifyDevelopmentWorkflow,
  );
  await exerciseInspect(ordinaryCodex, 'codex_inspects_file');
  await exerciseInspect(
    ordinaryCodex,
    'codex_inspects_xml',
    'profiles.xml',
    '/Q{urn:fixture}profiles[1]/Q{urn:fixture}profile[1]/@name',
  );
  await exercise(ordinaryCodex, 'codex_explores_markdown', { file: 'guide.md' }, (text) => {
    const result = JSON.parse(text.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
    assert.equal(result.format, 'markdown');
    assert.deepEqual(result.entries[0], {
      heading: 'Setup',
      level: 1,
      span: { startLine: 1, endLine: 3 },
    });
  });
  const ordinaryPi = await active.api.agents.create({
    cwd: workspace,
    config: { provider: `pi/fixture/${model}`, systemPrompt: agentPrompt },
  });
  await exercise(ordinaryPi, 'pi_fresh');
  await exercise(
    ordinaryPi,
    'pi_reads_development_workflows',
    { operation: 'section', section: 'workflows' },
    verifyDevelopmentWorkflow,
  );
  await exerciseInspect(ordinaryPi, 'pi_inspects_file');
  await exerciseInspect(ordinaryPi, 'pi_inspects_csv', 'profiles.csv', "$['rows'][0]['name']");
  await exercise(
    ordinaryPi,
    'pi_reads_markdown',
    { file: 'guide.md', mode: 'get', lines: { start: 3, end: 3 } },
    (text) => {
      const result = JSON.parse(text.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
      assert.equal(result.format, 'markdown');
      assert.equal(result.entries[0]?.value.trimEnd(), 'Run the fixture.');
    },
  );
  for (const [harness, provider] of [
    ['pi', `pi/fixture/${model}`],
    ['codex', `codex/${model}`],
  ] as const) {
    const optedOut = await active.api.agents.create({
      cwd: optOutWorkspace,
      config: { provider, systemPrompt: agentPrompt },
    });
    await exercise(
      optedOut,
      `${harness}_inspect_opt_out`,
      { location: { path: retryPath, line: 3 } },
      (content) => {
        if (harness === 'pi') {
          assert.match(content, /^3 \|   if \(channel === 'preview'\) return 48;$/m);
          return;
        }
        const result: unknown = JSON.parse(content.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
        assert(Value.Check(RepositoryLocateOutputSchema, result));
        assert.equal(result.source?.anchorLine, 3);
        assert.match(result.source?.excerpt ?? '', /^  if \(channel === 'preview'\) return 48;$/m);
      },
      false,
    );
  }
  await exercise(
    ordinaryPi,
    'pi_locate_block',
    { location: { path: retryPath, line: 3 } },
    (content) => {
      assert.match(content, /"anchorLine"\s*:\s*3\b/);
      assert.match(content, /"complete"\s*:\s*true/);
      assert.match(content, /^3 \|   if \(channel === 'preview'\) return 48;$/m);
      assert.match(content, /^5 \| \};$/m);
    },
  );
  if (Bun.which('rg')) {
    await exercise(
      ordinaryPi,
      'pi_locate_ripgrep',
      { symbol: 'releaseRetryLimit', filter: { includePaths: [retryPath] } },
      verifyLocateDefinition,
    );
    await exercise(
      ordinaryPi,
      'pi_searches_ripgrep',
      { query: 'channel', mode: 'exact', filter: { includePaths: [retryPath] } },
      verifyRetryEvidence,
    );
    await exercise(
      ordinaryPi,
      'pi_searches_empty',
      { query: absentSymbol, mode: 'exact' },
      (content) => {
        assert.match(content, /"status"\s*:\s*"ready"/);
        assert.match(content, /"hitCount"\s*:\s*0\b/);
        assert.doesNotMatch(content, /^\d+ \|/m);
      },
    );
  }
  let originalGeneration: string | undefined;
  if (verifyColgrep) {
    const bound = await openRepositoryWorkspace(workspace);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      originalGeneration = (await colgrep?.readStatus(bound))?.generation;
      if (originalGeneration) break;
      await delay(20);
    }
    assert(originalGeneration, 'Granting repository search should publish a native index.');
    await exercise(
      ordinaryPi,
      'pi_searches_repository',
      {
        query: 'calculate the release checksum',
        filter: { includeRegex: ['\\bcomputeReleaseChecksum\\b'] },
      },
      (content) => {
        assert.match(content, /"provider"\s*:\s*"colgrep"/);
        assert.match(content, /checksum\.ts/);
        assert.match(content, /^1 \| export function computeReleaseChecksum.*% 65521;.*$/m);
      },
    );
    await exercise(
      ordinaryPi,
      'pi_locate_semantic_trace',
      { trace: { question: 'calculate the release checksum', mode: 'semantic' } },
      (content) => {
        assert.match(content, /"mode"\s*:\s*"semantic"/);
        assert.match(content, /"path"\s*:\s*"checksum\.ts"/);
        assert.match(content, /^1 \| export function computeReleaseChecksum.*% 65521;.*$/m);
      },
    );
  }
  await exerciseLive(active, 'adjacent-lines');
  await exerciseLive(active, 'empty');
  await exerciseManagedCodex(active);
  const codexRepository = path.join(fixture, 'codex-repository');
  const codexWorktree = path.join(fixture, 'codex-worktree');
  await mkdir(codexRepository);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd: codexRepository, stdio: 'pipe' },
    );
  git('init', '-b', 'main');
  git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'Fixture');
  await exerciseManagedDeliver(active, codexRepository, git('rev-parse', 'HEAD').toString().trim());
  git('worktree', 'add', '-b', 'review', codexWorktree);
  const codexWithWorktree = await active.api.agents.create({
    cwd: codexRepository,
    config: { provider: `codex/${model}`, systemPrompt: agentPrompt },
  });
  await exercise(
    codexWithWorktree,
    'codex_reports_worktree',
    {
      operation: 'use',
      path: codexWorktree,
    },
    (content) => assert.match(content, /"ok"\s*:\s*true/),
  );
  const followed = await fetch(`http://${authority}/v1/session/worktrees`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ nativeAgentId: codexWithWorktree.id, workspaceRoot: codexRepository }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(followed.status, 200);
  const selection = (await followed.json()).resolution;
  assert.equal(selection.kind, 'assigned');
  assert.equal(selection.path, codexWorktree);
  assert.equal(
    (await active.api.agents.ref(codexWithWorktree.id).refresh())?.agent.cwd,
    codexRepository,
  );
  await ordinaryCodex.reload();
  await exercise(ordinaryCodex, 'codex_warm_resume');
  if (Bun.which('rg')) {
    await exercise(
      ordinaryCodex,
      'codex_locate_ripgrep',
      { symbol: 'releaseRetryLimit', filter: { includePaths: [retryPath] } },
      verifyLocateDefinition,
    );
    await exercise(
      ordinaryCodex,
      'codex_searches_ripgrep',
      {
        query: 'channel',
        mode: 'exact',
        filter: { includePaths: [retryPath], includeText: ['return 48'] },
      },
      (content) => verifyCodexRetryEvidence(content, [3]),
    );
  }
  await stop();
  if (originalGeneration) {
    active = await start();
    const status = await colgrep?.readStatus(await openRepositoryWorkspace(workspace));
    assert.equal(status?.availability, 'ready');
    assert.equal(
      status.generation,
      originalGeneration,
      'A compatible runtime restart reuses the index.',
    );
    await stop();
  }
  process.env.LTCOOK_COLGREP_DEPLOYMENT = path.join(fixture, 'missing-colgrep-assets');
  active = await start();
  const resumedPi = active.api.agents.ref(ordinaryPi.id);
  await exercise(resumedPi, 'pi_restart_resume');
  await exercise(
    resumedPi,
    'pi_searches_unavailable',
    { query: 'retry allowance for each release channel', mode: 'semantic' },
    (content) => {
      assert.match(content, /"status"\s*:\s*"unavailable"/);
      assert.match(content, /ColGREP assets are missing or invalid/);
      assert.doesNotMatch(content, /^\d+ \|/m);
    },
  );
  await exerciseLive(active, 'unavailable');
  await exercise(active.api.agents.ref(ordinaryCodex.id), 'codex_restart_resume');
  await exercise(resumedPi, 'pi_summarizes_file', { path: 'notes.txt' });
  await exercise(active.api.agents.ref(ordinaryCodex.id), 'codex_summarizes_file', {
    path: 'notes.txt',
  });
  console.log(
    JSON.stringify({ result: 'passed', verifiedToolCalls: calls, verifiedRepositoryCases }),
  );
} catch (error) {
  console.log(JSON.stringify({ failedPhase: marker }));
  throw error;
} finally {
  await stop();
  provider.closeAllConnections();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
}
