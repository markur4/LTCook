import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildAgentDeepLinkRoute } from '@getpaseo/protocol/agent-deep-link';
import team from '@ltcook/team-default-minimal';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { SessionWorktrees } from '../../../runtime/src/integrations/session-worktrees.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';
import type { PassWorktreeResolution } from '../../../runtime/src/workflow-api/index.js';
import { FakeAgents } from '../integration/runtime-fixtures.js';
import { startPaseoHost } from '../../../runtime/src/integrations/paseo.js';

const root = path.resolve(import.meta.dir, '../../..');
const directory = process.argv[2];
assert(directory && process.platform === 'linux', 'Isolated Linux fixture directory required');
const guidance = path.join(directory, 'guidance');
const gitWorkspace = path.join(directory, 'repository');
const deployment = path.join(directory, 'deployment');
const piHome = path.join(directory, 'pi');
const node = process.env.LTCOOK_TEST_NODE ?? 'node';
const run = promisify(execFile);
const browserSession = `ltcook-worktrees-${randomUUID()}`;
const secret = 'offline-worktree-system-token';
const environment = {
  ...process.env,
  PI_CODING_AGENT_DIR: piHome,
  LTCOOK_PI_AUTH_DIR: path.join(directory, 'auth'),
  PI_OFFLINE: '1',
};

async function browser(...args: string[]): Promise<string> {
  const result = await run(
    node,
    [
      path.join(root, 'node_modules/agent-browser/bin/agent-browser.js'),
      '--session',
      browserSession,
      ...args,
    ],
    { timeout: 30_000, maxBuffer: 2_000_000 },
  );
  return result.stdout;
}

async function clickButton(name: string): Promise<void> {
  await browser('find', 'role', 'button', 'click', '--name', name, '--exact');
}

await Promise.all([mkdir(gitWorkspace), mkdir(deployment), mkdir(piHome), mkdir(guidance)]);
await writeFile(
  path.join(piHome, 'models.json'),
  JSON.stringify({
    providers: {
      fixture: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        apiKey: 'fake-local-key',
        models: [{ id: 'test', name: 'Offline startup fixture' }],
      },
    },
  }),
);
await run('git', ['init', '-b', 'main'], { cwd: gitWorkspace });
await run(
  'git',
  [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--allow-empty',
    '--no-gpg-sign',
    '-m',
    'Fixture',
  ],
  { cwd: gitWorkspace },
);

const socket = createServer();
await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
const address = socket.address();
await new Promise<void>((resolve) => socket.close(() => resolve()));
assert(address && typeof address !== 'string');
const listen = `127.0.0.1:${address.port}`;
const endpoint = `http://${listen}`;
const agents = new FakeAgents();
const runtime = createRuntime({ databasePath: ':memory:', agents, team });
const assigned = new Map<string, Extract<PassWorktreeResolution, { kind: 'assigned' }>>();
const worktrees = new SessionWorktrees(process.env.PATH ?? '', () => ({
  managedSessionForAgent: (id) => runtime.managedSessionForAgent(id),
  snapshot: (id) => runtime.snapshot(id),
  async resolvePassWorktree(sessionId, agentId) {
    return (
      assigned.get(agentId) ?? {
        kind: 'original',
        path: runtime.snapshot(sessionId).session.workspaceRoot,
      }
    );
  },
}));
function createApi() {
  const activation = new SessionActivation(environment);
  activation.setWorkspaceActivator(({ sessionId, workspaceRoot, teamSelection, leaderAgentId }) =>
    runtime.openSession({ id: sessionId, workspaceRoot, teamSelection, leaderAgentId }),
  );
  const instance = new RuntimeApi(runtime, secret, listen, activation, environment, undefined, {
    worktrees,
  });
  instance.setPrepareSessionHandler(async (options, nativeAgentId) => ({
    env: {
      LTCOOK_NATIVE_AGENT_ID: nativeAgentId,
      LTCOOK_SESSION_ID: options.sessionId,
      LTCOOK_MEMBER_KEY: options.member.key,
      LTCOOK_GUIDANCE_DIR: guidance,
      LTCOOK_AGENT_API_TOKEN: agentBearer(secret, nativeAgentId),
      LTCOOK_RUNTIME_API_URL: endpoint,
    },
  }));
  return instance;
}
let api = createApi();
let apiListening = false;
await api.listen();
apiListening = true;
let host: Awaited<ReturnType<typeof startPaseoHost>> | undefined;
try {
  host = await startPaseoHost({
    node,
    home: path.join(deployment, 'paseo'),
    deploymentRoot: deployment,
    listen: '127.0.0.1:0',
    runtimeApiUrl: endpoint,
    userToken: secret,
    pluginDirectory: path.join(root, 'runtime/dist/paseo-plugin'),
    environment,
    piCommand: path.join(root, 'runtime/dist/integrations/pi-rpc.js'),
  });
  const gitCheckout = await host.api.workspaces.open(gitWorkspace);
  const created = await Promise.all(
    ['first', 'second'].map(async (name) => {
      const agent = await gitCheckout.agents.create({
        title: `Worktree fixture ${name}`,
        config: { provider: 'pi/fixture/test' },
        env: environment,
      });
      agents.agents.set(agent.id, { id: agent.id, status: 'ready', workspaceRoot: gitWorkspace });
      return { name, agent, checkout: path.join(directory, `changes-${name}`) };
    }),
  );
  const [first, second] = created;
  assert(first && second);
  for (const { name, agent, checkout } of created) {
    await run('git', ['worktree', 'add', '-b', `changes/${name}`, checkout], {
      cwd: gitWorkspace,
    });
    await writeFile(
      path.join(checkout, `${name}-session.txt`),
      name === 'first' ? 'First worktree\n' : 'Second worktree\nwith\nfour\nlines\n',
    );
    const { identity } = await openRepositoryWorkspace(checkout);
    assigned.set(agent.id, {
      kind: 'assigned',
      passId: `fixture-${name}`,
      path: checkout,
      identity,
      branch: `changes/${name}`,
      repositoryRoot: gitWorkspace,
    });
  }
  const extraFile = path.join(first.checkout, 'first-extra.txt');
  await writeFile(extraFile, 'Another change in the first worktree\n');
  const status = await fetch(`http://${host.listen}/api/status`);
  assert.equal(status.status, 200);
  const { serverId } = (await status.json()) as { serverId: string };
  assert(serverId);
  await browser('set', 'viewport', '1440', '1000');
  await browser('open', `http://${host.listen}`);
  await browser('wait', '--text', 'New workspace');
  for (const { name, agent } of [second, first]) {
    await browser(
      'open',
      `http://${host.listen}${buildAgentDeepLinkRoute({ serverId, agentId: agent.id })}`,
    );
    await browser('wait', '--text', `Worktree fixture ${name}`);
  }
  await browser('wait', '--text', 'Recent conversation activity');
  const report = await fetch(`${endpoint}/v1/session/worktrees`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ nativeAgentId: first.agent.id, workspaceRoot: gitWorkspace }),
  });
  assert.equal(report.status, 200);
  const reportSnapshot = await report.json();
  assert.equal(reportSnapshot.resolution.kind, 'assigned');
  assert.equal(reportSnapshot.resolution.path, first.checkout);
  assert.equal(reportSnapshot.resolution.branch, 'changes/first');
  const badge = '[data-testid="composer-diff-stat-pill"]';
  const assertBadge = async (additions: number) => {
    const expected = new RegExp(`\\+${additions}\\s*-0`);
    await browser(
      'wait',
      '--fn',
      `${expected}.test(document.querySelector(${JSON.stringify(badge)})?.textContent ?? '')`,
    );
    assert.match(await browser('get', 'text', badge), expected);
  };
  await assertBadge(2);
  await browser('click', badge);
  const worktreePicker = '[data-testid="changes-worktree-picker"]';
  const waitForFile = (name: string) => browser('wait', `[aria-label^="${name}-session.txt,"]`);
  const firstFile = '[aria-label^="first-session.txt,"][aria-expanded]';
  const secondFile = '[aria-label^="second-session.txt,"][aria-expanded]';
  const extraCollapsed = '[aria-label^="first-extra.txt,"][aria-expanded="false"]';
  const openTree = () => browser('click', '[data-testid="workspace-tab-changes_tree"]');
  const closeWorkingDiff = async () => {
    const close = '[data-testid^="workspace-working-diff-close-"]';
    await browser('eval', `document.querySelector(${JSON.stringify(close)})?.click()`);
    await browser('wait', close, '--state', 'detached');
  };
  await browser('wait', `${firstFile}[aria-expanded="false"]`);
  await clickButton('Worktree fixture first');
  await closeWorkingDiff();
  await openTree();
  await browser('wait', worktreePicker);
  await browser('wait', `${firstFile}[aria-expanded="false"]`);
  await browser('wait', extraCollapsed);
  await browser('click', firstFile);
  await browser('wait', `${firstFile}[aria-expanded="true"]`);
  await browser('wait', extraCollapsed);
  await browser('click', worktreePicker);
  await browser('find', 'text', 'changes/second', 'click', '--exact');
  await browser('wait', `${secondFile}[aria-expanded="false"]`);
  await clickButton('Worktree fixture first');
  await assertBadge(4);
  await browser('click', badge);
  await browser('wait', `${secondFile}[aria-expanded="false"]`);
  await clickButton('Worktree fixture first');
  await closeWorkingDiff();
  await openTree();
  await browser('click', worktreePicker);
  await browser('find', 'text', 'Original checkout', 'click', '--exact');
  await browser('wait', '[data-testid="changes-branch-switcher"]');
  await clickButton('Worktree fixture second');
  await waitForFile('second');
  await clickButton('Worktree fixture first');
  await browser('wait', '[data-testid="changes-branch-switcher"]');
  await browser('click', worktreePicker);
  await browser('find', 'text', 'Follow session', 'click', '--exact');
  await browser('wait', `${firstFile}[aria-expanded="false"]`);
  await clickButton('Worktree fixture first');
  await assertBadge(2);
  await openTree();
  const committedReview = 'committed-review.txt';
  await writeFile(path.join(first.checkout, committedReview), 'Committed\nfor\nreview\n');
  await run('git', ['add', '--', committedReview], { cwd: first.checkout });
  await run(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--no-gpg-sign',
      '-m',
      'Fixture review commit',
    ],
    { cwd: first.checkout },
  );
  const selectDiffMode = async (mode: 'committed' | 'uncommitted') => {
    await browser('click', '[data-testid="changes-diff-status-trigger"]');
    await browser('click', `[data-testid="changes-diff-mode-${mode}"]`);
  };
  await selectDiffMode('committed');
  await assertBadge(3);
  await browser('click', badge);
  await browser('wait', `[aria-label^="${committedReview},"]`);
  await browser('wait', firstFile, '--state', 'hidden');
  await clickButton('Worktree fixture first');
  await closeWorkingDiff();
  await openTree();
  await selectDiffMode('uncommitted');
  await assertBadge(2);
  await api.close();
  apiListening = false;
  await browser('wait', '--text', 'Checkout selection is stale');
  assert(
    (await browser('get', 'text', '[data-testid="changes-worktree-status"]')).includes(
      first.checkout,
    ),
    'The interrupted observation must retain the verified checkout.',
  );
  api = createApi();
  await api.listen();
  apiListening = true;
  await browser('wait', '[data-testid="changes-worktree-status"]', '--state', 'hidden');
  await clickButton('Worktree fixture first');
  await assertBadge(2);
  await openTree();
  await Promise.all([unlink(path.join(first.checkout, 'first-session.txt')), unlink(extraFile)]);
  await run('git', ['worktree', 'remove', first.checkout], { cwd: gitWorkspace });
  await browser('wait', '--text', 'The assigned worktree is no longer available.');
  assigned.delete(first.agent.id);
  worktrees.changed(first.agent.id);
  await browser('wait', '[data-testid="changes-branch-switcher"]');
  assert.equal(
    (await run('git', ['branch', '--show-current'], { cwd: gitWorkspace })).stdout.trim(),
    'main',
  );
  console.log(
    JSON.stringify({
      result: 'passed',
      changes: 'follow, pin, badge, reconnect, removal, and release',
    }),
  );
} catch (error) {
  console.error(await browser('snapshot').catch(() => 'Browser unavailable'));
  console.error(await browser('errors').catch(() => 'Browser errors unavailable'));
  throw error;
} finally {
  await browser('close').catch(() => undefined);
  await host?.close();
  await runtime.close();
  if (apiListening) await api.close();
}
