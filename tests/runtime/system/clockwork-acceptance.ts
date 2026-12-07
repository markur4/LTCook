import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { GoalRecord } from '../../../runtime/src/core/goal.js';
import { agentBearer } from '../../../runtime/src/integrations/runtime-api.js';
import {
  createPaseoAgentBackend,
  createCheckoutAgent,
  startPaseoHost,
} from '../../../runtime/src/integrations/paseo.js';
import team from '../../../teams/default/src/index.js';
import type {
  AgentBackend,
  PassCheckoutIntent,
  PlanningRecord,
  PlanPassSpec,
  RuntimeActor,
  RuntimeCommand,
  SessionSnapshot,
} from '../../../runtime/src/workflow-api/index.js';
import { acceptFixtureScope } from '../integration/runtime-fixtures.js';

const root = path.resolve(import.meta.dir, '../../..');
const directory = process.argv[2];
if (!directory || process.platform !== 'linux')
  throw new Error('Linux and an isolated test directory are required');
const workspace = path.join(directory, 'workspace');
const passCheckout = path.join(directory, 'pass-checkout');
const followUpCheckout = path.join(directory, 'follow-up-checkout');
const followUpTitle = 'Verify the dependent checkout';
const followUpEvidence = 'follow-up evidence';
const followUpCheck = 'test -s follow-up.txt && cat follow-up.txt';
const deployment = path.join(directory, 'deployment');
const agentHome = path.join(directory, 'pi');
const authHome = path.join(directory, 'auth');
const sessionId = 'clockwork-system';
const secret = 'offline-system-fixture-token';
const requestCounts = new Map<string, number>();
const toolCalls: string[] = [];
const nativeIds = new Map<string, string>();
const checkoutAgents = new Map<string, string[]>();
const passCheckouts = new Map<string, PassCheckoutIntent>();
const reviewedHeads = new Map<string, string>();
const integratedRevisions = new Map<string, string>();
let lifecycleBackend: AgentBackend;
const pauseProbe = 'FIXTURE_PAUSE_PROBE';
const questionProbe = 'FIXTURE_QUESTION_PROBE';
const questionFollowUp = 'FIXTURE_QUESTION_FOLLOW_UP';
const questionAnswer = 'Verify both registered checkouts.';
let independentQuestionWork = false;
let pauseTurn: { wait: Promise<void>; held: boolean } | undefined;
let owner: ChildProcess | undefined;
let cachedSnapshot: SessionSnapshot;
let sequence = 0;
let ownerRestart: Promise<void> | undefined;
const ownerRequests = new Set<Promise<unknown>>();
const pending = new Map<number, { resolve(value: unknown): void; reject(reason: unknown): void }>();
const runtime = {
  snapshot(_sessionId: string): SessionSnapshot {
    return cachedSnapshot;
  },
  async execute(
    _sessionId: string,
    actor: RuntimeActor,
    command: RuntimeCommand,
  ): Promise<unknown> {
    return ownerRequest('execute', { actor, command });
  },
  async close(): Promise<void> {
    if (!owner || owner.exitCode !== null || owner.signalCode !== null) return;
    const child = owner;
    child.send({ kind: 'stop' });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      await once(child, 'exit');
    } finally {
      clearTimeout(timeout);
    }
  },
};
function ownerRequest(kind: string, data: Record<string, unknown> = {}): Promise<unknown> {
  const id = ++sequence;
  const request = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    owner!.send({ kind, id, ...data });
  });
  ownerRequests.add(request);
  void request.then(
    () => ownerRequests.delete(request),
    () => ownerRequests.delete(request),
  );
  return request;
}
let providerError: unknown;
let requests = 0;
let shuttingDown = false;

async function waitFor(label: string, predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 45_000;
  while (true) {
    await ownerRequest('snapshot');
    if (await predicate()) return;
    if (providerError) throw providerError;
    if (Date.now() >= deadline)
      throw new Error(
        `Timed out: ${label}; snapshot=${JSON.stringify(runtime.snapshot(sessionId))}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
function command(command: Record<string, unknown>) {
  return { name: 'ltcook_team', arguments: { command } };
}
async function script(
  model: string,
  messages: unknown[],
): Promise<{ name: string; arguments: unknown } | undefined> {
  const snapshot = runtime.snapshot(sessionId);
  const memberKey = model;
  const latestUser = [...messages]
    .reverse()
    .find((entry) => (entry as { role?: string }).role === 'user');
  const text = JSON.stringify(latestUser ?? null);
  if (memberKey === 'leader' && text.includes(questionProbe)) {
    if (!snapshot.questions?.some(({ requestId }) => requestId === 'clockwork-question')) {
      return command({
        type: 'question.ask',
        question: {
          requestId: 'clockwork-question',
          subject: { kind: 'session' },
          prompt: 'Which registered checkouts should this fixture verify?',
          evidence: 'The exact repositories are available in the workspace.',
          whyNow: 'The answer will delimit the Goal.',
          reason: 'The intended number of checkouts needs a user decision.',
          blocking: false,
          options: [],
        },
      });
    }
    if (!independentQuestionWork) {
      independentQuestionWork = true;
      return command({ type: 'mode.show' });
    }
    return;
  }
  const assignment = [...snapshot.assignments]
    .reverse()
    .find(
      (entry) =>
        entry.memberKey === memberKey &&
        text.includes(`Assignment ID: ${entry.id}.`) &&
        (['sent', 'sending'].includes(entry.status) ||
          (entry.status === 'reported' &&
            snapshot.tasks.some(
              (task) =>
                task.id === entry.taskId &&
                task.requestId?.endsWith(':execution-handoff') &&
                task.status !== 'completed',
            ))),
    );
  const task = snapshot.tasks.find((entry) => entry.id === assignment?.taskId);
  const original = snapshot.tasks.find((entry) => entry.requestId === 'system-original');
  const passId = task?.passId ?? original?.passId;
  const pass = snapshot.passes.find((entry) => entry.id === passId && entry.status === 'running');
  if (!pass) return;
  const followUp = pass.title === followUpTitle;
  const correction = snapshot.tasks.find((entry) => entry.requestId === 'system-correction');
  if (memberKey === 'leader' && text.includes('FIXTURE_CORRECTION') && original && !correction) {
    return command({
      type: 'task.create',
      passId: pass.id,
      requestId: 'system-correction',
      title: 'Repair local fixture',
      description: 'Write repaired.txt',
      acceptance: 'Local verification succeeds',
      assigneeKey: 'senior',
      correctionOfTaskId: original.id,
      verificationRequirements: ['local-check'],
    });
  }
  if (
    memberKey === 'leader' &&
    text.includes('FIXTURE_RETRY') &&
    original?.status === 'failed' &&
    correction?.status === 'completed'
  ) {
    return command({
      type: 'task.retry',
      taskId: original.id,
      requestId: 'system-retry',
      correctionTaskId: correction.id,
    });
  }
  if (!assignment || !task || task.workType !== 'task.execute') return;
  const index = requestCounts.get(assignment.id) ?? 0;
  requestCounts.set(assignment.id, index + 1);
  if (task.requestId?.endsWith(':execution-handoff')) {
    const verificationCount = followUp ? 1 : 2;
    if (followUp && index === 0)
      return command({
        type: 'task.create',
        passId: pass.id,
        requestId: 'system-follow-up',
        title: 'Verify the second checkout',
        description:
          'Copy the tracked baseline to a verification receipt in the dependent checkout',
        acceptance: 'The receipt in the dependent checkout contains the tracked baseline evidence',
        assigneeKey: 'senior',
        verificationRequirements: ['local-check'],
      });
    if (index === 0)
      return command({
        type: 'task.create',
        passId: pass.id,
        requestId: 'system-original',
        title: 'Verify local fixture',
        description: 'Run test -f repaired.txt',
        acceptance: 'A real shell check passes',
        assigneeKey: 'senior',
        verificationRequirements: ['local-check'],
      });
    if (!followUp && index === 1) {
      assert(original);
      return command({
        type: 'task.create',
        passId: pass.id,
        requestId: 'system-dependent',
        title: 'Verify prerequisite result',
        description: 'Check repaired.txt after prerequisite succeeds',
        acceptance: 'Dependency succeeded',
        assigneeKey: 'junior',
        dependencyIds: [original.id],
        verificationRequirements: ['local-check'],
      });
    }
    if (index === verificationCount) {
      const verificationTask = snapshot.tasks.find(
        ({ requestId }) => requestId === (followUp ? 'system-follow-up' : 'system-dependent'),
      );
      assert(verificationTask);
      return command({
        type: 'task.create',
        passId: pass.id,
        phase: 'integration',
        title: 'Integrate the reviewed checkout locally',
        description: 'Merge the reviewed candidate into the fixture target',
        acceptance: 'The reviewed candidate is an ancestor of the local target',
        dependencyIds: [verificationTask.id],
      });
    }
    if (index === verificationCount + 1) {
      const integration = snapshot.tasks.find(
        (candidate) => candidate.passId === pass.id && candidate.phase === 'integration',
      );
      assert(integration);
      return command({
        type: 'task.create',
        passId: pass.id,
        phase: 'cleanup',
        title: 'Retire the integrated checkout',
        description: 'Release the checkout after validating local integration',
        acceptance: 'Core records checkout release and the target merge',
        dependencyIds: [integration.id],
      });
    }
    if (index === verificationCount + 2)
      return command({
        type: 'report.create',
        assignmentId: assignment.id,
        summary: 'Registered execution and delivery Tasks',
        evidence: 'Scheduled verification, reviewed integration, and dependent cleanup',
      });
    if (index === verificationCount + 3)
      return command({ type: 'task.update', taskId: task.id, status: 'completed' });
    return;
  }
  if (task.phase === 'integration' || task.phase === 'cleanup') {
    assert.equal(index, 0, 'Local delivery must not repeat an assignment');
    const checkout = passCheckouts.get(pass.id);
    assert(checkout);
    const target = `refs/heads/${checkout.targetBranch}`;
    if (task.phase === 'integration') {
      const candidate = reviewedHeads.get(pass.id);
      assert(candidate);
      assert(
        snapshot.reviews.some(
          ({ passId, revision, outcome }) =>
            passId === pass.id && revision === pass.revision && outcome === 'accepted',
        ),
      );
      assert.equal(git('rev-parse', `refs/heads/${checkout.branch}`), candidate);
      assert.equal(git('symbolic-ref', 'HEAD'), target);
      assert.equal(git('status', '--porcelain'), '');
      git('merge', '--no-gpg-sign', '--no-ff', '--no-edit', candidate);
      const integrated = git('rev-parse', target);
      git('merge-base', '--is-ancestor', candidate, integrated);
      integratedRevisions.set(pass.id, integrated);
      return command({
        type: 'report.create',
        assignmentId: assignment.id,
        summary: 'The local target contains the reviewed checkout',
        evidence: integrated,
        outcome: 'success',
      });
    }
    const integrated = integratedRevisions.get(pass.id);
    assert(integrated);
    assert.equal(pass.status, 'running');
    assert(snapshot.goal && snapshot.goal.status !== 'completed');
    const report = {
      type: 'report.create',
      assignmentId: assignment.id,
      summary: 'Retired the locally integrated checkout',
      evidence: integrated,
      outcome: 'success',
    } as const;
    await assert.rejects(
      runtime.execute(
        sessionId,
        { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
        report,
      ),
      /Confirm the checkout release/,
    );
    for (const id of checkoutAgents.get(checkout.path) ?? []) {
      await waitFor('checkout agent settles for release', async () => {
        const observed = await lifecycleBackend.inspectLifecycle!(id);
        return (
          observed.state === 'archived' ||
          ((observed.state === 'present' || observed.state === 'closed') &&
            observed.workspaceRoot === checkout.path &&
            !observed.pendingWork)
        );
      });
      if ((await lifecycleBackend.inspectLifecycle!(id)).state !== 'archived')
        await lifecycleBackend.close(id);
      assert.equal((await lifecycleBackend.inspectLifecycle!(id)).state, 'archived');
    }
    await rm(path.join(checkout.path, 'agents/draft-pr/TODO.md'), { force: true });
    git('worktree', 'remove', '--', checkout.path);
    git('branch', '-d', '--', checkout.branch);
    const release = (await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'pass.worktree.release',
        passId: pass.id,
        integratedRevision: integrated,
      },
    )) as { state: string; integratedRevision: string };
    assert.equal(release.state, 'released');
    assert.equal(release.integratedRevision, integrated);
    return command(report);
  }
  const localCheck = followUp ? followUpCheck : 'test -f repaired.txt && cat repaired.txt';
  const localEvidence = followUp ? followUpEvidence : 'repaired';
  const latestToolResult = () =>
    JSON.stringify(
      [...messages].reverse().find((entry) => (entry as { role?: string }).role === 'tool') ?? null,
    );
  if (task.phase === 'review') {
    if (index === 0) {
      const checkout = passCheckouts.get(pass.id);
      assert(checkout);
      const file = followUp ? 'follow-up.txt' : 'repaired.txt';
      git('-C', checkout.path, 'add', '--', file);
      git('-C', checkout.path, 'commit', '--no-gpg-sign', '-m', pass.title);
      reviewedHeads.set(pass.id, git('-C', checkout.path, 'rev-parse', 'HEAD'));
      return { name: 'bash', arguments: { command: localCheck } };
    }
    if (index === 1) {
      assert(
        latestToolResult().includes(localEvidence),
        'Independent reviewer must observe the checkout evidence',
      );
      return command({
        type: 'review.create',
        passId: pass.id,
        assignmentId: assignment.id,
        revision: pass.revision,
        outcome: 'accepted',
        summary: 'Independent reviewer ran the local check and inspected the complete Pass.',
      });
    }
    return;
  }
  const attempt = snapshot.assignments.filter((entry) => entry.taskId === task.id).length;
  const failed = task.requestId === 'system-original' && attempt === 1;
  if (index === 0)
    return {
      name: 'bash',
      arguments: {
        command:
          task.requestId === 'system-correction'
            ? "printf 'repaired\\n' > repaired.txt && test -s repaired.txt && cat repaired.txt"
            : task.requestId === 'system-follow-up'
              ? `test -s repaired.txt && cp baseline.txt follow-up.txt && ${localCheck}`
              : localCheck,
      },
    };
  if (index === 1) {
    const toolResult = latestToolResult();
    assert(
      toolResult.includes(failed ? 'code 1' : localEvidence),
      `Unexpected native verification output: ${toolResult}`,
    );
    return command({
      type: 'report.create',
      assignmentId: assignment.id,
      summary: failed ? 'Missing local file' : 'Local verification passed',
      evidence: 'Native Pi bash tool executed the fixture command',
      outcome: failed ? 'failure' : 'success',
      verification: [
        {
          requirement: 'local-check',
          result: failed ? 'failed' : 'passed',
          evidence: failed ? 'test -f repaired.txt exited 1' : `Verified ${localEvidence}`,
        },
      ],
    });
  }
}

await mkdir(workspace, { recursive: true });
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Clockwork', '-c', 'user.email=fixture@example.test', ...args],
    { cwd: workspace, encoding: 'utf8', stdio: 'pipe' },
  ).trim();
git('init', '-b', 'main');
await writeFile(path.join(workspace, 'baseline.txt'), `${followUpEvidence}\n`);
git('add', 'baseline.txt');
git('commit', '--no-gpg-sign', '-m', 'Clockwork fixture');
const startRevision = git('rev-parse', 'HEAD');
await mkdir(path.join(deployment, 'app/node_modules/.bin'), { recursive: true });
await mkdir(agentHome, { recursive: true });
await mkdir(authHome, { recursive: true });
const launcher = path.join(deployment, 'app/node_modules/.bin/ltcook-pi');
await writeFile(
  launcher,
  `#!/bin/sh\nexec ${JSON.stringify(process.env.LTCOOK_TEST_NODE ?? 'node')} ${JSON.stringify(path.join(root, 'runtime/dist/integrations/pi-rpc.js'))} "$@"\n`,
);
await chmod(launcher, 0o755);
const provider = createServer(async (request, response) => {
  try {
    assert(
      request.url?.endsWith('/chat/completions'),
      `Unexpected provider request: ${request.url}`,
    );
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body) as { model: string; messages: unknown[] };
    requests += 1;
    if (shuttingDown) {
      response.writeHead(503).end('Fixture stopping');
      return;
    }
    // > Keep real native model continuations pending while the owner restarts.
    while (ownerRestart) await ownerRestart;
    await ownerRequest('snapshot');
    const action = await script(input.model, input.messages);
    const heldTurn = pauseTurn;
    const latestUser = input.messages.findLast(
      (message) => (message as { role?: string }).role === 'user',
    );
    if (JSON.stringify(latestUser ?? null).includes(questionFollowUp)) {
      const system = input.messages.find(
        (message) => (message as { role?: string }).role === 'system',
      );
      assert(
        JSON.stringify(system).includes(questionAnswer),
        'Pi receives the confirmed shared answer',
      );
    }
    if (
      heldTurn &&
      input.model === 'leader' &&
      JSON.stringify(latestUser ?? null).includes(pauseProbe)
    ) {
      assert(!action, 'The pause probe must remain a read-only conversation');
      const system = input.messages.find(
        (message) => (message as { role?: string }).role === 'system',
      );
      assert.match(JSON.stringify(system), /LTCook Session Mode: ltcook-goal/);
      assert.match(JSON.stringify(system), /Follow the authorized Goal and Plan/);
      heldTurn.held = true;
      await heldTurn.wait;
    }
    if (action) toolCalls.push(action.name);
    const id = `fixture-${requests}`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: unknown, finish_reason: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    send({ role: 'assistant' });
    if (action)
      send({
        tool_calls: [
          {
            index: 0,
            id,
            type: 'function',
            function: { name: action.name, arguments: JSON.stringify(action.arguments) },
          },
        ],
      });
    else send({ content: 'Fixture turn complete.' });
    send({}, action ? 'tool_calls' : 'stop');
    response.end('data: [DONE]\n\n');
  } catch (error) {
    providerError = error;
    response.writeHead(500).end('Scripted fixture failed');
  }
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const address = provider.address();
assert(address && typeof address !== 'string');
await writeFile(
  path.join(agentHome, 'models.json'),
  JSON.stringify({
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: 'openai-completions',
        apiKey: 'fake-local-key',
        models: team.definition.members.map((member) => ({
          id: member.key,
          name: member.name,
          contextWindow: 32768,
          maxTokens: 4096,
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        })),
      },
    },
  }),
);
async function freePort(): Promise<number> {
  const server = createSocketServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
process.env.LTCOOK_PI_AUTH_DIR = authHome;
process.env.PI_CODING_AGENT_DIR = agentHome;
process.env.PI_OFFLINE = '1';
const apiListen = `127.0.0.1:${await freePort()}`;
const endpoint = `http://${apiListen}`;
let host: Awaited<ReturnType<typeof startPaseoHost>> | undefined;
let shutdown: Promise<void> | undefined;
function cleanup(): Promise<void> {
  shutdown ??= (async () => {
    shuttingDown = true;
    const failures: unknown[] = [];
    for (const operation of [
      () => host?.close(),
      () =>
        new Promise<void>((resolve, reject) =>
          provider.close((error) => (error ? reject(error) : resolve())),
        ),
      () => runtime.close(),
    ]) {
      try {
        await operation();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Native fixture cleanup failed');
  })();
  return shutdown;
}
process.once('SIGTERM', () => {
  void cleanup().finally(() => process.exit(143));
});
try {
  host = await startPaseoHost({
    node: process.env.LTCOOK_TEST_NODE ?? 'node',
    home: path.join(deployment, 'paseo'),
    deploymentRoot: deployment,
    listen: '127.0.0.1:0',
    runtimeApiUrl: endpoint,
    userToken: secret,
    pluginDirectory: path.join(root, 'runtime/src/paseo-plugin'),
  });
  assert.match(host.listen, /^127\.0\.0\.1:[1-9]\d*$/);
  const native = host.api;
  // > Observe real Paseo lifecycles while keeping the fixture's scripted provider launch.
  lifecycleBackend = await createPaseoAgentBackend({
    api: native,
    listProviderSubagents: host.listProviderSubagents,
    python: 'python3',
    runtimeApiUrl: endpoint,
    piHome: agentHome,
    extensionPath: path.join(root, 'runtime/dist/integrations/pi-extension.js'),
    appNodeModules: path.join(root, 'node_modules'),
    deploymentNode: process.env.LTCOOK_TEST_NODE ?? 'node',
    browserAvailable: false,
    identity: (id) => ({ token: agentBearer(secret, id), agentId: id }),
  });
  const backend: AgentBackend = {
    async list() {
      return (await native.agents.list()).entries.map(({ agent }) => ({
        id: agent.id,
        status: agent.status ?? 'unknown',
      }));
    },
    async create(options) {
      const id = randomUUID();
      if (options.passId) {
        const prior = checkoutAgents.get(options.workspaceRoot) ?? [];
        checkoutAgents.set(options.workspaceRoot, [...prior, id]);
      } else {
        nativeIds.set(options.member.key, id);
      }
      const parent = options.parentAgentId ?? options.leaderAgentId;
      const agent = await createCheckoutAgent(
        native,
        {
          agentId: id,
          idempotencyKey: id,
          cwd: options.workspaceRoot,
          title: options.member.name,
          ...(parent ? { parent } : {}),
          config: { provider: `pi/fixture/${options.member.key}`, thinkingOptionId: 'off' },
          env: {
            ...process.env,
            HOME: directory,
            PI_CODING_AGENT_DIR: agentHome,
            PI_OFFLINE: '1',
            LTCOOK_PI_AUTH_DIR: authHome,
            LTCOOK_TEAM: 'default',
            LTCOOK_MEMBER_KEY: options.member.key,
            LTCOOK_NATIVE_AGENT_ID: id,
            LTCOOK_SESSION: sessionId,
            LTCOOK_SESSION_ID: sessionId,
            LTCOOK_TEAM_ID: team.definition.id,
            LTCOOK_TEAM_INSTANCE_ID: options.teamInstanceId,
            LTCOOK_GUIDANCE_DIR: path.join(directory, 'guidance'),
            LTCOOK_RUNTIME_API_URL: endpoint,
            LTCOOK_AGENT_API_TOKEN: agentBearer(secret, id),
            LTCOOK_API_TOKEN: '',
            LTCOOK_READONLY: options.member.readOnly ? '1' : '0',
            LTCOOK_BROWSER_ENABLED: 'false',
            ...(options.passId ? { LTCOOK_PASS_WORKTREE: options.workspaceRoot } : {}),
          },
          labels: {
            'ltcook.session': sessionId,
            'ltcook.team-instance': options.teamInstanceId,
            'ltcook.team': team.definition.id,
            'ltcook.member': options.member.key,
          },
        },
        Boolean(options.passId),
      );
      return { id: agent.id, status: agent.status ?? 'unknown', workspaceRoot: agent.cwd };
    },
    async inspect(id) {
      const result = await native.agents.ref(id).refresh();
      return result
        ? { id, status: result.agent.status ?? 'unknown', workspaceRoot: result.agent.cwd }
        : null;
    },
    inspectLifecycle: lifecycleBackend.inspectLifecycle,
    async send(id, message) {
      await native.agents.ref(id).send(message);
    },
    async close(id) {
      await native.agents.ref(id).archive();
    },
  };
  async function startOwner(): Promise<void> {
    const child = fork(
      path.join(root, 'tests/runtime/system/clockwork-owner.ts'),
      [directory, apiListen],
      { execPath: process.execPath, cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] },
    );
    owner = child;
    const unsubscribe = lifecycleBackend.subscribeLifecycle?.((nativeAgentId, turn) => {
      if (child.connected) child.send({ kind: 'backend-lifecycle', nativeAgentId, turn });
    });
    if (unsubscribe) child.once('exit', unsubscribe);
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        for (const request of pending.values())
          request.reject(new Error(`Runtime owner exited (${code}, ${signal})`));
        pending.clear();
        if (code !== 0) reject(new Error(`Runtime owner startup failed (${code}, ${signal})`));
      });
      child.on(
        'message',
        (message: {
          kind: string;
          id: number;
          method?: keyof AgentBackend;
          args?: unknown[];
          value?: unknown;
          error?: string;
          snapshot?: SessionSnapshot;
        }) => {
          if (message.snapshot) cachedSnapshot = message.snapshot;
          if (message.kind === 'ready') resolve();
          else if (message.kind === 'owner-result') {
            const request = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) request?.reject(new Error(message.error));
            else request?.resolve(message.value);
          } else if (message.kind === 'backend') {
            const method = backend[message.method!] as (...args: unknown[]) => Promise<unknown>;
            void method(...message.args!).then(
              (value) => child.send({ kind: 'backend-result', id: message.id, value }),
              (error: unknown) =>
                child.send({ kind: 'backend-result', id: message.id, error: String(error) }),
            );
          }
        },
      );
    });
  }
  await startOwner();
  await waitFor('native Leader ready for Goal registration', async () => {
    const leaderId = nativeIds.get('leader');
    if (!leaderId) return false;
    const leader = await backend.inspect(leaderId);
    return leader !== null && ['ready', 'idle'].includes(leader.status);
  });
  const user = { kind: 'user' } as const;
  const nativeLeader = nativeIds.get('leader')!;
  await backend.send(nativeLeader, questionProbe);
  const clockworkQuestion = () =>
    runtime
      .snapshot(sessionId)
      .questions?.find(({ requestId }) => requestId === 'clockwork-question');
  await waitFor('the native Leader continues while the Question is pending', async () => {
    const native = await backend.inspect(nativeLeader);
    return (
      independentQuestionWork &&
      clockworkQuestion()?.status === 'pending' &&
      native?.status === 'idle'
    );
  });
  assert.equal(runtime.snapshot(sessionId).planning.length, 0);
  const pendingQuestion = clockworkQuestion()!;
  await runtime.execute(sessionId, user, {
    type: 'question.answer',
    questionId: pendingQuestion.id,
    expectedRevision: pendingQuestion.revision,
    answer: { kind: 'text', text: questionAnswer },
  });
  await backend.send(nativeLeader, questionFollowUp);
  await waitFor('the native Leader acknowledges the confirmed answer', async () => {
    const question = clockworkQuestion();
    const native = await backend.inspect(nativeLeader);
    return (
      question?.status === 'answered' && Boolean(question.deliveredAt) && native?.status === 'idle'
    );
  });
  const goal = (await runtime.execute(sessionId, user, {
    type: 'goal.register',
    title: 'Verify two dependent Passes offline',
    strategy: { kind: 'sequential' },
    requiredEvidence: [
      { passKey: 'repair', verification: 'local-check', result: 'passed' },
      { passKey: 'follow-up', verification: 'local-check', result: 'passed' },
    ],
  })) as GoalRecord;
  const readGoal = async () =>
    (await runtime.execute(sessionId, user, {
      type: 'goal.show',
      goalId: goal.id,
    })) as GoalRecord;
  assert.equal(goal.status, 'preparing');
  const passSpecs: PlanPassSpec[] = [
    {
      key: 'repair',
      title: 'Repair and verify the fixture',
      repositories: [
        {
          root: workspace,
          checkout: {
            kind: 'create',
            path: passCheckout,
            branch: 'clockwork/verified',
            startRevision,
            targetBranch: 'main',
          },
        },
      ],
    },
    {
      key: 'follow-up',
      title: followUpTitle,
      dependsOn: ['repair'],
      repositories: [
        {
          root: workspace,
          baseFromPass: 'repair',
          checkout: {
            kind: 'create',
            path: followUpCheckout,
            branch: 'clockwork/follow-up',
            startRevision,
            targetBranch: 'main',
          },
        },
      ],
    },
  ];
  const designPath = path.join(
    runtime.snapshot(sessionId).documentsDirectory,
    'designs',
    'Design-2026_11_14-00_00-system.md',
  );
  await mkdir(path.dirname(designPath), { recursive: true });
  await writeFile(designPath, '# Design\nVerify the local fixture through scheduled agents.\n');
  const plan = (await runtime.execute(
    sessionId,
    { kind: 'user' },
    { type: 'planning.start', designPath, title: 'Offline system acceptance', goalId: goal.id },
  )) as PlanningRecord;
  await acceptFixtureScope(runtime, sessionId, plan);
  await writeFile(
    plan.plan.path,
    '# Plan\nRepair and verify the first checkout, then verify the dependent checkout.\n',
  );
  // > Setup uses the public planning contract; execution results below come only from real Pi tools.
  for (let stage = 0; stage < 2; stage++) {
    const record = runtime.snapshot(sessionId).planning[0]!;
    const assignment = runtime
      .snapshot(sessionId)
      .assignments.find((entry) => entry.id === record.assignmentId)!;
    await waitFor('planning agent idle', () => requests > stage);
    await runtime.execute(
      sessionId,
      { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
      {
        type: 'planning.submit',
        planId: plan.id,
        assignmentId: assignment.id,
        summary: 'Fixture Plan prepared',
        evidence: plan.plan.path,
        ...(stage
          ? {
              passSpecs,
              coverage: (
                ['intent', 'design', 'scope', 'implementation', 'verification', 'delivery'] as const
              ).map((topic) => ({
                topic,
                disposition: 'Resolved' as const,
                detail: 'Explicit fixture scope',
                evidence: {
                  kind: 'standing-policy' as const,
                  reference: 'Clockwork acceptance policy',
                },
              })) as NonNullable<Extract<RuntimeCommand, { type: 'planning.submit' }>['coverage']>,
            }
          : {}),
      },
    );
  }
  for (const decision of runtime.snapshot(sessionId).decisions)
    await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'decision.answer',
        planId: plan.id,
        decisionId: decision.id,
        answer: 'Explicit offline fixture authorization',
      },
    );
  const displayed = (await runtime.execute(sessionId, user, {
    type: 'planning.show',
    planId: plan.id,
  })) as PlanningRecord;
  const presented = displayed.presented;
  assert(presented?.id && presented.goal);
  assert.equal(presented.goal.id, goal.id);
  assert.equal((await readGoal()).planId, plan.id);
  const approved = (await runtime.execute(sessionId, user, {
    type: 'planning.approve',
    planId: plan.id,
    presentationId: presented.id,
    revision: presented.revision,
    goal: {
      goalId: goal.id,
      expectedVersion: (await readGoal()).version,
      revision: presented.goal.revision,
    },
  })) as PlanningRecord;
  assert(approved.passIds?.length === 2);
  assert.equal((await readGoal()).approvedRevision, presented.goal.revision);
  assert.equal(runtime.snapshot(sessionId).sessionMode?.mode, 'ltcook-goal');
  const [firstPass, secondPass] = approved.passIds;
  assert(firstPass && secondPass);
  passCheckouts.set(firstPass, passSpecs[0]!.repositories[0]!.checkout);
  passCheckouts.set(secondPass, passSpecs[1]!.repositories[0]!.checkout);
  const assertSecondPassPending = () => {
    const snapshot = runtime.snapshot(sessionId);
    assert.equal(snapshot.passes.find(({ id }) => id === secondPass)?.status, 'pending');
    assert(!snapshot.tasks.some(({ passId }) => passId === secondPass));
  };
  await waitFor('failed prerequisite', () =>
    runtime
      .snapshot(sessionId)
      .tasks.some((entry) => entry.requestId === 'system-original' && entry.status === 'failed'),
  );
  assert(
    !runtime
      .snapshot(sessionId)
      .assignments.some(
        (entry) =>
          entry.taskId ===
          runtime.snapshot(sessionId).tasks.find((task) => task.requestId === 'system-dependent')
            ?.id,
      ),
  );
  assertSecondPassPending();
  const leaderId = nativeIds.get('leader')!;
  await backend.send(leaderId, 'FIXTURE_CORRECTION');
  await waitFor('correction completed and base Leader idle', async () => {
    const corrected = runtime
      .snapshot(sessionId)
      .tasks.some(
        ({ requestId, status }) => requestId === 'system-correction' && status === 'completed',
      );
    if (!corrected) return false;
    const observed = await lifecycleBackend.inspectLifecycle!(leaderId);
    return observed.state === 'present' && !observed.pendingWork;
  });

  // > A scoped agent's grant ends when it reports. Hold an independent Leader reply instead.
  let settlePauseTurn!: () => void;
  pauseTurn = {
    held: false,
    wait: new Promise<void>((resolve) => {
      settlePauseTurn = resolve;
    }),
  };
  try {
    await backend.send(leaderId, pauseProbe);
    await waitFor('read-only Leader turn reaches the provider', () => pauseTurn?.held === true);
    const mode = runtime.snapshot(sessionId).sessionMode;
    assert(mode?.mode === 'ltcook-goal');
    const leave = {
      type: 'mode.set',
      mode: 'chat',
      expectedRevision: mode.revision,
    } as const;
    const selection = await runtime.execute(sessionId, user, leave);
    assert.equal(runtime.snapshot(sessionId).sessionMode?.mode, 'ltcook-goal');
    const pausing = await readGoal();
    assert.equal(pausing.status, 'pausing');
    assert.deepEqual(await runtime.execute(sessionId, user, leave), selection);
    assert.equal((await readGoal()).version, pausing.version);
  } finally {
    pauseTurn = undefined;
    settlePauseTurn();
  }
  await waitFor(
    'Goal paused and No Mode selected at native quiescence',
    async () =>
      runtime.snapshot(sessionId).sessionMode?.mode === 'no-mode' &&
      (await readGoal()).status === 'paused',
  );
  assertSecondPassPending();
  const before = runtime.snapshot(sessionId);
  let releaseOwner!: () => void;
  ownerRestart = new Promise<void>((resolve) => {
    releaseOwner = resolve;
  });
  try {
    await Promise.all([...ownerRequests]);
    await runtime.close();
    const previousOwnerPid = owner!.pid;
    await startOwner();
    assert.notEqual(owner!.pid, previousOwnerPid);
  } finally {
    ownerRestart = undefined;
    releaseOwner();
  }
  assert.equal(runtime.snapshot(sessionId).session.id, before.session.id);
  assert.deepEqual(
    runtime.snapshot(sessionId).assignments.map(({ id }) => id),
    before.assignments.map(({ id }) => id),
  );
  const paused = await readGoal();
  assert.equal(paused.status, 'paused');
  assert.equal(runtime.snapshot(sessionId).sessionMode?.mode, 'no-mode');
  assertSecondPassPending();
  const resume = {
    type: 'mode.action',
    expectedRevision: runtime.snapshot(sessionId).sessionMode!.revision,
    action: { name: 'resume-goal', goalId: goal.id, expectedVersion: paused.version },
  } as const;
  const resumed = await runtime.execute(sessionId, user, resume);
  assert.deepEqual(await runtime.execute(sessionId, user, resume), resumed);
  assert.equal(runtime.snapshot(sessionId).sessionMode?.mode, 'ltcook-goal');
  await backend.send(nativeIds.get('leader')!, 'FIXTURE_RETRY');
  await waitFor('first Pass completes reviewed integration and cleanup', () =>
    runtime
      .snapshot(sessionId)
      .passes.some(({ id, status }) => id === firstPass && status === 'completed'),
  );
  await waitFor(
    'dependent Pass completes reviewed integration and the Goal completes',
    async () =>
      runtime
        .snapshot(sessionId)
        .passes.some(({ id, status }) => id === secondPass && status === 'completed') &&
      (await readGoal()).status === 'completed',
  );
  const result = runtime.snapshot(sessionId);
  assert.equal(
    result.approvals.filter(
      ({ scope, decision }) =>
        scope.action === 'plan.execute' && scope.resourceId === plan.id && decision === 'approved',
    ).length,
    1,
  );
  const followUpTask = result.tasks.find(({ requestId }) => requestId === 'system-follow-up');
  assert(followUpTask?.passId === secondPass);
  const followUpAssignments = result.assignments.filter(({ taskId }) => taskId === followUpTask.id);
  assert.equal(followUpAssignments.length, 1);
  assert(
    result.reports.some(
      ({ assignmentId, verification }) =>
        assignmentId === followUpAssignments[0]?.id &&
        verification?.some(
          ({ requirement, result }) => requirement === 'local-check' && result === 'passed',
        ),
    ),
  );
  assert.equal(await readFile(path.join(workspace, 'repaired.txt'), 'utf8'), 'repaired\n');
  assert.equal(
    await readFile(path.join(workspace, 'follow-up.txt'), 'utf8'),
    `${followUpEvidence}\n`,
  );
  for (const checkout of [passCheckout, followUpCheckout])
    await assert.rejects(readFile(path.join(checkout, '.git'), 'utf8'), { code: 'ENOENT' });
  assert.equal(
    git('worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree ')).length,
    1,
  );
  assert.equal(git('branch', '--list', 'clockwork/*'), '');
  assert.equal(git('rev-parse', 'main'), integratedRevisions.get(secondPass));
  git('merge-base', '--is-ancestor', integratedRevisions.get(firstPass)!, 'main');
  for (const passId of [firstPass, secondPass]) {
    const integration = result.tasks.find(
      (task) => task.passId === passId && task.phase === 'integration',
    );
    const cleanup = result.tasks.find((task) => task.passId === passId && task.phase === 'cleanup');
    assert(integration?.status === 'completed' && cleanup?.status === 'completed');
    assert(cleanup.dependencyIds?.includes(integration.id));
    const revision = result.passes.find(({ id }) => id === passId)?.revision;
    assert(
      result.reviews.some(
        (review) =>
          review.passId === passId &&
          review.revision === revision &&
          review.kind === 'independent' &&
          review.outcome === 'accepted',
      ),
    );
  }
  assert.equal(
    result.assignments.filter(
      (entry) =>
        entry.taskId === result.tasks.find((task) => task.requestId === 'system-original')?.id,
    ).length,
    2,
  );
  assert(toolCalls.filter((name) => name === 'bash').length >= 5);
  assert(toolCalls.includes('ltcook_team'));
  console.log(
    JSON.stringify({
      result: 'passed',
      providerRequests: requests,
      toolCalls: toolCalls.length,
      nativeAgents: nativeIds.size,
      goal: 'Completed both approved Passes after pause, restart, and resume',
      restart: 'Runtime owner process restarted with native agents retained',
    }),
  );
} finally {
  await cleanup();
}
