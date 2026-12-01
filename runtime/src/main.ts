import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { SessionSnapshot } from './workflow-api/index.js';
import { TeamRegistry } from './integrations/team-loader.js';
import { RiedService } from './repository/discovery.js';
import { createTools } from './tools/catalog.js';
import { createInspectTool } from './tools/inspect.js';
import { DELIVER_TOOL_NAME, isDeliverEnabled } from './tools/deliver.js';
import { managedDeliverTool } from './integrations/deliver-runtime.js';
import { WebToolService } from './tools/web.js';
import { WorkspaceMcp } from './integrations/mcp.js';
import {
  nativePiIncludesCoreGuidance,
  readInspectGuidance,
} from './integrations/native-guidance.js';
import { INSPECT_TOOL_NAME } from './tools/workspace-tools.js';
import { ActivityPreferences } from './integrations/activity-preferences.js';
import { verifyDeployedBuild } from './integrations/deployed-build.js';
import { PaseoWorkspaceServices } from './integrations/paseo-workspace-services.js';
import { SessionWorktrees } from './integrations/session-worktrees.js';
import { createColgrepProvider } from './repository/providers/colgrep.js';
import { openRepositoryWorkspace, type RepositoryWorkspace } from './repository/workspace.js';
import { InstructionAuditService } from './services/instruction-audit/service.js';
import { InstructionAuditState } from './services/instruction-audit/state.js';
import { continuousAuditLimitsFromEnvironment } from './services/instruction-audit/scheduler.js';
import {
  instructionHash,
  type InstructionRoot,
  type InstructionCoverage,
  type InstructionSeed,
} from './services/instruction-audit/inventory.js';
import {
  repositoryIndexDiagnosticEvent,
  type RepositoryIndexService,
} from './services/repository-index.js';
import { createSessionWorktreeTool } from './tools/session-worktree.js';
import { isWithin } from './path-containment.js';
import { connectPlanningDialogs } from './integrations/planning-dialogs.js';
import { EvalRunService } from './evals/service.js';
import { createEvalEngine } from './evals/engine.js';
import { createPaseoMemorySource } from './integrations/paseo-memory.js';
import { ConversationRecords } from './session-memory/conversation.js';
import { PastedDocuments } from './session-memory/pasted-documents.js';
import { catalogModelAliases, resolveModel } from './models/aliases.js';
import { redactDiagnosticText, Telemetry } from './diagnostics/telemetry.js';
import { cleanSourceRevision, startBugScan } from './services/bugscan-integration.js';
import { startBugFix } from './services/bugfix-integration.js';
import { reserveBugHunterModelRequest } from './services/bughunter-model-usage.js';
const EX_TEMPFAIL = 75;
const restartResult = z.looseObject({ state: z.string(), message: z.string() });
function isListenAddressInUse(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'EADDRINUSE' &&
    'syscall' in error &&
    error.syscall === 'listen'
  );
}
function safeErrorMessage(error: unknown): string {
  if (error instanceof AggregateError) {
    return [...error.errors].map(safeErrorMessage).join('; ');
  }
  return error instanceof Error ? redactDiagnosticText(error.message) : 'unknown runtime error';
}

function metadataCommand(argv: string[]): boolean {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      'LTCook runtime\nUsage: node runtime/dist/main.js [--help|--version]\nStarts the selected AppRC team in Paseo using the built-in Pi provider.\n',
    );
    return true;
  }
  if (argv.includes('--version')) {
    process.stdout.write('LTCook runtime 0.1.0\n');
    return true;
  }
  return false;
}

async function runServiceAction(action: string | undefined): Promise<void> {
  if (!action || !['start', 'stop', 'status', 'logs'].includes(action))
    throw new Error('Usage: runtime service-action <start|stop|status|logs>');
  const { createServiceController } = await import('./services/controller.js');
  const controller = createServiceController(process.env);
  const output = await controller[action as 'start' | 'stop' | 'status' | 'logs']();
  process.stdout.write(output ? `${output}\n` : 'Service action completed.\n');
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === 'model-launch') {
    const { launchModel } = await import('./models/launcher.js');
    await launchModel(args.slice(1));
    return;
  }
  if (metadataCommand(args)) return;
  if (args[0] === 'service-action') {
    await runServiceAction(args[1]);
    return;
  }
  const instanceId = args[0] === '--restart-instance-id' ? z.uuid().parse(args[1]) : randomUUID();

  const [
    { createRuntime },
    { RuntimeApi, agentBearer },
    { SessionActivation },
    { captureShellEnvironment },
    { createPaseoAgentBackend, startPaseoHost },
    fs,
    childProcess,
  ] = await Promise.all([
    import('./core/runtime.js'),
    import('./integrations/runtime-api.js'),
    import('./integrations/session-activation.js'),
    import('./integrations/shell-environment.js'),
    import('./integrations/paseo.js'),
    import('node:fs/promises'),
    import('node:child_process'),
  ]);
  const deployment = process.env.LTCOOK_DEPLOYMENT_DIR;
  const jsRoot = process.env.LTCOOK_JS_ROOT;
  const workspace = process.env.LTCOOK_WORKSPACE;
  const sessionId = process.env.LTCOOK_SESSION;
  const python = process.env.LTCOOK_PYTHON;
  const logs = process.env.LTCOOK_LOGS;
  const traces = process.env.LTCOOK_TRACES;
  const teamSelection = process.env.LTCOOK_TEAM ?? '';
  const serviceConnection = process.env.LTCOOK_SERVICE_CONNECTION;
  const stateDirectory = process.env.LTCOOK_RUNTIME_STATE_DIR;
  const riedCacheDirectory = process.env.LTCOOK_RIED_CACHE_DIR;
  if (
    !deployment ||
    !jsRoot ||
    !python ||
    !logs ||
    !traces ||
    (workspace && !teamSelection) ||
    !serviceConnection ||
    !stateDirectory ||
    !riedCacheDirectory
  ) {
    throw new Error(
      'AppRC did not resolve required runtime configuration; launch through `ltcook launch runtime`.',
    );
  }
  if (Boolean(workspace) !== Boolean(sessionId)) {
    throw new Error('LTCOOK_WORKSPACE and LTCOOK_SESSION must be supplied together.');
  }
  const deploymentRoot = path.resolve(deployment);
  const appRoot = path.resolve(jsRoot);
  const workspaceRoot = workspace ? path.resolve(workspace) : undefined;
  const paseoHome = process.env.PASEO_HOME;
  const piHome = process.env.PI_CODING_AGENT_DIR;
  const node = process.env.LTCOOK_NODE_EXECUTABLE;
  const databasePath = process.env.LTCOOK_DATABASE;
  const apiListen = process.env.LTCOOK_API_LISTEN;
  const paseoListen = process.env.LTCOOK_PASEO_LISTEN;
  const teams = await TeamRegistry.load(appRoot);
  const team = workspaceRoot ? teams.resolve(teamSelection) : undefined;
  const apiToken = process.env.LTCOOK_API_TOKEN;
  if (!apiToken) {
    throw new Error(
      'LTCOOK_API_TOKEN is missing; run the LTCook installer to initialize ' +
        'service credentials, or set LTCOOK_API_TOKEN through AppRC.',
    );
  }
  await fs.mkdir(deploymentRoot, { recursive: true, mode: 0o700 });
  const canonicalDeploymentRoot = await fs.realpath(deploymentRoot);
  let canonicalDatabasePath = databasePath ?? '';
  if (databasePath && databasePath !== ':memory:') {
    const databaseCandidate = path.resolve(databasePath);
    await fs.mkdir(path.dirname(databaseCandidate), { recursive: true, mode: 0o700 });
    try {
      canonicalDatabasePath = await fs.realpath(databaseCandidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      canonicalDatabasePath = path.join(
        await fs.realpath(path.dirname(databaseCandidate)),
        path.basename(databaseCandidate),
      );
    }
  }
  const telemetry = new Telemetry(path.resolve(logs), path.resolve(traces));
  const startup = telemetry.begin('runtime.start');
  let api: InstanceType<typeof RuntimeApi> | undefined;
  let host: Awaited<ReturnType<typeof startPaseoHost>> | undefined;
  let apiListening = false;
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  let evals: EvalRunService | undefined;
  let instructionAudit: InstructionAuditService | undefined;
  let disconnectAuditObservers: (() => void) | undefined;
  let memory: ConversationRecords | undefined;
  let workspaceServices: PaseoWorkspaceServices | undefined;
  let repositoryIndex: RepositoryIndexService | undefined;
  let bugScan: Awaited<ReturnType<typeof startBugScan>> | undefined;
  let bugFix: Awaited<ReturnType<typeof startBugFix>> | undefined;
  let bugScanTimer: ReturnType<typeof setInterval> | undefined;
  let initialSnapshot: SessionSnapshot | undefined;
  let stopping = false;
  const nativePreparation = new AbortController();
  let shutdownPromise: Promise<void> | undefined;
  let disconnectPlanningDialogs: (() => void) | undefined;
  let serviceStartup: Promise<unknown> | undefined;
  const ensureProjectServices = async (): Promise<void> => {
    if (serviceConnection !== 'local') return;
    serviceStartup ??= import('./services/controller.js')
      .then(({ createServiceController }) => createServiceController(process.env).start())
      .catch((error) => {
        serviceStartup = undefined;
        throw error;
      });
    await serviceStartup;
  };
  const cleanup = (signal: string, exitCode: number): Promise<void> => {
    stopping = true;
    nativePreparation.abort(new Error('LTCook runtime is stopping.'));
    startup.end();
    shutdownPromise ??= (async () => {
      const failures: unknown[] = [];
      api?.beginShutdown();
      disconnectPlanningDialogs?.();
      const attempt = async (operation: () => Promise<unknown> | unknown): Promise<void> => {
        try {
          await operation();
        } catch (error) {
          failures.push(error);
        }
      };
      await attempt(() =>
        telemetry.log('info', 'runtime.shutdown', {
          signal,
          sessionId: initialSnapshot?.session.id,
        }),
      );
      if (workspaceServices) await attempt(() => workspaceServices!.close());
      if (bugScanTimer !== undefined) clearInterval(bugScanTimer);
      if (bugFix) await attempt(() => bugFix!.service.close());
      if (bugScan) await attempt(() => bugScan!.service.close());
      if (repositoryIndex) await attempt(() => repositoryIndex!.close());
      if (memory) await attempt(() => memory!.close());
      disconnectAuditObservers?.();
      if (instructionAudit) await attempt(() => instructionAudit!.close());
      if (runtime) await attempt(() => runtime!.close());
      if (evals) await attempt(() => evals!.close());
      if (host) await attempt(() => host!.close());
      if (api && apiListening) await attempt(() => api!.close());
      await attempt(() => telemetry.exportTrace());
      if (failures.length) {
        for (const error of failures) {
          process.stderr.write(`LTCook runtime shutdown failed: ${safeErrorMessage(error)}\n`);
        }
        process.exitCode = 1;
      } else {
        process.exitCode = exitCode;
      }
    })();
    return shutdownPromise;
  };
  process.on('SIGINT', () => {
    void cleanup('SIGINT', 130);
  });
  process.on('SIGTERM', () => {
    void cleanup('SIGTERM', 143);
  });
  try {
    if (!paseoHome || !piHome || !node || !databasePath || !apiListen || !paseoListen) {
      throw new Error(
        'AppRC did not resolve required native runtime paths; launch through `ltcook launch runtime`.',
      );
    }
    const sourceRuntime = process.versions.bun !== undefined;
    const installedRuntime =
      !sourceRuntime && appRoot === path.join(canonicalDeploymentRoot, 'app');
    const receipt = z
      .looseObject({
        app: z.string().optional(),
        browser_available: z.boolean().optional(),
        browser_executable: z.string().optional(),
        fingerprint: z.string().optional(),
      })
      .parse(
        JSON.parse(
          await fs
            .readFile(path.join(canonicalDeploymentRoot, 'runtime.json'), 'utf8')
            .catch((error: unknown) => {
              if (installedRuntime) throw error;
              return '{}';
            }),
        ),
      );
    if (installedRuntime && receipt.app !== appRoot)
      throw new Error('The installed runtime receipt belongs to a different deployment.');
    const deployedBuild = installedRuntime
      ? await verifyDeployedBuild(appRoot, fileURLToPath(import.meta.url), receipt.fingerprint)
      : undefined;
    const buildFingerprint = deployedBuild?.fingerprint;
    const entrypointDigest = buildFingerprint
      ? undefined
      : createHash('sha256')
          .update(await fs.readFile(fileURLToPath(import.meta.url)))
          .digest('hex');
    const executingSource =
      sourceRuntime &&
      fileURLToPath(import.meta.url) === path.join(appRoot, 'runtime', 'src', 'main.ts');
    const sourceRevision = executingSource
      ? await cleanSourceRevision(await fs.realpath(appRoot))
      : deployedBuild?.sourceRevision;
    const runningBuildIdentity = buildFingerprint
      ? `deployment:${buildFingerprint}`
      : sourceRevision
        ? `source:${sourceRevision}`
        : `entrypoint:${entrypointDigest}`;
    telemetry.setBuildIdentity(runningBuildIdentity, sourceRevision);
    let summarizerModel = '';
    try {
      summarizerModel = resolveModel('local-tiny', process.env).model;
    } catch {
      // > A local evaluation model is resolved separately from the summarizer.
    }
    const summarization = {
      endpoint: process.env.LTCOOK_OLLAMA_ENDPOINT ?? '',
      model: summarizerModel,
      keepAlive: Number(process.env.LTCOOK_SUMMARIZER_KEEP_ALIVE ?? '-1'),
      generation: process.env.LTCOOK_SUMMARIZER_GENERATION,
    };
    evals = new EvalRunService(
      stateDirectory,
      createEvalEngine({
        resources: path.join(appRoot, 'runtime', 'resources'),
        appRoot,
        nodeExecutable: node,
        python,
        teamSelection,
        summarization,
      }),
    );
    await evals.initialize();
    const workspaceShellEnvironments = new Map<string, Record<string, string>>();
    const ried = new RiedService(riedCacheDirectory, process.env.LTCOOK_BRIEF_EXECUTABLE, (id) =>
      workspaceShellEnvironments.get(id),
    );
    await fs.mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    const colgrep = createColgrepProvider({
      background: true,
      onIndexDiagnostic: (diagnostic) => {
        bugFix?.observeIndexDiagnostic(diagnostic);
        void telemetry
          .record(repositoryIndexDiagnosticEvent(diagnostic))
          .catch((error: unknown) => {
            process.stderr.write(
              `Could not record indexing diagnostics: ${safeErrorMessage(error)}\n`,
            );
          });
      },
    });
    repositoryIndex = colgrep.indexService;
    const preferences = new ActivityPreferences(
      path.join(stateDirectory, 'activity-settings.json'),
    );
    const worktrees = new SessionWorktrees(process.env.PATH ?? '', () => runtime);
    const worktreeTool = createSessionWorktreeTool(worktrees);
    const activation = new SessionActivation(process.env, repositoryIndex, telemetry);
    api = new RuntimeApi(undefined, apiToken, apiListen, activation, process.env, telemetry, {
      activity: { colgrep, preferences },
      worktrees,
    });
    const web = new WebToolService(
      python,
      {
        command: sourceRuntime ? process.execPath : node,
        entrypoint: path.join(
          appRoot,
          sourceRuntime ? 'runtime/src/tools/web-mcp.mjs' : 'runtime/dist/tools/web-mcp.js',
        ),
      },
      process.env,
      (id) => workspaceShellEnvironments.get(id),
      ensureProjectServices,
    );
    api.setEval(evals);
    const apiUrl = await api.listen();
    apiListening = true;
    if (stopping) {
      await api.close();
      apiListening = false;
      return;
    }
    if (workspaceRoot) {
      try {
        await promisify(childProcess.execFile)(
          python,
          ['-m', 'ltcook.launch', 'write-native-config', '--workspace', workspaceRoot],
          {
            encoding: 'utf8',
            env: process.env,
            signal: nativePreparation.signal,
            timeout: 15_000,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
          },
        );
      } catch (error) {
        if (nativePreparation.signal.aborted) return;
        const stderr =
          error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
            ? error.stderr
            : '';
        const pathError = /PI_CODING_AGENT_DIR must resolve inside the LTCook deployment\./.exec(
          stderr,
        )?.[0];
        throw new Error(
          pathError ?? 'AppRC native configuration adapter failed to write its registered files.',
        );
      }
    }
    if (stopping) return;
    if (!['local', 'direct', 'paseo-tunnel'].includes(serviceConnection)) {
      throw new Error('LTCOOK_SERVICE_CONNECTION must be local, direct, or paseo-tunnel.');
    }
    if (workspaceRoot) await ensureProjectServices();
    if (stopping) return;
    host = await startPaseoHost({
      node,
      home: paseoHome,
      deploymentRoot: canonicalDeploymentRoot,
      listen: paseoListen,
      password: process.env.LTCOOK_PASEO_PASSWORD,
      runtimeApiUrl: apiUrl,
      userToken: apiToken,
      telemetry,
      pluginDirectory: path.join(appRoot, 'runtime', 'dist', 'paseo-plugin'),
    });
    if (stopping) {
      await host.close();
      host = undefined;
      return;
    }
    api.setProviderSubagents(host.listProviderSubagents);
    const pastedDocuments = new PastedDocuments(
      path.join(stateDirectory, 'pasted-documents'),
      apiToken,
    );
    api.setPastedDocuments(pastedDocuments);
    const source = createPaseoMemorySource(host.api, apiToken, pastedDocuments);
    memory = new ConversationRecords({
      databasePath: path.join(stateDirectory, 'conversation-records-v1.sqlite'),
      source,
      peers: (agentId, workspace) => runtime?.memoryPeers(agentId, workspace) ?? [],
      onDispatch: (event) => {
        void telemetry.log('info', 'conversation.handoff', event);
      },
      onFailure: (event) => {
        void telemetry.log('warn', 'conversation.observation_failed', event);
      },
    });
    api.setConversationRecords(memory, (id) => runtime?.memoryContext(id));

    const recording = memory;
    void host.api.agents
      .list()
      .then(({ entries }) => {
        const conversations = entries.flatMap(({ agent }) =>
          ['ltcook', 'pi', 'codex'].includes(agent.provider) ? [agent.id] : [],
        );
        return recording.recover(conversations);
      })
      .catch(() => {});

    if (stopping) return;
    const reserveIdleRestart = buildFingerprint ? host.reserveIdleRestart : undefined;
    const requestRestart =
      reserveIdleRestart && process.env.LTCOOK_PASEO_PASSWORD
        ? (update: boolean): Promise<Record<string, unknown>> =>
            new Promise((resolve, reject) => {
              const args = ['-I', '-m', 'ltcook', 'restart', '--when-idle', '--json'];
              if (update) args.push('--update', '--yes');
              childProcess.execFile(
                python,
                args,
                {
                  cwd: canonicalDeploymentRoot,
                  env: captureShellEnvironment(process.env),
                  timeout: 15_000,
                  maxBuffer: 64 * 1024,
                },
                (error, stdout) => {
                  if (error) {
                    reject(
                      new Error('Could not queue the idle restart. Check ltcook restart --status.'),
                    );
                    return;
                  }
                  try {
                    resolve(restartResult.parse(JSON.parse(stdout)));
                  } catch {
                    reject(new Error('The registered restart command returned an invalid status.'));
                  }
                },
              );
            })
        : undefined;
    const inspect = createInspectTool({ nodeExecutable: node });
    const deliver = isDeliverEnabled()
      ? managedDeliverTool(() => runtime, stateDirectory)
      : undefined;
    const tools = createTools(
      ried,
      summarization,
      web,
      memory,
      colgrep,
      worktreeTool,
      inspect,
      deliver,
    );
    const workspaceMcp = new WorkspaceMcp(
      tools,
      apiListen,
      web,
      requestRestart,
      repositoryIndex,
      async (workspaceRoot) => {
        const { stdout } = await promisify(childProcess.execFile)(
          python,
          ['-m', 'ltcook.launch', 'inspect-enabled', '--workspace', workspaceRoot],
          {
            encoding: 'utf8',
            env: process.env,
            signal: nativePreparation.signal,
            timeout: 2_500,
            windowsHide: true,
            maxBuffer: 4096,
          },
        );
        return stdout.trim() === 'true';
      },
      deliver ? (agentId) => runtime?.deliverSession(agentId) : undefined,
      () => readInspectGuidance(path.join(appRoot, 'runtime', 'resources')),
    );
    api.setWorkspaceTools(tools);
    api.setWorkspaceMcp(workspaceMcp);
    const backend = await createPaseoAgentBackend({
      telemetry,
      api: host.api,
      listProviderSubagents: host.listProviderSubagents,
      memoryProvenanceSecret: apiToken,
      python,
      runtimeApiUrl: apiUrl,
      piHome,
      extensionPath: path.join(appRoot, 'runtime', 'dist', 'integrations', 'pi-extension.js'),
      appNodeModules: path.join(appRoot, 'node_modules'),
      deploymentNode: node,
      browserAvailable: receipt.browser_available === true,
      browserExecutable: receipt.browser_executable,
      workspacePreparationSignal: nativePreparation.signal,
      originalShellEnvironment(_workspace, currentSessionId) {
        return workspaceShellEnvironments.get(currentSessionId);
      },
      identity(agentId) {
        return { agentId, token: agentBearer(apiToken, agentId) };
      },
    });
    if (stopping) return;
    const runtimeController = createRuntime({
      databasePath: canonicalDatabasePath,
      stateDirectory,
      ried,
      ...(team ? { team } : {}),
      teams,
      agents: backend,
      memory,
      deliverEnabled: Boolean(deliver),
      memoryDelegation: process.env.LTCOOK_SESSION_MEMORY_DELEGATION === 'true',
      onEvent(event) {
        if (
          event.type === 'assignment.sent' ||
          event.type === 'assignment.reported' ||
          event.type === 'worktree.changed'
        )
          workspaceMcp.refreshDeliverAvailability();
        if (event.type === 'session.created' || event.type === 'worktree.changed')
          instructionAudit?.workspaceChanged();
        if (event.type === 'worktree.changed') {
          worktrees.changed(event.sessionId);
          void activation
            .refreshPassIndexes(
              event.sessionId,
              (signal) => worktrees.assignedRepositories(event.sessionId, signal),
              nativePreparation.signal,
            )
            .catch(() => undefined);
        }
        void telemetry.log('info', 'runtime.event', event);
      },
    });
    runtime = runtimeController;
    const nativeApi = host.api;
    api.setSubagentWorkspaceLookup(async (id) => {
      const result = await nativeApi.agents.ref(id).refresh();
      return result && !result.agent.archivedAt && result.agent.workspaceId
        ? result.agent.workspaceId
        : null;
    });
    const disconnectPlanning = connectPlanningDialogs(host, runtimeController);
    const disconnectRestartApproval = requestRestart
      ? host.subscribePlanningDialogs(async (event) => workspaceMcp.observeRestartApproval(event))
      : undefined;
    disconnectPlanningDialogs = () => {
      disconnectRestartApproval?.();
      disconnectPlanning();
    };
    api.setRuntime(runtimeController);
    runtimeController.recoverSubagentCleanup();
    try {
      instructionAudit = new InstructionAuditService({
        state: new InstructionAuditState(path.join(stateDirectory, 'instruction-audit.json')),
        continuous: continuousAuditLimitsFromEnvironment(process.env),
        foregroundAllowed: () => runtimeController.canStartBackgroundInference(),
        environment: process.env,
        tools: new Set([
          ...tools.definitions
            .map(({ name }) => name)
            .filter((name) => name !== INSPECT_TOOL_NAME && name !== DELIVER_TOOL_NAME),
          'ltcook_team',
          ...(requestRestart ? ['ltcook_restart'] : []),
        ]),
        record: (event) => telemetry.record(event),
        async workspace(id) {
          const native = await nativeApi.workspaces.ref(id).refresh();
          const directory = native?.workspaceDirectory ?? native?.projectRootPath;
          if (!directory || native?.internal || native?.archivingAt) return;
          const checkout = await openRepositoryWorkspace(directory);
          const roots: InstructionRoot[] = [
            { id: 'workspace', kind: 'workspace', workspace: checkout },
          ];
          const seeds: InstructionSeed[] = [];
          const unavailable: InstructionCoverage[] = [];
          function omit(rootId: string, path: string, reason: string) {
            unavailable.push({
              rootId,
              path,
              reason,
              state: 'inaccessible',
              applicability: 'unknown',
              observedLoaded: false,
            });
          }
          async function sourceRoot(id: string, kind: InstructionRoot['kind'], directory?: string) {
            if (!directory) return;
            if (!path.isAbsolute(directory)) {
              omit(id, '.', 'The configured source root is not an absolute directory.');
              return;
            }
            try {
              const root = await openRepositoryWorkspace(directory);
              roots.push({ id, kind, workspace: root });
              return root;
            } catch {
              omit(id, '.', 'The configured source root could not be opened.');
            }
          }
          const core = await sourceRoot(
            'core-guidance',
            'core',
            path.join(appRoot, 'runtime', 'resources'),
          );
          if (core) {
            try {
              const catalogPath = await core.resolvePath('catalog.json', { kind: 'file' });
              const catalog = z
                .array(z.object({ path: z.string(), kind: z.enum(['rule', 'skill']) }))
                .parse(JSON.parse(await fs.readFile(catalogPath.absolute, 'utf8')));
              for (const resource of catalog)
                seeds.push({
                  rootId: 'core-guidance',
                  path: resource.path,
                  kind: resource.kind,
                  scope: {
                    authority: 'LTCook Core',
                    harnesses: ['pi'],
                    precedence: { subjectTo: ['Platform policy', 'Authorized user instructions'] },
                  },
                  applicability:
                    resource.kind === 'rule' && nativePiIncludesCoreGuidance(resource.path)
                      ? 'applies'
                      : 'unknown',
                });
            } catch {
              omit(
                'core-guidance',
                'catalog.json',
                'The authoritative Core catalog was not available.',
              );
            }
          }
          await sourceRoot('global-guidance', 'global', process.env.LTCOOK_GUIDANCE_DIR);
          await sourceRoot('shared-skills', 'global', process.env.LTCOOK_SHARED_SKILLS_DIR);
          const piDirectory = process.env.LTCOOK_PI_AUTH_DIR;
          if (
            piDirectory &&
            (await fs.stat(path.join(piDirectory, 'skills')).catch(() => undefined))?.isDirectory()
          )
            await sourceRoot('native-pi-skills', 'harness', path.join(piDirectory, 'skills'));
          const teamIds = new Set(
            runtimeController.listSessions(checkout.root).map(({ teamId }) => teamId),
          );
          const installed = teams
            .catalog()
            .filter(
              ({ status, teamId, selection }) =>
                status === 'installed' &&
                (teamIds.size
                  ? teamIds.has(teamId)
                  : selection === (teamSelection || 'default-minimal')),
            );
          for (const entry of installed) {
            const id = `team-${entry.selection}`;
            const teamRoot = await sourceRoot(
              id,
              'team',
              path.join(appRoot, 'teams', entry.selection, 'resources'),
            );
            if (!teamRoot) continue;
            const definition = teams.resolve(entry.selection).definition;
            for (const resource of definition.resources) {
              if (!resource.url.startsWith('file:')) continue;
              const absolute = fileURLToPath(resource.url);
              if (!isWithin(teamRoot.root, absolute)) continue;
              const members = definition.members.filter(
                ({ rules, skills }) =>
                  rules.includes(resource.path) || skills.includes(resource.path),
              );
              seeds.push({
                rootId: id,
                path: path.relative(teamRoot.root, absolute).split(path.sep).join('/'),
                kind: resource.kind,
                applicability: members.length && resource.kind === 'rule' ? 'applies' : 'unknown',
                scope: {
                  authority: 'Installed Team',
                  actors: members.map(({ key }) => key),
                  harnesses: ['pi'],
                },
              });
            }
          }
          return {
            id,
            identity: instructionHash(JSON.stringify([id, checkout.root, checkout.cacheIdentity])),
            roots,
            seeds,
            unavailable,
          };
        },
      });
      api.setInstructionAudit(instructionAudit);
      instructionAudit.start();
      const auditEvents = new AbortController();
      const detachAgents = backend.subscribeLifecycle?.(() =>
        instructionAudit?.foregroundChanged(),
      );
      const detachWorkspaces = nativeApi.workspaces.subscribe((event) => {
        if (event?.kind === 'upsert') instructionAudit?.workspaceChanged(event.workspace.id);
        else instructionAudit?.workspaceChanged();
      });
      void nativeApi.workspaces.list({ subscribe: {} }).then(
        ({ subscription }) => {
          if (auditEvents.signal.aborted) void subscription?.release().catch(() => undefined);
          else
            auditEvents.signal.addEventListener(
              'abort',
              () => {
                void subscription?.release().catch(() => undefined);
              },
              { once: true },
            );
        },
        (error) => {
          if (!auditEvents.signal.aborted)
            void telemetry.log('warn', 'instruction-audit.workspace-events-unavailable', {
              message: safeErrorMessage(error),
            });
        },
      );
      disconnectAuditObservers = () => {
        detachAgents?.();
        detachWorkspaces();
        auditEvents.abort();
      };
    } catch (error) {
      await telemetry.log('warn', 'instruction-audit.unavailable', {
        message: safeErrorMessage(error),
      });
    }
    if (process.env.LTCOOK_BUGHUNTER_ENABLED === 'true') {
      try {
        const configuredWorkspace = process.env.LTCOOK_BUGHUNTER_WORKSPACE || undefined;
        const mode = z.enum(['user', 'dev']).parse(process.env.LTCOOK_BUGHUNTER_MODE ?? 'user');
        if (configuredWorkspace && !path.isAbsolute(configuredWorkspace))
          throw new Error('BugHunter workspace must be an absolute authorized directory.');
        const activeMinutes = Number(process.env.LTCOOK_BUGHUNTER_ACTIVE_MINUTES ?? 45);
        const budgetMs = z
          .number()
          .int()
          .positive()
          .max(2_147_483_647)
          .parse(activeMinutes * 60_000);
        const manualModelRequests = z
          .number()
          .int()
          .positive()
          .parse(Number(process.env.LTCOOK_BUGHUNTER_MANUAL_MODEL_REQUESTS ?? 12));
        const bugHunterStateDirectory = await fs.realpath(stateDirectory);
        const readPublishedIndex = async (workspace: RepositoryWorkspace) => {
          const status = await colgrep.readStatus(workspace);
          return status.availability === 'ready' ? status.generation : undefined;
        };
        let checkingAdmission = false;
        let admitting = false;
        let admissionBlocker: string | undefined;
        const canStartBugHunterWork = () => admitting && preferences.enabled('bughunter');
        const repairRunning = () => bugFix?.service.hasActive() ?? false;
        const requestAdmission = () => {
          if (stopping || checkingAdmission || !preferences.enabled('bughunter')) return;
          checkingAdmission = true;
          admissionBlocker = 'Checking foreground agent activity.';
          void runtimeController
            .canStartBackgroundInference()
            .then(
              (allowed) => {
                admissionBlocker = allowed ? undefined : 'Foreground agent work is active.';
                if (!allowed || stopping || !preferences.enabled('bughunter')) return;
                admitting = true;
                try {
                  bugScan?.service.admit();
                  if (!bugScan?.service.hasActive()) bugFix?.poll();
                } finally {
                  admitting = false;
                }
              },
              () => {
                admissionBlocker = 'Foreground agent inventory is unavailable.';
              },
            )
            .catch(() => {
              admissionBlocker = 'BugHunter could not advance its execution queue.';
            })
            .finally(() => {
              checkingAdmission = false;
            });
        };
        bugScan = await startBugScan({
          runtime: runtimeController,
          logPath: path.resolve(logs),
          stateDirectory: bugHunterStateDirectory,
          configuredWorkspace,
          currentBuildIdentity: runningBuildIdentity,
          budgetMs,
          canStartAutomatic: () => preferences.enabled('bughunter'),
          canStartHunt: () => canStartBugHunterWork() && !repairRunning(),
          requestAdmission,
          readPublishedIndex,
          admissionBlocker: () => {
            if (!preferences.enabled('bughunter')) return 'BugHunter is disabled.';
            if (repairRunning()) return 'A BugFix run is active.';
            return admissionBlocker;
          },
          resolveSessionWorkspace: (id) => {
            const current = activation.registeredWorkspace(id);
            if (current) return current;
            try {
              return runtimeController.snapshot(id).session.workspaceRoot;
            } catch {
              return undefined;
            }
          },
        });
        api.setBugScan(
          bugScan.service,
          bugScan.scope,
          configuredWorkspace !== undefined,
          (scope, hunts) => runtimeController.bugHunterConversations(scope, hunts),
          mode,
        );
        const scanScope = bugScan.scope;
        const modelUsage = runtimeController.bugHunterRecords<Record<string, number>>(
          scanScope,
          'model-requests',
        );
        api.setBugHunterModelGate((sessionId, agentId) => {
          if (!preferences.enabled('bughunter')) return false;
          const scope = runtimeController.bugHunterModelScope(sessionId, agentId);
          if (!scope || scope.workspaceRoot !== scanScope) return false;
          const activeFix = bugFix?.service
            .list()
            .find(({ huntId, status }) => huntId === scope.huntId && status === 'running');
          const grant = bugFix?.authorization.current();
          if (activeFix && grant?.revision !== activeFix.grantRevision) return false;
          return reserveBugHunterModelRequest(
            modelUsage,
            scope.huntId,
            grant?.maxModelRequests ?? manualModelRequests,
          );
        });
        if (mode === 'dev' && configuredWorkspace) {
          try {
            bugFix = await startBugFix({
              runtime: runtimeController,
              bugScan: bugScan.service,
              workspaceRoot: scanScope,
              stateDirectory: bugHunterStateDirectory,
              budgetMs,
              canStart: canStartBugHunterWork,
              readPublishedIndex,
              runningBuild: sourceRevision
                ? { identity: runningBuildIdentity, sourceRevision }
                : undefined,
              // > This target has no server-side protection for the reviewed base revision.
              qualified: () => false,
            });
            api.setBugFix(bugFix);
          } catch (error) {
            await telemetry
              .record({
                code: 'bugfix.setup-blocked',
                component: 'bugfix',
                severity: 'warn',
                outcome: 'blocked',
                message: 'BugFix could not bind the authorized repository.',
                cause: error,
              })
              .catch(() => {});
          }
        }
        let readingDiagnostics = false;
        let urgentPending = false;
        let checkingAssets = false;
        let nextAssetCheckAt = 0;
        const checkAssets = () => {
          if (checkingAssets || Date.now() < nextAssetCheckAt || !preferences.enabled('bughunter'))
            return;
          checkingAssets = true;
          nextAssetCheckAt = Date.now() + 60_000;
          const signal = AbortSignal.any([nativePreparation.signal, AbortSignal.timeout(60_000)]);
          void colgrep
            .verifyAssets(signal)
            .then(async (valid) => {
              if (stopping || !preferences.enabled('bughunter')) return;
              await telemetry.record({
                component: 'repository-index',
                source: 'ltcook',
                code: valid
                  ? 'repository-index.assets-verified'
                  : 'repository-index.assets-invalid',
                severity: valid ? 'info' : 'error',
                outcome: valid ? 'success' : 'failure',
                operation: 'repository-index.assets',
                context: { assetCheck: 'current' },
              });
              if (valid) {
                nextAssetCheckAt = Date.now() + 5 * 60_000;
                colgrep.indexService.assetsVerified();
              }
              urgentPending = true;
              poll();
            })
            .catch(() => {
              // > A cancelled or incomplete check supplies no recovery or failure evidence.
            })
            .finally(() => {
              checkingAssets = false;
              nextAssetCheckAt = Math.max(nextAssetCheckAt, Date.now() + 15_000);
            });
        };
        const poll = () => {
          if (readingDiagnostics || stopping) return;
          urgentPending = false;
          readingDiagnostics = true;
          checkAssets();
          void bugScan?.service
            .ingest()
            .catch((error: unknown) =>
              telemetry.record({
                code: 'bugscan.intake-failed',
                component: 'bugscan',
                severity: 'error',
                outcome: 'failure',
                message: 'BugScan diagnostic intake could not advance.',
                cause: error,
              }),
            )
            .catch(() => {})
            .finally(() => {
              readingDiagnostics = false;
              // > Repairs can become eligible even when intake found no new hunt.
              requestAdmission();
              if (urgentPending) poll();
            });
        };
        telemetry.onUrgentDiagnostic = () => {
          urgentPending = true;
          poll();
        };
        poll();
        bugScanTimer = setInterval(poll, 15_000);
      } catch (error) {
        await telemetry
          .record({
            code: 'bugscan.setup-blocked',
            component: 'bugscan',
            severity: 'warn',
            outcome: 'blocked',
            message: 'BugScan could not start for the configured scope.',
            cause: error,
          })
          .catch(() => {});
      }
    }
    if (workspaceRoot && sessionId) {
      workspaceShellEnvironments.set(sessionId, captureShellEnvironment(process.env));
      try {
        initialSnapshot = await runtimeController.openSession({ id: sessionId, workspaceRoot });
      } catch (error) {
        if (nativePreparation.signal.aborted) return;
        throw error;
      }
      if (stopping) return;
      activation.register(workspaceRoot, initialSnapshot.session.id, {
        authorizeRepositoryIndex: true,
      });
    }
    if (stopping) return;
    activation.setWorkspaceActivator(async (request) => {
      const targetWorkspace = path.resolve(request.workspaceRoot);
      const shellEnvironment = { ...request.shellEnvironment };
      delete shellEnvironment.LTCOOK_SHELL_PROVENANCE;
      workspaceShellEnvironments.set(request.sessionId, shellEnvironment);
      try {
        if (!request.leaderAgentId) await ensureProjectServices();
        else
          void ensureProjectServices().catch((error: unknown) =>
            telemetry.log('error', 'runtime.services.unavailable', {
              message: safeErrorMessage(error),
            }),
          );
        return await runtimeController.openSession({
          id: request.sessionId,
          workspaceRoot: targetWorkspace,
          teamSelection: request.teamSelection,
          ...(request.leaderAgentId ? { leaderAgentId: request.leaderAgentId } : {}),
        });
      } catch (error) {
        workspaceShellEnvironments.delete(request.sessionId);
        throw error;
      }
    });
    const leaderFor = (teamSelection: string) => {
      const { definition } = teams.resolve(teamSelection);
      const leader = definition.members.find((member) => member.key === definition.leaderKey);
      if (!leader) throw new Error('Selected Team has no Leader');
      return leader;
    };
    api.setModelSelectionHandlers({
      catalog({ teamSelection }) {
        return catalogModelAliases(leaderFor(teamSelection), process.env);
      },
      async resolve({ teamSelection, workspaceRoot, alias, reasoning }) {
        return backend.resolveSelection(workspaceRoot, leaderFor(teamSelection), alias, reasoning);
      },
    });
    api.setPrepareSessionHandler(async (options, leaderAgentId, savedModel) => {
      const prepared = await backend.prepare(options, leaderAgentId, savedModel);
      return {
        env: prepared.env,
        ...(prepared.mcpServers ? { mcpServers: prepared.mcpServers } : {}),
      };
    });
    let backendLogPath: string | null = null;
    const capturePath = process.env.LTCOOK_BACKEND_LOG_PATH;
    if (capturePath) {
      if (!path.isAbsolute(capturePath)) {
        throw new Error('LTCOOK_BACKEND_LOG_PATH must be an absolute deployment-owned path.');
      }
      const candidate = path.resolve(capturePath);
      const parent = await fs.realpath(path.dirname(candidate));
      const file = await fs.lstat(candidate);
      if (
        file.isSymbolicLink() ||
        !file.isFile() ||
        !isWithin(canonicalDeploymentRoot, parent, true)
      ) {
        throw new Error('LTCOOK_BACKEND_LOG_PATH must be a regular file inside the deployment.');
      }
      backendLogPath = path.join(parent, path.basename(candidate));
    }
    if (stopping) return;
    api.setLifecycle(
      {
        instanceId,
        deploymentRoot: canonicalDeploymentRoot,
        databasePath: canonicalDatabasePath,
        paseoListen: host.listen,
        backendLogPath,
        paseoLogPath: host.logPath,
        telemetryLogPath: path.resolve(logs),
        buildFingerprint,
      },
      () => cleanup('API stop', 0),
      reserveIdleRestart,
    );
    workspaceServices = new PaseoWorkspaceServices({
      api: host.api,
      mutations: host.workspaceMutations,
      naming: host.workspaceNaming,
      archiveWorkspacePreservingFiles: host.archiveWorkspacePreservingFiles,
      listProviderSubagents: host.listProviderSubagents,
      stateDirectory,
      isQueued(agents) {
        const sessions = new Set(
          agents.flatMap((agent) => {
            const id = agent.provider === 'ltcook' ? agent.id : agent.labels['ltcook.session'];
            return id ? [id] : [];
          }),
        );
        for (const id of sessions) {
          try {
            const snapshot = runtimeController.snapshot(id);
            if (
              snapshot.assignments.some(({ status }) => status !== 'reported') ||
              snapshot.tasks.some(
                ({ scheduled, status }) =>
                  scheduled && ['pending', 'running', 'ready'].includes(status),
              ) ||
              snapshot.decisions.some(({ blocking, answeredAt }) => blocking && !answeredAt) ||
              snapshot.planning.some(({ stage }) => stage === 'awaiting-approval')
            )
              return true;
          } catch {
            // A missing managed binding is not evidence that its work has finished.
            return true;
          }
        }
        return false;
      },
      onError(service, error, workspaceId) {
        void telemetry.log('warn', 'workspace-services.update-failed', {
          service,
          workspaceId,
          message: safeErrorMessage(error),
        });
      },
    });
    api.setWorkspaceServices(workspaceServices);
    workspaceServices.start();
    if (stopping) return;
    const summary = initialSnapshot
      ? `${teamSelection}, ${initialSnapshot.members.length} declared members, ` +
        `${
          initialSnapshot.members.filter(
            ({ member, binding }) => member.lifetime === 'persistent' && binding?.state === 'bound',
          ).length
        } persistent native agents connected, ${initialSnapshot.blockers.length} blockers; `
      : teamSelection
        ? `${teamSelection}, no project session; `
        : 'no project session; ';
    process.stdout.write(`LTCook runtime ready: ${summary}Paseo ${host.listen}\n`);
    startup.end();
    await telemetry.log('info', 'runtime.ready', {
      sessionId: initialSnapshot?.session.id,
      teamId: team?.definition.id,
      memberCount: initialSnapshot?.members.length ?? 0,
      connectedPersistentAgentCount:
        initialSnapshot?.members.filter(
          ({ member, binding }) => member.lifetime === 'persistent' && binding?.state === 'bound',
        ).length ?? 0,
      blockerCount: initialSnapshot?.blockers.length ?? 0,
    });
    await new Promise<void>((resolve) => process.once('beforeExit', resolve));
  } catch (error) {
    await telemetry
      .record({
        component: 'runtime',
        code: 'runtime.startup-failed',
        severity: 'error',
        outcome: 'failure',
        operationId: instanceId,
        correlationId: startup.correlationId,
        message: 'The runtime stopped before completing its lifecycle.',
        cause: error,
      })
      .catch(() => {
        // > The launcher still records the original startup failure on stderr.
      });
    await cleanup('startup failure', 1);
    throw error;
  } finally {
    startup.end();
    if (stopping) await shutdownPromise;
    else await telemetry.exportTrace();
  }
}

void run().catch((error) => {
  process.stderr.write(`LTCook runtime failed: ${safeErrorMessage(error)}\n`);
  process.exitCode = isListenAddressInUse(error) ? EX_TEMPFAIL : 1;
});
