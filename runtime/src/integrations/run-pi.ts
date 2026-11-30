import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { RiedService } from '../repository/discovery.js';
import { readGit } from '../repository/providers/git.js';
import { resolveRepositoryTask } from '../repository/providers/run-tasks.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import { summarizeRunOutput } from '../operations/run-diagnostics.js';
import { RunLogStore } from '../operations/run-logs.js';
import {
  parseRunSettings,
  planRunExecution,
  resolveRunProfile,
  resolveRunTaskAlias,
} from '../operations/run-profiles.js';
import { createRunService, type RunBinding } from '../operations/run-service.js';
import type { RunStateReply } from '../operations/run-state.js';
import { createRunTool, RUN_TOOL_NAME } from '../tools/run.js';
import type { ToolContext } from '../tools/types.js';
import { assertPiRunHost, createPiRunExecutor } from './run-pi-exec.js';

type PiRunOptions = {
  sessionId: string;
  nativeAgentId: string;
  passWorktree: string;
  rpc(route: string, input: Record<string, unknown>, timeout?: number): Promise<Response>;
};

function nativeBashAvailable(pi: ExtensionAPI): boolean {
  return (
    pi.getActiveTools().includes('bash') &&
    pi
      .getAllTools()
      .some(({ name, sourceInfo }) => name === 'bash' && sourceInfo.path === 'builtin:bash')
  );
}

export async function activatePiRun(pi: ExtensionAPI, options: PiRunOptions) {
  await assertPiRunHost();
  const configuration = parseRunSettings({
    enabled: true,
    profiles: process.env.LTCOOK_RUN_PROFILES ?? '{}',
    recipes: process.env.LTCOOK_RUN_RECIPES ?? '[]',
  });
  const nativeEnvironment = process.env.PI_CODING_AGENT_DIR
    ? {
        ...process.env,
        PATH: [path.join(process.env.PI_CODING_AGENT_DIR, 'bin'), process.env.PATH ?? ''].join(
          path.delimiter,
        ),
      }
    : process.env;
  const ried = new RiedService('', undefined, () => ({
    PATH: nativeEnvironment.PATH ?? '',
  }));
  const contexts = new WeakMap<
    ToolContext,
    { native: ExtensionToolContext; denied: Set<string> }
  >();
  const activeCalls = new Map<string, Set<string>>();
  const settlements = new Map<string, string>();
  let stateDirectory: string | undefined;
  let logs: RunLogStore | undefined;

  async function control(input: Record<string, unknown>): Promise<RunStateReply> {
    const reply = await options.rpc('/v1/run-state', input, 4000);
    if (!reply.ok) throw new Error('Run state is unavailable for the current managed Task.');
    return (await reply.json()) as RunStateReply;
  }

  async function scope(cwd: string): Promise<RunBinding> {
    if (!nativeBashAvailable(pi) || path.resolve(cwd) !== options.passWorktree)
      throw new Error('The active native Bash route is unavailable for this checkout.');
    const response = await control({ operation: 'authorize' });
    if (
      !('binding' in response) ||
      response.binding.sessionId !== options.sessionId ||
      response.binding.agentId !== options.nativeAgentId ||
      response.binding.worktree !== options.passWorktree ||
      !path.isAbsolute(response.stateDirectory) ||
      (stateDirectory && response.stateDirectory !== stateDirectory)
    )
      throw new Error('Run received no matching native checkout authorization.');
    stateDirectory = response.stateDirectory;
    logs ??= new RunLogStore(stateDirectory);
    return response.binding;
  }

  const inventory = (binding: RunBinding) =>
    ried.getTasks(
      { id: binding.sessionId, workspaceRoot: binding.worktree, boundWorkspace: true },
      configuration.recipes,
    );

  const service = createRunService({
    async authorize(context) {
      const active = contexts.get(context);
      if (!active) throw new Error('Run requires a native Pi tool invocation.');
      const { native, denied } = active;
      const binding = await scope(native.cwd);
      return {
        binding,
        nativeAdmission: true,
        execute: createPiRunExecutor(native, stateDirectory!, (callId) => denied.delete(callId)),
      };
    },
    async tasks(binding, request) {
      if (request.profile) resolveRunProfile(configuration, request.profile);
      const observed = await inventory(binding);
      const limit = request.limit ?? 24;
      return {
        tasks: observed.tasks.slice(0, limit).map(({ id, name, runner, available }) => ({
          id,
          name,
          runner,
          available,
        })),
        profiles: Object.keys(configuration.profiles),
        omitted: Math.max(0, observed.tasks.length - limit),
        ...(observed.truncated && { truncated: true }),
      };
    },
    async plan(binding, request, signal) {
      const workspace = await openRepositoryWorkspace(binding.worktree);
      const profile = resolveRunProfile(configuration, request.profile);
      const observed = request.task ? await inventory(binding) : undefined;
      const task =
        request.task && observed
          ? resolveRepositoryTask(
              observed.tasks,
              resolveRunTaskAlias(profile, request.task),
              observed.truncated,
            )
          : undefined;
      const plan = await planRunExecution({
        workspace,
        profile,
        environment: nativeEnvironment,
        argv: task ? [...task.argv, ...(request.args ?? [])] : request.argv,
        cwd: request.cwd,
        workingDirectory: task?.workingDirectory,
        timeout: request.timeout,
        ...(request.action === 'prepare_env' && { prepare: true as const }),
      });
      signal.throwIfAborted();
      if (!task?.retryable) return plan;
      const git = await readGit(workspace, nativeEnvironment.PATH ?? '');
      const { head, changed, untracked } = git.value;
      if (!head || changed || untracked || git.partial) return plan;
      const contextFingerprint = createHash('sha256')
        .update(
          JSON.stringify([head, plan.cwd, plan.environmentKey, Object.entries(plan.env).sort()]),
        )
        .digest('hex');
      return { ...plan, retryable: true, contextFingerprint };
    },
    async records(_binding, run) {
      const response = await control({ operation: 'records', ...(run && { run }) });
      if (!('records' in response)) throw new Error('Run history is unavailable.');
      return response.records;
    },
    async save(_binding, record) {
      const settlement = settlements.get(record.id);
      const response = await control({
        operation: 'save',
        record,
        ...(settlement && { settlement }),
      });
      if (!('saved' in response)) throw new Error('The Run result could not be recorded.');
      if (record.state === 'running') {
        if (!response.settlement) throw new Error('The Run supervisor received no receipt.');
        settlements.set(record.id, response.settlement);
      } else {
        settlements.delete(record.id);
      }
    },
    writeLogs: (id, output) => logs!.write(id, output),
    readLogs: (id, query) => logs!.read(id, query),
    summarize: (argv, output) => ({ ...summarizeRunOutput(argv, output) }),
    completed(record) {
      if (!record.background) return;
      pi.sendMessage(
        {
          customType: 'ltcook-run-completed',
          content: `Run ${record.id} finished with status ${record.state}.`,
          display: true,
        },
        { triggerTurn: false },
      );
    },
  });
  const tool = createRunTool(service.invoke);
  pi.registerTool({
    name: tool.name,
    label: 'Run',
    description: tool.description,
    parameters: tool.inputSchema,
    reachesTools: () => ['bash'],
    defaultActive: false,
    async execute(id, args, signal, _update, native) {
      const context: ToolContext = {
        agentId: options.nativeAgentId,
        sessionId: options.sessionId,
        workspaceRoot: native.cwd,
        workspaceFileAccess: false,
        signal: signal ?? new AbortController().signal,
      };
      const denied = new Set<string>();
      activeCalls.set(id, denied);
      contexts.set(context, { native, denied });
      try {
        const result = await tool.invoke(args, context);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      } finally {
        contexts.delete(context);
        activeCalls.delete(id);
      }
    },
  });
  pi.on('before_agent_start', async (_event, native) => {
    const current = pi.getActiveTools().filter((name) => name !== RUN_TOOL_NAME);
    const available = await scope(native.cwd).then(
      () => true,
      () => false,
    );
    pi.setActiveTools(available ? [...current, RUN_TOOL_NAME] : current);
  });
  pi.on('session_shutdown', () => {
    service.cancelWhere(() => true);
  });
  return {
    recordDenied(parentId: string, callId: string) {
      activeCalls.get(parentId)?.add(callId);
    },
  };
}
