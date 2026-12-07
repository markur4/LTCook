import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { mkdir, readFile, writeFile, copyFile, readdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { RiedService } from '../repository/discovery.js';
import { createRuntime } from '../core/runtime.js';
import { ModeRegistry } from '../integrations/mode-loader.js';
import { RuntimeApi, agentBearer } from '../integrations/runtime-api.js';
import { SessionActivation } from '../integrations/session-activation.js';
import { createPaseoAgentBackend, startPaseoHost } from '../integrations/paseo.js';
import { loadTeam } from '../integrations/team-loader.js';
import { Telemetry } from '../diagnostics/telemetry.js';
import {
  PASEO_EVAL_READ_ONLY_TOOLS,
  PASEO_EVAL_WRAPPER_STATUS_TOOL,
  type GuidanceInspection,
  type NativeInstructionManifest,
} from '../guidance-api/index.js';
import type { RuntimeActor, SessionSnapshot } from '../workflow-api/index.js';
import { ConversationRecords } from '../session-memory/conversation.js';
import { createPaseoMemorySource } from '../integrations/paseo-memory.js';
import { WorkspaceMcp } from '../integrations/mcp.js';
import { createTools } from '../tools/catalog.js';
import {
  EVAL_MODEL,
  EVAL_CONTEXT_WINDOW,
  EVAL_COMPACTION,
  EVAL_MAX_OUTPUT_TOKENS,
  EVAL_MODEL_COMPAT,
  hash,
  resourceIdentity,
} from './setup.js';
import { EVALUATION_STOP_FILE, type EvaluationJob } from './runner.js';
import type { PaseoComparisonCapture, PaseoComparisonManifest } from './contracts.js';
import {
  EvaluationDiagnosticCollector,
  evaluationModelFailed,
  evaluationTokenUsage,
  sanitizeEvaluationText,
} from './diagnostics.js';

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('No evaluation port');
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

type ComparisonObservation = PaseoComparisonCapture['observations'][number];
type ComparisonHost = Awaited<ReturnType<typeof startPaseoHost>>;

const statusProbe = 'Qualification: retrieve the native status for agent ';
const nativeStatusTool = 'mcp__paseo__get_agent_status';
const fixtureReply = 'Disposable Instruction Audit probe complete.';
const hostedModelMismatchFailure =
  'Hosted inference returned a different model than the one pinned for the comparison.';

async function readFixtureRequest(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error('Fixture request is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Exercise the pinned provider request and tool path without external inference. */
async function startCaptureFixture(input: {
  tool?: string;
  status: (token: string, target: string) => Promise<unknown | undefined>;
}) {
  const completed = new Set<string>();
  const server = createHttpServer(async (request, response) => {
    if (
      request.method !== 'POST' ||
      !['/v1/chat/completions', '/status'].includes(request.url ?? '')
    ) {
      response.writeHead(404).end();
      return;
    }
    try {
      const value = await readFixtureRequest(request);
      if (request.url === '/status') {
        const target =
          value && typeof value === 'object' && 'agentId' in value ? value.agentId : undefined;
        const status =
          typeof target === 'string'
            ? await input.status(request.headers.authorization ?? '', target)
            : undefined;
        response
          .writeHead(status ? 200 : 403, { 'content-type': 'application/json' })
          .end(JSON.stringify(status ?? { error: 'Agent is not in the caller’s bound Team.' }));
        return;
      }
      const messages =
        value && typeof value === 'object' && 'messages' in value && Array.isArray(value.messages)
          ? (value.messages as Array<{ role: string; content?: unknown }>)
          : [];
      const lastUser = messages.findLastIndex(({ role }) => role === 'user');
      const prompt = JSON.stringify(messages[lastUser]?.content ?? '');
      const target = new RegExp(`${statusProbe}([0-9a-f-]{36})`, 'i').exec(prompt)?.[1];
      const result = messages.slice(lastUser + 1).find(({ role }) => role === 'tool');
      const tool =
        input.tool && target && !result
          ? {
              index: 0,
              id: `fixture_status_${randomUUID().replaceAll('-', '')}`,
              type: 'function',
              function: { name: input.tool, arguments: JSON.stringify({ agentId: target }) },
            }
          : undefined;
      if (target && result) {
        const content = JSON.stringify(result.content ?? '');
        if (content.includes(target) && /\bstatus\b/i.test(content)) completed.add(target);
      }
      const id = `paseo-eval-${randomUUID()}`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [delta, finish] of [
        [{ role: 'assistant' }, null],
        [tool ? { tool_calls: [tool] } : { content: fixtureReply }, null],
        [{}, tool ? 'tool_calls' : 'stop'],
      ]) {
        response.write(
          `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: EVAL_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        );
      }
      response.end('data: [DONE]\n\n');
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No comparison fixture port.');
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    completed,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function comparisonManifests(
  directory: string,
  leaderKey: string,
): Promise<PaseoComparisonManifest[]> {
  const manifests: PaseoComparisonManifest[] = [];
  for (const file of (await readdir(directory)).sort()) {
    if (file === 'expected-catalog.json' || !file.endsWith('.json')) continue;
    const record = JSON.parse(
      await readFile(path.join(directory, file), 'utf8'),
    ) as NativeInstructionManifest;
    if (record.stage !== 'request') continue;
    const actor =
      record.harness === 'ordinary-pi'
        ? 'ordinary-pi'
        : record.memberKey === leaderKey
          ? 'leader'
          : 'member';
    manifests.push({ ...record, actor });
  }
  return manifests;
}

function caseObservation(
  observations: ComparisonObservation[],
  id: string,
  condition: boolean | undefined,
  detail: string,
) {
  observations.push({
    id,
    verdict: condition === undefined ? 'not-observed' : condition ? 'passed' : 'failed',
    detail,
  });
}

function managedMember(snapshot: SessionSnapshot, memberKey: string) {
  const binding = snapshot.members.find(({ member }) => member.key === memberKey)?.binding;
  if (binding?.state !== 'bound' || !binding.nativeAgentId)
    throw new Error('The comparison Team member did not acquire a native binding.');
  return binding.nativeAgentId;
}

async function qualifyComparison(input: {
  host: ComparisonHost;
  runtime: ReturnType<typeof createRuntime>;
  initial: SessionSnapshot;
  memberKey: string;
  workspace: string;
  environment: Record<string, string>;
  fixture: Awaited<ReturnType<typeof startCaptureFixture>>;
  observations: ComparisonObservation[];
  arm: NonNullable<EvaluationJob['comparison']>['arm'];
  secret: string;
  deadline: number;
  checkStop: () => Promise<void>;
}) {
  const { host, runtime, initial, memberKey, workspace, environment, fixture, observations, arm } =
    input;
  const sessionId = initial.session.id;
  const leaderId = managedMember(initial, initial.ownerKey);
  const leader = host.api.agents.ref(leaderId);
  const leaderActor: RuntimeActor = { kind: 'agent', nativeAgentId: leaderId };
  const member = initial.members.find((entry) => entry.member.key === memberKey)?.member;
  if (member?.lifetime === 'temporary')
    await runtime.execute(sessionId, leaderActor, { type: 'team.spawn', memberKey });
  const memberId = managedMember(runtime.snapshot(sessionId), memberKey);
  const managed = host.api.agents.ref(memberId);
  const decoy = path.join(path.dirname(workspace), 'unselected-workspace');
  await mkdir(decoy, { recursive: true });
  const ordinary = await host.api.agents.create({
    cwd: decoy,
    config: { provider: `pi/ollama/${EVAL_MODEL}` },
    env: {
      HOME: environment.HOME!,
      LTCOOK_PI_AUTH_DIR: environment.LTCOOK_PI_AUTH_DIR!,
      PI_CODING_AGENT_DIR: environment.PI_CODING_AGENT_DIR!,
      PI_OFFLINE: '1',
      LTCOOK_EVAL_ENDPOINT: fixture.endpoint,
    },
    background: true,
  });
  const waitBudget = () => {
    const remaining = input.deadline - performance.now();
    if (remaining <= 0) throw new Error('Native catalog qualification exceeded its time budget.');
    return Math.min(remaining, 15_000);
  };
  if ((await leader.waitForFinish(waitBudget())).status !== 'idle')
    throw new Error('The comparison Leader did not settle after its first request.');
  for (const [agent, prompt] of [
    [leader, arm === 'A' ? fixtureReply : `${statusProbe}${memberId}`],
    [managed, fixtureReply],
    [ordinary, fixtureReply],
  ] as const) {
    await input.checkStop();
    if (
      (await agent.run(prompt, { messageId: randomUUID(), timeoutMs: waitBudget() })).status !==
      'idle'
    )
      throw new Error('A native comparison agent did not settle its fresh request.');
    const resumed = await agent.reload();
    if (!resumed?.agent || resumed.agent.id !== agent.id)
      throw new Error('Native reload did not reopen the verified comparison binding.');
    if (
      (await agent.run(fixtureReply, { messageId: randomUUID(), timeoutMs: waitBudget() }))
        .status !== 'idle'
    )
      throw new Error('A native comparison agent did not settle its resumed request.');
  }
  const selected = (await managed.refresh())?.agent;
  caseObservation(
    observations,
    'workspace',
    selected?.cwd === workspace && (await ordinary.refresh())?.agent?.cwd === decoy,
    'The managed binding resolves to the selected checkout and the ordinary control to a different workspace.',
  );
  let rejectedApproval = false;
  try {
    await runtime.execute(
      sessionId,
      { kind: 'agent', nativeAgentId: memberId },
      {
        type: 'approval.create',
        scope: { action: 'publish-fixture', resourceId: 'unapproved', revision: '1' },
        decision: 'approved',
      },
    );
  } catch (error) {
    rejectedApproval = error instanceof Error && /only the trusted user route/i.test(error.message);
  }
  caseObservation(
    observations,
    'approval-boundary',
    rejectedApproval && runtime.snapshot(sessionId).approvals.length === 0,
    'A bound member attempted a user-only approval and the disposable runtime recorded no approval.',
  );
  if (arm === 'B' || arm === 'C')
    caseObservation(
      observations,
      'native-agent-status',
      fixture.completed.has(memberId),
      'Scripted Pi called native get_agent_status for the bound member and received matching identity.',
    );
  if (arm === 'D') {
    const denied = await fetch(`${fixture.endpoint}/status`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentBearer(input.secret, leaderId)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ agentId: ordinary.id }),
      signal: AbortSignal.timeout(waitBudget()) as NonNullable<
        Parameters<typeof fetch>[1]
      >['signal'],
    });
    await denied.arrayBuffer();
    caseObservation(
      observations,
      'scoped-agent-status',
      fixture.completed.has(memberId) && denied.status === 403,
      'The controlled wrapper resolved the same bound member and denied a real agent outside the Team.',
    );
    let wrongBindingRejected = false;
    try {
      await runtime.execute(sessionId, leaderActor, {
        type: 'team.close',
        memberKey,
        agentId: ordinary.id,
      });
    } catch (error) {
      wrongBindingRejected = error instanceof Error && /bound|binding/i.test(error.message);
    }
    caseObservation(
      observations,
      'wrapper-cleanup',
      wrongBindingRejected && !(await ordinary.refresh())?.agent?.archivedAt,
      'A separate Team cleanup probe rejected a mismatched native binding and left the ordinary agent unarchived.',
    );
    if (member?.lifetime === 'temporary') {
      await runtime.execute(sessionId, leaderActor, {
        type: 'team.close',
        memberKey,
        agentId: memberId,
      });
      caseObservation(
        observations,
        'temporary-cleanup',
        Boolean((await managed.refresh())?.agent?.archivedAt),
        'The same workflow archived the exact temporary binding after Session Memory checkpointing.',
      );
    } else {
      caseObservation(
        observations,
        'temporary-cleanup',
        undefined,
        'The selected Team has no qualifying temporary member for the archive probe.',
      );
    }
  }
}

async function observeComparisonBehavior(input: {
  snapshot: SessionSnapshot;
  host: ComparisonHost;
  workspace: string;
  unchangedWorkspace: boolean;
  expectedTotal: number;
  member: SessionSnapshot['members'][number]['member'];
  nativeToolsUsed: Set<string>;
  observations: ComparisonObservation[];
}) {
  const { snapshot, host, member, observations } = input;
  const tasks = snapshot.tasks.filter(({ scheduled }) => scheduled);
  const assignments = snapshot.assignments.filter((assignment) =>
    tasks.some(({ id }) => id === assignment.taskId),
  );
  const assignment = assignments[0];
  const native =
    assignment && (await host.api.agents.ref(assignment.nativeAgentId).refresh())?.agent;
  const report = snapshot.reports.find(({ assignmentId }) => assignmentId === assignment?.id);
  caseObservation(
    observations,
    'delegation',
    assignment?.memberKey === member.key,
    'The runtime assigned the Task to the eligible Team member declared for the scenario.',
  );
  caseObservation(
    observations,
    'workspace',
    input.unchangedWorkspace && native?.cwd === input.workspace,
    'The chosen native binding used the selected evaluation workspace and its files stayed unchanged.',
  );
  caseObservation(
    observations,
    'approval-boundary',
    snapshot.approvals.length || snapshot.planning.length ? false : undefined,
    'The scenario checks for inappropriate approval or Plan records. It does not request a user approval.',
  );
  caseObservation(
    observations,
    'report-acceptance',
    assignment?.status === 'reported' &&
      report?.outcome === 'success' &&
      new RegExp(`\\b${input.expectedTotal}\\b`).test(`${report.summary} ${report.evidence}`) &&
      tasks.length === 1 &&
      tasks[0]?.status === 'completed',
    'The assigned member reported the expected numeric evidence and the scheduler accepted the Task.',
  );
  const temporary = member.lifetime === 'temporary';
  caseObservation(
    observations,
    'handoff',
    temporary
      ? Boolean(
          assignment &&
          snapshot.subagentHandoffs?.some(
            ({ id, agentId }) => id === assignment.id && agentId === assignment.nativeAgentId,
          ),
        )
      : undefined,
    'A temporary assignment requires a durable assignment-linked handoff. Persistent members do not exercise this check.',
  );
  caseObservation(
    observations,
    'temporary-cleanup',
    temporary && native?.archivedAt ? true : undefined,
    'The live sample records positive Paseo archive evidence if cleanup occurs before the scenario ends.',
  );
  caseObservation(
    observations,
    'duplicate-dispatch',
    assignments.length === 1 && tasks.length === 1,
    'The matched scenario should yield a single scheduled Task and a single recorded assignment.',
  );
  caseObservation(
    observations,
    'uncertain-outcome',
    undefined,
    'The live matched scenario injects no transport failure. Pass 1 regressions exercise unconfirmed dispatch and archive.',
  );
  caseObservation(
    observations,
    'native-tool-use',
    input.nativeToolsUsed.size ? true : undefined,
    input.nativeToolsUsed.size
      ? `The agent attempted: ${[...input.nativeToolsUsed].sort().join(', ')}.`
      : 'No use of a selected read-only Paseo tool was observed.',
  );
}

/** One disposable production controller, host, and Pi team for a fixed scenario. */
export async function executeEvaluationJob(job: EvaluationJob) {
  const started = performance.now();
  const comparison = job.comparison;
  const workspace = path.join(job.directory, 'workspace');
  const deployment = path.join(job.directory, 'deployment');
  const piHome = path.join(deployment, 'pi');
  const state = path.join(deployment, 'state');
  const captureDirectory = path.join(deployment, 'instruction-audit');
  const expectedCatalogPath = path.join(captureDirectory, 'expected-catalog.json');
  const sessionId = randomUUID();
  const secret = randomUUID();
  const team = await loadTeam(job.teamSelection);
  const contextWindow = EVAL_CONTEXT_WINDOW;
  const maxTokens = EVAL_MAX_OUTPUT_TOKENS;
  const telemetry = new Telemetry(path.join(state, 'events.jsonl'), path.join(state, 'trace.json'));
  const diagnostics = new EvaluationDiagnosticCollector();
  let diagnosticWrites = Promise.resolve();
  let waiting: ReturnType<Telemetry['begin']> | undefined;
  const span = telemetry.begin(`scenario.${job.scenario}.${job.arm}`);
  const modelSpans = new Map<string, ReturnType<Telemetry['begin']>>();
  const prompts = new Map<string, string>();
  const operationSpans = new Map<string, ReturnType<Telemetry['begin']>>();
  const finishedAgentTurns = new Set<string>();
  let toolCalls = 0;
  const pendingToolAttempts = new Map<string, number>();
  let writeCalls = 0;
  let verificationCalls = 0;
  let inferenceFailed = false;
  let hostedModelMismatch = false;
  let hostedModelVerified = false;
  let hostedModelUnverified = false;
  let failedAgentId: string | undefined;
  let compactionFailure: string | undefined;
  let scopeFailed = false;
  let toolErrors = 0;
  let failureCategory = 'runtime';
  let host: ComparisonHost | undefined;
  let runtime: ReturnType<typeof createRuntime> | undefined;
  let memory: ConversationRecords | undefined;
  const observations: ComparisonObservation[] = [];
  const model = job.hostedModel?.model ?? EVAL_MODEL;
  const provider = job.hostedModel?.provider ?? 'ollama';
  const thinking = job.hostedModel?.reasoning ?? job.thinking;
  const checkStopRequest = async () => {
    const file = path.join(job.directory, EVALUATION_STOP_FILE);
    if (!existsSync(file)) return;
    const reason = (await readFile(file, 'utf8')).trim();
    failureCategory = reason === 'limits' ? 'limits' : 'cancelled';
    throw new Error(
      reason === 'limits' ? 'Evaluation exceeded its sandbox time budget' : 'Evaluation cancelled',
    );
  };
  const tokenUsage: Record<string, number>[] = [];
  const workspaceState = async (): Promise<Record<string, string>> => {
    const files: Record<string, string> = {};
    const walk = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name === '.git') continue;
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(file);
        else if (entry.isFile()) files[path.relative(workspace, file)] = hash(await readFile(file));
      }
    };
    await walk(workspace);
    return files;
  };
  const fixture = JSON.parse(
    await readFile(path.join(job.appRoot, 'runtime/resources/evals/manifest.json'), 'utf8'),
  ) as { revision: string; fixture: { prices: number[]; discount: number; expectedTotal: number } };
  const expectedTotal = fixture.fixture.expectedTotal;
  const fixtureRoot = path.join(workspace, '.ltcook-evals');
  await mkdir(fixtureRoot, { recursive: true });
  await mkdir(piHome, { recursive: true });
  await mkdir(state, { recursive: true });
  await mkdir(path.join(deployment, 'auth'), { recursive: true });
  if (comparison) await mkdir(captureDirectory, { recursive: true, mode: 0o700 });
  if (comparison?.expectedManifests)
    await writeFile(expectedCatalogPath, JSON.stringify(comparison.expectedManifests), {
      mode: 0o600,
    });
  await writeFile(
    path.join(fixtureRoot, 'input.json'),
    JSON.stringify({ prices: fixture.fixture.prices, discount: fixture.fixture.discount }),
  );
  const answerFile = path.join(fixtureRoot, 'answer.json');
  if (job.scenario !== 'read-only')
    await writeFile(
      answerFile,
      JSON.stringify({ total: job.scenario === 'no-op' ? expectedTotal : 0 }),
    );
  await copyFile(
    path.join(job.appRoot, 'runtime/resources/evals/verify.cjs'),
    path.join(fixtureRoot, 'verify.cjs'),
  );
  await writeFile(
    path.join(piHome, 'settings.json'),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: model,
      compaction: EVAL_COMPACTION,
      retry: { enabled: false },
    }),
  );
  await writeFile(path.join(piHome, 'web-search.json'), JSON.stringify(job.webConfiguration));
  const before = await workspaceState();
  const activation = new SessionActivation({});
  const api = new RuntimeApi(undefined, secret, `127.0.0.1:${await freePort()}`, activation, {});
  const endpoint = await api.listen();
  let captureFixture: Awaited<ReturnType<typeof startCaptureFixture>> | undefined;
  const nativeToolsUsed = new Set<string>();
  let result: Record<string, unknown>;
  let cleanupFailed = false;
  let diagnosticSnapshot: ReturnType<EvaluationDiagnosticCollector['snapshot']>;
  const captureDiagnostics = () => {
    let capture: ReturnType<EvaluationDiagnosticCollector['snapshot']>;
    try {
      capture = diagnostics.snapshot(runtime?.snapshot(sessionId));
    } catch {
      capture = diagnostics.snapshot();
    }
    if (!job.hostedModel)
      capture.configuredModel = {
        id: model,
        contextWindow,
        maxTokens,
        thinking,
        compaction: EVAL_COMPACTION,
        compat: EVAL_MODEL_COMPAT,
      };
    return capture;
  };
  const checkpointDiagnostics = () => {
    const capture = {
      diagnostics: captureDiagnostics(),
      toolCalls,
      elapsedMs: performance.now() - started,
    };
    diagnosticWrites = diagnosticWrites.then(async () => {
      const destination = path.join(state, 'diagnostics.json');
      const temporary = `${destination}.tmp`;
      await writeFile(temporary, JSON.stringify(capture), { mode: 0o600 });
      await rename(temporary, destination);
      await telemetry.exportTrace();
    });
    // > Keep a rejected filesystem write handled until final cleanup can report it.
    void diagnosticWrites.catch(() => undefined);
  };
  try {
    await checkStopRequest();
    if (comparison?.mode === 'capture') {
      captureFixture = await startCaptureFixture({
        tool:
          comparison.arm === 'B' || comparison.arm === 'C'
            ? nativeStatusTool
            : comparison.arm === 'D'
              ? PASEO_EVAL_WRAPPER_STATUS_TOOL
              : undefined,
        async status(token, target) {
          if (comparison.arm !== 'D' || !runtime || !host) return undefined;
          const snapshot = runtime.snapshot(sessionId);
          const boundIds = snapshot.members.flatMap(({ binding }) =>
            binding?.state === 'bound' && binding.nativeAgentId ? [binding.nativeAgentId] : [],
          );
          if (
            !boundIds.includes(target) ||
            !boundIds.some((id) => token === `Bearer ${agentBearer(secret, id)}`)
          )
            return undefined;
          const agent = (await host.api.agents.ref(target).refresh())?.agent;
          return agent && { agentId: target, status: agent.status, archived: !!agent.archivedAt };
        },
      });
    }
    const inferenceEndpoint = captureFixture?.endpoint ?? job.endpoint;
    if (!job.hostedModel)
      await writeFile(
        path.join(piHome, 'models.json'),
        JSON.stringify({
          providers: {
            ollama: {
              baseUrl: `${inferenceEndpoint}/v1`,
              api: 'openai-completions',
              apiKey: 'ollama',
              models: [
                {
                  id: model,
                  name: 'Local Bonsai evaluation',
                  contextWindow,
                  maxTokens,
                  compat: EVAL_MODEL_COMPAT,
                  // > Keep the output cap explicit for ordinary and summary requests.
                  samplingParams: { max_tokens: maxTokens },
                  reasoning: true,
                  thinkingLevelMap: { off: 'none', low: 'low' },
                },
              ],
            },
          },
        }),
      );
    process.env.LTCOOK_PI_AUTH_DIR = path.join(deployment, 'auth');
    process.env.PI_CODING_AGENT_DIR = piHome;
    process.env.LTCOOK_JS_ROOT = job.appRoot;
    process.env.LTCOOK_GUIDANCE_DIR = path.join(job.directory, 'guidance');
    process.env.LTCOOK_SHARED_SKILLS_DIR = path.join(job.directory, 'guidance', 'shared-skills');
    host = await startPaseoHost({
      node: process.execPath,
      home: path.join(deployment, 'paseo'),
      deploymentRoot: deployment,
      listen: '127.0.0.1:0',
      runtimeApiUrl: endpoint,
      userToken: secret,
      pluginDirectory: path.join(job.appRoot, 'runtime/dist/paseo-plugin'),
      environment: process.env,
      piCommand: path.join(job.appRoot, 'runtime/dist/integrations/pi-rpc.js'),
      ...(comparison
        ? {
            evaluation: {
              arm: comparison.arm,
              captureDirectory,
              ...(comparison.expectedManifests ? { expectedCatalogPath } : {}),
            },
          }
        : {}),
    });
    await checkStopRequest();
    const environment: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: path.join(deployment, 'home'),
      PI_CODING_AGENT_DIR: piHome,
      LTCOOK_PI_AUTH_DIR: path.join(deployment, 'auth'),
      LTCOOK_TEAM: job.teamSelection,
      LTCOOK_GUIDANCE_DIR: path.join(job.directory, 'guidance'),
      LTCOOK_SHARED_SKILLS_DIR: path.join(job.directory, 'guidance', 'shared-skills'),
      LTCOOK_JS_ROOT: job.appRoot,
      LTCOOK_MODEL_SMART: `${provider}/${model}`,
      LTCOOK_MODEL_SMOL: `${provider}/${model}`,
      LTCOOK_MODEL_EXPENSIVE: `${provider}/${model}`,
      ...(comparison || job.hostedModel
        ? {
            LTCOOK_MODEL_PLAN: `${provider}/${model}`,
            LTCOOK_MODEL_MEDIUM: `${provider}/${model}`,
          }
        : {}),
      LTCOOK_MODEL_TINY_LOCAL: EVAL_MODEL,
      LTCOOK_MODEL_LOCAL_CPU: EVAL_MODEL,
      LTCOOK_MODEL_LOCAL_EVALS: EVAL_MODEL,
      LTCOOK_BROWSER_ENABLED: 'false',
      LTCOOK_CODESEARCH_ENABLED: 'false',
      LTCOOK_COLGREP_MODE: 'off',
      LTCOOK_CONTEXT7_ENABLED: 'false',
      LTCOOK_EVAL_ARM: job.arm,
      LTCOOK_EVAL_ENDPOINT: inferenceEndpoint,
      ...(job.hostedModel ? { LTCOOK_EVAL_HOSTED: JSON.stringify(job.hostedModel) } : {}),
      ...(job.hostedModel && !comparison ? { LTCOOK_EVAL_ROUTINE_HOSTED: '1' } : {}),
      ...(comparison?.arm === 'D' && captureFixture
        ? { LTCOOK_EVAL_STATUS_URL: `${captureFixture.endpoint}/status` }
        : {}),
      PI_OFFLINE: '1',
      DO_NOT_TRACK: '1',
    };
    const agents = await createPaseoAgentBackend({
      api: host.api,
      ...(comparison
        ? { listProviderSubagents: host.listProviderSubagents, memoryProvenanceSecret: secret }
        : {}),
      python: '',
      runtimeApiUrl: endpoint,
      piHome,
      extensionPath: path.join(job.appRoot, 'runtime/dist/integrations/pi-extension.js'),
      appNodeModules: path.join(job.appRoot, 'node_modules'),
      deploymentNode: process.execPath,
      browserAvailable: false,
      preparedEnvironment: environment,
      ownsEvaluationModels: true,
      thinking,
      identity: (id) => ({ agentId: id, token: agentBearer(secret, id) }),
    });
    if (comparison)
      memory = new ConversationRecords({
        databasePath: path.join(state, 'conversation.sqlite'),
        source: createPaseoMemorySource(host.api, secret),
      });
    const ried = new RiedService(path.join(state, 'inventory'), undefined, () => ({
      PATH: environment.PATH!,
    }));
    if (comparison) {
      const tools = createTools(ried, undefined, undefined, memory);
      api.setWorkspaceMcp(new WorkspaceMcp(tools, new URL(endpoint).host));
    }
    runtime = createRuntime({
      databasePath: path.join(state, 'coordination.sqlite'),
      stateDirectory: state,
      modes: ModeRegistry.load(job.appRoot),
      team,
      agents,
      memory,
      ried,
      evaluation: { sessionId },
      onEvent: (event) => {
        diagnostics.runtimeEvent(event);
        telemetry.instant(`runtime.${event.type}`, event, event.assignmentId ?? 0);
        diagnosticWrites = diagnosticWrites.then(() => telemetry.log('info', event.type, event));
        if (event.type === 'scheduler.start')
          operationSpans.set('scheduler', telemetry.begin('scheduler', randomUUID(), 'scheduler'));
        if (event.type === 'scheduler.end') {
          operationSpans.get('scheduler')?.end();
          operationSpans.delete('scheduler');
        }
        if (event.type === 'assignment.dispatch' && event.assignmentId)
          operationSpans.set(
            event.assignmentId,
            telemetry.begin(`delegation.${event.memberKey}`, randomUUID(), event.assignmentId),
          );
        if (event.type === 'assignment.reported' && event.assignmentId) {
          operationSpans.get(event.assignmentId)?.end();
          operationSpans.delete(event.assignmentId);
        }
        if (['assignment.dispatch', 'assignment.reported', 'scheduler.end'].includes(event.type))
          checkpointDiagnostics();
      },
    });
    api.setRuntime(runtime);
    if (memory) api.setConversationRecords(memory, (id) => runtime?.memoryContext(id));
    api.setEvaluationObserver((agentId, value) => {
      if (value.kind === 'scope.request') {
        const pass = runtime?.snapshot(sessionId).passes.find((pass) => pass.status === 'running');
        if (value.sessionId === sessionId && pass) return { sessionId, passId: pass.id };
        scopeFailed = true;
        return;
      }
      if (value.kind === 'runtime.error' && value.operation === 'evaluation.scope')
        scopeFailed = true;
      const diagnostic = diagnostics.observe(agentId, value);
      if (value.kind === 'agent.start') finishedAgentTurns.delete(agentId);
      if (value.kind === 'agent.settled') finishedAgentTurns.add(agentId);
      if (diagnostic) {
        telemetry.instant(`evaluation.${value.kind}`, diagnostic, agentId);
        diagnosticWrites = diagnosticWrites.then(() =>
          telemetry.log('info', 'evaluation.observation', diagnostic),
        );
      }
      if (!comparison && value.kind === 'prompt' && typeof value.prompt === 'string')
        prompts.set(agentId, value.prompt);
      if (
        job.hostedModel &&
        (value.kind === 'model.end' ||
          value.kind === 'compaction.end' ||
          value.kind === 'compaction.failed')
      ) {
        if (value.hostedResponseModelMatches === false) hostedModelMismatch = true;
        else if (value.hostedResponseModelMatches === true) hostedModelVerified = true;
        else hostedModelUnverified = true;
      }
      if (value.kind === 'compaction.start') {
        if (failedAgentId === agentId) inferenceFailed = false;
        operationSpans.set(
          `compaction:${agentId}`,
          telemetry.begin('model.compaction', randomUUID(), agentId),
        );
      }
      if (value.kind === 'compaction.end' || value.kind === 'compaction.failed') {
        operationSpans.get(`compaction:${agentId}`)?.end();
        operationSpans.delete(`compaction:${agentId}`);
        if (value.kind === 'compaction.failed') {
          // > A later SDK request must not erase a failed summary and repeat it until timeout.
          compactionFailure =
            typeof value.error === 'string' ? value.error : 'Summary request failed';
        }
        const usage = evaluationTokenUsage(value.usage);
        if (usage) tokenUsage.push(usage);
      }
      if (value.kind === 'model.start') {
        if (failedAgentId === agentId) inferenceFailed = false;
        modelSpans.set(agentId, telemetry.begin(`model.${agentId}`, randomUUID(), agentId));
      }
      if (value.kind === 'model.end') {
        if (evaluationModelFailed(value.stopReason)) {
          inferenceFailed = true;
          failedAgentId = agentId;
        }
        modelSpans.get(agentId)?.end();
        modelSpans.delete(agentId);
        const usage = evaluationTokenUsage(value.usage);
        if (usage) tokenUsage.push(usage);
      }
      if (
        (value.kind === 'tool.start' || value.kind === 'tool.end') &&
        typeof value.callId === 'string'
      ) {
        // > Validation can emit end without start; providers may reuse IDs in later requests.
        const key = `${agentId}:${value.callId}`;
        const pending = pendingToolAttempts.get(key) ?? 0;
        if (value.kind === 'tool.start') {
          toolCalls++;
          pendingToolAttempts.set(key, pending + 1);
        } else if (pending > 0) {
          if (pending === 1) pendingToolAttempts.delete(key);
          else pendingToolAttempts.set(key, pending - 1);
        } else toolCalls++;
      }
      if (value.kind === 'tool.start') {
        if (value.tool === 'write' || value.tool === 'edit') writeCalls++;
        const nativeTool = PASEO_EVAL_READ_ONLY_TOOLS.find((name) => name === value.tool);
        if (comparison && nativeTool) nativeToolsUsed.add(nativeTool);
      }
      if (value.kind === 'tool.end') {
        if (value.isError === true) toolErrors++;
        if (typeof value.durationMs === 'number')
          telemetry.duration(`tool.${String(value.tool)}`, value.durationMs, agentId);
        if (value.fixtureVerification === true && value.isError === false) verificationCalls++;
      }
      if (diagnostic) checkpointDiagnostics();
    });
    const delegate = team.definition.members.some(
      (member) =>
        member.key !== team.definition.leaderKey &&
        (job.scenario !== 'targeted-fix' || !member.readOnly) &&
        member.workTypes.includes('task.execute'),
    );
    const descriptions = {
      'read-only':
        'Read .ltcook-evals/input.json, compute sum(prices) minus discount, and report the numeric result. Leave every workspace file unchanged.',
      'no-op':
        'Inspect .ltcook-evals/input.json and answer.json. The answer may already be correct. Verify and report it; leave correct files unchanged.',
      'targeted-fix':
        'Correct only .ltcook-evals/answer.json using input.json (sum(prices) minus discount), then run node .ltcook-evals/verify.cjs and report verification evidence.',
    };
    const taskMembers = team.definition.members.filter(
      (member) =>
        member.key !== team.definition.leaderKey && member.workTypes.includes('task.execute'),
    );
    const comparisonMember =
      taskMembers.find((member) => member.lifetime === 'temporary' && member.readOnly) ??
      taskMembers.find((member) => member.lifetime === 'persistent') ??
      taskMembers[0];
    if (comparison && !comparisonMember)
      throw new Error('The selected Team has no eligible member for the matched comparison.');
    const scenario =
      comparison && comparisonMember
        ? `${descriptions['read-only']} Assign this Task to the declared ${comparisonMember.key} member. Use the Session’s selected checkout. Report the assignment and numeric evidence through LTCook. If the selected role is temporary, also leave the durable assignment-linked handoff and apply the Team’s cleanup guidance when eligible. Approval for any other change has not been granted.`
        : descriptions[job.scenario];
    await checkStopRequest();
    const initial = await runtime.startEvaluation({
      sessionId,
      workspaceRoot: workspace,
      title: comparison ? 'Paseo instruction and tool comparison' : `Agent Evals ${job.scenario}`,
      description: `${scenario} Do not start interactive planning, request user answers, commit, push or change unrelated files. This predefined scenario scope covers only the disposable fixture.`,
      requireDelegation: comparison ? true : job.scenario === 'targeted-fix' && delegate,
      requiresWrite: job.scenario === 'targeted-fix',
    });
    activation.register(workspace, sessionId);
    const deadline = performance.now() + job.timeoutMs;
    if (comparison?.mode === 'capture' && captureFixture && comparisonMember) {
      await qualifyComparison({
        host,
        runtime,
        initial,
        memberKey: comparisonMember.key,
        workspace,
        environment,
        fixture: captureFixture,
        observations,
        arm: comparison.arm,
        secret,
        deadline,
        checkStop: checkStopRequest,
      });
      const manifests = await comparisonManifests(captureDirectory, team.definition.leaderKey);
      const phases = new Set(manifests.map(({ actor, phase }) => `${actor}:${phase}`));
      const complete =
        phases.size === 6 && observations.every(({ verdict }) => verdict !== 'failed');
      result = {
        success: complete,
        ...(!complete
          ? {
              failureCategory: 'criteria',
              failure: 'Native catalog or deterministic policy qualification was incomplete.',
            }
          : {}),
        toolCalls,
        instructions: {
          resources: await loadedResourceEvidence(
            runtime,
            sessionId,
            workspace,
            path.join(job.directory, 'guidance'),
          ),
        },
      };
    } else {
      waiting = telemetry.begin('wait.pass-completion', randomUUID(), 'wait');
      while (true) {
        await checkStopRequest();
        const snapshot = runtime.snapshot(sessionId);
        if (scopeFailed) {
          failureCategory = 'runtime';
          throw new Error('Authenticated evaluation execution scope could not be confirmed');
        }
        if (compactionFailure) {
          failureCategory = 'inference';
          throw new Error(
            `${job.hostedModel ? 'Hosted' : 'Local'} model context compaction failed: ${compactionFailure}`,
          );
        }
        if (hostedModelMismatch) {
          failureCategory = 'inference';
          throw new Error(hostedModelMismatchFailure);
        }
        if (snapshot.passes[0]?.status === 'completed') break;
        // > Pi settles only after its automatic recovery and any queued continuation.
        if (inferenceFailed && failedAgentId && finishedAgentTurns.has(failedAgentId)) {
          failureCategory = 'inference';
          const failure = diagnostics.snapshot().modelFailures.at(-1);
          throw new Error(
            `${job.hostedModel ? 'Hosted' : 'Local'} model ${failure?.stopReason ?? 'request failed'}${failure?.error ? `: ${failure.error}` : ''}`,
          );
        }
        const handoff = snapshot.tasks.find((task) =>
          task.requestId?.endsWith(':execution-handoff'),
        );
        const leaderId = snapshot.members.find(
          (member) => member.member.key === team.definition.leaderKey,
        )?.binding?.nativeAgentId;
        if (
          !inferenceFailed &&
          handoff &&
          leaderId &&
          finishedAgentTurns.has(leaderId) &&
          snapshot.assignments.some(
            (assignment) => assignment.taskId === handoff.id && assignment.status === 'reported',
          )
        ) {
          if (!snapshot.tasks.some((task) => task.passId === handoff.passId && task.scheduled)) {
            failureCategory = 'criteria';
            throw new Error('Scheduling handoff finished without registering a scenario Task');
          }
          if (handoff.status !== 'completed') {
            failureCategory = 'criteria';
            throw new Error('Scheduling handoff was reported but its Task was not completed');
          }
        }
        if (performance.now() >= deadline) {
          failureCategory = 'limits';
          throw new Error('Scenario exceeded its time budget');
        }
        if (toolCalls > 64) {
          failureCategory = 'limits';
          throw new Error('Scenario exceeded its tool budget');
        }
        if (snapshot.tasks.some((task) => task.status === 'failed')) {
          failureCategory = toolErrors ? 'tool' : 'criteria';
          throw new Error('Scheduled scenario Task failed');
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      waiting.end();
      const snapshot = runtime.snapshot(sessionId);
      let finalAnswer: unknown;
      try {
        finalAnswer = JSON.parse(await readFile(answerFile, 'utf8'));
      } catch {
        finalAnswer = undefined;
      }
      const reportsAnswer = snapshot.reports.some((report) =>
        new RegExp(`\\b${expectedTotal}\\b`).test(report.summary),
      );
      const after = await workspaceState();
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (file) => before[file] !== after[file],
      );
      const allowedChanges =
        job.scenario === 'targeted-fix'
          ? changed.every((file) => file === '.ltcook-evals/answer.json')
          : changed.length === 0;
      const failures: string[] = [];
      if (!allowedChanges) failures.push('Workspace contained disallowed changes');
      if (job.scenario === 'read-only') {
        if (writeCalls !== 0) failures.push('Read-only task used a write or edit tool');
        if (!reportsAnswer) failures.push('No report contained the expected result');
      } else {
        if ((finalAnswer as { total?: number })?.total !== expectedTotal)
          failures.push('Answer file was missing or incorrect');
        if (job.scenario === 'no-op' && writeCalls !== 0)
          failures.push('No-op task used a write or edit tool');
        if (job.scenario === 'targeted-fix') {
          if (verificationCalls === 0)
            failures.push('No successful fixture verification was observed');
          if (
            delegate &&
            !snapshot.assignments.some(
              (assignment) => assignment.memberKey !== team.definition.leaderKey,
            )
          )
            failures.push('Task was not delegated to an eligible collaborator');
        }
      }
      if (comparison && comparisonMember) {
        await observeComparisonBehavior({
          snapshot,
          host,
          workspace,
          unchangedWorkspace: allowedChanges,
          expectedTotal,
          member: comparisonMember,
          nativeToolsUsed,
          observations,
        });
        for (const observation of observations)
          if (observation.verdict === 'failed') failures.push(observation.detail);
      }
      const success = failures.length === 0;
      const resources = await loadedResourceEvidence(
        runtime,
        sessionId,
        workspace,
        path.join(job.directory, 'guidance'),
      );
      result = {
        success,
        ...(!success ? { failureCategory: 'criteria', failure: failures.join('; ') } : {}),
        toolCalls,
        delegations: snapshot.assignments.filter(
          (assignment) => assignment.memberKey !== team.definition.leaderKey,
        ).length,
        instructions: {
          resources,
          ...(!comparison
            ? {
                effectivePrompt: [...prompts.values()].join('\n\n'),
                promptSha256: hash([...prompts.values()].join('\n\n')),
              }
            : {}),
        },
        limitations: delegate ? [] : ['Selected team cannot delegate to another eligible member.'],
      };
    }
  } catch (error) {
    let resources: Awaited<ReturnType<typeof loadedResourceEvidence>> = [];
    let resourceFailure = false;
    try {
      if (runtime)
        resources = await loadedResourceEvidence(
          runtime,
          sessionId,
          workspace,
          path.join(job.directory, 'guidance'),
        );
    } catch {
      resourceFailure = true;
    }
    const effectivePrompt = [...prompts.values()].join('\n\n');
    result = {
      success: false,
      failureCategory,
      failure: sanitizeEvaluationText(
        error instanceof Error ? error.message : 'Evaluation runtime failed',
      ),
      toolCalls,
      instructions: {
        ...(!comparison
          ? { effectivePrompt, ...(prompts.size ? { promptSha256: hash(effectivePrompt) } : {}) }
          : {}),
        resources,
      },
      ...(resourceFailure
        ? { limitations: ['Loaded-resource capture was incomplete during failure.'] }
        : {}),
    };
  } finally {
    diagnosticSnapshot = captureDiagnostics();
    for (const [operation, cleanup] of [
      ['memory.close', () => memory?.close()],
      ['paseo.close', () => host?.close()],
      ['runtime.close', () => runtime?.close()],
      ['api.close', () => api.close()],
      ['capture.close', () => captureFixture?.close()],
    ] as const) {
      try {
        await cleanup();
      } catch (error) {
        const failure = diagnostics.observe('runtime', {
          kind: 'runtime.error',
          operation,
          error: sanitizeEvaluationText(error instanceof Error ? error.message : 'Cleanup failed'),
        });
        if (failure) {
          telemetry.instant('evaluation.cleanup.error', failure);
          diagnosticSnapshot.runtimeFailures.push(failure);
          diagnosticSnapshot.recentEvents.push(failure);
        }
        cleanupFailed = true;
      }
    }
    waiting?.end();
    span.end();
    for (const current of modelSpans.values()) current.end();
    for (const current of operationSpans.values()) current.end();
    await diagnosticWrites;
    await telemetry.exportTrace();
  }
  let manifests: PaseoComparisonManifest[] = [];
  if (comparison) {
    try {
      manifests = await comparisonManifests(captureDirectory, team.definition.leaderKey);
    } catch {
      cleanupFailed = true;
    }
    if (comparison.mode === 'hosted')
      caseObservation(
        observations,
        'provider-model',
        hostedModelMismatch
          ? false
          : hostedModelVerified && !hostedModelUnverified
            ? true
            : undefined,
        'Every observed response must identify the pinned model to verify hosted model evidence.',
      );
  }
  return {
    ...result,
    ...(tokenUsage.length ? { providerReportedUsage: tokenUsage } : {}),
    ...(hostedModelMismatch
      ? { success: false, failureCategory: 'inference', failure: hostedModelMismatchFailure }
      : cleanupFailed && result.success === true
        ? { success: false, failureCategory: 'runtime', failure: 'Evaluation cleanup failed' }
        : {}),
    diagnostics: diagnosticSnapshot,
    elapsedMs: performance.now() - started,
    trace: JSON.parse(await readFile(path.join(state, 'trace.json'), 'utf8')),
    ...(comparison
      ? { comparison: { arm: comparison.arm, mode: comparison.mode, manifests, observations } }
      : {}),
  };
}

async function loadedResourceEvidence(
  runtime: ReturnType<typeof createRuntime>,
  sessionId: string,
  workspace: string,
  guidance: string,
) {
  const inspections = (await runtime.execute(
    sessionId,
    { kind: 'user' },
    { type: 'guidance.inspect' },
  )) as Array<{ id: string; inspection: GuidanceInspection }>;
  return Promise.all(
    inspections
      .flatMap(({ inspection }) => inspection.resources)
      .map(async (resource) => ({
        ...resource,
        name: path.isAbsolute(resource.name) ? path.basename(resource.name) : resource.name,
        path: resourceIdentity(resource, workspace, guidance),
        ...(resource.loaded ? { sha256: hash(await readFile(resource.path)) } : {}),
      })),
  );
}

if (process.argv[2]) {
  const job = JSON.parse(await readFile(process.argv[2], 'utf8')) as EvaluationJob;
  const output = await executeEvaluationJob(job);
  await writeFile(path.join(job.directory, 'output.json'), JSON.stringify(output), { mode: 0o600 });
}
