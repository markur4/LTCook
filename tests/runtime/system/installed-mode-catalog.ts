import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import { verifyDeployedBuild } from '../../../runtime/src/integrations/deployed-build.js';
import { ModeRegistry } from '../../../runtime/src/integrations/mode-loader.js';
import { RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { FakeAgents } from '../integration/runtime-fixtures.js';

const deployment = process.argv[2];
assert(deployment, 'Supply an isolated deployment directory');
const app = await realpath(path.join(deployment, 'app'));
const receipt = JSON.parse(await readFile(path.join(deployment, 'runtime.json'), 'utf8'));
const verified = await verifyDeployedBuild(
  app,
  path.join(app, 'runtime/dist/main.js'),
  receipt.fingerprint,
);
const workspaceRoot = path.join(deployment, 'workspace');
await mkdir(workspaceRoot);
const sessionId = 'installed-mode-owner';
const agents = new FakeAgents();
agents.agents.set(sessionId, { id: sessionId, workspaceRoot, status: 'ready' });
const runtime = createRuntime({
  databasePath: ':memory:',
  stateDirectory: path.join(deployment, 'fixture-state'),
  agents,
  modes: ModeRegistry.load(app, verified.files),
});
const activation = new SessionActivation();
const socket = createServer();
await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
const address = socket.address();
await new Promise<void>((resolve, reject) =>
  socket.close((error) => (error ? reject(error) : resolve())),
);
assert(address && typeof address !== 'string', 'Allocate an available loopback port');
const token = 'isolated-install-mode-credential';
const api = new RuntimeApi(runtime, token, `127.0.0.1:${address.port}`, activation);
try {
  assert.equal(verified.fingerprint, receipt.fingerprint);
  await runtime.openSession({
    id: sessionId,
    workspaceRoot,
    leaderAgentId: sessionId,
    teamSelection: { kind: 'none' },
  });
  await runtime.openSession({ id: sessionId, workspaceRoot });
  activation.register(workspaceRoot, sessionId);
  const endpoint = await api.listen();
  const post = async (route: string, payload: object) => {
    const response = await fetch(`${endpoint}${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  const command = (command: object) => post('/v1/command', { sessionId, command });
  const nativePolicy = () =>
    post('/v1/workflow/native-policy', {
      nativeAgentId: sessionId,
      workspaceRoot,
      operation: 'turn',
    });
  const initial = await command({ type: 'mode.show' });
  assert.equal(initial.value.mode, 'no-mode');
  assert.deepEqual((await nativePolicy()).modeGuidance, []);
  assert(
    initial.value.catalog.some(
      (mode: { id: string; name: string }) => mode.id === 'test-mode' && mode.name === 'Test Mode',
    ),
  );
  const selected = await command({
    type: 'mode.set',
    mode: 'test-mode',
    expectedRevision: initial.value.revision,
  });
  assert.deepEqual(selected.value, { mode: 'test-mode', revision: initial.value.revision + 1 });
  const policy = await nativePolicy();
  assert.equal(policy.mode, 'test-mode');
  assert.equal(policy.access.kind, 'read-only');
  assert.match(policy.guidance, /Use the installed Test Mode guidance\./);
  assert.doesNotMatch(policy.guidance, /^# Agree on expected changes$/m);

  await command({
    type: 'mode.set',
    mode: 'ltcook-plan',
    expectedRevision: selected.value.revision,
  });
  const planPolicy = await nativePolicy();
  const scopePath = 'runtime/resources/modes/scope.md';
  const scope = await readFile(path.join(app, scopePath), 'utf8');
  assert(verified.files.has(scopePath));
  assert.match(planPolicy.guidance, /# Plan method/);
  assert.equal(planPolicy.guidance.split(scope).length, 2);
} finally {
  await api.close();
  await runtime.close();
}
