import { canonicalModeId } from '../../../runtime/src/mode-api/index.js';
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createHostClient } from '@getpaseo/client/node';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Value } from 'typebox/value';
import team from '@ltcook/team-default-minimal';
import defaultTeam from '@ltcook/team-default';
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
import { TeamRegistry } from '../../../runtime/src/integrations/team-loader.js';
import { SessionWorktrees } from '../../../runtime/src/integrations/session-worktrees.js';
import { WorkspaceMcp } from '../../../runtime/src/integrations/mcp.js';
import { readInspectGuidance } from '../../../runtime/src/integrations/native-guidance.js';
import { loadUserWorkflowProfile } from '../../../runtime/src/integrations/user-workflow-profile.js';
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
import type { NativeLifecycleObservation, Task } from '../../../runtime/src/workflow-api/index.js';
import { approveExecutionFixture } from '../integration/runtime-fixtures.js';
import {
  codexQuestionAnswer,
  exerciseManagedCodex,
  FixtureDeliveryAgents,
  type ManagedCodexToolInput,
} from './paseo-managed-codex-workflow.js';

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
const legacyCodexBootstrap =
  'LTCook Session Mode: chat. Native access is bounded. Use only the available investigation and preparation tools.';
let createWithLegacyCodexBootstrap = false;
const keptDiagnostic = 'MANAGED_DIAGNOSTIC_96BA';
const originalDiagnostic = 'MANAGED_ORIGINAL_7D3E';
let extractionCalls = 0;
const originalOutputTool = 'ltcook_original_tool_output';
const diagnosticMcpTool = 'mcp__fixture_diagnostics__diagnostics';
const exactMcpTool = 'mcp__fixture_diagnostics__exact_diagnostics';
const diagnosticMcpPath = '/fixture-diagnostics';
const hostMcpPath = '/fixture-host-mcp';
const hostMcpTool = 'host_probe';
const hostMcpNamespace = 'mcp__fixture_host';
const disabledHostMcpPath = '/fixture-disabled-host-mcp';
let disabledHostMcpRequests = 0;
let hostMcpRequests = 0;
let hostMcpCalls = 0;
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
let expectedCodexMode: 'chat' | 'design' | 'plan' | 'goal' | undefined;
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
await writeFile(path.join(optOutWorkspace, 'guide.md'), '# Outside private fixture\n');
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
const piTurnEntries = new Map<string, number>();
let heldPiTurn:
  { entered: ReturnType<typeof Promise.withResolvers<void>>; finish: Promise<void> } | undefined;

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
        name: hostMcpTool,
        description: 'Read the native Codex host MCP witness.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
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
      if (params.name === hostMcpTool) {
        hostMcpCalls++;
        return { content: [{ type: 'text', text: 'Host MCP is available.' }] };
      }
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
    if (request.url === hostMcpPath) {
      hostMcpRequests++;
      await serveDiagnosticMcp(request, response);
      return;
    }
    if (request.url === disabledHostMcpPath) {
      disabledHostMcpRequests++;
      await serveDiagnosticMcp(request, response);
      return;
    }
    if (request.url === diagnosticMcpPath) {
      await serveDiagnosticMcp(request, response);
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
    if (marker === 'native_pi_no_team') {
      const latestUser = input.messages.findLast(({ role }: { role: string }) => role === 'user');
      const message = JSON.stringify(latestUser?.content);
      assert.match(message, /Managed Pi (?:No Team fixture|before reservation|during reservation)/);
      piTurnEntries.set(message, (piTurnEntries.get(message) ?? 0) + 1);
      if (message.includes('before reservation') && heldPiTurn) {
        heldPiTurn.entered.resolve();
        await heldPiTurn.finish;
      }
      const instructions = JSON.stringify(
        input.messages.filter(({ role }: { role: string }) => role === 'system'),
      );
      assert.match(instructions, /Native Pi No Team project guidance/);
      assert.match(instructions, /LTCook Session Mode: no-mode/);
      assert(
        input.tools?.some(
          ({ function: tool }: { function?: { name: string } }) => tool?.name === 'ltcook_team',
        ),
      );
      assert.match(instructions, /native-teamless-project-skill/);
      assert.match(instructions, /Native Pi No Team personal guidance/);
      assert.doesNotMatch(instructions, /Leader owns the user conversation, work scheduling/);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta: unknown, finish_reason: string | null = null) =>
        response.write(
          `data: ${JSON.stringify({
            id: 'pi-no-team',
            object: 'chat.completion.chunk',
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
        );
      send({ role: 'assistant' });
      send({ content: 'Managed Pi No Team verified.' });
      send({}, 'stop');
      response.end('data: [DONE]\n\n');
      return;
    }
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
    const codex = request.url?.endsWith('/responses') ?? false;
    const managedPi = !codex;
    const workspaceNamespace = tool === hostMcpTool ? hostMcpNamespace : 'mcp__ltcook_workspace';
    const servedTool =
      managedPi || tool === 'exec_command' || tool === 'exec'
        ? tool
        : `${workspaceNamespace}__${tool}`;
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
    const instructions = JSON.stringify([
      input.instructions,
      ...messages.filter(
        ({ role }: { role?: string }) => role === 'system' || role === 'developer',
      ),
    ]);
    const currentWorkflowInstructions = codex
      ? JSON.stringify(
          messages.findLast(({ role, content }: { role?: string; content?: unknown }) => {
            const text = JSON.stringify(content) ?? '';
            return (
              role === 'developer' &&
              text.includes('<collaboration_mode>') &&
              text.includes('LTCook Session Mode:')
            );
          }) ?? null,
        )
      : instructions;
    if (!managedPi) {
      assert(
        instructions.includes(agentPrompt),
        `${marker} needs the agent's existing instructions.`,
      );
    }
    if (codex) {
      // > One Codex developer item can carry both bootstrap and collaboration
      // > instructions. Inspect individual blocks so retained setup text is visible.
      const developerBlocks = messages
        .filter(({ role }: { role?: string }) => role === 'system' || role === 'developer')
        .flatMap(({ content }: { content: unknown }) =>
          Array.isArray(content)
            ? content.flatMap((block) => (typeof block?.text === 'string' ? [block.text] : []))
            : typeof content === 'string'
              ? [content]
              : [],
        );
      const bootstrap = [
        input.instructions,
        ...developerBlocks.filter((text: string) => !text.includes('<collaboration_mode>')),
      ].join('\n');
      if (marker === 'call_codex_fresh' || marker === 'call_exec_nested_repository_calls') {
        assert(
          bootstrap.includes(legacyCodexBootstrap),
          'The legacy setup must reach the provider.',
        );
      }
      if (bootstrap.includes(legacyCodexBootstrap)) {
        const admittedTurn = developerBlocks.findLast((text) =>
          text.includes('<collaboration_mode>'),
        );
        assert(admittedTurn);
        assert.match(
          admittedTurn,
          /supersedes any LTCook Mode and access guidance from setup or earlier turns/,
        );
        assert.match(admittedTurn, /Ordinary development can use the host account/);
        assert.doesNotMatch(admittedTurn, /Native access is bounded/);
      }
      assert.doesNotMatch(
        bootstrap.replaceAll(legacyCodexBootstrap, ''),
        /LTCook Session Mode:|Native access is bounded/,
        marker,
      );
      assert(
        currentWorkflowInstructions.includes(
          `LTCook Session Mode: ${canonicalModeId(expectedCodexMode ?? 'chat')}.`,
        ),
        marker,
      );
      if (expectedCodexMode && expectedCodexMode !== 'chat') {
        const modeGuidance = {
          design: 'Develop the registered Design',
          plan: 'Prepare the registered Plan',
          goal: 'Follow the authorized Goal and Plan',
        };
        assert(currentWorkflowInstructions.includes(modeGuidance[expectedCodexMode]), marker);
      }
      if (marker === 'call_codex_managed_question_answer')
        assert(
          instructions.includes(codexQuestionAnswer),
          'Codex receives the confirmed shared answer',
        );
    }
    if (marker === 'call_codex_fresh')
      assert.doesNotMatch(instructions, /\[Default(?: Minimal)? · rules\//);
    if (
      [
        'call_managed_pi_design_write_denied',
        'call_codex_regular_chat_to_design',
        'call_codex_design_after_resume',
      ].includes(marker)
    ) {
      assert.match(currentWorkflowInstructions, /User workflow guidance · design/);
      assert.match(currentWorkflowInstructions, /User Design fixture guidance/);
      assert.match(currentWorkflowInstructions, /# Design method/);
      assert.equal(currentWorkflowInstructions.split('# Agree on expected changes').length, 2);
    }
    if (marker === 'call_codex_managed_resume_mode') {
      assert.match(currentWorkflowInstructions, /# Plan method/);
      assert.doesNotMatch(currentWorkflowInstructions, /# Design method/);
      assert.equal(currentWorkflowInstructions.split('# Agree on expected changes').length, 2);
    }
    if (
      marker === 'call_managed_pi_native_write' ||
      marker === 'call_codex_host_mcp_after_returning_to_chat' ||
      marker === 'call_codex_restart_resume'
    ) {
      assert.doesNotMatch(currentWorkflowInstructions, /User Design fixture guidance/);
      assert.doesNotMatch(currentWorkflowInstructions, /# Agree on expected changes/);
    }
    if (
      marker === 'call_codex_regular_chat_edit' ||
      marker === 'call_codex_host_mcp_after_returning_to_chat'
    ) {
      assert.match(currentWorkflowInstructions, /Ordinary development can use the host account/);
      assert.doesNotMatch(currentWorkflowInstructions, /Native access is bounded/);
    }
    if (codex && marker.startsWith('call_codex_team_')) {
      const selectedRule = marker.endsWith('_default')
        ? 'Default · rules/delegation.md'
        : 'Default Minimal · rules/leader.md';
      assert(instructions.includes(selectedRule), `${marker} must apply ${selectedRule}`);
      const effectiveContext = JSON.stringify([input.instructions, ...messages]);
      for (const required of [
        'Fixture Codex personal guidance',
        'Fixture Codex project guidance',
        'fixture-personal-codex-skill',
        'fixture-project-codex-skill',
      ])
        assert(effectiveContext.includes(required), `${marker} must apply ${required}`);
    }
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
        ? (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') &&
          item.call_id === marker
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
      if (!inspectExpected) {
        assert(
          !names.some((name) => name?.endsWith('ltcook_explore_file')),
          `${marker} must not expose Inspect without the required grant and setting.`,
        );
      }
      namespace = available.find(
        (candidate) =>
          candidate.name === workspaceNamespace &&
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
        : tool === 'exec'
          ? {
              type: 'custom_tool_call',
              id: 'fc_' + marker,
              call_id: marker,
              name: tool,
              input: JSON.parse(argumentsJson).code,
              status: 'completed',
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
const requiredSkill = 'skills/fixture-team-only-skill/SKILL.md';
const requiredSkillFile = path.join(fixture, 'team-package', requiredSkill);
const skillTeam = {
  ...team,
  definition: {
    ...team.definition,
    id: '@ltcook/fixture-codex-skills',
    members: team.definition.members.map((member) =>
      member.key === team.definition.leaderKey ? { ...member, skills: [requiredSkill] } : member,
    ),
    resources: [
      ...team.definition.resources,
      {
        kind: 'skill' as const,
        path: requiredSkill,
        scope: 'team' as const,
        required: true,
        url: pathToFileURL(requiredSkillFile).href,
      },
    ],
  },
};
await mkdir(path.dirname(requiredSkillFile), { recursive: true });
await writeFile(
  requiredSkillFile,
  '---\nname: fixture-team-only-skill\ndescription: A Team-owned skill.\n---\nFixture.',
);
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
    '[mcp_servers.fixture_host]',
    `url = "${new URL(hostMcpPath, endpoint).href}"`,
    'enabled_tools = ["host_probe"]',
    '[mcp_servers.fixture_disabled]',
    `url = "${new URL(disabledHostMcpPath, endpoint).href}"`,
    'enabled = false',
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
const profileRoot = path.join(fixture, 'user-workflow-guidance');
await mkdir(path.join(profileRoot, 'workflows'), { recursive: true });
await writeFile(
  path.join(profileRoot, 'workflows', 'profile.json'),
  JSON.stringify({ version: 1, guidance: [{ stage: 'design', file: 'design.md' }] }),
);
await writeFile(
  path.join(profileRoot, 'workflows', 'design.md'),
  '# User Design fixture guidance\n',
);
const fixtureWorkflowProfile = loadUserWorkflowProfile(profileRoot);
assert(fixtureWorkflowProfile);
async function start() {
  colgrep = createColgrepProvider({ background: true });
  const worktrees = new SessionWorktrees(process.env.PATH ?? '');
  const ried = new RiedService(path.join(fixture, 'cache'), undefined, () => ({ PATH: '' }));
  deliveryRuntime = createRuntime({
    databasePath: path.join(fixture, 'workspace-mcp-core.sqlite'),
    userWorkflowProfile: fixtureWorkflowProfile,
    ried,
    stateDirectory: path.join(fixture, 'workspace-mcp-core'),
    agents: new (class extends FixtureDeliveryAgents {
      override async inspect(id: string) {
        const fixture = await super.inspect(id);
        if (fixture || !host) return fixture;
        const native = (await host.api.agents.ref(id).refresh())?.agent;
        return native
          ? { id, status: native.status, workspaceRoot: native.cwd ?? undefined }
          : null;
      }

      async inspectLifecycle(id: string): Promise<NativeLifecycleObservation> {
        assert(host);
        const native = (await host.api.agents.ref(id).refresh())?.agent;
        if (!native) return { state: 'missing', id };
        return {
          state: 'present',
          id,
          workspaceRoot: native.cwd ?? '',
          parentAgentId: null,
          pendingWork: native.status !== 'idle',
          descendants: 'clear',
        };
      }

      async inspectTeamOwner(id: string) {
        const native = (await host?.api.agents.ref(id).refresh())?.agent;
        return (
          native && { provider: native.provider, providerSessionId: native.runtimeInfo?.sessionId }
        );
      }
    })(),
    team,
    teams: new TeamRegistry([team, defaultTeam, skillTeam]),
  });
  const nativeWorkflowPolicy = deliveryRuntime.nativeWorkflowPolicy.bind(deliveryRuntime);
  deliveryRuntime.nativeWorkflowPolicy = (request) => {
    const policy = nativeWorkflowPolicy(request);
    return policy.managed && request.operation === 'create' && createWithLegacyCodexBootstrap
      ? { ...policy, guidance: legacyCodexBootstrap }
      : policy;
  };
  const activation = new SessionActivation();
  activation.setWorkspaceActivator(
    async ({ sessionId, workspaceRoot, teamSelection, codex, leaderAgentId }) => {
      assert(deliveryRuntime);
      return deliveryRuntime.openSession({
        id: sessionId,
        workspaceRoot,
        teamSelection,
        codex,
        leaderAgentId,
      });
    },
  );
  api = new RuntimeApi(deliveryRuntime, secret, authority, activation, {}, undefined, {
    worktrees,
  });
  api.setPrepareSessionHandler(async (options, nativeAgentId) => ({
    env: {
      LTCOOK_NATIVE_AGENT_ID: nativeAgentId,
      LTCOOK_SESSION_ID: options.sessionId,
      LTCOOK_MEMBER_KEY: options.member.key,
      LTCOOK_TEAM_INSTANCE_ID: options.teamInstanceId ?? '',
      LTCOOK_TEAM_ID: options.teamId ?? '',
      LTCOOK_TEAM: options.teamId ?? '',
      LTCOOK_AGENT_API_TOKEN: agentBearer(secret, nativeAgentId),
      LTCOOK_RUNTIME_API_URL: `http://${authority}`,
      LTCOOK_GUIDANCE_DIR: path.join(fixture, 'guidance'),
    },
  }));
  let tools = createTools(
    ried,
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
    managedDeliverTool(() => deliveryRuntime?.delivery, fixture),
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
      (agentId) => deliveryRuntime?.delivery.deliverSession(agentId),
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
  await api.listen();
  const fixtureBin = path.join(fixture, 'development-bin');
  await mkdir(fixtureBin, { recursive: true });
  await writeFile(path.join(fixtureBin, 'ltcook-fixture-dev-tool'), '#!/bin/sh\nexit 0\n', {
    mode: 0o700,
  });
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
      PATH: [fixtureBin, process.env.PATH].filter(Boolean).join(path.delimiter),
      VIRTUAL_ENV: path.join(fixture, 'development-venv'),
    },
  });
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
    | ManagedCodexToolInput
    | { nativeTool: 'codemode' | 'exec'; input: { code: string } }
    | { nativeTool: typeof hostMcpTool; input: Record<string, never> }
    | { nativeTool: 'read'; input: { path: string; offset?: number; limit?: number } }
    | { nativeTool: 'write'; input: { path: string; content: string } }
    | {
        nativeTool: 'exec_command';
        input: { cmd: string; nativeOutput?: boolean; yield_time_ms?: number };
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
  expectInspect?: boolean,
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
  inspectExpected = expectInspect ?? true;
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
    if (phase === 'pi_inspects_file')
      assert.deepEqual(result.entries[0]?.span, { startLine: 1, endLine: 1 });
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
        userWorkflowProfile: fixtureWorkflowProfile,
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
    assert.equal(runtime.delivery.deliverSession(assigned.nativeAgentId), sessionId);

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
    });
    try {
      if (provider === 'codex') {
        expectedCodexMode = 'chat';
        await exercise(
          agent,
          'codex_managed_pass_write',
          {
            cmd: [
              'if (printf "" >> .git); then exit 81; fi',
              `if curl -fsS --connect-timeout 2 '${endpoint}/models' >/dev/null; then exit 82; fi`,
              'printf "%s" "assigned" > native-pass-write.txt && /bin/cat native-pass-write.txt',
            ].join('\n'),
            login: false,
          },
          (content) => assert.match(content, /assigned/),
          false,
        );
        assert.equal(
          await readFile(path.join(checkout, 'native-pass-write.txt'), 'utf8'),
          'assigned',
        );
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
        provider === 'pi',
      );
      if (provider === 'pi') {
        if (purpose === 'pi') {
          await writeFile(
            path.join(checkout, 'settings.json'),
            '{"profiles":[{"name":"fixture"}]}',
          );
          await exerciseInspect(agent, 'pi_pass_inspects_file');
        }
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
          );
          await exercise(
            agent,
            'managed_shell_second_session_retrieval',
            { reference: secondReference, selection: range },
            (content) => assert.match(content, /^2: MANAGED_ORIGINAL_7D3E$/m),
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
        );
        await exercise(
          agent,
          'managed_shell_unknown_reference',
          { reference: 'unknown', selection: { mode: 'range', start: 2, end: 2 } },
          (content) => assert.match(content, /unavailable in this agent session/),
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
        );
        const bypassedMcp = await activityDetails('managed_mcp_bypass', diagnosticMcpTool);
        assert.equal(bypassedMcp.compression?.status, 'bypassed');

        await exercise(
          agent,
          'managed_mcp_structured',
          { nativeTool: diagnosticMcpTool, input: { format: 'structured' } },
          (content) => assert.equal(content, mcpText),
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
  marker = 'native_pi_no_team';
  const soloRoot = path.join(fixture, 'native-managed-pi-no-team');
  await mkdir(soloRoot);
  await writeFile(path.join(soloRoot, 'AGENTS.md'), 'Native Pi No Team project guidance');
  await writeFile(path.join(pi, 'AGENTS.md'), 'Native Pi No Team personal guidance');
  const soloSkill = path.join(soloRoot, '.agents', 'skills', 'native-teamless-project-skill');
  await mkdir(soloSkill, { recursive: true });
  await writeFile(
    path.join(soloSkill, 'SKILL.md'),
    [
      '---',
      'name: native-teamless-project-skill',
      'description: Verify project skill discovery in the native fixture.',
      '---',
      'Skill fixture.',
    ].join('\n'),
  );
  new ProjectTrustStore(pi).set(soloRoot, true);
  const soloPi = await active.api.agents.create({
    cwd: soloRoot,
    config: { provider: `pi/fixture/${model}`, systemPrompt: agentPrompt },
  });
  const soloSession = deliveryRuntime?.snapshot(soloPi.id);
  assert.equal(soloSession?.session.teamId, null);
  assert.equal(soloSession?.session.teamInstanceId, null);
  assert.equal(soloSession?.members[0]?.binding?.nativeAgentId, soloPi.id);
  assert.equal((await soloPi.refresh())?.agent.metadata['ltcook.workflowAgentId'], soloPi.id);
  const soloAnswer = await soloPi.run('Managed Pi No Team fixture', { timeoutMs: 20_000 });
  if (providerError) throw providerError;
  assert.equal(soloAnswer.status, 'idle', soloAnswer.error ?? 'Managed Pi did not finish');
  const soloNativeId = (await soloPi.refresh())?.agent.runtimeInfo?.sessionId;
  assert(soloNativeId);
  assert.equal((await soloPi.reload())?.agent.id, soloPi.id);
  assert.equal((await soloPi.refresh())?.agent.runtimeInfo?.sessionId, soloNativeId);
  verifiedRepositoryCases.push('native_pi_no_team');

  const transition = active.teamTransitions;
  assert(transition, 'The pinned host exposes authenticated native Team admission');
  const admittedMessage = 'Managed Pi before reservation';
  const queuedMessage = 'Managed Pi during reservation';
  const requestId = randomUUID();
  const finishPiTurn = Promise.withResolvers<void>();
  heldPiTurn = { entered: Promise.withResolvers<void>(), finish: finishPiTurn.promise };
  const admittedTurn = soloPi.run(admittedMessage, { timeoutMs: 20_000 });
  // Observe the admitted turn at the fixture endpoint before attempting a reservation.
  try {
    await Promise.race([
      heldPiTurn.entered.promise,
      admittedTurn.then((receipt) => {
        throw new Error(receipt.error ?? 'The Pi turn finished before reaching the fixture.');
      }),
    ]);
    assert.equal((await transition.reserve(requestId, [soloPi.id])).status, 'busy');
  } finally {
    finishPiTurn.resolve();
    heldPiTurn = undefined;
  }
  assert.equal((await admittedTurn).status, 'idle');
  const untilIdle = Date.now() + 5000;
  while ((await transition.reserve(requestId, [soloPi.id])).status === 'busy') {
    assert(Date.now() < untilIdle, 'The admitted native turn did not settle');
    await Bun.sleep(10);
  }
  const queuedTurn = soloPi.run(queuedMessage, { timeoutMs: 20_000 });
  try {
    await Promise.race([
      Bun.sleep(125),
      queuedTurn.then(() => {
        throw new Error('The native turn finished before releasing the Team reservation');
      }),
    ]);
    assert(![...piTurnEntries.keys()].some((text) => text.includes(queuedMessage)));
    assert.equal((await soloPi.refresh())?.agent.runtimeInfo?.sessionId, soloNativeId);
  } finally {
    await transition.release(requestId);
  }
  assert.equal((await queuedTurn).status, 'idle');
  const nativeVisits = (needle: string) =>
    [...piTurnEntries.entries()].filter(([text]) => text.includes(needle));
  for (const prompt of [admittedMessage, queuedMessage])
    assert.deepEqual(
      nativeVisits(prompt).map(([, count]) => count),
      [1],
    );
  verifiedRepositoryCases.push('native_pi_admission');

  const codexRepository = path.join(fixture, 'codex-repository');
  await mkdir(codexRepository);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd: codexRepository, stdio: 'pipe' },
    );
  git('init', '-b', 'main');
  git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'Fixture');
  const piLinkedCheckout = path.join(fixture, 'managed-pi-linked-checkout');
  git('worktree', 'add', '-b', 'managed-pi-chat', piLinkedCheckout);
  new ProjectTrustStore(pi).set(piLinkedCheckout, true);
  const linkedChat = await active.api.agents.create({
    cwd: piLinkedCheckout,
    config: { provider: `pi/fixture/${model}`, systemPrompt: agentPrompt },
  });
  assert.equal(deliveryRuntime?.managedSessionForAgent(linkedChat.id), linkedChat.id);
  await exercise(
    linkedChat,
    'managed_pi_linked_checkout',
    { command: 'printf linked-checkout > linked-chat.txt && printf PI_LINKED_CHECKOUT_OK' },
    (output) => assert.match(output, /PI_LINKED_CHECKOUT_OK/),
  );
  assert.equal(
    await readFile(path.join(piLinkedCheckout, 'linked-chat.txt'), 'utf8'),
    'linked-checkout',
  );
  await linkedChat.archive();

  createWithLegacyCodexBootstrap = true;
  const managedCodexChat = await active.api.agents.create({
    cwd: workspace,
    config: { provider: `codex/${model}`, systemPrompt: agentPrompt },
  });
  await exercise(managedCodexChat, 'codex_fresh');
  const legacyThread = (await managedCodexChat.refresh())?.agent.runtimeInfo?.sessionId;
  assert(legacyThread);
  createWithLegacyCodexBootstrap = false;
  await managedCodexChat.reload();
  await exercise(
    managedCodexChat,
    'exec_nested_repository_calls',
    {
      nativeTool: 'exec',
      input: {
        code: "const r = await Promise.all([tools.mcp__ltcook_workspace__ltcook_ried({operation:'summary'}), tools.mcp__ltcook_workspace__ltcook_ried({operation:'summary'})]); text(r.map(x => JSON.stringify(x).includes('workspaceRoot')));",
      },
    },
    (output) => assert.match(output, /true[^a-z]+true/),
  );
  assert.equal((await managedCodexChat.refresh())?.agent.runtimeInfo?.sessionId, legacyThread);
  await exercise(
    managedCodexChat,
    'codex_reads_development_workflows',
    { operation: 'section', section: 'workflows' },
    verifyDevelopmentWorkflow,
  );
  await exerciseInspect(managedCodexChat, 'codex_inspects_file');
  await exerciseInspect(
    managedCodexChat,
    'codex_inspects_xml',
    'profiles.xml',
    '/Q{urn:fixture}profiles[1]/Q{urn:fixture}profile[1]/@name',
  );
  await exercise(managedCodexChat, 'codex_explores_markdown', { file: 'guide.md' }, (text) => {
    const result = JSON.parse(text.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
    assert.equal(result.format, 'markdown');
    assert.deepEqual(result.entries[0], {
      heading: 'Setup',
      level: 1,
      span: { startLine: 1, endLine: 3 },
    });
  });
  marker = 'qualified_stock_codex_teams';
  assert(deliveryRuntime);
  await writeFile(path.join(codex, 'AGENTS.md'), 'Fixture Codex personal guidance');
  await writeFile(path.join(codexRepository, 'AGENTS.md'), 'Fixture Codex project guidance');
  for (const [location, skill] of [
    [path.join(codex, 'skills'), 'fixture-personal-codex-skill'],
    [path.join(codexRepository, '.agents', 'skills'), 'fixture-project-codex-skill'],
  ]) {
    const skillDirectory = path.join(location, skill);
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(
      path.join(skillDirectory, 'SKILL.md'),
      `---\nname: ${skill}\ndescription: Local stock Codex fixture.\n---\nFixture skill.`,
    );
  }
  const unsupportedId = randomUUID();
  const nativeTeam = (teamId: string) => ({ 'ltcook.codexTeam': { kind: 'team', teamId } });
  await assert.rejects(
    active.api.agents.create({
      agentId: unsupportedId,
      cwd: codexRepository,
      config: { provider: `codex/${model}`, systemPrompt: agentPrompt },
      metadata: nativeTeam(skillTeam.definition.id),
    }),
    /Stock Codex cannot load Team skills.*fixture-team-only-skill/,
  );
  assert.equal(deliveryRuntime.managedSessionForAgent(unsupportedId), undefined);
  const verifyCodexTeamWorkspace = (output: string) => {
    const result = JSON.parse(output.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
    assert.equal(result.value.workspaceRoot, codexRepository);
  };
  for (const [selection, suffix] of [
    [team, 'minimal'],
    [defaultTeam, 'default'],
  ] as const) {
    const named = await active.api.agents.create({
      cwd: codexRepository,
      config: { provider: `codex/${model}`, systemPrompt: agentPrompt },
      metadata: nativeTeam(selection.definition.id),
    });
    await exercise(named, `codex_team_${suffix}`, undefined, verifyCodexTeamWorkspace);
    const before = (await named.refresh())?.agent.runtimeInfo;
    assert(before?.sessionId, 'Codex created its native thread');
    const context = await deliveryRuntime.teamBinding(named.id);
    assert.deepEqual(context.applied, { kind: 'team', teamId: selection.definition.id });
    assert(
      !context.provider.supported && context.provider.reason.includes('retains Team instructions'),
    );
    await assert.rejects(
      async () =>
        deliveryRuntime!.changeTeam({
          nativeAgentId: named.id,
          requestId: randomUUID(),
          targetTeam: { kind: 'none' },
          expectedRevision: context.revision,
        }),
      /Stock Codex retains Team instructions/,
    );
    const permissions = before.extra?.ltcookCodexPermissions as
      | {
          observed?: { policy?: string; reviewer?: string; profile?: string; sandbox?: string };
          turnRequest?: { policy?: string; reviewer?: string; profile?: string };
        }
      | undefined;
    assert.equal(permissions?.observed?.policy, 'never');
    assert.equal(permissions?.observed?.reviewer, 'user');
    assert.match(permissions?.observed?.profile ?? '', /-read$/);
    await named.reload();
    const resumed = (await named.refresh())?.agent.runtimeInfo;
    assert.equal(resumed?.sessionId, before.sessionId);
    assert.equal(resumed?.model, before.model);
    assert.equal(resumed?.thinkingOptionId, before.thinkingOptionId);
    const resumedPermissions = resumed?.extra?.ltcookCodexPermissions as typeof permissions;
    assert.equal(resumedPermissions?.observed?.policy, 'never');
    assert.equal(resumedPermissions?.observed?.reviewer, 'user');
    assert.equal(resumedPermissions?.observed?.sandbox, permissions?.observed?.sandbox);
    assert.match(resumedPermissions?.observed?.profile ?? '', /-read$/);
    await exercise(named, `codex_team_resume_${suffix}`, undefined, verifyCodexTeamWorkspace);
    const resumedTurn = (await named.refresh())?.agent.runtimeInfo?.extra
      ?.ltcookCodexPermissions as typeof permissions;
    assert.equal(resumedTurn?.turnRequest?.policy, permissions?.turnRequest?.policy);
    assert.equal(resumedTurn?.turnRequest?.reviewer, permissions?.turnRequest?.reviewer);
    assert.equal(
      resumedTurn?.turnRequest?.profile?.split('-').at(-1),
      permissions?.turnRequest?.profile?.split('-').at(-1),
    );
    await named.archive();
  }
  const managedPiChat = await active.api.agents.create({
    cwd: workspace,
    config: { provider: `pi/fixture/${model}`, systemPrompt: agentPrompt },
  });
  await exercise(managedPiChat, 'pi_fresh');
  await exercise(
    managedPiChat,
    'codemode_nested_repository_calls',
    {
      nativeTool: 'codemode',
      input: {
        code: "const r = await Promise.all([tools.ltcook_ried({operation:'summary'}), tools.ltcook_ried({operation:'summary'})]); text(r.map(x => JSON.stringify(x).includes('workspaceRoot')));",
      },
    },
    (output) => assert.match(output, /true[^a-z]+true/),
  );
  await exerciseInspect(managedPiChat, 'pi_inspects_file');
  await exercise(
    managedPiChat,
    'pi_inspect_outside_file_denied',
    { file: '../opt-out/guide.md', mode: 'get', lines: { start: 1, end: 1 } },
    (output) => assert.match(output, /authorized workspace|outside/i),
  );
  await exercise(
    managedPiChat,
    'pi_reads_development_workflows',
    { operation: 'section', section: 'workflows' },
    verifyDevelopmentWorkflow,
  );
  assert(deliveryRuntime);
  const piOutside = path.join(fixture, 'pi-host-access.txt');
  await exercise(
    managedPiChat,
    'managed_pi_chat_shell',
    {
      command: `ltcook-fixture-dev-tool && test -z "\${LTCOOK_AGENT_API_TOKEN+x}" && curl -fsS '${endpoint}/models' >/dev/null && printf pi-host > '${piOutside}' && printf PI_HOST_COMMAND_OK`,
    },
    (text) => assert.match(text, /PI_HOST_COMMAND_OK/),
  );
  assert.equal(await readFile(piOutside, 'utf8'), 'pi-host');
  const directPiFile = path.join(workspace, 'native-written.txt');
  await exercise(
    managedPiChat,
    'managed_pi_native_write',
    { nativeTool: 'write', input: { path: directPiFile, content: 'Managed Pi native write' } },
    (output) => assert.match(output, /write|wrote/i),
  );
  assert.equal(await readFile(directPiFile, 'utf8'), 'Managed Pi native write');
  await deliveryRuntime.execute(
    managedPiChat.id,
    { kind: 'user' },
    { type: 'mode.set', mode: 'design', expectedRevision: 0 },
  );
  await exercise(
    managedPiChat,
    'managed_pi_design_write_denied',
    { nativeTool: 'write', input: { path: directPiFile, content: 'Denied write' } },
    (output) => assert.match(output, /preparation|approv|checkout-bound|registered/i),
  );
  assert.equal(await readFile(directPiFile, 'utf8'), 'Managed Pi native write');
  await deliveryRuntime.execute(
    managedPiChat.id,
    { kind: 'user' },
    { type: 'mode.set', mode: 'chat', expectedRevision: 1 },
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
    managedPiChat,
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
      managedPiChat,
      'pi_locate_ripgrep',
      { symbol: 'releaseRetryLimit', filter: { includePaths: [retryPath] } },
      verifyLocateDefinition,
    );
    await exercise(
      managedPiChat,
      'pi_searches_ripgrep',
      { query: 'channel', mode: 'exact', filter: { includePaths: [retryPath] } },
      verifyRetryEvidence,
    );
    await exercise(
      managedPiChat,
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
      managedPiChat,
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
      managedPiChat,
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
  assert(api);
  const chatRoot = path.join(fixture, 'regular-codex-chat');
  const chatDocuments = path.join(chatRoot, 'agents', 'draft-pr');
  await mkdir(chatDocuments, { recursive: true });
  await writeFile(path.join(chatDocuments, 'PLAN.md'), 'Protected document');
  await writeFile(path.join(chatRoot, 'settings.json'), '{"profiles":[{"name":"fixture"}]}');
  const outsideChat = path.join(fixture, 'chat-outside.txt');
  await writeFile(outsideChat, 'Original outside content');
  const regularChat = await active.api.agents.create({
    cwd: chatRoot,
    config: { provider: `codex/${model}`, systemPrompt: agentPrompt },
  });
  assert.equal(deliveryRuntime?.managedSessionForAgent(regularChat.id), regularChat.id);
  expectedCodexMode = 'chat';
  try {
    await exercise(regularChat, 'codex_managed_reads_inventory', undefined, (text) => {
      const payload = text.replace(/^Wall time:[^\n]*\nOutput:\n/, '');
      assert.match(payload, /^\{/, `Managed inventory returned: ${payload.slice(0, 500)}`);
      const { value } = JSON.parse(payload);
      assert.equal(value.workspaceRoot, chatRoot);
    });
    await exerciseInspect(regularChat, 'codex_managed_inspects_file');
    await exercise(
      regularChat,
      'codex_regular_chat_edit',
      {
        nativeTool: 'exec_command',
        input: {
          cmd: 'printf "regular chat" > example.txt && test "$(cat example.txt)" = "regular chat"',
        },
      },
      (text) => assert.match(text, /exited with code 0/),
    );
    assert.equal(await readFile(path.join(chatRoot, 'example.txt'), 'utf8'), 'regular chat');
    const chatThread = (await regularChat.refresh())?.agent.runtimeInfo?.sessionId;
    assert(chatThread);
    await exercise(
      regularChat,
      'codex_host_mcp_in_chat',
      { nativeTool: hostMcpTool, input: {} },
      (text) => assert.match(text, /Host MCP is available/),
    );
    assert.equal(hostMcpCalls, 1);
    await exercise(
      regularChat,
      'codex_regular_chat_background_settlement',
      {
        nativeTool: 'exec_command',
        input: {
          cmd: 'while test ! -f finish-turn.txt; do /bin/sleep 0.1; done; printf late > late-result.txt',
          yield_time_ms: 100,
        },
      },
      (text) => assert.match(text, /running with session ID/i),
    );
    await writeFile(path.join(chatRoot, 'finish-turn.txt'), 'Turn finished');
    await delay(500);
    await assert.rejects(readFile(path.join(chatRoot, 'late-result.txt')), { code: 'ENOENT' });
    await exercise(
      regularChat,
      'codex_regular_chat_outside_checkout',
      {
        nativeTool: 'exec_command',
        input: {
          cmd: `ltcook-fixture-dev-tool && test "$VIRTUAL_ENV" = '${path.join(fixture, 'development-venv')}' && curl -fsS '${endpoint}/models' >/dev/null && printf outside > ../chat-outside.txt`,
        },
      },
      (text) => assert.match(text, /exited with code 0/),
    );
    assert.equal(await readFile(outsideChat, 'utf8'), 'outside');
    assert(deliveryRuntime);
    await deliveryRuntime.openSession({ id: regularChat.id, workspaceRoot: chatRoot });
    await deliveryRuntime.execute(
      regularChat.id,
      { kind: 'user' },
      { type: 'mode.set', mode: 'design', expectedRevision: 0 },
    );
    expectedCodexMode = 'design';
    const hostRequestsBeforeDesign = hostMcpRequests;
    await exercise(
      regularChat,
      'codex_regular_chat_to_design',
      {
        nativeTool: 'exec_command',
        input: {
          cmd: 'printf changed > example.txt',
        },
      },
      (text) => assert.match(text, /read-only file system/i),
    );
    assert.equal(await readFile(path.join(chatRoot, 'example.txt'), 'utf8'), 'regular chat');
    await regularChat.reload();
    await exercise(
      regularChat,
      'codex_design_after_resume',
      { nativeTool: 'exec_command', input: { cmd: 'printf changed > example.txt' } },
      (text) => assert.match(text, /read-only file system/i),
    );
    assert.equal(
      hostMcpRequests,
      hostRequestsBeforeDesign,
      'Restricted Codex connected to host MCP',
    );
    await deliveryRuntime.execute(
      regularChat.id,
      { kind: 'user' },
      { type: 'mode.set', mode: 'chat', expectedRevision: 1 },
    );
    expectedCodexMode = 'chat';
    await exercise(
      regularChat,
      'codex_host_mcp_after_returning_to_chat',
      { nativeTool: hostMcpTool, input: {} },
      (text) => assert.match(text, /Host MCP is available/),
    );
    assert.equal(hostMcpCalls, 2);
    const hostRequestsBeforeReadOnly = hostMcpRequests;
    const modeClient = createHostClient(active.listen, { clientId: 'native-permissions-fixture' });
    try {
      await modeClient.connect();
      await modeClient.setAgentMode(regularChat.id, 'read-only');
    } finally {
      await modeClient.close();
    }
    await exercise(
      regularChat,
      'codex_regular_chat_read_only',
      {
        nativeTool: 'exec_command',
        input: { cmd: 'printf changed > example.txt' },
      },
      (text) => assert.match(text, /read-only file system/i),
    );
    assert.equal(await readFile(path.join(chatRoot, 'example.txt'), 'utf8'), 'regular chat');
    assert.equal(
      hostMcpRequests,
      hostRequestsBeforeReadOnly,
      'Read-only Codex connected to host MCP',
    );
    assert.equal(disabledHostMcpRequests, 0, 'Codex connected to a disabled host server');
    assert.equal((await regularChat.refresh())?.agent.runtimeInfo?.sessionId, chatThread);
  } finally {
    expectedCodexMode = undefined;
    await regularChat.archive();
  }
  const listQuestions = { command: { type: 'question.list' } } as const;
  const verifyQuestions = (text: string) => assert.match(text, /"result"\s*:\s*\[/);
  await managedCodexChat.reload();
  await exercise(managedCodexChat, 'codex_warm_resume', listQuestions, verifyQuestions);
  if (Bun.which('rg')) {
    await exercise(
      managedCodexChat,
      'codex_locate_ripgrep',
      { symbol: 'releaseRetryLimit', filter: { includePaths: [retryPath] } },
      verifyLocateDefinition,
    );
    await exercise(
      managedCodexChat,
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
    const bound = await openRepositoryWorkspace(workspace);
    // Native work may refresh the first generation before the index service shuts down.
    const stopped = await colgrep?.readStatus(bound);
    assert.equal(stopped?.availability, 'ready');
    assert(stopped.generation);
    active = await start();
    const restarted = await colgrep?.readStatus(bound);
    assert.equal(restarted?.availability, 'ready');
    assert.equal(
      restarted.generation,
      stopped.generation,
      'A compatible runtime restart reuses the index.',
    );
    await stop();
  }
  process.env.LTCOOK_COLGREP_DEPLOYMENT = path.join(fixture, 'missing-colgrep-assets');
  const legacyAgents = [];
  const agentStorage = path.join(hostDir, 'agents');
  for (const [source, phase] of [
    [managedPiChat, 'pi_fresh'],
    [managedCodexChat, 'codex_fresh'],
  ] as const) {
    const records = Array.from(
      new Bun.Glob(`**/${source.id}.json`).scanSync({ cwd: agentStorage, absolute: true }),
    );
    assert.equal(records.length, 1, 'The daemon should retain the source conversation.');
    const record = JSON.parse(await readFile(records[0]!, 'utf8'));
    assert(record.persistence?.sessionId);
    const id = randomUUID();
    await writeFile(
      path.join(path.dirname(records[0]!), `${id}.json`),
      JSON.stringify({
        ...record,
        id,
        labels: {},
        metadata: {},
        launchEnv: undefined,
        resumeOnStartup: false,
      }),
    );
    legacyAgents.push({ id, phase });
  }
  active = await start();
  marker = 'legacy_native_history';
  for (const { id, phase } of legacyAgents) {
    const agent = active.api.agents.ref(id);
    const { entries } = await agent.timeline.refetch({ limit: 100 });
    assert(
      entries.some(
        ({ item }) => item.type === 'user_message' && item.text.includes(`Fixture phase ${phase}.`),
      ),
      `The saved ${phase} history should remain readable.`,
    );
    const before = calls;
    const rejection = await agent.run('This older conversation cannot execute.').then(
      ({ error }) => error,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    assert.match(rejection ?? '', /Start a new managed conversation/);
    assert.equal(calls, before, 'The rejected prompt must stay out of the provider.');
    assert.equal(deliveryRuntime?.managedSessionForAgent(id), undefined);
  }
  const resumedPi = active.api.agents.ref(managedPiChat.id);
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
  const mismatchedResume = await fetch(`http://${authority}/v1/workflow/native-policy`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      nativeAgentId: managedCodexChat.id,
      workspaceRoot: optOutWorkspace,
      operation: 'resume',
    }),
  });
  assert.equal(mismatchedResume.status, 409);
  assert.match(await mismatchedResume.text(), /native workspace changed after binding/);
  const resumedCodex = active.api.agents.ref(managedCodexChat.id);
  await exercise(resumedCodex, 'codex_restart_resume', listQuestions, verifyQuestions);
  assert.equal((await resumedCodex.refresh())?.agent.runtimeInfo?.sessionId, legacyThread);
  assert.equal(deliveryRuntime?.managedSessionForAgent(resumedCodex.id), resumedCodex.id);
  await exerciseManagedCodex(active, {
    apiOwner: api,
    fixture,
    model,
    agentPrompt,
    authority,
    secret,
    previousRuntime: deliveryRuntime,
    registerRuntime(runtime) {
      deliveryRuntime = runtime;
    },
    setExpectedMode(mode) {
      expectedCodexMode = mode;
    },
    exercise: (agent, phase, input, verify) => exercise(agent, phase, input, verify, true),
  });
  await exerciseManagedDeliver(active, codexRepository, git('rev-parse', 'HEAD').toString().trim());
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
