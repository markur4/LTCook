import { TeamRegistry } from '../../../runtime/src/integrations/team-loader.js';
import { createServer } from 'node:net';
import { RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import defaultTeam from '@ltcook/team-default';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import { PassScheduler } from '../../../runtime/src/core/pass-scheduler.js';
import type {
  Assignment,
  CreateAgentOptions,
  Task,
} from '../../../runtime/src/workflow-api/index.js';
import { CoordinationStore, passAgentRecords } from '../../../runtime/src/storage/coordination.js';
import team from '@ltcook/team-default-minimal';
import {
  Gate,
  FakeAgents,
  LifecycleAgents,
  lifecycleMemory,
  approveExecutionFixture,
  reviewRequiredTeam,
  temporaryDirectories,
} from './runtime-fixtures.js';

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function exerciseClose(action: Promise<unknown>) {
  // > Agent commands may signal a blocker in their result or through a tool error.
  try {
    return await action;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.message;
  }
}

const temporaryReviewer = 'reviewer-tmp';

function settleLifecycleSignals(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function reviewerBinding(runtime: ReturnType<typeof createRuntime>, sessionId: string) {
  return runtime
    .snapshot(sessionId)
    .members.find((member) => member.member.key === temporaryReviewer)?.binding;
}

async function assignInvestigation(runtime: ReturnType<typeof createRuntime>, sessionId: string) {
  const task = (await runtime.execute(
    sessionId,
    { kind: 'user' },
    {
      type: 'task.create',
      workType: 'task.investigate',
      title: 'Review',
      description: 'Review work',
      acceptance: 'Findings',
    },
  )) as Task;
  const assignment = (await runtime.execute(
    sessionId,
    { kind: 'user' },
    {
      type: 'assignment.create',
      taskId: task.id,
      memberKey: temporaryReviewer,
      message: 'Review it',
    },
  )) as Assignment;
  return { task, assignment };
}

test('idle runtime starts and shuts down without creating sessions or agents', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-idle-runtime-'));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, 'coordination.sqlite');
  const agents = new FakeAgents();
  let runtime = createRuntime({ databasePath, team, agents });
  expect(agents.creates).toBe(0);
  await runtime.close();

  runtime = createRuntime({ databasePath, team, agents });
  const activated = await runtime.openSession({
    id: 'activated-after-idle',
    workspaceRoot: '/workspace-after-idle',
  });
  expect(activated.session.id).toBe('activated-after-idle');
  expect(activated.session.workspaceRoot).toBe('/workspace-after-idle');
  expect(agents.creates).toBe(2);
  await runtime.close();
  const agentsAfterActivation = agents.creates;
  runtime = createRuntime({ databasePath, team, agents });
  const restored = await runtime.openSession({
    id: activated.session.id,
    workspaceRoot: activated.session.workspaceRoot,
  });
  expect(restored.session.id).toBe(activated.session.id);
  expect(agents.creates).toBe(agentsAfterActivation);
  await runtime.close();
});
test('native execution distinguishes current, stale and ambiguous Session bindings', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-native-binding-'));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, 'coordination.sqlite');
  const store = new CoordinationStore(databasePath);
  const first = store.createSession({ teamId: team.definition.id, workspaceRoot: directory });
  const second = store.createSession({ teamId: team.definition.id, workspaceRoot: directory });
  const regular = store.putBinding({
    sessionId: first.id,
    teamId: first.teamId,
    memberKey: team.definition.leaderKey,
    workspaceRoot: directory,
    nativeAgentId: 'native-leader',
    state: 'bound',
  });
  const stale = store.putRecord(first.id, passAgentRecords, {
    ...regular,
    id: 'stale-pass-binding',
    passId: 'stale-pass',
    nativeAgentId: 'old-native-agent',
    state: 'closed',
  });
  store.putRecord(first.id, passAgentRecords, {
    ...stale,
    id: 'ambiguous-pass-binding',
    nativeAgentId: 'ambiguous-native-agent',
    state: 'bound',
  });
  store.putBinding({
    ...regular,
    sessionId: second.id,
    nativeAgentId: 'ambiguous-native-agent',
  });
  store.close();

  const runtime = createRuntime({ databasePath, team, agents: new FakeAgents() });
  try {
    expect(runtime.managedSessionForAgent('native-leader')).toBe(first.id);
    expect(runtime.isAgentBound(first.id, 'native-leader')).toBe(true);
    expect(runtime.isAgentBound(second.id, 'native-leader')).toBe(false);
    expect(runtime.managedSessionForAgent('old-native-agent')).toBe(first.id);
    expect(runtime.isAgentBound(first.id, 'old-native-agent')).toBe(false);
    expect(runtime.isAgentBound(first.id, 'ambiguous-native-agent')).toBe(false);
    expect(runtime.isAgentBound(second.id, 'ambiguous-native-agent')).toBe(false);
    expect(runtime.delivery.deliverSession('ambiguous-native-agent')).toBeUndefined();
    expect(() =>
      runtime.nativeWorkflowPolicy({
        nativeAgentId: 'ambiguous-native-agent',
        workspaceRoot: directory,
        operation: 'turn',
      }),
    ).toThrow('ambiguous Session bindings');
  } finally {
    await runtime.close();
  }
});

test('retries requested-session initialization after transient failure', async () => {
  const agents = new FakeAgents();
  agents.failLists = 1;
  const runtime = createRuntime({ databasePath: ':memory:', team, agents });
  await expect(runtime.openSession({ id: 'retry', workspaceRoot: '/workspace' })).rejects.toThrow(
    'temporary list failure',
  );
  const restored = await runtime.openSession({ id: 'retry', workspaceRoot: '/workspace' });
  expect(restored.session.id).toBe('retry');
  expect(agents.creates).toBe(2);
  await runtime.close();
});
test('concurrent opens share one initialization and later opens preserve in-flight sends', async () => {
  const agents = new FakeAgents();
  const createGate = new Gate();
  agents.createGate = createGate;
  const runtime = createRuntime({ databasePath: ':memory:', team, agents });
  const firstOpen = runtime.openSession({ id: 'concurrent', workspaceRoot: '/workspace' });
  await agents.createStarted.wait();
  const secondOpen = runtime.openSession({ id: 'concurrent', workspaceRoot: '/workspace' });
  createGate.resolve();
  const [first, second] = await Promise.all([firstOpen, secondOpen]);
  expect(agents.creates).toBe(2);
  expect(first.members.map((member) => member.binding?.nativeAgentId)).toEqual(
    second.members.map((member) => member.binding?.nativeAgentId),
  );

  const task = (await runtime.execute(
    first.session.id,
    { kind: 'user' },
    {
      type: 'task.create',
      workType: 'task.investigate',
      title: 'Work',
      description: 'Do it',
      acceptance: 'Report',
    },
  )) as { id: string };
  const sendGate = new Gate();
  agents.sendGate = sendGate;
  const assignment = runtime.execute(
    first.session.id,
    { kind: 'user' },
    { type: 'assignment.create', taskId: task.id, memberKey: 'adjutant', message: 'Do work' },
  );
  await agents.sendStarted.wait();
  expect(runtime.snapshot(first.session.id).assignments[0]?.status).toBe('sending');
  const reopened = await runtime.openSession({ id: 'concurrent', workspaceRoot: '/workspace' });
  expect(reopened.assignments[0]?.status).toBe('sending');
  sendGate.resolve();
  await assignment;
  expect(runtime.snapshot(first.session.id).assignments[0]?.status).toBe('sent');
  await runtime.close();
});
describe('RuntimeController coordination', () => {
  test('persists selected team and workspace and refuses implicit session changes', async () => {
    const agents = new FakeAgents();
    const runtime = createRuntime({ databasePath: ':memory:', team, agents });
    const snapshot = await runtime.openSession({ id: 'fixed', workspaceRoot: '/first' });
    expect(snapshot.session).toMatchObject({
      id: 'fixed',
      teamId: team.definition.id,
      workspaceRoot: '/first',
    });
    await expect(runtime.openSession({ id: 'fixed', workspaceRoot: '/other' })).rejects.toThrow(
      /different selected team or workspace/,
    );
    await runtime.close();
  });

  test('only bound assigned agent may report and agents cannot create approvals', async () => {
    const agents = new FakeAgents();
    const runtime = createRuntime({ databasePath: ':memory:', team, agents });
    const snapshot = await runtime.openSession({ workspaceRoot: '/workspace' });
    const task = (await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      {
        type: 'task.create',
        workType: 'task.investigate',
        title: 'Work',
        description: 'Do it',
        acceptance: 'Report',
      },
    )) as { id: string };
    const member = team.definition.members.find((item) => item.key === 'adjutant')!;
    const assignment = (await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      { type: 'assignment.create', taskId: task.id, memberKey: member.key, message: 'Do work' },
    )) as { id: string; nativeAgentId: string };
    await expect(
      runtime.execute(
        snapshot.session.id,
        { kind: 'agent', nativeAgentId: 'not-bound' },
        { type: 'report.create', assignmentId: assignment.id, summary: 'done', evidence: 'proof' },
      ),
    ).rejects.toThrow(/not bound/);
    await expect(
      runtime.execute(
        snapshot.session.id,
        { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
        {
          type: 'approval.create',
          scope: { action: 'publish', resourceId: 'release', revision: '1' },
          decision: 'approved',
        },
      ),
    ).rejects.toThrow(/trusted user/);
    await runtime.close();
  });

  test('reports the saved Task identity when scheduling fails after creation', async () => {
    const runtime = createRuntime({ databasePath: ':memory:', team, agents: new FakeAgents() });
    try {
      const sessionId = (await runtime.openSession({ workspaceRoot: '/workspace' })).session.id;
      const failure = new Error('injected scheduling rejection; token=example-private-token');
      const scheduler = spyOn(PassScheduler.prototype, 'schedule').mockImplementationOnce(
        async () => {
          throw failure;
        },
      );
      try {
        const outcome = await runtime
          .execute(
            sessionId,
            { kind: 'user' },
            {
              type: 'task.create',
              workType: 'task.investigate',
              title: 'Find the saved Task',
              description: 'Inspect the fixture',
              acceptance: 'Record a result',
            },
          )
          .catch((error: unknown) => error);
        const tasks = runtime.snapshot(sessionId).tasks;
        expect(tasks).toMatchObject([{ title: 'Find the saved Task' }]);
        expect(outcome).toMatchObject({
          kind: 'committed-follow-up-failed',
          receipt: { command: 'task.create', recordId: tasks[0]?.id },
          message: expect.stringContaining('injected scheduling rejection; token=<redacted>'),
          cause: failure,
        });
      } finally {
        scheduler.mockRestore();
      }
    } finally {
      await runtime.close();
    }
  });

  test('recovers a saved report when scheduling rejects without duplicating it or sending again', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'ltcook-report-recovery-'));
    temporaryDirectories.push(workspaceRoot);
    const agents = new FakeAgents();
    const options = { databasePath: join(workspaceRoot, 'coordination.sqlite'), team, agents };
    let runtime = createRuntime(options);
    const user = { kind: 'user' } as const;
    try {
      const sessionId = (await runtime.openSession({ workspaceRoot })).session.id;
      const task = (await runtime.execute(sessionId, user, {
        type: 'task.create',
        workType: 'task.investigate',
        title: 'Investigate',
        description: 'Check the fixture',
        acceptance: 'Record a result',
      })) as Task;
      const assignment = (await runtime.execute(sessionId, user, {
        type: 'assignment.create',
        taskId: task.id,
        memberKey: 'adjutant',
        message: 'Inspect the fixture',
      })) as Assignment;
      const report = {
        type: 'report.create',
        assignmentId: assignment.id,
        summary: 'Done',
        evidence: 'Checked',
      } as const;
      const actor = { kind: 'agent', nativeAgentId: assignment.nativeAgentId } as const;
      const sends = agents.sends.length;

      const failure = new Error('injected scheduling rejection');
      const scheduler = spyOn(PassScheduler.prototype, 'schedule').mockImplementationOnce(
        async () => {
          throw failure;
        },
      );
      try {
        await expect(runtime.execute(sessionId, actor, report)).rejects.toMatchObject({
          kind: 'committed-follow-up-failed',
          receipt: { command: 'report.create', assignmentId: assignment.id },
          cause: failure,
        });
      } finally {
        scheduler.mockRestore();
      }
      const persisted = runtime.snapshot(sessionId);
      expect(persisted.reports).toHaveLength(1);
      expect(persisted.assignments.find(({ id }) => id === assignment.id)?.status).toBe('reported');

      await runtime.close();
      runtime = createRuntime(options);
      await runtime.openSession({ id: sessionId, workspaceRoot });
      expect(await runtime.execute(sessionId, actor, report)).toEqual(persisted.reports[0]);
      expect(runtime.snapshot(sessionId).reports).toEqual(persisted.reports);
      expect(agents.sends).toHaveLength(sends);
    } finally {
      await runtime.close();
    }
  });

  test('blocks and records uncertain handoff without resending', async () => {
    const agents = new FakeAgents();
    agents.failSends = true;
    const runtime = createRuntime({ databasePath: ':memory:', team, agents });
    const snapshot = await runtime.openSession({ workspaceRoot: '/workspace' });
    const task = (await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      {
        type: 'task.create',
        workType: 'task.investigate',
        title: 'Work',
        description: 'Do it',
        acceptance: 'Report',
      },
    )) as { id: string };
    await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      { type: 'assignment.create', taskId: task.id, memberKey: 'adjutant', message: 'Do work' },
    );
    expect(agents.sends).toHaveLength(1);
    await expect(
      runtime.execute(
        snapshot.session.id,
        { kind: 'user' },
        { type: 'assignment.create', taskId: task.id, memberKey: 'adjutant', message: 'Do work' },
      ),
    ).rejects.toThrow(/will not be replayed/);
    expect(agents.sends).toHaveLength(1);
    expect(runtime.snapshot(snapshot.session.id).assignments[0]?.status).toBe('uncertain');
    expect(runtime.snapshot(snapshot.session.id).tasks[0]?.status).toBe('blocked');
    await runtime.close();
  });

  test('restart reconciles bound agents and leaves uncertain assignments undispatched', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-restart-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'coordination.sqlite');
    const agents = new FakeAgents();
    agents.failSends = true;
    let runtime = createRuntime({ databasePath: path, team, agents });
    const snapshot = await runtime.openSession({ id: 'restart', workspaceRoot: '/workspace' });
    const task = (await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      {
        type: 'task.create',
        workType: 'task.investigate',
        title: 'Work',
        description: 'Do it',
        acceptance: 'Report',
      },
    )) as { id: string };
    await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      { type: 'assignment.create', taskId: task.id, memberKey: 'adjutant', message: 'Do work' },
    );
    await runtime.close();

    runtime = createRuntime({ databasePath: path, team, agents });
    const restored = await runtime.openSession({ id: 'restart', workspaceRoot: '/workspace' });
    expect(restored.assignments[0]?.status).toBe('uncertain');
    expect(restored.members.filter((member) => member.binding?.state === 'bound')).toHaveLength(2);
    expect(agents.sends).toHaveLength(1);
    await runtime.close();
  });
  test('does not replay a persistent create whose outcome became uncertain', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-uncertain-create-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'coordination.sqlite');
    const agents = new FakeAgents();
    agents.failNextCreateAfterSideEffect = true;

    let runtime = createRuntime({ databasePath: path, team, agents });
    const first = await runtime.openSession({
      id: 'uncertain-create',
      workspaceRoot: '/workspace',
    });
    const uncertainMember = first.members.find((member) => member.binding?.state === 'uncertain');
    expect(uncertainMember?.binding?.nativeAgentId).toBeNull();
    const createsAfterFirstOpen = agents.creates;
    await runtime.close();

    runtime = createRuntime({ databasePath: path, team, agents });
    const restored = await runtime.openSession({
      id: 'uncertain-create',
      workspaceRoot: '/workspace',
    });
    expect(
      restored.members.find((member) => member.member.key === uncertainMember?.member.key)?.binding
        ?.state,
    ).toBe('uncertain');
    expect(agents.creates).toBe(createsAfterFirstOpen);
    await runtime.close();
  });
  test('temporary members require explicit spawn before assignment', async () => {
    const agents = new FakeAgents();
    const runtime = createRuntime({ databasePath: ':memory:', team: defaultTeam, agents });
    const snapshot = await runtime.openSession({ workspaceRoot: '/workspace' });
    const task = (await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      {
        type: 'task.create',
        workType: 'task.investigate',
        title: 'Review',
        description: 'Review work',
        acceptance: 'Findings',
      },
    )) as { id: string };
    const priorCreates = agents.creates;
    const priorSends = agents.sends.length;
    await expect(
      runtime.execute(
        snapshot.session.id,
        { kind: 'user' },
        {
          type: 'assignment.create',
          taskId: task.id,
          memberKey: 'reviewer-tmp',
          message: 'Review it',
        },
      ),
    ).rejects.toThrow();
    expect(agents.creates).toBe(priorCreates);
    expect(agents.sends).toHaveLength(priorSends);
    expect(
      runtime
        .snapshot(snapshot.session.id)
        .members.find((member) => member.member.key === 'reviewer-tmp')?.binding?.state,
    ).toBe('closed');
    await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      { type: 'team.spawn', memberKey: 'reviewer-tmp' },
    );
    await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      {
        type: 'assignment.create',
        taskId: task.id,
        memberKey: 'reviewer-tmp',
        message: 'Review it',
      },
    );
    expect(agents.sends).toHaveLength(1);
    await runtime.close();
  });
  test('missing bound native agents block instead of creating replacements', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-missing-agent-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'coordination.sqlite');
    const agents = new FakeAgents();
    let runtime = createRuntime({ databasePath: path, team, agents });
    const snapshot = await runtime.openSession({ id: 'missing', workspaceRoot: '/workspace' });
    const originalCreates = agents.creates;
    const missingId = snapshot.members.find((member) => member.member.key === 'adjutant')?.binding
      ?.nativeAgentId;
    if (missingId === undefined || missingId === null)
      throw new Error('Expected initial Adjutant binding');
    agents.agents.delete(missingId);
    await runtime.close();

    runtime = createRuntime({ databasePath: path, team, agents });
    const restored = await runtime.openSession({ id: 'missing', workspaceRoot: '/workspace' });
    expect(agents.creates).toBe(originalCreates);
    expect(
      restored.members.find((member) => member.member.key === 'adjutant')?.binding?.state,
    ).toBe('missing');
    expect(
      runtime.authorizeWorkspaceTool('missing', missingId, 'ltcook_conversation_history', {}),
    ).toMatchObject({ allowed: false, unbound: true });
    await runtime.close();
  });
  test('runtime dispatches one whole-Pass review and completes only current acceptance', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-pass-review-'));
    temporaryDirectories.push(directory);
    const runtime = createRuntime({
      databasePath: ':memory:',
      stateDirectory: directory,
      team: reviewRequiredTeam,
      agents: new FakeAgents(),
    });
    const opened = await runtime.openSession({ workspaceRoot: '/workspace' });
    const id = opened.session.id;
    const pass = await approveExecutionFixture(runtime, id);
    const task = (await runtime.execute(
      id,
      { kind: 'user' },
      {
        type: 'task.create',
        passId: pass.id,
        requestId: 'implementation',
        title: 'Implement',
        description: 'Change code',
        acceptance: 'Pass checks',
        assigneeKey: 'junior',
      },
    )) as { id: string };
    const assignment = runtime.snapshot(id).assignments.find((item) => item.taskId === task.id)!;
    await runtime.execute(
      id,
      { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
      {
        type: 'report.create',
        assignmentId: assignment.id,
        summary: 'Implemented',
        evidence: 'Recorded changes',
        outcome: 'success',
        verification: [],
      },
    );
    const snapshot = runtime.snapshot(id);
    const gate = snapshot.tasks.find((item) => item.requestId === `${pass.id}:review`)!;
    const reviewAssignment = snapshot.assignments.find((item) => item.taskId === gate.id)!;
    expect(reviewAssignment.memberKey).toBe('reviewer');
    const actor = { kind: 'agent' as const, nativeAgentId: reviewAssignment.nativeAgentId };
    await expect(
      runtime.execute(id, actor, {
        type: 'review.create',
        passId: pass.id,
        assignmentId: reviewAssignment.id,
        revision: 1,
        outcome: 'accepted',
        summary: 'Stale',
      }),
    ).rejects.toThrow(/revision/);
    const command = {
      type: 'review.create' as const,
      passId: pass.id,
      assignmentId: reviewAssignment.id,
      revision: snapshot.passes.find((item) => item.id === pass.id)!.revision,
      outcome: 'accepted' as const,
      summary: 'Complete Pass accepted',
    };
    await runtime.execute(id, actor, command);
    await runtime.execute(id, actor, command);
    expect(runtime.snapshot(id).passes.find((item) => item.id === pass.id)?.status).toBe(
      'completed',
    );
    expect(runtime.snapshot(id).reviews).toHaveLength(1);
    expect(runtime.snapshot(id).tasks.filter((item) => item.phase === 'review')).toHaveLength(1);
    await runtime.close();
  });
  test('restart rehydrates persisted sessions across workspaces', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-multi-session-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'coordination.sqlite');
    const agents = new FakeAgents();
    let runtime = createRuntime({ databasePath: path, team, agents });
    const first = await runtime.openSession({
      id: 'workspace-one',
      workspaceRoot: '/workspace-one',
    });
    const second = await runtime.openSession({
      id: 'workspace-two',
      workspaceRoot: '/workspace-two',
    });
    expect(agents.creates).toBe(4);
    await runtime.close();

    runtime = createRuntime({ databasePath: path, team, agents });
    await runtime.openSession({ id: first.session.id, workspaceRoot: first.session.workspaceRoot });
    expect(runtime.snapshot(second.session.id).session.id).toBe(second.session.id);
    const secondAgentId = second.members[0]!.binding!.nativeAgentId!;
    expect(
      runtime.authorizeWorkspaceTool(
        second.session.id,
        secondAgentId,
        'ltcook_conversation_history',
        {},
      ),
    ).toMatchObject({ allowed: false, reason: 'Session native bindings have not been reconciled' });
    expect(
      runtime.authorizeTool(
        second.session.id,
        second.members[0]!.binding!.nativeAgentId!,
        'write',
        { path: 'project.ts' },
      ).allowed,
    ).toBe(false);
    const restoredSecond = await runtime.openSession({
      id: second.session.id,
      workspaceRoot: second.session.workspaceRoot,
    });
    expect(restoredSecond.session.workspaceRoot).toBe('/workspace-two');
    const projectSnapshot = spyOn(runtime, 'snapshot');
    try {
      expect(
        runtime.authorizeWorkspaceTool(
          second.session.id,
          secondAgentId,
          'ltcook_conversation_history',
          {},
        ),
      ).toMatchObject({ allowed: true, workspaceRoot: '/workspace-two' });
      expect(
        runtime.authorizeWorkspaceTool(
          first.session.id,
          secondAgentId,
          'ltcook_conversation_history',
          {},
        ),
      ).toMatchObject({ allowed: false, unbound: true });
      expect(projectSnapshot).not.toHaveBeenCalled();
    } finally {
      projectSnapshot.mockRestore();
    }
    expect(
      restoredSecond.members.filter((member) => member.binding?.state === 'bound'),
    ).toHaveLength(2);
    expect(agents.creates).toBe(4);
    await runtime.close();
  });
  test('team messages stay out of task coordination and enforce sender authority', async () => {
    const agents = new FakeAgents();
    const runtime = createRuntime({ databasePath: ':memory:', team, agents });
    const snapshot = await runtime.openSession({ workspaceRoot: '/workspace' });
    const mainId = snapshot.members.find((member) => member.member.key === 'leader')?.binding
      ?.nativeAgentId;
    const adjutantId = snapshot.members.find((member) => member.member.key === 'adjutant')?.binding
      ?.nativeAgentId;
    if (mainId === undefined || mainId === null || adjutantId === undefined || adjutantId === null)
      throw new Error('Expected both bound minimal-team members');
    const message = { type: 'team.message', memberKey: 'leader', message: 'status?' } as const;
    await runtime.execute(
      snapshot.session.id,
      { kind: 'agent', nativeAgentId: adjutantId },
      message,
    );
    expect(agents.sends[0]).toEqual({
      id: mainId,
      message: `From adjutant (${adjutantId}): status?`,
    });
    expect(runtime.snapshot(snapshot.session.id).tasks).toHaveLength(0);
    expect(runtime.snapshot(snapshot.session.id).assignments).toHaveLength(0);
    await expect(
      runtime.execute(
        snapshot.session.id,
        { kind: 'agent', nativeAgentId: adjutantId },
        { ...message, memberKey: 'adjutant' },
      ),
    ).rejects.toThrow(/only to the leader/);
    expect(agents.sends).toHaveLength(1);
    await runtime.execute(
      snapshot.session.id,
      { kind: 'agent', nativeAgentId: adjutantId },
      message,
    );
    await runtime.execute(
      snapshot.session.id,
      { kind: 'agent', nativeAgentId: mainId },
      { ...message, memberKey: 'adjutant' },
    );
    expect(agents.sends).toHaveLength(3);
    expect(agents.sends[2]?.message).toBe(`From leader (${mainId}): status?`);
    agents.failSends = true;
    await expect(
      runtime.execute(snapshot.session.id, { kind: 'agent', nativeAgentId: adjutantId }, message),
    ).rejects.toMatchObject({
      kind: 'external-outcome-uncertain',
      command: 'team.message',
      message: expect.stringMatching(/outcome is uncertain/),
    });
    expect(agents.sends).toHaveLength(4);
    expect(runtime.snapshot(snapshot.session.id).tasks).toHaveLength(0);
    expect(runtime.snapshot(snapshot.session.id).assignments).toHaveLength(0);
    await runtime.close();
  });

  test('temporary archive requires accepted work, a durable handoff and Memory', async () => {
    const agents = new LifecycleAgents();
    const memory = lifecycleMemory();
    const runtime = createRuntime({ databasePath: ':memory:', team: defaultTeam, agents, memory });
    try {
      const snapshot = await runtime.openSession({ workspaceRoot: '/workspace' });
      const id = snapshot.session.id;
      const user = { kind: 'user' } as const;
      const spawn = { type: 'team.spawn', memberKey: temporaryReviewer } as const;
      await runtime.execute(id, user, spawn);
      const original = reviewerBinding(runtime, id)!.nativeAgentId!;
      const close = {
        type: 'team.close',
        memberKey: temporaryReviewer,
        agentId: original,
      } as const;
      const { task, assignment } = await assignInvestigation(runtime, id);
      const adjutantId = snapshot.members.find(({ member }) => member.key === 'adjutant')!.binding!
        .nativeAgentId!;
      await expect(
        runtime.execute(id, { kind: 'agent', nativeAgentId: adjutantId }, close),
      ).rejects.toThrow(/leader/i);
      expect(JSON.stringify(await exerciseClose(runtime.execute(id, user, close)))).toMatch(
        /outstanding|unreported/i,
      );
      expect(agents.closes).toBe(0);
      const assignee = { kind: 'agent', nativeAgentId: assignment.nativeAgentId } as const;
      const handoff = {
        type: 'team.handoff',
        assignmentId: assignment.id,
        summary: 'Findings ready for the coordinator',
      } as const;
      await expect(runtime.execute(id, assignee, handoff)).rejects.toThrow(/report/i);
      await runtime.execute(id, assignee, {
        type: 'report.create',
        assignmentId: assignment.id,
        summary: 'Reviewed',
        evidence: 'Findings recorded',
      });
      await settleLifecycleSignals();
      expect(JSON.stringify(await exerciseClose(runtime.execute(id, user, close)))).toMatch(
        /handoff/i,
      );
      await runtime.execute(id, assignee, handoff);
      await settleLifecycleSignals();
      expect(runtime.snapshot(id).subagentHandoffs).toContainEqual({
        id: assignment.id,
        agentId: original,
        summary: handoff.summary,
      });
      expect(JSON.stringify(await exerciseClose(runtime.execute(id, user, close)))).toMatch(
        /outcome|acceptance/i,
      );
      await runtime.execute(id, user, {
        type: 'task.update',
        taskId: task.id,
        status: 'completed',
      });
      await settleLifecycleSignals();
      expect(reviewerBinding(runtime, id)?.state).toBe('bound');
      expect(agents.closes).toBe(0);

      const present = agents.observations.get(original)!;
      if (present.state !== 'present') throw new Error('Expected a live temporary reviewer');
      agents.observations.set(original, { ...present, pendingWork: true });
      expect(JSON.stringify(await exerciseClose(runtime.execute(id, user, close)))).toMatch(
        /native work|permission/i,
      );
      agents.observations.set(original, { ...present, descendants: 'active' });
      expect(JSON.stringify(await exerciseClose(runtime.execute(id, user, close)))).toMatch(
        /child|descendant/i,
      );
      agents.observations.set(original, present);
      const checkpoint = spyOn(memory, 'checkpoint').mockRejectedValueOnce(
        new Error('unavailable fixture history'),
      );
      expect(JSON.stringify(await exerciseClose(runtime.execute(id, user, close)))).toMatch(
        /Memory/i,
      );
      expect(agents.closes).toBe(0);
      await runtime.execute(id, user, close);
      expect(checkpoint).toHaveBeenCalled();
      expect(agents.closes).toBe(1);
      expect(reviewerBinding(runtime, id)?.state).toBe('closed');

      await runtime.execute(id, user, spawn);
      const replacement = reviewerBinding(runtime, id)!.nativeAgentId!;
      expect(replacement).not.toBe(original);
      await expect(
        runtime.execute(id, user, {
          type: 'team.release',
          memberKey: temporaryReviewer,
          agentId: original,
        }),
      ).rejects.toThrow(/binding|identity|matches|changed/i);
      expect(reviewerBinding(runtime, id)?.nativeAgentId).toBe(replacement);
      expect(agents.closes).toBe(1);
    } finally {
      await runtime.close();
      await memory.close();
    }
  });

  test('restart confirms a lost archive acknowledgement without replacing the temporary binding', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-closed-temporary-'));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, 'coordination.sqlite');
    const agents = new LifecycleAgents();
    const memory = lifecycleMemory();
    const options = { databasePath, team: defaultTeam, agents, memory };
    let runtime = createRuntime(options);
    try {
      const session = { id: 'closed-temporary', workspaceRoot: '/workspace' };
      const user = { kind: 'user' } as const;
      const opened = await runtime.openSession(session);
      const leaderId = opened.members.find(({ member }) => member.key === 'leader')!.binding!
        .nativeAgentId!;
      await runtime.execute(session.id, user, { type: 'team.spawn', memberKey: temporaryReviewer });
      const original = reviewerBinding(runtime, session.id)!.nativeAgentId!;
      agents.loseArchiveReceipt = true;
      await exerciseClose(
        runtime.execute(session.id, user, {
          type: 'team.close',
          memberKey: temporaryReviewer,
          agentId: original,
        }),
      );
      expect(agents.closes).toBe(1);
      expect(await runtime.activitySubagents(leaderId)).toContainEqual(
        expect.objectContaining({ agentId: original, state: 'uncertain' }),
      );
      const creates = agents.creates;
      await runtime.close();
      runtime = createRuntime(options);
      await runtime.openSession(session);
      await settleLifecycleSignals();
      expect(reviewerBinding(runtime, session.id)).toMatchObject({
        nativeAgentId: original,
        state: 'closed',
      });
      expect(agents.closes).toBe(1);
      expect(agents.creates).toBe(creates);
      expect(await runtime.activitySubagents(leaderId)).toContainEqual(
        expect.objectContaining({ agentId: original, state: 'archived' }),
      );
    } finally {
      await runtime.close();
      await memory.close();
    }
  });

  test('keeps archive intent after a duplicate request and a blocked retry', async () => {
    const agents = new LifecycleAgents();
    const memory = lifecycleMemory();
    const runtime = createRuntime({ databasePath: ':memory:', team: defaultTeam, agents, memory });
    const attemptStarted = new Gate();
    const acknowledgement = new Gate();
    const attempt = spyOn(agents, 'close').mockImplementationOnce(async () => {
      attemptStarted.resolve();
      await acknowledgement.wait();
      throw new Error('Archive acknowledgement was lost');
    });
    try {
      const { session, members } = await runtime.openSession({ workspaceRoot: '/workspace' });
      const user = { kind: 'user' } as const;
      const leaderId = members.find(({ member }) => member.key === 'leader')!.binding!
        .nativeAgentId!;
      await runtime.execute(session.id, user, { type: 'team.spawn', memberKey: temporaryReviewer });
      const agentId = reviewerBinding(runtime, session.id)!.nativeAgentId!;
      const close = { type: 'team.close', memberKey: temporaryReviewer, agentId } as const;
      const first = exerciseClose(runtime.execute(session.id, user, close));
      await attemptStarted.wait();
      const duplicate = exerciseClose(runtime.execute(session.id, user, close));
      acknowledgement.resolve();
      await Promise.all([first, duplicate]);
      expect(attempt).toHaveBeenCalledTimes(1);
      const present = agents.observations.get(agentId);
      if (present?.state !== 'present') throw new Error('Expected the native agent before archive');
      agents.observations.set(agentId, { ...present, pendingWork: true });
      await exerciseClose(runtime.execute(session.id, user, close));
      expect(await runtime.activitySubagents(leaderId)).toContainEqual(
        expect.objectContaining({
          agentId,
          state: 'uncertain',
          blocker: expect.stringMatching(/native work/),
        }),
      );
      agents.observations.set(agentId, present);
      runtime.recoverSubagentCleanup();
      await settleLifecycleSignals();
      expect(attempt).toHaveBeenCalledTimes(1);

      // > Paseo may expose its positive archive record after the acknowledgement timed out.
      agents.archiveExternally(agentId);
      runtime.recoverSubagentCleanup();
      await settleLifecycleSignals();
      expect(await runtime.activitySubagents(leaderId)).toContainEqual(
        expect.objectContaining({ agentId, state: 'archived' }),
      );
      expect(attempt).toHaveBeenCalledTimes(1);
    } finally {
      acknowledgement.resolve();
      await runtime.close();
      await memory.close();
    }
  });

  test('reopening after a direct Paseo archive preserves an unresolved assignment', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-external-temporary-'));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, 'coordination.sqlite');
    const agents = new LifecycleAgents();
    const options = { databasePath, team: defaultTeam, agents };
    let runtime = createRuntime(options);
    try {
      const session = { id: 'external-temporary', workspaceRoot: '/workspace' };
      await runtime.openSession(session);
      await runtime.execute(
        session.id,
        { kind: 'user' },
        { type: 'team.spawn', memberKey: temporaryReviewer },
      );
      const { task, assignment } = await assignInvestigation(runtime, session.id);
      const before = runtime.snapshot(session.id);
      await runtime.close();
      const persisted = new CoordinationStore(databasePath);
      try {
        // > Model a restart before the runtime admitted this assignment to the native queue.
        persisted.updateAssignment(session.id, assignment.id, 'pending');
      } finally {
        persisted.close();
      }
      agents.archiveExternally(assignment.nativeAgentId);
      // > Ordinary SDK inspection can still see a stored snapshot for an archived agent.
      agents.agents.set(assignment.nativeAgentId, {
        id: assignment.nativeAgentId,
        status: 'closed',
      });
      const sendsBeforeRecovery = agents.sends.length;
      runtime = createRuntime(options);
      await runtime.openSession(session);
      await settleLifecycleSignals();
      const after = runtime.snapshot(session.id);
      expect(after.assignments.find(({ id }) => id === assignment.id)?.status).toBe('pending');
      expect(after.tasks.find(({ id }) => id === task.id)?.status).toBe(
        before.tasks.find(({ id }) => id === task.id)?.status,
      );
      expect(after.reports).toEqual(before.reports);
      expect(after.subagentHandoffs).toEqual(before.subagentHandoffs);
      expect(reviewerBinding(runtime, session.id)?.blocker).toMatch(/outside|external|archived/i);
      expect(agents.closes).toBe(0);
      expect(agents.sends).toHaveLength(sendsBeforeRecovery);
    } finally {
      await runtime.close();
    }
  });

  test.each(['closed', 'unreachable'] as const)(
    'restart preserves pending dispatch while the native agent is %s',
    async (state) => {
      const directory = mkdtempSync(join(tmpdir(), 'ltcook-unavailable-temporary-'));
      temporaryDirectories.push(directory);
      const databasePath = join(directory, 'coordination.sqlite');
      const agents = new LifecycleAgents();
      const options = { databasePath, team: defaultTeam, agents };
      let runtime = createRuntime(options);
      try {
        const session = { id: 'unavailable-temporary', workspaceRoot: '/workspace' };
        const { members } = await runtime.openSession(session);
        const leaderId = members.find(({ member }) => member.key === 'leader')!.binding!
          .nativeAgentId!;
        await runtime.execute(
          session.id,
          { kind: 'user' },
          {
            type: 'team.spawn',
            memberKey: temporaryReviewer,
          },
        );
        const { task, assignment } = await assignInvestigation(runtime, session.id);
        const agentId = assignment.nativeAgentId;
        const present = agents.observations.get(agentId);
        if (present?.state !== 'present') throw new Error('Expected the native assigned agent');
        await runtime.close();
        const persisted = new CoordinationStore(databasePath);
        try {
          persisted.updateAssignment(session.id, assignment.id, 'pending');
        } finally {
          persisted.close();
        }
        agents.observations.set(
          agentId,
          state === 'closed' ? { ...present, state } : { state, id: agentId },
        );
        const sendsBeforeRecovery = agents.sends.length;
        runtime = createRuntime(options);
        await runtime.openSession(session);
        await settleLifecycleSignals();
        const snapshot = runtime.snapshot(session.id);
        expect(snapshot.assignments.find(({ id }) => id === assignment.id)?.status).toBe('pending');
        expect(snapshot.tasks.find(({ id }) => id === task.id)?.status).toBe(task.status);
        expect(agents.sends).toHaveLength(sendsBeforeRecovery);
        expect(await runtime.activitySubagents(leaderId)).toContainEqual(
          expect.objectContaining({ agentId, blocker: expect.stringMatching(new RegExp(state)) }),
        );

        agents.observations.set(agentId, present);
        runtime.recoverSubagentCleanup();
        await settleLifecycleSignals();
        expect(await runtime.activitySubagents(leaderId)).toContainEqual(
          expect.objectContaining({
            agentId,
            blocker: expect.stringMatching(/outstanding assignment/),
          }),
        );
        await runtime.close();
        runtime = createRuntime(options);
        await runtime.openSession(session);
        expect(
          runtime.snapshot(session.id).assignments.find(({ id }) => id === assignment.id),
        ).toMatchObject({ status: 'sent' });
        expect(agents.sends).toHaveLength(sendsBeforeRecovery + 1);
      } finally {
        await runtime.close();
      }
    },
  );

  test('a coordinator release starts cleanup and reserves the binding against another assignment', async () => {
    const agents = new LifecycleAgents();
    const archiveGate = new Gate();
    agents.archiveGate = archiveGate;
    const memory = lifecycleMemory();
    const runtime = createRuntime({ databasePath: ':memory:', team: defaultTeam, agents, memory });
    try {
      const { session, members } = await runtime.openSession({ workspaceRoot: '/workspace' });
      await runtime.execute(
        session.id,
        { kind: 'user' },
        {
          type: 'team.spawn',
          memberKey: temporaryReviewer,
        },
      );
      const agentId = reviewerBinding(runtime, session.id)!.nativeAgentId!;
      const leaderId = members.find(({ member }) => member.key === 'leader')!.binding!
        .nativeAgentId!;
      await runtime.execute(
        session.id,
        { kind: 'agent', nativeAgentId: leaderId },
        {
          type: 'team.release',
          memberKey: temporaryReviewer,
          agentId,
        },
      );
      await agents.archiveStarted.wait();
      const sends = agents.sends.length;
      await expect(
        runtime.execute(
          session.id,
          { kind: 'agent', nativeAgentId: leaderId },
          {
            type: 'team.message',
            memberKey: temporaryReviewer,
            message: 'Please check the handoff',
          },
        ),
      ).rejects.toThrow('The agent has a pending archive operation');
      expect(agents.sends).toHaveLength(sends);

      await expect(assignInvestigation(runtime, session.id)).rejects.toThrow(
        /release|unavailable|assignment/i,
      );
      expect(runtime.snapshot(session.id).assignments).toHaveLength(0);
      archiveGate.resolve();
      await settleLifecycleSignals();
      expect(reviewerBinding(runtime, session.id)?.state).toBe('closed');
      expect(agents.closes).toBe(1);
    } finally {
      archiveGate.resolve();
      await runtime.close();
      await memory.close();
    }
  });

  test('waits for assignment delivery even if the report and handoff arrive first', async () => {
    const agents = new LifecycleAgents();
    const acknowledgement = new Gate();
    agents.sendGate = acknowledgement;
    const memory = lifecycleMemory();
    const runtime = createRuntime({ databasePath: ':memory:', team: defaultTeam, agents, memory });
    try {
      const { session, members } = await runtime.openSession({ workspaceRoot: '/workspace' });
      const user = { kind: 'user' } as const;
      const leaderId = members.find(({ member }) => member.key === 'leader')!.binding!
        .nativeAgentId!;
      await runtime.execute(session.id, user, { type: 'team.spawn', memberKey: temporaryReviewer });
      const agentId = reviewerBinding(runtime, session.id)!.nativeAgentId!;
      const dispatch = assignInvestigation(runtime, session.id);
      await agents.sendStarted.wait();
      const assignment = runtime.snapshot(session.id).assignments[0]!;
      const assignee = { kind: 'agent', nativeAgentId: agentId } as const;
      await runtime.execute(session.id, assignee, {
        type: 'report.create',
        assignmentId: assignment.id,
        summary: 'Reviewed',
        evidence: 'Findings recorded',
      });
      await runtime.execute(session.id, assignee, {
        type: 'team.handoff',
        assignmentId: assignment.id,
        summary: 'Findings ready for the coordinator',
      });
      await runtime.execute(session.id, user, {
        type: 'task.update',
        taskId: assignment.taskId,
        status: 'completed',
      });
      await runtime.execute(session.id, user, {
        type: 'team.release',
        memberKey: temporaryReviewer,
        agentId,
      });
      await settleLifecycleSignals();
      expect(agents.closes).toBe(0);
      expect(await runtime.activitySubagents(leaderId)).toContainEqual(
        expect.objectContaining({ agentId, blocker: expect.stringMatching(/in-flight message/) }),
      );
      acknowledgement.resolve();
      await dispatch;
      await settleLifecycleSignals();
      expect(agents.closes).toBe(1);
      expect(reviewerBinding(runtime, session.id)?.state).toBe('closed');
    } finally {
      acknowledgement.resolve();
      await runtime.close();
      await memory.close();
    }
  });
});

test('guidance inspection distinguishes missing reports from successful or failed native loading', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-guidance-status-'));
  temporaryDirectories.push(directory);
  const runtime = createRuntime({
    databasePath: join(directory, 'db.sqlite'),
    stateDirectory: directory,
    team,
    agents: new FakeAgents(),
  });
  try {
    const snapshot = await runtime.openSession({ workspaceRoot: directory });
    const nativeAgentId = snapshot.members[0]!.binding!.nativeAgentId!;
    const missing = (await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      { type: 'guidance.inspect', nativeAgentId },
    )) as { inspection: { diagnostics: { reason: string }[] } }[];
    expect(missing[0]!.inspection.diagnostics[0]!.reason).toContain('unavailable');
    const inspection = {
      resources: [],
      diagnostics: [
        { source: '/fixture/core/rules/planning.md', reason: 'Required guidance is missing' },
      ],
    };
    await runtime.execute(
      snapshot.session.id,
      { kind: 'agent', nativeAgentId },
      { type: 'guidance.loaded', inspection },
    );
    const failed = await runtime.execute(
      snapshot.session.id,
      { kind: 'user' },
      { type: 'guidance.inspect', nativeAgentId },
    );
    expect(failed).toEqual([{ id: nativeAgentId, inspection }]);
    await expect(
      runtime.execute(
        snapshot.session.id,
        { kind: 'user' },
        { type: 'guidance.inspect', nativeAgentId: 'other-session-agent' },
      ),
    ).rejects.toThrow('not registered');
  } finally {
    await runtime.close();
  }
});

test('one runtime isolates multiple Teams and Sessions while adopting native Leaders idempotently', async () => {
  const agents = new FakeAgents();
  const runtime = createRuntime({
    databasePath: ':memory:',
    team,
    teams: new TeamRegistry([team, defaultTeam]),
    agents,
  });
  try {
    const first = await runtime.openSession({
      id: 'first',
      workspaceRoot: '/workspace',
      teamSelection: team.definition.id,
      leaderAgentId: 'first',
    });
    const second = await runtime.openSession({
      id: 'second',
      workspaceRoot: '/workspace',
      teamSelection: defaultTeam.definition.id,
      leaderAgentId: 'second',
    });
    const third = await runtime.openSession({
      id: 'third',
      workspaceRoot: '/workspace',
      teamSelection: team.definition.id,
      leaderAgentId: 'third',
    });
    expect(first.session.teamInstanceId).toBe(third.session.teamInstanceId);
    expect(first.session.teamInstanceId).not.toBe(second.session.teamInstanceId);
    expect(first.definition.id).toBe(team.definition.id);
    expect(second.definition.id).toBe(defaultTeam.definition.id);
    expect(agents.creates).toBe(0);
    expect(runtime.listSessions('/workspace')).toHaveLength(3);
    expect(runtime.listSessions('/workspace', team.definition.id)).toHaveLength(2);
    expect(runtime.memoryPeers('first', '/workspace').sort()).toEqual(['first', 'third']);
    expect(runtime.memoryPeers('second', '/workspace')).toEqual(['second']);
    expect(runtime.memoryPeers('first', '/elsewhere')).toEqual([]);
    expect(runtime.memoryPeers('unbound', '/workspace')).toEqual([]);
    await runtime.openSession({
      id: 'first',
      workspaceRoot: '/workspace',
      teamSelection: team.definition.id,
      leaderAgentId: 'first',
    });
    await expect(
      runtime.openSession({
        id: 'first',
        workspaceRoot: '/workspace',
        teamSelection: defaultTeam.definition.id,
        leaderAgentId: 'first',
      }),
    ).rejects.toThrow('immutable');
    await expect(
      runtime.openSession({ id: 'first', workspaceRoot: '/elsewhere', leaderAgentId: 'first' }),
    ).rejects.toThrow('workspace');
    await expect(
      runtime.openSession({
        id: 'bad',
        workspaceRoot: '/workspace',
        teamSelection: team.definition.id,
        leaderAgentId: 'other',
      }),
    ).rejects.toThrow('Leader ID');
    expect(runtime.listSessions('/workspace')).toHaveLength(3);
    await expect(
      runtime.execute(
        'first',
        { kind: 'agent', nativeAgentId: 'second' },
        { type: 'guidance.loaded', inspection: { resources: [], diagnostics: [] } },
      ),
    ).rejects.toThrow();
    expect(agents.creates).toBe(0);
    for (const id of ['solo-one', 'solo-two']) {
      await runtime.openSession({
        id,
        leaderAgentId: id,
        workspaceRoot: '/workspace',
        teamSelection: { kind: 'none' },
      });
    }
    expect(runtime.memoryPeers('solo-one', '/workspace')).toEqual(['solo-one']);
    expect(runtime.memoryPeers('solo-two', '/workspace')).toEqual(['solo-two']);
    expect(runtime.memoryPeers('first', '/workspace').sort()).toEqual(['first', 'third']);
  } finally {
    await runtime.close();
  }
});

test('adoption returns before startup, then reconciles one child and resumes without duplicate creation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-adoption-'));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, 'coordination.sqlite');
  const agents = new FakeAgents();
  agents.agents.set('native-leader', { id: 'native-leader', status: 'idle' });
  agents.createGate = new Gate();
  let runtime = createRuntime({ databasePath, team, agents });
  const open = {
    id: 'native-leader',
    workspaceRoot: '/workspace',
    teamSelection: team.definition.id,
    leaderAgentId: 'native-leader',
  };
  try {
    await runtime.openSession(open);
    expect(agents.creates).toBe(0);
    await runtime.execute(
      open.id,
      { kind: 'agent', nativeAgentId: open.id },
      { type: 'guidance.loaded', inspection: { resources: [], diagnostics: [] } },
    );
    await agents.createStarted.wait();
    expect(agents.creates).toBe(1);
    agents.createGate.resolve();
    await runtime.openSession({ id: open.id, workspaceRoot: open.workspaceRoot });
    expect(
      runtime.snapshot(open.id).members.every((member) => member.binding?.state === 'bound'),
    ).toBe(true);
    await runtime.close();
    runtime = createRuntime({ databasePath, team, agents });
    const resumed = await runtime.openSession(open);
    expect(
      resumed.members.find((member) => member.member.key === 'leader')?.binding?.nativeAgentId,
    ).toBe(open.id);
    await runtime.openSession({ id: open.id, workspaceRoot: open.workspaceRoot });
    expect(agents.creates).toBe(1);
  } finally {
    agents.createGate.resolve();
    await runtime.close();
  }
});

test('catalog, list, adoption and preparation APIs enforce explicit authenticated Session identity', async () => {
  const agents = new FakeAgents();
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-history-'));
  temporaryDirectories.push(directory);
  const options = {
    databasePath: join(directory, 'coordination.sqlite'),
    team,
    teams: new TeamRegistry([team, defaultTeam]),
    agents,
  };
  let runtime = createRuntime(options);
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  let activation = new SessionActivation();
  let api = new RuntimeApi(runtime, 'local-user-secret', `127.0.0.1:${address.port}`, activation);
  activation.setWorkspaceActivator((request) =>
    runtime.openSession({
      id: request.sessionId,
      workspaceRoot: request.workspaceRoot,
      teamSelection: request.teamSelection,
      leaderAgentId: request.leaderAgentId,
    }),
  );
  const preparations: Array<{ options: CreateAgentOptions; leaderAgentId: string }> = [];
  api.setPrepareSessionHandler(async (options, leaderAgentId) => {
    preparations.push({ options, leaderAgentId });
    return { env: { LTCOOK_AGENT_API_TOKEN: 'scoped-agent-secret' } };
  });
  const endpoint = await api.listen();
  const post = (route: string, input: unknown, token = 'local-user-secret') =>
    fetch(`${endpoint}/v1/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  const identity = {
    sessionId: 'api-leader',
    leaderAgentId: 'api-leader',
    workspaceRoot: '/workspace',
    teamSelection: team.definition.id,
  };
  try {
    expect((await post('team/catalog', {}, 'wrong-token')).status).toBe(401);
    expect(
      ((await (await post('team/catalog', {})).json()) as { teams: unknown[] }).teams,
    ).toHaveLength(2);
    const opened = await post('session/open', identity);
    expect(opened.status).toBe(200);
    const safe = await opened.text();
    expect(safe).not.toContain('secret');
    expect(JSON.parse(safe).leaderAgentId).toBe(identity.leaderAgentId);
    expect(
      (await post('session/open', { ...identity, teamSelection: defaultTeam.definition.id }))
        .status,
    ).toBe(409);
    expect((await post('session/prepare', { ...identity, workspaceRoot: '/other' })).status).toBe(
      403,
    );
    expect(preparations).toHaveLength(0);
    expect((await post('session/prepare', identity)).status).toBe(200);
    expect(preparations).toEqual([
      {
        leaderAgentId: identity.leaderAgentId,
        options: {
          member: team.definition.members.find(
            (member) => member.key === team.definition.leaderKey,
          ),
          sessionId: identity.sessionId,
          teamId: identity.teamSelection,
          teamInstanceId: JSON.parse(safe).teamInstanceId,
          workspaceRoot: identity.workspaceRoot,
        },
      },
    ]);
    expect(
      (
        (await (await post('session/list', { workspaceRoot: '/workspace' })).json()) as {
          sessions: unknown[];
        }
      ).sessions,
    ).toHaveLength(1);
    expect((await post('snapshot', { workspaceRoot: '/workspace' })).status).toBe(404);
    expect(
      (await post('snapshot', { sessionId: identity.sessionId, workspaceRoot: '/other' })).status,
    ).toBe(403);
    expect(
      (await post('snapshot', { sessionId: identity.sessionId, workspaceRoot: '/workspace' }))
        .status,
    ).toBe(200);
    const sessionOnly = await post('snapshot', { sessionId: identity.sessionId });
    expect(sessionOnly.status).toBe(200);
    expect(((await sessionOnly.json()) as { session: { id: string } }).session.id).toBe(
      identity.sessionId,
    );
    expect((await post('snapshot', { sessionId: 'unknown-session' })).status).toBe(404);
    agents.failNextCreateAfterSideEffect = true;
    const unresolved = await runtime.openSession({ workspaceRoot: '/workspace' });
    const listed = (await (await post('session/list', { workspaceRoot: '/workspace' })).json()) as {
      sessions: Array<{ sessionId: string; leaderAgentId: string | null; blocker?: string }>;
    };
    expect(
      listed.sessions.find((session) => session.sessionId === unresolved.session.id),
    ).toMatchObject({
      leaderAgentId: null,
      blocker: expect.stringContaining('Native create may have succeeded'),
    });
    const cli = await runtime.openSession({ workspaceRoot: '/cli-workspace' });
    const cliLeader = cli.members.find((member) => member.member.key === 'leader')?.binding
      ?.nativeAgentId;
    expect(cliLeader).toBeDefined();
    const removedTeam = await runtime.openSession({
      id: 'removed-team-leader',
      leaderAgentId: 'removed-team-leader',
      workspaceRoot: '/workspace',
      teamSelection: defaultTeam.definition.id,
    });
    const creationsBeforeRecovery = agents.creates;
    await api.close();
    const saved = runtime.snapshot(identity.sessionId);
    await runtime.close();
    runtime = createRuntime({ ...options, teams: new TeamRegistry([team]) });
    activation = new SessionActivation();
    api = new RuntimeApi(runtime, 'local-user-secret', `127.0.0.1:${address.port}`, activation);
    await api.listen();
    expect((await post('snapshot', { sessionId: identity.sessionId })).status).toBe(409);
    expect((await post('snapshot', identity, 'wrong-token')).status).toBe(401);
    for (const changed of [
      { workspaceRoot: '/other' },
      { teamSelection: defaultTeam.definition.id },
      { leaderAgentId: 'other-leader' },
    ])
      expect((await post('snapshot', { ...identity, ...changed })).status).toBe(403);
    const recovered = await post('snapshot', identity);
    expect(recovered.status).toBe(200);
    const recoveredSnapshot = (await recovered.json()) as typeof saved & {
      session: { _metadata?: { duration?: number } };
    };
    // > AppRC read timing is incidental; retain exact equality for all saved coordination data.
    if (recoveredSnapshot.session._metadata?.duration !== undefined) {
      delete recoveredSnapshot.session._metadata.duration;
      if (Object.keys(recoveredSnapshot.session._metadata).length === 0)
        delete recoveredSnapshot.session._metadata;
    }
    expect(recoveredSnapshot).toEqual(JSON.parse(JSON.stringify(saved)));
    const mixedList = await post('session/list', { workspaceRoot: '/workspace' });
    expect(mixedList.status).toBe(200);
    const mixed = (await mixedList.json()) as {
      sessions: Array<{
        sessionId: string;
        teamId: string;
        leaderAgentId: string | null;
        blocker?: string;
      }>;
    };
    expect(
      mixed.sessions.find((session) => session.sessionId === identity.sessionId),
    ).toMatchObject({
      teamId: identity.teamSelection,
      leaderAgentId: identity.leaderAgentId,
    });
    expect(
      mixed.sessions.find((session) => session.sessionId === removedTeam.session.id),
    ).toMatchObject({
      teamId: defaultTeam.definition.id,
      leaderAgentId: null,
      blocker: expect.stringContaining(
        `Saved Team ${defaultTeam.definition.id} is unavailable or invalid`,
      ),
    });
    expect(() => runtime.snapshot(removedTeam.session.id)).toThrow('unavailable or invalid');
    expect(
      runtime.listSessions('/workspace').find((session) => session.id === removedTeam.session.id)
        ?.teamId,
    ).toBe(defaultTeam.definition.id);
    const cliHistory = await post('snapshot', {
      sessionId: cli.session.id,
      leaderAgentId: cliLeader,
      workspaceRoot: cli.session.workspaceRoot,
      teamSelection: cli.session.teamId,
    });
    expect(cliHistory.status).toBe(200);
    expect(((await cliHistory.json()) as { session: { id: string } }).session.id).toBe(
      cli.session.id,
    );
    // > Read-only history recovery must not grant active Session command access.
    expect((await post('snapshot', { sessionId: identity.sessionId })).status).toBe(409);
    expect(
      (
        await post('command', {
          sessionId: identity.sessionId,
          command: { type: 'pass.create', title: 'must stay inactive' },
        })
      ).status,
    ).toBe(403);
    expect(runtime.snapshot(identity.sessionId).passes).toHaveLength(0);
    activation.register(identity.workspaceRoot, identity.sessionId);
    expect((await post('snapshot', { sessionId: identity.sessionId })).status).toBe(200);
    expect(
      (await post('snapshot', { sessionId: identity.sessionId, workspaceRoot: '/other' })).status,
    ).toBe(403);
    expect(agents.creates).toBe(creationsBeforeRecovery);
  } finally {
    await api.close();
    await runtime.close();
  }
});

test('registry loads only known local Teams and validates nested contracts before starting agents', async () => {
  const registry = await TeamRegistry.load();
  expect(registry.resolve('default').definition.id).toBe(defaultTeam.definition.id);
  expect(registry.resolve('default-minimal').definition.id).toBe(team.definition.id);
  expect(registry.catalog().every((entry) => entry.status === 'installed')).toBe(true);
  expect(() => registry.resolve('arbitrary-browser-package')).toThrow('unavailable');
  expect(
    () =>
      new TeamRegistry([
        {
          ...team,
          definition: {
            ...team.definition,
            members: team.definition.members.map((member) => ({ ...member, readOnly: 'false' })),
          },
        } as unknown as typeof team,
      ]),
  ).toThrow();
  const runtime = createRuntime({
    databasePath: ':memory:',
    teams: new TeamRegistry(),
    agents: new FakeAgents(),
  });
  try {
    expect(runtime.teamCatalog()).toEqual([]);
    await expect(runtime.openSession({ workspaceRoot: '/workspace' })).rejects.toThrow(
      'unavailable',
    );
    expect(runtime.listSessions('/workspace')).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test('Team replacement queues, cancels and retires only this Session’s checked members', async () => {
  const agents = new LifecycleAgents();
  const memory = lifecycleMemory();
  const archived: string[] = [];
  const released: string[] = [];
  const reservations = new Map<string, string[]>();
  const startupFailures: unknown[] = [];
  let busy = true;
  let failReload = false;
  let failArchiveFor: string | undefined;
  let loseReserveReply = false;
  let failRelease = false;
  let failReleaseOnce = false;
  let signalRelease: Gate | undefined;
  let checkStartupOnRelease = false;
  const reloads: Array<string | null> = [];
  const backend = Object.assign(agents, {
    async inspectTeamOwner(id: string) {
      return { provider: 'pi', providerSessionId: `pi-${id}` };
    },
    teamTransitions: {
      async reserve(requestId: string, agentIds: string[]) {
        if (busy)
          return {
            status: 'busy' as const,
            blockers: [
              { agentId: agentIds[0], reason: 'Native background work is still running.' },
            ],
          };
        reservations.set(requestId, agentIds);
        if (loseReserveReply) throw new Error('Reservation confirmed but reply was lost');
        return { status: 'reserved' as const };
      },
      async reload(requestId: string, id: string, providerSessionId: string) {
        const staged = runtime.teamPreparation(id, id, requestId);
        if (!staged) throw new Error('No staged configuration');
        reloads.push(staged.teamId);
        if (failReload && staged.phase === 'apply') throw new Error('Provider failed to reopen');
        runtime.teamLoaded(id, id, requestId, providerSessionId, staged.teamId);
      },
      async archive(_requestId: string, id: string) {
        if (id === failArchiveFor) throw new Error('Native archive failed');
        archived.push(id);
        agents.archiveExternally(id);
        return { archivedAt: '2026-11-30T09:00:00Z' };
      },
      async release(requestId: string) {
        if (failReleaseOnce) {
          failReleaseOnce = false;
          throw new Error('Transient release failure');
        }
        if (failRelease) throw new Error('Release unavailable');
        const held = reservations.get(requestId);
        reservations.delete(requestId);
        if (checkStartupOnRelease && held?.includes(first))
          await runtime
            .execute(
              first,
              { kind: 'agent', nativeAgentId: first },
              {
                type: 'guidance.loaded',
                inspection: { resources: [], diagnostics: [] },
              },
            )
            .catch((error: unknown) => startupFailures.push(error));
        released.push(requestId);
        signalRelease?.resolve();
      },
    },
  });
  const secondMember = { ...team.definition.members[1]!, key: 'other', name: 'Other member' };
  const runtime = createRuntime({
    databasePath: ':memory:',
    agents: backend,
    memory,
    team: {
      ...team,
      definition: { ...team.definition, members: [...team.definition.members, secondMember] },
    },
  });
  const workspaceRoot = '/fixture-team-change';
  const first = 'native-owner-a';
  const second = 'native-owner-b';
  const waitFor = async (
    id: string,
    condition: (state: Awaited<ReturnType<typeof runtime.teamBinding>>) => boolean,
  ) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await runtime.teamBinding(id);
      if (condition(state)) return state;
      await Bun.sleep(5);
    }
    throw new Error('The Team change did not reach the expected state');
  };
  try {
    for (const id of [first, second]) {
      agents.agents.set(id, { id, status: 'ready' });
      agents.observations.set(id, {
        id,
        state: 'present',
        parentAgentId: null,
        pendingWork: false,
        descendants: 'clear',
        workspaceRoot,
      });
      await runtime.openSession({ id, workspaceRoot, leaderAgentId: id });
      await runtime.openSession({ id, workspaceRoot });
    }
    const before = runtime.snapshot(first);
    const outgoing = before.members.find(
      ({ member, binding }) => member.key !== before.ownerKey && binding?.nativeAgentId,
    )?.binding?.nativeAgentId;
    expect(outgoing).toBeDefined();
    const later = before.members.find(({ member }) => member.key === secondMember.key)?.binding
      ?.nativeAgentId;
    expect(later).toBeDefined();
    const otherMembers = runtime
      .snapshot(second)
      .members.map(({ binding }) => binding?.nativeAgentId);
    expect(runtime.snapshot(second).session.teamInstanceId).toBe(before.session.teamInstanceId);
    const input = {
      nativeAgentId: first,
      targetTeam: { kind: 'none' as const },
      expectedRevision: 0,
      requestId: 'cancel-me',
    };
    await runtime.changeTeam(input);
    const queued = await waitFor(first, (state) => Boolean(state.change?.blockers.length));
    expect(queued.change?.state).toBe('queued');
    expect(queued.change?.blockers[0]?.reason).toContain('background work');
    expect((await runtime.cancelTeamChange(first, input.requestId, 0)).change?.state).toBe(
      'cancelled',
    );
    expect(reloads).toEqual([]);

    busy = false;
    const observed = agents.observations.get(outgoing!);
    if (observed?.state !== 'present') throw new Error('Fixture lacks a native Team member');
    agents.observations.set(outgoing!, { ...observed, descendants: 'active' });
    await runtime.changeTeam({ ...input, requestId: 'live-descendant' });
    const blocked = await waitFor(first, (state) => Boolean(state.change?.blockers.length));
    expect(blocked.change).toMatchObject({
      state: 'queued',
      blockers: [{ agentId: outgoing, reason: expect.stringContaining('active child') }],
    });
    await runtime.cancelTeamChange(first, 'live-descendant', 0);
    expect(reloads).toEqual([]);
    agents.observations.set(outgoing!, observed);

    loseReserveReply = true;
    failRelease = true;
    const reused = { ...input, requestId: 'lost-reply' };
    await runtime.changeTeam(reused);
    await waitFor(
      first,
      (state) => state.change?.blockers.some(({ reason }) => reason.includes('release')) === true,
    );
    const otherRequest = await runtime.changeTeam({ ...reused, nativeAgentId: second });
    expect(otherRequest.change?.requestId).toBe(reused.requestId);
    await waitFor(
      second,
      (state) => state.change?.blockers.some(({ reason }) => reason.includes('release')) === true,
    );
    expect(reservations.size).toBe(2);
    failRelease = false;
    await runtime.cancelTeamChange(second, reused.requestId, 0);
    expect([...reservations.values()]).toEqual([expect.arrayContaining([first])]);
    await runtime.cancelTeamChange(first, reused.requestId, 0);
    expect(reservations.size).toBe(0);
    loseReserveReply = false;

    checkStartupOnRelease = true;
    failReload = true;
    await runtime.changeTeam({ ...input, requestId: 'recovery' });
    const restored = await waitFor(first, (state) => state.change?.state === 'failed');
    expect(restored.applied).toEqual({ kind: 'team', teamId: team.definition.id });
    expect(restored.revision).toBe(0);
    expect(reloads).toEqual([null, team.definition.id]);
    expect(archived).toEqual([]);
    expect(reservations.size).toBe(0);

    failReload = false;
    failArchiveFor = later!;
    await runtime.changeTeam({ ...input, requestId: 'archive-failed' });
    const failedArchive = await waitFor(first, (state) => state.change?.state === 'failed');
    expect(failedArchive.applied).toEqual({ kind: 'team', teamId: team.definition.id });
    expect(failedArchive.change?.blockers[0]?.reason).toContain('uncertain');
    expect(reloads).toEqual([null, team.definition.id, null, team.definition.id]);
    expect(reservations.size).toBe(0);
    expect(archived).toEqual([outgoing!]);
    expect(runtime.teamBindingRevision(outgoing!)).toBeUndefined();
    expect(runtime.historicalTeamMembers(first)[0]?.binding.nativeAgentId).toBe(outgoing);
    const replacement = () =>
      runtime
        .snapshot(first)
        .members.find(
          ({ member, binding }) =>
            member.key === 'adjutant' &&
            binding?.state === 'bound' &&
            binding.nativeAgentId !== outgoing,
        )?.binding?.nativeAgentId;
    for (let attempt = 0; attempt < 100 && !replacement(); attempt++) await Bun.sleep(5);
    const replacementId = replacement();
    expect(replacementId).toBeDefined();

    failArchiveFor = undefined;
    failReleaseOnce = true;
    signalRelease = new Gate();
    const apply = { ...input, requestId: 'apply' };
    await runtime.changeTeam(apply);
    await Promise.race([
      signalRelease.wait(),
      Bun.sleep(2500).then(() => {
        throw new Error('Core did not retry native release');
      }),
    ]);
    const done = await waitFor(first, (state) => state.change?.state === 'applied');
    expect(done.applied).toEqual({ kind: 'none' });
    expect(done.revision).toBe(1);
    expect(runtime.teamBindingRevision(first)).toBe(1);
    expect(runtime.snapshot(first).members[0]?.binding?.nativeAgentId).toBe(first);
    expect(new Set(archived)).toEqual(new Set([outgoing!, later!, replacementId!]));
    expect(runtime.sessionForConversation(outgoing!)).toBe(first);
    expect(runtime.managedSessionForAgent(outgoing!)).toBeUndefined();
    expect(runtime.historicalTeamMembers(first)[0]?.binding.state).toBe('closed');
    expect(runtime.snapshot(second).members.map(({ binding }) => binding?.nativeAgentId)).toEqual(
      otherMembers,
    );
    expect(runtime.snapshot(second).session.teamInstanceId).toBe(before.session.teamInstanceId);
    await runtime.changeTeam(apply);
    expect(reloads).toEqual([null, team.definition.id, null, team.definition.id, null]);
    expect(startupFailures).toEqual([]);
    expect(released.length).toBeGreaterThanOrEqual(5);
    await expect(async () => runtime.changeTeam({ ...apply, requestId: 'stale-revision' })).toThrow(
      'revision changed',
    );
    expect(() => runtime.teamLoaded(first, first, 'apply', `pi-${first}`, null)).toThrow(
      'does not match',
    );
  } finally {
    await runtime.close();
    memory.close();
  }
});

test('a pending approved independent review blocks an incompatible Team before native reload', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-team-review-obligation-'));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, 'coordination.sqlite');
  const store = new CoordinationStore(databasePath);
  const { id } = store.createSession({
    id: 'pi-owner-review',
    teamId: defaultTeam.definition.id,
    workspaceRoot: directory,
  });
  store.putBinding({
    sessionId: id,
    nativeAgentId: id,
    teamId: defaultTeam.definition.id,
    memberKey: defaultTeam.definition.leaderKey,
    workspaceRoot: directory,
    state: 'bound',
  });
  const pending = store.createPass(
    id,
    { title: 'Approved independent review', planRef: 'approved-plan' },
    { mode: 'independent', required: true },
  );
  store.close();
  let reservations = 0;
  const agents = Object.assign(new FakeAgents(), {
    async inspectTeamOwner() {
      return { provider: 'pi', providerSessionId: 'pi-history' };
    },
    teamTransitions: {
      async reserve() {
        reservations++;
        return { status: 'reserved' as const };
      },
      async reload() {
        throw new Error('Incompatible transitions must not reload the provider');
      },
      async archive() {
        throw new Error('Incompatible transitions must not archive members');
      },
      async release() {},
    },
  });
  const runtime = createRuntime({
    databasePath,
    agents,
    teams: new TeamRegistry([defaultTeam, team]),
  });
  try {
    const requestId = 'incompatible-review';
    await runtime.changeTeam({
      nativeAgentId: id,
      targetTeam: { kind: 'team', teamId: team.definition.id },
      expectedRevision: 0,
      requestId,
    });
    let state = await runtime.teamBinding(id);
    for (let attempt = 0; attempt < 20 && !state.change?.blockers.length; attempt++) {
      await Bun.sleep(5);
      state = await runtime.teamBinding(id);
    }
    expect(state.change?.blockers).toEqual([
      {
        passId: pending.id,
        reason:
          '“Approved independent review” requires independent review. This Team provides no eligible independent reviewer.',
      },
    ]);
    expect(state.applied).toEqual({ kind: 'team', teamId: defaultTeam.definition.id });
    expect(state.revision).toBe(0);
    expect(reservations).toBe(0);
  } finally {
    await runtime.close();
  }
});
