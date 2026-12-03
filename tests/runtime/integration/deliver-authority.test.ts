import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
import {
  DELIVER_TOOL_NAME,
  validDeliverInput,
  type DeliverInput,
} from '../../../runtime/src/tools/deliver.js';
import { createInspectTool } from '../../../runtime/src/tools/inspect.js';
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

test('Deliver verifies target ancestry and refuses switched-branch cleanup at the same commit', async () => {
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

    git(
      '-C',
      checkout,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      'Integration fixture',
    );
    const integrated = git('-C', checkout, 'rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', integrated);
    await expect(
      requireCleanIntegratedCheckout(binding, integrated, integrated, signal),
    ).rejects.toThrow('confirmed integration');
    const remoteBinding = { ...binding, remoteRepository: 'fixture/repository' };
    await requireCleanIntegratedCheckout(remoteBinding, integrated, integrated, signal);
    expect(git('rev-parse', 'main')).toBe(head);
    git('-C', checkout, 'switch', '-c', 'other');
    await expect(
      requireCleanIntegratedCheckout(remoteBinding, integrated, integrated, signal),
    ).rejects.toThrow('Cleanup requires a clean checkout');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Deliver exposes scoped preparation and leaves local work available after origin drift', async () => {
  const fixture = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-deliver-prepare-'));
  const original = path.join(fixture, 'original');
  const checkout = path.join(fixture, 'checkout');
  const stateDirectory = path.join(fixture, 'runtime');
  const sessionId = 'deliver-preparation';
  const runtime = createRuntime({
    databasePath: ':memory:',
    stateDirectory,
    agents: new CheckoutAgents(),
    team,
  });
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
    git('remote', 'add', 'origin', 'https://github.com/fixture/repository.git');
    const head = git('rev-parse', 'HEAD');
    const snapshot = await runtime.openSession({ id: sessionId, workspaceRoot: original });
    const agentId = snapshot.members.find(({ member }) => member.key === 'leader')!.binding!
      .nativeAgentId!;
    expect(runtime.delivery.deliverSession(agentId)).toBeUndefined();

    const designPath = path.join(
      snapshot.documentsDirectory,
      'designs/Design-2026_11_14-16_00-deliver.md',
    );
    await writeFile(designPath, '# Deliver preparation');
    await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'planning.start',
        designPath,
        title: 'Deliver preparation',
        prepareOnly: true,
        validationPaths: ['experiment.txt'],
        checkout: {
          kind: 'create',
          path: checkout,
          branch: 'deliver-prepare',
          startRevision: head,
          targetBranch: 'main',
        },
      },
    );
    expect(runtime.delivery.deliverSession(agentId)).toBe(sessionId);
    expect(runtime.delivery.deliverBinding(sessionId, agentId, 'status')).toMatchObject({
      phase: 'preparation',
      worktree: checkout,
      remoteRepository: 'fixture/repository',
    });
    expect(() => runtime.delivery.deliverBinding(sessionId, agentId, 'integrate')).toThrow();
    expect(() =>
      runtime.delivery.deliverBinding(sessionId, agentId, 'commit', {
        step: 'commit',
        head,
        paths: ['unrelated.txt'],
      }),
    ).toThrow();

    git('remote', 'set-url', '--push', 'origin', 'https://github.com/fixture/elsewhere.git');
    const catalog = new ToolCatalog([managedDeliverTool(() => runtime?.delivery, stateDirectory)]);
    const status = await catalog.invoke(
      DELIVER_TOOL_NAME,
      { action: 'status' },
      {
        sessionId,
        agentId,
        workspaceRoot: original,
        workspaceFileAccess: false,
        signal: new AbortController().signal,
      },
    );
    expect(status).toMatchObject({ status: 'success', local: { branch: 'deliver-prepare', head } });
    expect(status.remote).toBeUndefined();
    const otherDesign = path.join(
      snapshot.documentsDirectory,
      'designs/Design-2026_11_14-16_01-other.md',
    );
    await writeFile(otherDesign, '# A separate Design');
    await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'planning.start',
        title: 'Separate preparation',
        designPath: otherDesign,
        prepareOnly: true,
        checkout: {
          kind: 'create',
          path: path.join(fixture, 'other'),
          branch: 'deliver-other',
          startRevision: head,
          targetBranch: 'main',
        },
      },
    );
    expect(runtime.delivery.deliverSession(agentId)).toBe(sessionId);
    const choices = await catalog.invoke(
      DELIVER_TOOL_NAME,
      { action: 'status' },
      {
        sessionId,
        agentId,
        workspaceRoot: original,
        workspaceFileAccess: false,
        signal: new AbortController().signal,
      },
    );
    expect(choices.status).toBe('success');
    expect(choices.deliveryScopes).toMatchObject([
      { phase: 'preparation' },
      { phase: 'preparation' },
    ]);
  } finally {
    await runtime.close();
    await rm(fixture, { recursive: true, force: true });
  }
});

test('settling a registered Design creates its draft without granting integration', async () => {
  const fixture = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-draft-publication-'));
  const original = path.join(fixture, 'original');
  const checkout = path.join(fixture, 'checkout');
  const sessionId = 'deliver-draft';
  const calls: DeliverInput[] = [];
  let published = false;
  const runtime = createRuntime({
    databasePath: ':memory:',
    stateDirectory: path.join(fixture, 'runtime'),
    agents: new CheckoutAgents(),
    team,
    async invokeDelivery(input) {
      calls.push(input);
      if (input.action === 'pr') {
        published = true;
        return { status: 'success', pullRequest: 17 };
      }
      if (input.action === 'status' && published)
        return { status: 'success', remote: { status: 'success', pullRequest: 17 } };
      return { status: 'success' };
    },
  });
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
    git('remote', 'add', 'origin', 'https://github.com/fixture/repository.git');
    const snapshot = await runtime.openSession({ id: sessionId, workspaceRoot: original });
    const leader = snapshot.members.find(({ member }) => member.key === 'leader')!.binding!
      .nativeAgentId!;
    const designPath = path.join(
      snapshot.documentsDirectory,
      'designs/Design-2026_11_14-18_00-draft.md',
    );
    await writeFile(designPath, '# A settled Design\n');
    const registration = (await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'planning.start',
        title: 'Draft fixture',
        designPath,
        prepareOnly: true,
      },
    )) as { id: string };
    expect(calls).toEqual([]);
    await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'planning.continue',
        planId: registration.id,
        checkout: {
          kind: 'create',
          path: checkout,
          branch: 'draft-fixture',
          startRevision: git('rev-parse', 'HEAD'),
          targetBranch: 'main',
        },
      },
    );
    for (
      let count = 0;
      count < 60 && !calls.some(({ action }) => action === 'set-lifecycle');
      count++
    )
      await Bun.sleep(20);
    expect(calls.map(({ action }) => action).filter((action) => action !== 'status')).toEqual([
      'commit',
      'push',
      'pr',
      'publish-document',
      'set-lifecycle',
    ]);
    const binding = runtime.delivery.deliverBinding(sessionId, leader, 'status');
    expect(calls.find(({ action }) => action === 'publish-document')?.deliveryScopeId).toBe(
      binding.scopeId,
    );
    expect(() =>
      runtime.delivery.deliverBinding(sessionId, leader, 'pr', {
        step: 'pr-content',
        prContent: `Repository checkout ${original}`,
      }),
    ).toThrow('publication-ready');
    expect(() =>
      runtime.delivery.deliverBinding(
        sessionId,
        leader,
        'set-lifecycle',
        {
          step: 'publication-pending',
          publication: { kind: 'lifecycle', label: 'in-progress' },
        },
        binding.scopeId,
      ),
    ).toThrow('preparation lifecycle');
    expect(runtime.snapshot(sessionId).passes).toEqual([]);
    expect(() => runtime.delivery.deliverBinding(sessionId, leader, 'integrate')).toThrow();
    await expect(
      runtime.execute(
        sessionId,
        { kind: 'agent', nativeAgentId: leader },
        {
          type: 'planning.abandon',
          planId: registration.id,
        },
      ),
    ).rejects.toThrow('authenticated user');
  } finally {
    await runtime.close();
    await rm(fixture, { recursive: true, force: true });
  }
});

test('Deliver derives authority from the approved native Task on HTTP and workspace MCP', async () => {
  const fixture = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-deliver-authority-'));
  const original = path.join(fixture, 'original');
  const checkout = path.join(fixture, 'checkout');
  const sessionId = 'deliver-session';
  const secret = 'deliver-fixture-authentication';
  const runtime = createRuntime({
    databasePath: ':memory:',
    stateDirectory: path.join(fixture, 'runtime'),
    agents: new CheckoutAgents(),
    team,
  });
  const authority = await localAuthority();
  const api = new RuntimeApi(runtime, secret, authority, new SessionActivation());
  const catalog = new ToolCatalog([
    managedDeliverTool(() => runtime?.delivery, path.join(fixture, 'runtime')),
    createInspectTool(),
  ]);
  api.setWorkspaceMcp(
    new WorkspaceMcp(catalog, authority, undefined, undefined, undefined, undefined, (agentId) =>
      runtime.delivery.deliverSession(agentId),
    ),
  );
  const clients: Client[] = [];
  try {
    await mkdir(original);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: original, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'commit.gpgSign', 'false');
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
    const execution = await approveExecutionFixture(runtime, sessionId, false, {
      kind: 'create',
      path: checkout,
      branch: 'deliver-fixture',
      startRevision: head,
      targetBranch: 'main',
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
      (await bound.callTool({ name: 'ltcook_explore_file', arguments: { file: 'fixture.json' } }))
        .isError,
    ).toBe(true);
    expect(
      (await bound.callTool({ name: DELIVER_TOOL_NAME, arguments: { action: 'status' } }))
        .structuredContent,
    ).toMatchObject({ status: 'success', local: { branch: 'deliver-fixture', head } });

    expect(
      runtime.authorizeTool(sessionId, agent, 'bash', { command: 'git status --short' }).allowed,
    ).toBe(true);
    await writeFile(path.join(checkout, 'ordinary.txt'), 'Ordinary Git change\n');
    git('-C', checkout, 'add', '--', 'ordinary.txt');
    git('-C', checkout, 'commit', '-m', 'Ordinary authorized change');
    const ordinary = git('-C', checkout, 'rev-parse', 'HEAD');
    await writeFile(path.join(checkout, 'deliver.txt'), 'Deliver change\n');
    const committed = await bound.callTool({
      name: DELIVER_TOOL_NAME,
      arguments: { action: 'commit', paths: ['deliver.txt'], message: 'Deliver authorized change' },
    });
    expect(committed.structuredContent).toMatchObject({
      status: 'success',
      revision: git('-C', checkout, 'rev-parse', 'HEAD'),
    });
    expect(git('-C', checkout, 'rev-parse', 'HEAD^')).toBe(ordinary);
    expect(git('-C', checkout, 'show', 'HEAD:deliver.txt')).toBe('Deliver change');
    expect(() =>
      runtime.delivery.deliverBinding(sessionId, agent, 'integrate', { step: 'integrate', head }),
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
    expect(runtime.snapshot(sessionId).passes.find(({ id }) => id === execution.id)?.status).toBe(
      'running',
    );
    expect((await statusCall(agent)).status).toBe(403);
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
