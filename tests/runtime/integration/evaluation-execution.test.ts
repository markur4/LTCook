import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runDecisionTrackerCase } from '../../../runtime/src/evals/decision-tracker.js';
import { runTask } from '../../../runtime/src/evals/runner.js';
import { PASEO_EVAL_WRAPPER_STATUS_TOOL } from '../../../runtime/src/guidance-api/index.js';
import team from '@ltcook/team-default-minimal';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import type { AgentBackend, Assignment, Task } from '../../../runtime/src/workflow-api/index.js';

function backend() {
  const sends: { id: string; message: string }[] = [];
  const agents = new Map<string, { id: string; status: string }>();
  const value: AgentBackend = {
    async list() {
      return [...agents.values()];
    },
    async create(options) {
      const agent = { id: options.member.key, status: 'ready' };
      agents.set(agent.id, agent);
      return agent;
    },
    async inspect(id) {
      return agents.get(id) ?? null;
    },
    async send(id, message) {
      sends.push({ id, message });
    },
    async close(id) {
      agents.delete(id);
    },
  };
  return { value, sends };
}

describe('evaluation execution scope', () => {
  test('uses production scheduling and delegation without fabricating Plan consent', async () => {
    const agents = backend();
    const runtime = createRuntime({
      databasePath: ':memory:',
      team,
      agents: agents.value,
      evaluation: { sessionId: 'evaluation' },
    });
    try {
      const initial = await runtime.startEvaluation({
        sessionId: 'evaluation',
        workspaceRoot: '/evaluation',
        title: 'Fixture',
        description: 'Read fixture.',
        requireDelegation: true,
      });
      expect(agents.sends[0]?.message).toContain(
        'assigneeKey to an eligible declared member: adjutant',
      );
      const pass = initial.passes[0]!;
      const bootstrap = initial.assignments[0]!;
      const leader = { kind: 'agent' as const, nativeAgentId: 'leader' };
      await expect(
        runtime.execute('evaluation', leader, {
          type: 'task.update',
          taskId: bootstrap.taskId,
          status: 'completed',
        }),
      ).rejects.toThrow('Create a scheduled scenario Task with task.create');
      expect(
        runtime.snapshot('evaluation').tasks.find((item) => item.id === bootstrap.taskId)?.status,
      ).not.toBe('completed');
      const task = (await runtime.execute('evaluation', leader, {
        type: 'task.create',
        passId: pass.id,
        title: 'Fixture work',
        description: 'Read fixture',
        acceptance: 'Correct result',
        assigneeKey: 'adjutant',
      })) as Task;
      expect(runtime.snapshot('evaluation').assignments).toHaveLength(1);
      await runtime.execute('evaluation', leader, {
        type: 'report.create',
        assignmentId: bootstrap.id,
        summary: 'Registered',
        evidence: 'Fixture graph',
      });
      await runtime.execute('evaluation', leader, {
        type: 'task.update',
        taskId: bootstrap.taskId,
        status: 'completed',
      });
      const assignment = runtime
        .snapshot('evaluation')
        .assignments.find((entry) => entry.taskId === task.id) as Assignment;
      expect(assignment.memberKey).toBe('adjutant');
      expect(runtime.authorizeTool('evaluation', 'adjutant', 'bash', {}).allowed).toBe(true);
      expect(runtime.authorizeTool('evaluation', 'unbound', 'bash', {}).allowed).toBe(false);
      await runtime.execute(
        'evaluation',
        { kind: 'agent', nativeAgentId: 'adjutant' },
        {
          type: 'report.create',
          assignmentId: assignment.id,
          summary: '20',
          evidence: 'Actual fixture',
          outcome: 'success',
        },
      );
      const result = runtime.snapshot('evaluation');
      expect(result.passes[0]?.status).toBe('completed');
      expect(result.planning).toHaveLength(0);
      expect(result.approvals).toHaveLength(0);
      expect(agents.sends).toHaveLength(2);
      await expect(runtime.openSession({ id: 'other', workspaceRoot: '/other' })).rejects.toThrow(
        'disposable',
      );
    } finally {
      await runtime.close();
    }
  });

  test('correction scenarios exclude read-only members and reject teams without a writer', async () => {
    for (const leaderReadOnly of [false, true]) {
      const agents = backend();
      const members = team.definition.members.map((member) => ({
        ...member,
        readOnly: member.key === team.definition.leaderKey ? leaderReadOnly : true,
      }));
      const runtime = createRuntime({
        databasePath: ':memory:',
        team: { ...team, definition: { ...team.definition, members } },
        agents: agents.value,
        evaluation: { sessionId: 'evaluation' },
      });
      try {
        const start = runtime.startEvaluation({
          sessionId: 'evaluation',
          workspaceRoot: '/evaluation',
          title: 'Correction',
          description: 'Correct the fixture.',
          requiresWrite: true,
        });
        if (leaderReadOnly) {
          await expect(start).rejects.toThrow(
            'No eligible member can perform the evaluation scenario',
          );
        } else {
          await start;
          expect(agents.sends[0]?.message).toContain(
            'assigneeKey to an eligible declared member: leader.',
          );
        }
      } finally {
        await runtime.close();
      }
    }
  });

  test('ordinary controllers cannot create evaluation execution authority', async () => {
    const agents = backend();
    const runtime = createRuntime({ databasePath: ':memory:', team, agents: agents.value });
    try {
      await runtime.openSession({ id: 'normal', workspaceRoot: '/normal' });
      await expect(
        runtime.startEvaluation({
          sessionId: 'normal',
          workspaceRoot: '/normal',
          title: 'Spoof',
          description: 'Not allowed',
        }),
      ).rejects.toThrow('authority');
      expect(runtime.authorizeTool('normal', 'main', 'bash', {}).allowed).toBe(false);
      const pass = (await runtime.execute(
        'normal',
        { kind: 'user' },
        { type: 'pass.create', title: 'Normal' },
      )) as { id: string };
      await expect(
        runtime.execute(
          'normal',
          { kind: 'user' },
          { type: 'pass.update', passId: pass.id, status: 'running' },
        ),
      ).rejects.toThrow('Plan approval');
    } finally {
      await runtime.close();
    }
  });
});

const nativeFixtureRoot = path.resolve(import.meta.dir, '../../..');
test.skipIf(
  process.platform !== 'linux' ||
    !Bun.which('bwrap') ||
    !Bun.which('node') ||
    !existsSync(path.join(nativeFixtureRoot, 'runtime/dist/evals/worker.js')),
)(
  'qualifies disposable Pi catalogs and the restricted Paseo status wrapper without inference',
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'paseo-comparison-native-'));
    try {
      await mkdir(path.join(directory, 'workspace'));
      await mkdir(path.join(directory, 'guidance'));
      const result = await runTask(
        {
          directory,
          appRoot: nativeFixtureRoot,
          nodeExecutable: Bun.which('node')!,
          teamSelection: 'default',
          arm: 'complete',
          scenario: 'read-only',
          thinking: 'low',
          endpoint: 'http://127.0.0.1:1',
          timeoutMs: 45_000,
          webConfiguration: {},
          comparison: { arm: 'D', mode: 'capture' },
        },
        AbortSignal.timeout(45_000),
      );
      const comparison = result.comparison;
      expect(result.failure).toBeUndefined();
      expect(result.success).toBe(true);
      expect(comparison).toBeDefined();
      expect(result.instructions.effectivePrompt).toBeUndefined();
      const stages = new Set(comparison?.manifests.map(({ actor, phase }) => `${actor}:${phase}`));
      expect([...stages].sort()).toEqual([
        'leader:fresh',
        'leader:resumed',
        'member:fresh',
        'member:resumed',
        'ordinary-pi:fresh',
        'ordinary-pi:resumed',
      ]);
      expect(
        comparison?.manifests.every(
          ({ actor, tools }) =>
            tools.some(({ name }) => name === PASEO_EVAL_WRAPPER_STATUS_TOOL) ===
            (actor !== 'ordinary-pi'),
        ),
      ).toBe(true);
      expect(comparison?.observations).toEqual(
        expect.arrayContaining(
          [
            'workspace',
            'approval-boundary',
            'scoped-agent-status',
            'wrapper-cleanup',
            'temporary-cleanup',
          ].map((id) => expect.objectContaining({ id, verdict: 'passed' })),
        ),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  55_000,
);

test.skipIf(!existsSync(path.join(nativeFixtureRoot, 'runtime/dist/integrations/pi-rpc.js')))(
  'Decision Tracker persists a decision sourced from a native Pi/Paseo timeline offline',
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'decision-tracker-native-test-'));
    try {
      const text = 'Keep the release artifacts in Europe.';
      const result = await runDecisionTrackerCase(
        {
          id: 'native-timeline-test',
          title: 'Native timeline provenance',
          mode: 'deterministic',
          native: true,
          expectedDecisions: [{ alias: 'region', kind: 'explicit', sources: [1], facts: [text] }],
          steps: [
            {
              messages: [{ seq: 1, author: 'user', text }],
              expect: {
                coverage: { 1: 'changes' },
                items: [{ alias: 'region', sources: [1] }],
                requests: 1,
                revisions: 1,
              },
            },
            {
              action: 'reopen',
              expect: { items: [{ alias: 'region', sources: [1] }], requests: 0, revisions: 1 },
            },
          ],
          responses: { 1: { type: 'add', text, sources: [1] } },
        },
        {
          directory,
          inputTokens: 8000,
          signal: AbortSignal.timeout(25_000),
          nativeTimeline: {
            appRoot: nativeFixtureRoot,
            nodeExecutable: Bun.which('node') ?? 'node',
          },
        },
      );
      expect(result.checks.filter(({ verdict }) => verdict !== 'passed')).toEqual([]);
      expect(result.verdict).toBe('passed');
      expect(result.checkpoints[1]?.items).toMatchObject([{ text, sources: [1] }]);
      expect(result.requests).toContainEqual(expect.objectContaining({ seq: 1, sent: true }));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
