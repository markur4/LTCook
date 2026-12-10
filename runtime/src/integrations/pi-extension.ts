import { INSPECT_GUIDANCE, readInspectGuidance } from './native-guidance.js';
import type { GuidanceInspection } from '../guidance-api/index.js';
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import type { BashOperations } from '@earendil-works/pi-coding-agent';
import type { NativeWorkflowPolicyRequest } from '../workflow-api/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AgentRuntimeCommandInputSchema } from '../workflow-api/commands.js';
import { riedToolDefinition } from '../tools/ried.js';
import { RiedService } from '../repository/discovery.js';
import { createColgrepProvider } from '../repository/providers/colgrep.js';
import { redactDiagnosticText, Telemetry } from '../diagnostics/telemetry.js';
import { repositoryIndexDiagnosticEvent } from '../services/repository-index.js';
import { bugHunterTeamId } from '../services/bughunter-team.js';
import { sessionWorkflow } from '../core/session-team.js';
import { collectPiCatalogObservation, declaredMcpServer } from '../services/catalog/harnesses.js';
import { openRepositoryWorkspace, type RepositoryWorkspace } from '../repository/workspace.js';
import type { RiedRequest } from '../repository/requests.js';
import { createInspectTool } from '../tools/inspect.js';
import { DELIVER_TOOL_NAME, deliverDescription, deliverInput } from '../tools/deliver.js';
import { createRepoSearchTool } from '../tools/repo-search.js';
import { createRepoLocateTool } from '../tools/repo-locate.js';
import { repositoryEvidenceText } from '../tools/repository-evidence-text.js';
import type { ToolDefinition } from '../tools/types.js';
import {
  INSPECT_TOOL_NAME,
  managedCodeModeTool,
  REPO_LOCATE_TOOL_NAME,
  REPO_SEARCH_TIMEOUT_MS,
  SESSION_MEMORY_TOOL_NAME,
} from '../tools/workspace-tools.js';
import { sessionMemoryDescription, sessionMemoryInput } from '../tools/session-memory.js';
import { webDefinitions } from '../tools/web.js';
import {
  isManagedDiscoveryTool,
  isManagedPiTool,
  nativeToolAllowed,
} from '../tools/capabilities.js';
import { loadTeam } from './team-loader.js';
import {
  activeNativeWorkflowPolicy,
  assertNativeFileScope,
  literalNativeFile,
  managedFileOperations,
  managedPiShell,
  type ManagedNativePolicy,
} from './native-policy.js';
import { installPiToolOutputCompression } from './pi-tool-output.js';
import { appendNativeModeGuidance } from './native-guidance.js';
import { paseoEvaluationEnvironment } from '../paseo-plugin/shared/evals.js';
import { evaluationToolError, sanitizeEvaluationText } from '../evals/diagnostics.js';

export { registerMcpOutputTool } from './pi-tool-output.js';
import { EVAL_MODEL, EVALUATION_EXECUTION_CONTEXT } from '../evals/setup.js';
import { ollamaCoordinationPayload } from '../evals/ollama-schema.js';
import {
  anthropicRequestEffort,
  matchesPaseoHostedModel,
  matchesPaseoHostedResponse,
  readPaseoHostedModel,
} from '../evals/paseo-hosted.js';
const require = createRequire(import.meta.url);
/** Load the packaged browser extension and return the tool names it registered. */
async function activateOptionalBrowser(pi: ExtensionAPI): Promise<string[] | 'failed'> {
  if (process.env.LTCOOK_BROWSER_ENABLED !== 'true') return [];
  const tools: string[] = [];
  const recording = new Proxy(pi, {
    get(target, key) {
      if (key === 'registerTool')
        return (tool: Parameters<ExtensionAPI['registerTool']>[0]) => {
          tools.push(tool.name);
          target.registerTool(tool);
        };
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const extensionPath =
      require.resolve('pi-agent-browser-native/dist/extensions/agent-browser/index.js');
    const extension = (await import(pathToFileURL(extensionPath).href)) as {
      default?: (api: ExtensionAPI) => void | Promise<void>;
    };
    if (typeof extension.default !== 'function')
      throw new Error('Native browser extension entrypoint unavailable');
    await extension.default(recording);
    return tools;
  } catch {
    console.warn(
      'Optional native browser extension failed to load; core chat and search remain available.',
    );
    return 'failed';
  }
}

/** Replace host filesystem operations while preserving Pi's native tool schemas and results. */
type FileAuthorization = (
  name: 'read' | 'write' | 'edit',
  input: { path: string },
  cwd: string,
) => Promise<{ root?: string; file: string }>;

function guardedRead(
  cwd: string,
  authorize: FileAuthorization,
  options?: Parameters<typeof createReadToolDefinition>[1],
): ReturnType<typeof createReadToolDefinition> {
  return {
    ...createReadToolDefinition(cwd, options),
    defaultActive: false,
    async execute(id, input, signal, update, ctx) {
      const { root, file } = await authorize('read', input, ctx.cwd);
      const operations = root ? managedFileOperations(root, file).read : undefined;
      return createReadToolDefinition(ctx.cwd, { ...options, operations }).execute(
        id,
        { ...input, path: file },
        signal,
        update,
        ctx,
      );
    },
  };
}

function registerManagedPiFileTools(
  pi: ExtensionAPI,
  authorize: FileAuthorization,
  read: ReturnType<typeof createReadToolDefinition>,
): void {
  const confirmWrite = async (
    name: 'write' | 'edit',
    input: { path: string },
    cwd: string,
    scope: { file: string; root?: string },
  ) => {
    const current = await authorize(name, input, cwd);
    if (current.file !== scope.file || current.root !== scope.root)
      throw new Error('The native file grant changed before the mutation.');
  };
  const cwd = process.cwd();
  pi.registerTool(read);
  pi.registerTool({
    ...createWriteToolDefinition(cwd),
    defaultActive: false,
    async execute(id, input, signal, update, ctx) {
      const { root, file } = await authorize('write', input, ctx.cwd);
      const operations = root
        ? managedFileOperations(root, file, () =>
            confirmWrite('write', input, ctx.cwd, { root, file }),
          ).write
        : undefined;
      return createWriteToolDefinition(ctx.cwd, { operations }).execute(
        id,
        { ...input, path: file },
        signal,
        update,
        ctx,
      );
    },
  });
  pi.registerTool({
    ...createEditToolDefinition(cwd),
    defaultActive: false,
    async execute(id, input, signal, update, ctx) {
      const { root, file } = await authorize('edit', input, ctx.cwd);
      const operations = root
        ? managedFileOperations(root, file, () =>
            confirmWrite('edit', input, ctx.cwd, { root, file }),
          ).edit
        : undefined;
      return createEditToolDefinition(ctx.cwd, { operations }).execute(
        id,
        { ...input, path: file },
        signal,
        update,
        ctx,
      );
    },
  });
}

export default async function activate(
  pi: ExtensionAPI,
  inspection?: () => GuidanceInspection,
  catalog?: {
    nativeSessionId: string;
    servers: readonly { name: string; config: unknown }[];
    noTools?: boolean;
  },
  outputSources?: Parameters<typeof installPiToolOutputCompression>[2],
): Promise<void> {
  const nativeAgentId = process.env.LTCOOK_NATIVE_AGENT_ID;
  const sessionId = process.env.LTCOOK_SESSION_ID;
  const teamInstanceId = process.env.LTCOOK_TEAM_INSTANCE_ID;
  const teamId = process.env.LTCOOK_TEAM_ID;
  const memberKey = process.env.LTCOOK_MEMBER_KEY;
  const endpoint = process.env.LTCOOK_RUNTIME_API_URL;
  const token = process.env.LTCOOK_AGENT_API_TOKEN;
  const teamSelection = process.env.LTCOOK_TEAM;
  if (!nativeAgentId || !sessionId || !memberKey || !endpoint || !token) {
    if (nativeAgentId)
      throw new Error('Managed native identity and authenticated runtime context are incomplete.');
    return;
  }

  if (Boolean(teamSelection) !== Boolean(teamId) || Boolean(teamId) !== Boolean(teamInstanceId))
    throw new Error('Managed native Team identity is incomplete.');
  const team = teamSelection ? await loadTeam(teamSelection) : undefined;
  if (team?.definition.id !== (teamId || undefined))
    throw new Error('Selected native team does not match the active session');
  const bugScan = teamId === bugHunterTeamId;
  const rpc = async (
    pathname: string,
    payload: Record<string, unknown>,
    timeoutMs = 3000,
    signal?: AbortSignal,
  ): Promise<Response> => {
    const timeout = AbortSignal.timeout(pathname === '/v1/ried' ? 30000 : timeoutMs);
    return fetch(`${endpoint}${pathname}`, {
      signal: (signal ? AbortSignal.any([timeout, signal]) : timeout) as NonNullable<
        Parameters<typeof fetch>[1]
      >['signal'],
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, nativeAgentId, ...payload }),
    });
  };
  const evaluation = Boolean(process.env.LTCOOK_EVAL_ARM);
  const hostedEvaluation = evaluation
    ? readPaseoHostedModel(process.env.LTCOOK_EVAL_HOSTED)
    : undefined;
  const managedWorkflow = !evaluation && !bugScan;
  const passWorktree = process.env.LTCOOK_PASS_WORKTREE;
  const inspectTool = managedWorkflow && !catalog?.noTools ? createInspectTool() : undefined;
  const inspectRequest = (policy: ManagedNativePolicy, toolArgs?: unknown, signal?: AbortSignal) =>
    rpc(
      '/v1/inspect',
      {
        cwd: policy.workspaceRoot,
        policyRevision: policy.revision,
        accessKey: policy.accessKey,
        workspaceIdentity: policy.workspaceIdentity,
        toolArgs,
      },
      toolArgs === undefined ? 3000 : 125_000,
      signal,
    );
  const policyError = 'LTCook workflow policy is unavailable or has changed. Start a new turn.';
  type NativeWork = { id: string; cwd: string; receipt?: string; questionsReceipt?: string };
  let turnPolicy: ManagedNativePolicy | undefined;
  // > Managed Pi offers the packaged browser in Full Access Chat only.
  let browserTools: readonly string[] = [];
  let browserFailed = false;
  let turnWork: NativeWork | undefined;
  let unsettledWork: NativeWork | undefined;
  const readPolicy = async (cwd: string, admission?: NativeWorkflowPolicyRequest['admission']) =>
    activeNativeWorkflowPolicy(
      await rpc('/v1/workflow/native-policy', { workspaceRoot: cwd, operation: 'turn', admission }),
      sessionId,
      cwd,
    );
  const currentPolicy = async (cwd: string) => {
    const policy = await readPolicy(cwd);
    if (
      turnPolicy &&
      (policy.revision !== turnPolicy.revision ||
        policy.accessKey !== turnPolicy.accessKey ||
        policy.workspaceIdentity !== turnPolicy.workspaceIdentity)
    )
      throw new Error(policyError);
    return policy;
  };
  const settle = async (work: NativeWork) => {
    unsettledWork = work;
    await readPolicy(work.cwd, { action: 'settle', id: work.id });
    if (unsettledWork?.id === work.id) unsettledWork = undefined;
  };
  const admit = async (policy: ManagedNativePolicy, purpose?: 'prompt') => {
    if (unsettledWork) await settle(unsettledWork);
    const work = { id: randomUUID(), cwd: policy.workspaceRoot };
    try {
      const admitted = await readPolicy(work.cwd, {
        action: 'admit',
        id: work.id,
        pid: process.pid,
        revision: policy.revision,
        workspaceIdentity: policy.workspaceIdentity,
        accessKey: policy.accessKey,
        purpose,
      });
      return {
        work: {
          ...work,
          receipt: admitted.documentEdits?.receipt,
          questionsReceipt: admitted.questionAnswers?.receipt,
        },
        admitted,
      };
    } catch (error) {
      // > Core may have recorded the admission even if Pi lost the reply.
      await settle(work).catch(() => undefined);
      throw error;
    }
  };
  const authorized = async (
    toolName: string,
    input: Record<string, unknown>,
    cwd?: string,
    policy?: ManagedNativePolicy,
  ) => {
    const response = await rpc('/v1/tool/authorize', {
      toolName,
      input,
      ...(policy && {
        cwd,
        policyRevision: policy.revision,
        accessKey: policy.accessKey,
        workspaceIdentity: policy.workspaceIdentity,
      }),
    });
    if (!response.ok) throw new Error(`Runtime authorization unavailable (${response.status}).`);
    const value: unknown = await response.json();
    if (!value || typeof value !== 'object' || !('allowed' in value) || value.allowed !== true)
      throw new Error(
        value && typeof value === 'object' && 'reason' in value && typeof value.reason === 'string'
          ? value.reason
          : 'Runtime denied tool execution.',
      );
    return 'workspaceRoot' in value && typeof value.workspaceRoot === 'string'
      ? value.workspaceRoot
      : undefined;
  };
  const memoryEnabled = !evaluation && !bugScan;
  if (memoryEnabled) {
    pi.on('session_before_compact', () => {
      void rpc('/v1/session-memory/observe', { force: true }).catch(() => {});
    });
  }
  const observe = async (value: Record<string, unknown>) => {
    const response = await rpc('/v1/evaluation/observe', value);
    if (!response.ok) throw new Error('Evaluation observation unavailable');
  };
  if (evaluation) {
    let compacting = false;
    let providerStreamError: string | undefined;
    let hostedResponseModelMatches: boolean | undefined;
    const providerModelEvidence = () =>
      hostedEvaluation ? { hostedResponseModelMatches: hostedResponseModelMatches ?? null } : {};
    pi.on('session_before_compact', async (event) => {
      compacting = true;
      hostedResponseModelMatches = undefined;
      await observe({
        kind: 'compaction.start',
        phase: 'compaction',
        reason: event.reason,
        willRetry: event.willRetry,
        tokensBefore: event.preparation.tokensBefore,
      });
    });
    pi.on('session_compact', async (event) => {
      compacting = false;
      await observe({
        kind: 'compaction.end',
        phase: 'compaction',
        reason: event.reason,
        willRetry: event.willRetry,
        fromExtension: event.fromExtension,
        tokensBefore: event.compactionEntry.tokensBefore,
        usage: event.compactionEntry.usage,
        ...providerModelEvidence(),
      });
    });
    pi.on('session_compact_failed', async (event, context) => {
      compacting = false;
      try {
        await observe({
          kind: 'compaction.failed',
          phase: 'compaction',
          reason: event.reason,
          willRetry: event.willRetry,
          fromExtension: event.fromExtension,
          aborted: event.aborted,
          ...providerModelEvidence(),
          error: sanitizeEvaluationText(
            event.errorMessage ?? (event.aborted ? 'Compaction aborted' : 'Compaction failed'),
          ),
        });
      } finally {
        context.abort();
      }
    });
    // > Validation rejects before tool_result hooks; bound their feedback before the next request.
    pi.on('context', async (event) => ({
      messages: event.messages.map((message) => {
        if (message.role !== 'toolResult' || !message.isError) return message;
        const reason = evaluationToolError(message);
        if (!reason?.startsWith('Validation failed for tool ')) return message;
        return { ...message, content: [{ type: 'text' as const, text: reason }] };
      }),
    }));
    pi.on('agent_start', async (_event, context) => {
      await observe({ kind: 'agent.start' });
      if (!process.env[paseoEvaluationEnvironment.arm])
        await observe({ kind: 'prompt', prompt: context.getSystemPrompt() });
    });
    pi.on('agent_end', async () => {
      await observe({ kind: 'agent.end' });
    });
    pi.on('agent_settled', async () => {
      await observe({ kind: 'agent.settled' });
    });
    pi.on('before_provider_request', async (event, context) => {
      const pinnedModel = hostedEvaluation
        ? matchesPaseoHostedModel(context.model, hostedEvaluation)
        : context.model?.id === EVAL_MODEL &&
          context.model.provider === 'ollama' &&
          context.model.baseUrl === `${process.env.LTCOOK_EVAL_ENDPOINT}/v1`;
      if (!pinnedModel) throw new Error('Evaluation model pin violation');
      if (!compacting) {
        const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
        const effort = hostedEvaluation
          ? anthropicRequestEffort(payload)
          : 'reasoning_effort' in payload
            ? payload.reasoning_effort
            : undefined;
        const outputLimit = 'max_tokens' in payload ? payload.max_tokens : undefined;
        const tools =
          'tools' in payload && Array.isArray(payload.tools) ? payload.tools : undefined;
        const messages =
          'messages' in payload && Array.isArray(payload.messages)
            ? hostedEvaluation
              ? // > Pi's effort markers are request settings, not conversation messages.
                payload.messages.filter(
                  (message: unknown) =>
                    !(message && typeof message === 'object' && 'role' in message) ||
                    message.role !== 'system',
                )
              : payload.messages
            : undefined;
        await observe({
          kind: 'model.start',
          reasoningEffort:
            effort === 'none' || effort === 'low' || effort === 'high'
              ? effort
              : effort === undefined
                ? 'omitted'
                : 'other',
          ...(typeof outputLimit === 'number' ? { outputLimit } : {}),
          ...(tools ? { toolCount: tools.length } : {}),
          ...(messages ? { messageCount: messages.length } : {}),
        });
      }
      if (!hostedEvaluation) return ollamaCoordinationPayload(event.payload);
    });
    pi.on('before_provider_headers', (event) => {
      providerStreamError = undefined;
      hostedResponseModelMatches = undefined;
      event.headers['x-ltcook-member'] = memberKey;
    });
    pi.on('after_provider_response', async (event) => {
      await observe({ kind: 'model.response', status: event.status });
    });
    pi.on('provider_stream_event', async (event) => {
      if (hostedEvaluation) {
        const matches = matchesPaseoHostedResponse(event.data, hostedEvaluation);
        if (matches !== undefined) hostedResponseModelMatches = matches;
      }
      if (!event.data || typeof event.data !== 'object') return;
      const data = event.data as Record<string, unknown>;
      let streamError: string | undefined;
      if (data.error) {
        const error = data.error;
        streamError = hostedEvaluation
          ? 'Hosted provider stream reported an error.'
          : sanitizeEvaluationText(
              typeof error === 'string'
                ? error
                : typeof error === 'object' &&
                    'message' in error &&
                    typeof error.message === 'string'
                  ? error.message
                  : 'Provider stream returned an error without a message',
            );
        providerStreamError = streamError;
      }
      const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
      const rawStopReason =
        choice && typeof choice === 'object' && typeof choice.finish_reason === 'string'
          ? choice.finish_reason
          : typeof data.done_reason === 'string'
            ? data.done_reason
            : undefined;
      const usage =
        data.usage && typeof data.usage === 'object'
          ? (data.usage as Record<string, unknown>)
          : undefined;
      if (!streamError && !rawStopReason && !usage && data.done !== true) return;
      await observe({
        kind: 'model.stream',
        ...(rawStopReason ? { rawStopReason } : {}),
        ...(streamError ? { error: streamError } : {}),
        ...(usage
          ? {
              usage: {
                input: usage.prompt_tokens,
                output: usage.completion_tokens,
                totalTokens: usage.total_tokens,
              },
            }
          : {}),
      });
    });
    pi.on('message_end', async (event) => {
      if (event.message.role === 'assistant') {
        await observe({
          kind: 'model.end',
          usage: event.message.usage,
          stopReason: event.message.stopReason,
          rawStopReason: event.message.rawStopReason,
          ...providerModelEvidence(),
          ...(event.message.errorMessage
            ? {
                error: hostedEvaluation
                  ? (providerStreamError ?? 'Hosted provider inference failed.')
                  : sanitizeEvaluationText(
                      `${event.message.errorMessage}${providerStreamError ? `; provider stream: ${providerStreamError}` : ''}`,
                    ),
              }
            : {}),
        });
      }
    });
    const fixtureVerifications = new Set<string>();
    pi.on('tool_execution_start', async (event) => {
      if (
        event.toolName === 'bash' &&
        typeof event.args?.command === 'string' &&
        /(?:^|&&|;)\s*node\s+\.ltcook-evals\/verify\.cjs(?=\s|;|$)/.test(event.args.command)
      )
        fixtureVerifications.add(event.toolCallId);
      await observe({ kind: 'tool.start', tool: event.toolName, callId: event.toolCallId });
    });
    pi.on('tool_execution_end', async (event) => {
      await observe({
        kind: 'tool.end',
        tool: event.toolName,
        callId: event.toolCallId,
        durationMs: event.durationMs,
        fixtureVerification:
          fixtureVerifications.delete(event.toolCallId) &&
          Array.isArray(event.result.content) &&
          event.result.content.some(
            (block: unknown) =>
              typeof block === 'object' &&
              block !== null &&
              'type' in block &&
              block.type === 'text' &&
              'text' in block &&
              typeof block.text === 'string' &&
              block.text.includes('LTCook fixture verification passed'),
          ),
        isError: event.isError,
        ...(event.isError ? { error: evaluationToolError(event.result) } : {}),
      });
    });
  }
  const member = sessionWorkflow(team).members.find((candidate) => candidate.key === memberKey);
  if (!member) throw new Error('Native agent identity is not a member of the selected team');
  const publishGuidance = async (waitUntilReady = false) => {
    if (!inspection) throw new Error('Managed native guidance inspection is unavailable.');
    const observed = inspection();
    const modeResources = (turnPolicy?.modeGuidance ?? []).map(({ modeId, path, scope, kind }) => ({
      name: `${modeId}/${path}`,
      path,
      scope,
      kind,
      applicable: true,
      loaded: true,
    }));
    const userResources = (turnPolicy?.userWorkflowGuidance ?? []).map(
      ({ stage, path, scope, kind }) => ({
        name: `Workflow · ${stage}`,
        path,
        scope,
        kind,
        applicable: true,
        loaded: true,
      }),
    );
    const response = await rpc(
      '/v1/command',
      {
        command: {
          type: 'guidance.loaded',
          inspection: {
            ...observed,
            resources: [...observed.resources, ...modeResources, ...userResources],
          },
          ...(waitUntilReady ? { waitUntilReady: true } : {}),
        },
      },
      waitUntilReady ? 25_000 : 3000,
    );
    if (!response.ok) throw new Error(`Native guidance registration failed (${response.status}).`);
  };
  pi.on('session_start', () => {
    // > Agent creation precedes Core binding. Retry only this idempotent inspection publication.
    let attempts = 0;
    const publish = async () => {
      try {
        await publishGuidance();
      } catch {
        attempts += 1;
        if (attempts < 5)
          setTimeout(() => {
            void publish();
          }, 1000);
        else
          console.error(
            'Native guidance loaded, but runtime inspection publication is unavailable.',
          );
      }
    };
    void publish();
  });
  pi.on('input', async (event, context) => {
    try {
      await publishGuidance(true);
      if (managedWorkflow) {
        if (event.streamingBehavior) await currentPolicy(context.cwd);
        else await readPolicy(context.cwd);
      }
    } catch {
      // > Pi reports before_agent_start exceptions and continues; handled input stops this prompt.
      context.ui.notify(
        'LTCook Session initialization is unavailable. Check Activity and retry your message.',
        'error',
      );
      return { action: 'handled' };
    }
    return undefined;
  });
  if (inspectTool)
    pi.registerTool({
      name: inspectTool.name,
      label: 'Explore file',
      description: inspectTool.description,
      parameters: inspectTool.inputSchema,
      defaultActive: false,
      async execute(_id, input, signal, _update, context) {
        const response = await inspectRequest(await currentPolicy(context.cwd), input, signal);
        const result = await response.json();
        if (!response.ok) {
          const message = result && typeof result === 'object' && 'error' in result && result.error;
          throw new Error(typeof message === 'string' ? message : 'Inspect is unavailable.');
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      },
    });
  pi.on('before_agent_start', async (event, context) => {
    if (managedWorkflow) {
      turnPolicy = undefined;
      try {
        await publishGuidance(true);
        const policy = await readPolicy(context.cwd);
        const { work, admitted } = await admit(policy, 'prompt');
        turnWork = work;
        turnPolicy = admitted;
        if (browserTools.length) {
          const tools = pi.getActiveTools().filter((name) => !browserTools.includes(name));
          pi.setActiveTools(
            admitted.access.kind === 'full-access' ? [...tools, ...browserTools] : tools,
          );
        }
        if (browserFailed) {
          browserFailed = false;
          context.ui.notify(
            'The optional browser failed to load; browser tools are unavailable in this session.',
            'warning',
          );
        }
        let inspectGuidance: string | undefined;
        let guidanceChanged = Boolean(
          admitted.modeGuidance?.length || admitted.userWorkflowGuidance?.length,
        );
        if (inspectTool) {
          const offer = await inspectRequest(admitted).then(
            (response) => response.ok,
            () => false,
          );
          const tools = pi.getActiveTools().filter((name) => name !== inspectTool.name);
          pi.setActiveTools(offer ? [...tools, inspectTool.name] : tools);
          if (pi.getActiveTools().includes(inspectTool.name))
            inspectGuidance = readInspectGuidance();
          const resource = inspection?.().resources.find(
            ({ name, scope }) => name === INSPECT_GUIDANCE && scope === 'core',
          );
          if (resource && resource.loaded !== Boolean(inspectGuidance)) {
            resource.loaded = resource.applicable = Boolean(inspectGuidance);
            guidanceChanged = true;
          }
        }
        if (guidanceChanged) await publishGuidance().catch(() => undefined);
        return {
          systemPrompt: [
            appendNativeModeGuidance(event.systemPrompt, admitted),
            admitted.documentEdits?.text,
            admitted.questionAnswers?.text,
            inspectGuidance,
          ]
            .filter(Boolean)
            .join('\n\n'),
        };
      } catch (error) {
        context.abort();
        context.ui.notify(error instanceof Error ? error.message : policyError, 'error');
        return;
      }
    }
    await publishGuidance(true);
    if (!evaluation) return;
    try {
      const response = await rpc('/v1/evaluation/observe', { kind: 'scope.request' });
      if (!response.ok)
        throw new Error(`Evaluation scope confirmation failed (${response.status})`);
      const confirmation: unknown = await response.json();
      const scope =
        confirmation && typeof confirmation === 'object' && 'evaluationScope' in confirmation
          ? confirmation.evaluationScope
          : undefined;
      if (
        !scope ||
        typeof scope !== 'object' ||
        !('sessionId' in scope) ||
        scope.sessionId !== sessionId ||
        !('passId' in scope) ||
        typeof scope.passId !== 'string' ||
        !scope.passId
      )
        throw new Error('Evaluation scope confirmation does not match this disposable session');
      return {
        systemPrompt: `${event.systemPrompt}\n\n${EVALUATION_EXECUTION_CONTEXT}\nSession: ${sessionId}. Pass: ${scope.passId}.`,
      };
    } catch {
      const reason = 'Authenticated evaluation execution scope confirmation failed';
      // > Native hooks log exceptions; notify the worker so it can terminate the failed case.
      await observe({ kind: 'runtime.error', operation: 'evaluation.scope', error: reason }).catch(
        () => undefined,
      );
      throw new Error(reason);
    }
  });
  const guardedShell = (userCommand: boolean): BashOperations => ({
    async exec(command, cwd, options) {
      options.signal?.throwIfAborted();
      const policy = await currentPolicy(cwd);
      if (member.readOnly) throw new Error(policy.reason);
      await authorized('bash', { command }, cwd, policy);
      const work = userCommand || !turnWork ? (await admit(policy)).work : undefined;
      try {
        return await managedPiShell(async () => currentPolicy(cwd)).exec(command, cwd, options);
      } finally {
        if (work) await settle(work);
      }
    },
  });
  const shell = guardedShell(false);
  const userShell = guardedShell(true);
  // > RPC user commands have a distinct SDK hook and do not emit tool_call.
  pi.on('user_bash', () => {
    if (managedWorkflow) return { operations: userShell };
    if (bugScan || evaluation || member.readOnly)
      throw new Error('Direct shell execution is unavailable in this LTCook Session.');
  });
  if (managedWorkflow) {
    pi.on('before_provider_request', async (_event, context) => {
      try {
        if (!turnPolicy) throw new Error(policyError);
        await currentPolicy(context.cwd);
      } catch {
        context.abort();
        context.ui.notify(policyError, 'error');
      }
    });
    pi.on('agent_end', async (event) => {
      const work = turnWork;
      if (
        work &&
        event.messages.some(
          (message) =>
            message.role === 'assistant' &&
            (message.stopReason === 'stop' || message.stopReason === 'toolUse'),
        )
      ) {
        if (work.receipt)
          await readPolicy(work.cwd, {
            action: 'acknowledge-documents',
            id: work.id,
            receipt: work.receipt,
          }).catch(() => undefined);
        if (work.questionsReceipt)
          await readPolicy(work.cwd, {
            action: 'acknowledge-questions',
            id: work.id,
            receipt: work.questionsReceipt,
          }).catch(() => undefined);
      }
    });
    pi.on('agent_settled', async (_event, context) => {
      const work = turnWork;
      turnWork = undefined;
      turnPolicy = undefined;
      if (work)
        await settle(work).catch((error: unknown) =>
          context.ui.notify(error instanceof Error ? error.message : policyError, 'error'),
        );
    });
  }
  const shellOptions =
    managedWorkflow && outputSources?.bash
      ? () => ({ operations: shell, exposeSessionEnvironment: false })
      : outputSources?.bash;

  const authorizeFile = async (
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
    policy: ManagedNativePolicy,
  ) => {
    if (process.platform !== 'linux')
      throw new Error('Managed native file operations require Linux descriptor-based path checks.');
    const fullAccess = policy.access.kind === 'full-access';
    const file = literalNativeFile(cwd, input.path, fullAccess);
    if (fullAccess) {
      await authorized(toolName, { ...input, path: file }, cwd, policy);
      return { file };
    }
    if (
      toolName === 'read' &&
      inspection?.().resources.some(
        (resource) =>
          resource.kind === 'skill' &&
          resource.loaded &&
          resource.applicable &&
          resource.path === file,
      )
    ) {
      const root = path.dirname(file);
      assertNativeFileScope(root, file);
      return { file, root };
    }
    const root = await authorized(toolName, { ...input, path: file }, cwd, policy);
    if (!root) throw new Error('The runtime did not authorize a directory for this file.');
    assertNativeFileScope(root, file);
    return { file, root };
  };
  const authorizeNativeFile: FileAuthorization = async (name, input, cwd) => {
    if (!nativeToolAllowed(member.readOnly, name))
      throw new Error('This team member is restricted to read-only exploration.');
    return authorizeFile(name, input, cwd, await currentPolicy(cwd));
  };
  const read = (cwd: string) => guardedRead(cwd, authorizeNativeFile, outputSources?.read?.());
  if (managedWorkflow) registerManagedPiFileTools(pi, authorizeNativeFile, read(process.cwd()));
  const outputCompression =
    outputSources &&
    !bugScan &&
    !member.readOnly &&
    process.env.LTCOOK_TOOL_OUTPUT_COMPRESSION_ENABLED !== 'false'
      ? installPiToolOutputCompression(pi, rpc, {
          ...outputSources,
          bash: shellOptions,
          ...(managedWorkflow && outputSources.read ? { readDefinition: read } : {}),
        })
      : undefined;
  if (managedWorkflow && shellOptions && !outputCompression)
    pi.registerTool({
      ...createBashToolDefinition(process.cwd(), shellOptions()),
      defaultActive: false,
    });
  const operatorMcpPrefixes = catalog?.servers.map(({ name }) => `mcp__${name}__`) ?? [];

  pi.on('tool_call', async (event, ctx) => {
    if (passWorktree && path.resolve(ctx.cwd) !== passWorktree)
      return { block: true, reason: 'The native session is outside its assigned Pass checkout.' };
    if (event.toolName === INSPECT_TOOL_NAME && !inspectTool)
      return { block: true, reason: 'Inspect is unavailable in this managed session.' };
    if (bugScan && !['read', 'write', 'edit', 'ltcook_team'].includes(event.toolName))
      return {
        block: true,
        reason: 'BugHunter permits only its approved source and Task operations.',
      };
    if (managedWorkflow && event.toolName === 'codemode') {
      try {
        await currentPolicy(ctx.cwd);
        return;
      } catch {
        return { block: true, reason: 'Managed Code Mode requires a current LTCook grant.' };
      }
    }
    if (managedWorkflow && event.parentToolCallId && !managedCodeModeTool(event.toolName))
      return { block: true, reason: 'This tool is unavailable inside managed Code Mode.' };
    if (!nativeToolAllowed(member.readOnly, event.toolName))
      return { block: true, reason: 'This team member is restricted to read-only exploration.' };
    const fileTool = ['read', 'write', 'edit'].includes(event.toolName);
    try {
      if (managedWorkflow) {
        const policy = await currentPolicy(ctx.cwd);
        if (fileTool) {
          await authorizeFile(event.toolName, event.input, ctx.cwd, policy);
          if (!event.parentToolCallId)
            outputCompression?.admitted(event.toolCallId, event.toolName, event.input);
          return;
        }
        if (browserTools.includes(event.toolName)) {
          // > Full Access Chat already has a host shell, so the browser needs no Core grant.
          if (policy.access.kind !== 'full-access')
            throw new Error('The browser is available in Full Access Chat.');
          return;
        }
        if (event.toolName === 'bash') {
          if (!shellOptions) throw new Error(policy.reason);
        } else if (operatorMcpPrefixes.some((prefix) => event.toolName.startsWith(prefix))) {
          if (policy.access.kind !== 'checkout-write')
            throw new Error('Operator MCP tools require an active approved Pass checkout.');
        } else if (!isManagedPiTool(event.toolName))
          throw new Error('This native tool is unavailable under managed workflow policy.');
        await authorized(event.toolName, event.input, ctx.cwd, policy);
      } else {
        // > Repository and web tools use their existing invocation-time authorization.
        if (isManagedDiscoveryTool(event.toolName)) return;
        const mutates = event.toolName === 'write' || event.toolName === 'edit';
        const file = 'path' in event.input ? event.input.path : undefined;
        if (
          mutates &&
          typeof file === 'string' &&
          (/^(@|~(?:\/|\\|$)|file:\/\/)/.test(file) ||
            /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(file) ||
            (process.platform === 'win32' && /^\/(?:mnt\/|cygdrive\/)?[a-z](?:\/|$)/i.test(file)))
        )
          return { block: true, reason: 'Use a literal path for a managed file edit.' };
        const input =
          (mutates || (bugScan && event.toolName === 'read')) &&
          typeof file === 'string' &&
          !(bugScan && /^[@~]/.test(file)) &&
          !path.isAbsolute(file)
            ? { ...event.input, path: path.resolve(ctx.cwd, file) }
            : event.input;
        await authorized(event.toolName, input);
      }
      if (!event.parentToolCallId)
        outputCompression?.admitted(event.toolCallId, event.toolName, event.input);
    } catch (error) {
      return {
        block: true,
        reason: error instanceof Error ? error.message : 'Runtime authorization unavailable.',
      };
    }
    return undefined;
  });
  if (bugScan) {
    pi.on('tool_result', (event) => {
      if (event.toolName !== 'read') return;
      const content = event.content.flatMap((item) =>
        item.type === 'text' ? [{ ...item, text: redactDiagnosticText(item.text) }] : [],
      );
      if (!content.length && event.content.length) {
        return {
          content: [{ type: 'text', text: 'BugScan can only inspect text source.' }],
          details: null,
          isError: true,
        };
      }
      return { content, details: null };
    });
  }
  pi.registerTool({
    name: 'ltcook_team',
    label: 'Team coordination',
    description:
      'Coordinate LTCook work through the runtime. Call this native tool directly with one command object; command.type selects the operation. task.create registers work and requires title, description, acceptance and the active passId for execution. For scheduled work, submit report.create with assignmentId, summary, evidence and outcome="success" or "failure"; the runtime owns its Task status. task.update can complete the unscheduled leader handoff using taskId and status="completed". guidance.inspect reads loaded guidance. Shell commands do not submit coordination operations. Runtime authorization and member restrictions still apply.',
    parameters: AgentRuntimeCommandInputSchema,
    async execute(_id, input, _signal, _onUpdate, ctx) {
      // > Native Pi validates the narrower projection of the shared command schema.
      const command = input.command;
      const response = await rpc('/v1/command', { command });
      if (evaluation)
        await observe({
          kind: 'runtime.command',
          commandType: command.type,
          status: response.status,
          ...(command.type === 'task.update' && command.status
            ? { taskStatus: command.status }
            : {}),
          hasPassId:
            'passId' in command && typeof command.passId === 'string' && command.passId.length > 0,
        });
      if (!response.ok) {
        let reason: string | undefined;
        const error: unknown = await response.json().catch(() => undefined);
        if (
          error &&
          typeof error === 'object' &&
          'error' in error &&
          typeof error.error === 'string'
        )
          reason = sanitizeEvaluationText(error.error);
        if (evaluation) {
          await observe({
            kind: 'runtime.error',
            operation: 'coordination',
            commandType: command.type,
            status: response.status,
            hasPassId:
              'passId' in command &&
              typeof command.passId === 'string' &&
              command.passId.length > 0,
            ...(reason ? { error: reason } : {}),
          });
        }
        const details =
          error &&
          typeof error === 'object' &&
          'code' in error &&
          (error.code === 'committed-follow-up-failed' ||
            error.code === 'external-outcome-uncertain')
            ? error
            : undefined;
        if (details && reason)
          return { content: [{ type: 'text', text: reason }], details, isError: true };
        throw new Error(
          `Coordination request failed (${response.status})${reason ? `: ${reason}` : ''}`,
        );
      }
      const result: unknown = await response.json();
      const serialized = JSON.stringify(result);
      if (serialized === undefined) throw new Error('Coordination response could not be encoded.');
      return { content: [{ type: 'text', text: serialized }], details: result };
    },
  });
  registerRiedTool(pi, async (input) => {
    const response = await rpc('/v1/ried', input);
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => undefined);
      if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') {
        const reason = redactDiagnosticText(body.error).trim().slice(0, 500);
        if (reason) throw new Error(reason);
      }
      throw new Error(`RIED request failed (${response.status})`);
    }
    return response.json();
  });
  const invokeWorkspaceTool = (
    toolName: string,
    toolArgs: unknown,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    return fetch(`${endpoint}/v1/workspace-tool`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, nativeAgentId, toolName, toolArgs }),
      signal: (signal ? AbortSignal.any([signal, deadline]) : deadline) as NonNullable<
        Parameters<typeof fetch>[1]
      >['signal'],
    });
  };
  if (!member.readOnly && !bugScan && !evaluation) {
    pi.registerTool({
      name: DELIVER_TOOL_NAME,
      label: 'Deliver',
      description: deliverDescription,
      parameters: deliverInput,
      defaultActive: false,
      async execute(_id, args, signal) {
        const reply = await invokeWorkspaceTool(DELIVER_TOOL_NAME, args, signal, 125_000);
        if (!reply.ok) throw new Error('Deliver is unavailable in the current LTCook context.');
        const result: unknown = await reply.json();
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      },
    });
    function canUseDeliver(action: 'status' | 'recover', cwd: string) {
      return rpc('/v1/tool/authorize', {
        toolName: DELIVER_TOOL_NAME,
        input: { action },
        ...(turnPolicy && { cwd, policyRevision: turnPolicy.revision }),
      })
        .then(async (reply) => {
          if (!reply.ok) return false;
          const result: unknown = await reply.json();
          return (
            typeof result === 'object' &&
            result !== null &&
            'allowed' in result &&
            result.allowed === true
          );
        })
        .catch(() => false);
    }
    pi.on('before_agent_start', async (_event, context) => {
      const current = pi.getActiveTools().filter((name) => name !== DELIVER_TOOL_NAME);
      const allowed =
        (!managedWorkflow || turnPolicy !== undefined) &&
        ((await canUseDeliver('status', context.cwd)) ||
          (await canUseDeliver('recover', context.cwd)));
      pi.setActiveTools(allowed ? [...current, DELIVER_TOOL_NAME] : current);
    });
  }
  if (memoryEnabled) {
    pi.registerTool({
      name: SESSION_MEMORY_TOOL_NAME,
      label: 'Conversation history',
      description: sessionMemoryDescription,
      parameters: sessionMemoryInput,
      async execute(_id, input, signal) {
        const response = await invokeWorkspaceTool(SESSION_MEMORY_TOOL_NAME, input, signal, 5000);
        const result: unknown = await response.json();
        if (!response.ok) {
          const reason =
            response.status === 403 && result && typeof result === 'object' && 'error' in result
              ? result.error
              : undefined;
          throw new Error(
            typeof reason === 'string'
              ? reason
              : `Session Memory unavailable (${response.status}).`,
          );
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      },
    });
  }
  const repoTools = repositoryTools();
  for (const tool of repoTools) {
    registerRepositoryTool(pi, tool, async (input, signal) => {
      const response = await invokeWorkspaceTool(
        tool.name,
        input,
        signal,
        REPO_SEARCH_TIMEOUT_MS + 10_000,
      );
      const result: unknown = await response.json();
      if (!response.ok) {
        const detail =
          typeof result === 'object' && result !== null && 'error' in result
            ? result.error
            : undefined;
        throw new Error(
          typeof detail === 'string' ? detail : `Repository tool unavailable (${response.status}).`,
        );
      }
      return result;
    });
  }
  for (const definition of webDefinitions) {
    pi.registerTool({
      name: definition.name,
      label: definition.name.replace('ltcook_', '').replaceAll('_', ' '),
      description: definition.description,
      parameters: definition.inputSchema,
      async execute(_id, input, signal) {
        const response = await invokeWorkspaceTool(definition.name, input, signal, 120_000);
        const result = (await response.json().catch(() => undefined)) as
          { content?: unknown; error?: unknown } | undefined;
        if (!response.ok || typeof result?.content !== 'string')
          throw new Error(
            typeof result?.error === 'string'
              ? result.error
              : `Web tool unavailable (${response.status}).`,
          );
        const text =
          definition.name === 'ltcook_web_search' ? JSON.stringify(result) : result.content;
        return { content: [{ type: 'text', text }], details: result };
      },
    });
  }
  if (!bugScan) {
    const loaded = await activateOptionalBrowser(pi);
    if (loaded === 'failed') browserFailed = managedWorkflow;
    else if (managedWorkflow) browserTools = loaded;
  }
  if (catalog && !evaluation && !bugScan) {
    const ltcookNames = new Set([
      INSPECT_TOOL_NAME,
      'ltcook_team',
      riedToolDefinition.name,
      DELIVER_TOOL_NAME,
      SESSION_MEMORY_TOOL_NAME,
      ...repoTools.map(({ name }) => name),
      ...webDefinitions.map(({ name }) => name),
    ]);
    function publishCatalog(attempts = 1) {
      if (!catalog) return;
      try {
        const servers = new Map<string, NonNullable<ReturnType<typeof declaredMcpServer>>>();
        for (const { name, config } of [...catalog.servers, ...pi.getMcpServers()]) {
          const declared = declaredMcpServer(name, config);
          if (declared && !servers.has(name)) servers.set(name, declared);
        }
        const guidance = inspection?.();
        const observation = collectPiCatalogObservation({
          nativeSessionId: catalog.nativeSessionId,
          tools: pi.getAllTools(),
          activeNames: pi.getActiveTools(),
          ltcookNames,
          servers: [...servers.values()],
          guidance: guidance && !guidance.diagnostics.length ? guidance.resources : undefined,
        });
        const retry = () => {
          if (attempts > 1)
            void delay(1000, undefined, { ref: false }).then(() => publishCatalog(attempts - 1));
        };
        void rpc('/v1/catalog/observe', { observation })
          .then((response) => {
            if (response.status === 403 || response.status === 503) retry();
          })
          .catch(retry);
      } catch {
        // > Catalog sampling cannot affect native activation or model turns.
      }
    }
    pi.on('session_start', () => publishCatalog(5));
    pi.on('agent_start', () => publishCatalog());
    pi.on('model_select', () => publishCatalog());
    pi.on('session_tree', () => publishCatalog());
    pi.on('agent_settled', () => publishCatalog());
  }
}

function repositoryTools(colgrep?: ReturnType<typeof createColgrepProvider>) {
  const search = createRepoSearchTool(colgrep);
  return [search, createRepoLocateTool(search)] as const;
}

/** Register the same repository contracts for managed and standalone Pi. */
function registerRepositoryTool(
  pi: ExtensionAPI,
  tool: ToolDefinition,
  search: (input: unknown, signal?: AbortSignal) => Promise<unknown>,
): void {
  pi.registerTool({
    name: tool.name,
    label: tool.name === REPO_LOCATE_TOOL_NAME ? 'Locate in repository' : 'Search repository',
    description: tool.description,
    parameters: tool.inputSchema,
    async execute(_id, input, signal) {
      const result = await search(input, signal);
      return {
        content: [{ type: 'text', text: repositoryEvidenceText(tool.name, result) }],
        details: result,
      };
    },
  });
}

/** Use the trusted native workspace for an AppRC-launched standalone Pi. */
export function activateStandaloneRepoSearch(
  pi: ExtensionAPI,
  workspaceRoot: string,
  sessionId: string,
): void {
  if (!process.env.LTCOOK_COLGREP_DEPLOYMENT || !process.env.LTCOOK_COLGREP_CACHE_DIR) return;
  const logPath = process.env.LTCOOK_LOGS;
  const tracePath = process.env.LTCOOK_TRACES;
  const telemetry =
    logPath && tracePath && path.isAbsolute(logPath) && path.isAbsolute(tracePath)
      ? new Telemetry(
          logPath,
          tracePath,
          `pi-extension:${createHash('sha256')
            .update(readFileSync(fileURLToPath(import.meta.url)))
            .digest('hex')}`,
        )
      : undefined;
  const reportBlocked = (cause: unknown) => {
    const operationId = randomUUID();
    return telemetry
      ?.record({
        component: 'repository-index',
        code: 'repository-index.activation-blocked',
        severity: 'warn',
        outcome: 'blocked',
        operationId,
        correlationId: operationId,
        message: 'The standalone Pi workspace could not be opened for indexing.',
        cause,
        context: { sessionId },
      })
      .catch(() => {});
  };
  let root: string;
  try {
    root = realpathSync(workspaceRoot);
  } catch (error) {
    void reportBlocked(error);
    return;
  }
  const colgrep = createColgrepProvider({
    background: true,
    onIndexDiagnostic: (event) => telemetry?.record(repositoryIndexDiagnosticEvent(event)),
  });
  const indexing = openRepositoryWorkspace(root)
    .then((workspace) => {
      if (workspace.root !== root)
        throw new Error('The authorized Pi workspace changed before indexing could start.');
      return colgrep.indexService.activate(workspace);
    })
    .catch(async (error: unknown) => {
      await reportBlocked(error);
      return undefined;
    });
  pi.on('session_shutdown', async () => {
    (await indexing)?.();
    await colgrep.indexService.close();
  });
  for (const tool of repositoryTools(colgrep)) {
    registerRepositoryTool(pi, tool, (input, signal) =>
      tool.invoke(input, {
        agentId: sessionId,
        workspaceRoot: root,
        workspaceFileAccess: false,
        repositorySearchAccess: true,
        signal: signal ?? new AbortController().signal,
      }),
    );
  }
}

/** Bind standalone Inspect to the trusted native workspace opened by the launcher. */
export function activateStandaloneInspect(
  pi: ExtensionAPI,
  workspace: RepositoryWorkspace,
  sessionId: string,
): void {
  const tool = createInspectTool();
  pi.registerTool({
    name: tool.name,
    label: 'Explore file',
    description: tool.description,
    parameters: tool.inputSchema,
    async execute(_id, input, signal) {
      await workspace.assertUnchanged();
      const result = await tool.invoke(input, {
        agentId: sessionId,
        workspaceRoot: workspace.root,
        repositoryWorkspace: workspace,
        workspaceFileAccess: true,
        signal: signal ?? new AbortController().signal,
      });
      await workspace.assertUnchanged();
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
    },
  });
}

/** Register the same read-only inventory contract for managed and standalone Pi. */
function registerRiedTool(
  pi: ExtensionAPI,
  read: (request: RiedRequest) => Promise<unknown>,
): void {
  pi.registerTool({
    name: riedToolDefinition.name,
    label: 'Repository and environment inventory',
    description: riedToolDefinition.description,
    parameters: riedToolDefinition.inputSchema,
    async execute(_id, input) {
      const result = await read(input);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
    },
  });
}

/** Bind standalone inventory to the native runtime workspace, without Team authority. */
export function activateStandaloneRied(
  pi: ExtensionAPI,
  workspaceRoot: string,
  sessionId: string,
): void {
  const cache = process.env.LTCOOK_RIED_CACHE_DIR;
  const brief = process.env.LTCOOK_BRIEF_EXECUTABLE;
  if (!cache || !path.isAbsolute(cache) || !brief || !path.isAbsolute(brief)) return;
  const service = new RiedService(cache, brief, () => ({ PATH: process.env.PATH ?? '' }));
  registerRiedTool(pi, async (request) => ({
    value: await service.get({ id: sessionId, workspaceRoot }, request),
  }));
}
