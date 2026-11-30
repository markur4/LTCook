import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import team from '@ltcook/team-default-minimal';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import {
  managedDeliverTool,
  requireCleanIntegratedCheckout,
} from '../../../runtime/src/integrations/deliver-runtime.js';
import { WorkspaceMcp } from '../../../runtime/src/integrations/mcp.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { ToolCatalog } from '../../../runtime/src/tools/catalog.js';
import { DELIVER_TOOL_NAME, validDeliverInput } from '../../../runtime/src/tools/deliver.js';
import { createInspectTool } from '../../../runtime/src/tools/inspect.js';
import { createRunTool, RUN_TOOL_NAME } from '../../../runtime/src/tools/run.js';
import type { CreateAgentOptions, Task } from '../../../runtime/src/workflow-api/index.js';
import { approveExecutionFixture, LifecycleAgents } from './runtime-fixtures.js';

class CheckoutAgents extends LifecycleAgents {
  override async create(options: CreateAgentOptions) {
    const agent = {
      ...(await super.create(options)),
      workspaceRoot: options.workspaceRoot,
    };
    this.agents.set(agent.id, agent);
    return agent;
  }
}

async function localAuthority() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === 'string') throw new Error('No fixture port.');
  return `127.0.0.1:${address.port}`;
}

test('Deliver validates the selected action and rejects cross-action or ambiguous arguments', () => {
  const sha = 'a'.repeat(40);
  expect(validDeliverInput({ action: 'diff', scope: 'commit', from: sha, to: sha })).toBe(true);
  expect(validDeliverInput({ action: 'diff', from: sha, to: sha })).toBe(false);
  expect(validDeliverInput({ action: 'diff', scope: 'commit', to: sha })).toBe(false);
  expect(validDeliverInput({ action: 'status', paths: ['fixture.txt'] })).toBe(false);
  expect(
    validDeliverInput({
      action: 'commit',
      paths: ['fixture.txt'],
      staged: true,
      message: 'Fixture',
    }),
  ).toBe(false);
  expect(validDeliverInput({ action: 'commit', staged: true, messageFile: 'message.txt' })).toBe(
    true,
  );
  expect(
    validDeliverInput({
      action: 'commit',
      staged: true,
      messageFile: 'message.txt',
      message: 'Fixture',
    }),
  ).toBe(false);
  expect(validDeliverInput({ action: 'pr', body: 'Fixture', bodyFile: 'body.md' })).toBe(false);
});

test('Deliver refuses cleanup if a checkout switched branches at the same commit', async () => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-cleanup-branch-'));
  const checkout = path.join(root, 'checkout');
  const source = path.join(root, 'source');
  try {
    await mkdir(source);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      'Fixture base',
    );
    const head = git('rev-parse', 'HEAD');
    git('worktree', 'add', '-b', 'delivery-pass', checkout);
    const binding = {
      repositoryRoot: source,
      repositoryIdentity: source,
      worktree: checkout,
      branch: 'delivery-pass',
      targetBranch: 'main',
      baseRevision: head,
      sessionId: 'session',
      passId: 'pass',
      taskId: 'task',
      agentId: 'agent',
    };
    const signal = new AbortController().signal;
    await requireCleanIntegratedCheckout(binding, head, head, signal);
    git('-C', checkout, 'switch', '-c', 'other');
    await expect(requireCleanIntegratedCheckout(binding, head, head, signal)).rejects.toThrow(
      'Cleanup requires a clean checkout',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Deliver derives authority from the approved native Task on HTTP and workspace MCP', async () => {
  const fixture = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-deliver-authority-'));
  const original = path.join(fixture, 'original');
  const checkout = path.join(fixture, 'checkout');
  const sessionId = 'deliver-session';
  const secret = 'deliver-fixture-authentication';
  const agents = new CheckoutAgents();
  const runtime = createRuntime({
    databasePath: ':memory:',
    stateDirectory: path.join(fixture, 'runtime'),
    agents,
    team,
    deliverEnabled: true,
    runEnabled: true,
  });
  const authority = await localAuthority();
  const api = new RuntimeApi(runtime, secret, authority, new SessionActivation());
  const catalog = new ToolCatalog([
    managedDeliverTool(() => runtime, path.join(fixture, 'runtime')),
    createInspectTool(),
    createRunTool(async () => {
      throw new Error('The managed workspace route must never invoke Run.');
    }),
  ]);
  api.setWorkspaceTools(catalog);
  api.setWorkspaceMcp(
    new WorkspaceMcp(catalog, authority, undefined, undefined, undefined, undefined, (agentId) =>
      runtime.deliverSession(agentId),
    ),
  );
  const clients: Client[] = [];
  const user = { kind: 'user' as const };
  try {
    await mkdir(original);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: original, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      'Fixture base',
    );
    const head = git('rev-parse', 'HEAD');
    await runtime.openSession({ id: sessionId, workspaceRoot: original });
    const execution = await approveExecutionFixture(runtime, sessionId, false);
    const plan = runtime
      .snapshot(sessionId)
      .planning.find(({ passId }) => passId === execution.id)!;
    await runtime.execute(sessionId, user, {
      type: 'planning.approve',
      planId: plan.id,
      checkout: {
        kind: 'create',
        path: checkout,
        branch: 'deliver-fixture',
        startRevision: head,
        targetBranch: 'main',
      },
    });
    const scheduled = runtime.snapshot(sessionId);
    const handoffTask = scheduled.tasks.find(({ requestId }) =>
      requestId?.endsWith(':execution-handoff'),
    );
    if (!handoffTask) throw new Error('Approved Pass did not schedule its handoff.');
    const handoff = scheduled.assignments.find(({ taskId }) => taskId === handoffTask.id);
    if (!handoff) throw new Error('The handoff has no native assignment.');
    const coordinator = { kind: 'agent' as const, nativeAgentId: handoff.nativeAgentId };
    const task = (await runtime.execute(sessionId, coordinator, {
      type: 'task.create',
      passId: execution.id,
      title: 'Inspect the assigned delivery checkout',
      description: 'Read the delivery state',
      acceptance: 'The exact base is visible',
    })) as Task;
    await runtime.execute(sessionId, coordinator, {
      type: 'report.create',
      assignmentId: handoff.id,
      summary: 'Scheduled',
      evidence: 'Ready',
    });
    await runtime.execute(sessionId, coordinator, {
      type: 'task.update',
      taskId: handoffTask.id,
      status: 'completed',
    });
    const assignment = runtime
      .snapshot(sessionId)
      .assignments.find(({ taskId }) => taskId === task.id)!;
    const agent = assignment.nativeAgentId;
    const endpoint = await api.listen();
    const post = (route: string, token: string, body: object) =>
      fetch(`${endpoint}${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const statusRequest = {
      sessionId,
      toolName: DELIVER_TOOL_NAME,
      toolArgs: { action: 'status' },
    };
    const statusCall = (nativeId: string, input = statusRequest) =>
      post('/v1/workspace-tool', agentBearer(secret, nativeId), {
        ...input,
        nativeAgentId: nativeId,
      });
    async function mcp(nativeAgentId: string, provider: 'pi' | 'codex') {
      const grant = await post('/v1/mcp/grant', secret, {
        nativeAgentId,
        workspaceRoot: original,
        provider,
      });
      expect(grant.status).toBe(200);
      const { token } = (await grant.json()) as { token: string };
      const client = new Client({ name: 'deliver-authority-fixture', version: '1.0.0' });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${endpoint}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      return client;
    }

    expect(await (await statusCall(agent)).json()).toMatchObject({
      status: 'success',
      local: { branch: 'deliver-fixture', head },
    });
    expect((await statusCall('unknown-native')).status).toBe(403);
    expect((await statusCall(agent, { ...statusRequest, sessionId: 'other-session' })).status).toBe(
      403,
    );
    expect(
      (
        await post('/v1/workspace-tool', agentBearer(secret, 'unknown-native'), {
          ...statusRequest,
          nativeAgentId: agent,
        })
      ).status,
    ).toBe(401);

    const listeners = await Promise.all([mcp('ordinary-pi', 'pi'), mcp('ordinary-codex', 'codex')]);
    for (const listener of listeners) {
      expect((await listener.listTools()).tools.map(({ name }) => name)).not.toContain(
        DELIVER_TOOL_NAME,
      );
      expect(
        (await listener.callTool({ name: DELIVER_TOOL_NAME, arguments: { action: 'status' } }))
          .isError,
      ).toBe(true);
    }
    const bound = await mcp(agent, 'codex');
    expect(bound.getInstructions()).toBeUndefined();
    expect((await bound.listTools()).tools.map(({ name }) => name)).toEqual([DELIVER_TOOL_NAME]);
    expect(
      (await bound.callTool({ name: 'ltcook_inspect', arguments: { file: 'fixture.json' } }))
        .isError,
    ).toBe(true);
    expect(
      (await bound.callTool({ name: RUN_TOOL_NAME, arguments: { argv: ['true'] } })).isError,
    ).toBe(true);
    expect(
      (
        await statusCall(agent, {
          ...statusRequest,
          toolName: RUN_TOOL_NAME,
          toolArgs: { argv: ['true'] },
        })
      ).status,
    ).toBe(403);
    const runState = (nativeId: string) =>
      post('/v1/run-state', agentBearer(secret, nativeId), {
        operation: 'authorize',
        sessionId,
        nativeAgentId: nativeId,
      });
    const activeRunScope = (await (await runState(agent)).json()) as {
      binding: Record<string, unknown>;
    };
    expect(activeRunScope).toMatchObject({
      binding: { agentId: agent, sessionId, passId: execution.id, worktree: checkout },
    });
    expect((await runState('ordinary-codex')).status).toBe(403);
    const runJournal = (request: object) =>
      post('/v1/run-state', agentBearer(secret, agent), {
        ...request,
        sessionId,
        nativeAgentId: agent,
      });
    const run = {
      id: 'run-00000000-0000-4000-8000-000000000001',
      binding: activeRunScope.binding,
      state: 'running',
      createdAt: new Date().toISOString(),
      profile: 'default',
      fingerprint: 'a'.repeat(64),
      mutationPath: path.join(checkout, '.venv'),
    };
    const start = await runJournal({ operation: 'save', record: run });
    expect(start.status).toBe(200);
    const { settlement } = (await start.json()) as { settlement: string };
    expect(settlement).toMatch(/^[a-f0-9]{64}$/);
    const anotherRun = { ...run, id: 'run-00000000-0000-4000-8000-000000000002' };
    expect((await runJournal({ operation: 'save', record: anotherRun })).status).toBe(403);
    expect(
      (
        await runJournal({
          operation: 'save',
          record: { ...anotherRun, mutationPath: path.join(original, '.venv') },
        })
      ).status,
    ).toBe(403);
    const terminal = { ...run, state: 'success', finishedAt: new Date().toISOString() };
    expect((await runJournal({ operation: 'save', record: terminal })).status).toBe(403);
    expect(
      (
        await runJournal({
          operation: 'save',
          record: terminal,
          settlement: 'c'.repeat(64),
        })
      ).status,
    ).toBe(403);
    const visible = await (await runJournal({ operation: 'records', run: run.id })).json();
    expect(visible).toMatchObject({ records: [{ state: 'running' }] });
    expect(JSON.stringify(visible)).not.toContain('settlement');
    expect((await runJournal({ operation: 'save', record: terminal, settlement })).status).toBe(
      200,
    );
    expect((await runJournal({ operation: 'save', record: anotherRun })).status).toBe(200);
    const reviewReconciliation = {
      type: 'approval.create' as const,
      scope: {
        action: 'run.reconcile',
        resourceId: anotherRun.id,
        revision: anotherRun.fingerprint,
      },
      decision: 'approved' as const,
    };
    await expect(runtime.execute(sessionId, user, reviewReconciliation)).rejects.toThrow(
      'closed native supervisor',
    );
    agents.observations.set(agent, {
      id: agent,
      state: 'closed',
      parentAgentId: null,
      workspaceRoot: checkout,
      pendingWork: false,
      descendants: 'clear',
    });
    await expect(
      runtime.execute(sessionId, { kind: 'agent', nativeAgentId: agent }, reviewReconciliation),
    ).rejects.toThrow();
    await runtime.execute(sessionId, user, reviewReconciliation);
    expect(
      await (await runJournal({ operation: 'records', run: anotherRun.id })).json(),
    ).toMatchObject({
      records: [{ state: 'unknown', result: { code: 'RUN_RESOURCES_RECONCILED' } }],
    });
    expect(
      (
        await runJournal({
          operation: 'save',
          record: { ...run, id: 'run-00000000-0000-4000-8000-000000000003' },
        })
      ).status,
    ).toBe(200);
    expect(
      (await bound.callTool({ name: DELIVER_TOOL_NAME, arguments: { action: 'status' } }))
        .structuredContent,
    ).toMatchObject({ status: 'success', local: { branch: 'deliver-fixture', head } });

    const mutation = { step: 'commit', head };
    expect(() => runtime.deliverBinding(sessionId, agent, 'commit', mutation)).toThrow();
    await runtime.execute(sessionId, user, {
      type: 'approval.create',
      scope: { action: 'deliver.commit', resourceId: execution.id, revision: head },
      decision: 'approved',
    });
    expect(runtime.deliverBinding(sessionId, agent, 'commit', mutation)).toMatchObject({
      passId: execution.id,
      taskId: task.id,
      worktree: checkout,
    });
    expect(() =>
      runtime.deliverBinding(sessionId, agent, 'push', { step: 'push', head }),
    ).toThrow();

    await runtime.execute(
      sessionId,
      { kind: 'agent', nativeAgentId: agent },
      {
        type: 'report.create',
        assignmentId: assignment.id,
        summary: 'Read the delivery state',
        evidence: 'Fixture status returned',
        outcome: 'success',
      },
    );
    expect((await statusCall(agent)).status).toBe(403);
    expect((await runState(agent)).status).toBe(403);
    expect((await bound.listTools()).tools.map(({ name }) => name)).not.toContain(
      DELIVER_TOOL_NAME,
    );
    expect(
      (await bound.callTool({ name: DELIVER_TOOL_NAME, arguments: { action: 'status' } })).isError,
    ).toBe(true);
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await api.close();
    await runtime.close();
    await rm(fixture, { recursive: true, force: true });
  }
});
