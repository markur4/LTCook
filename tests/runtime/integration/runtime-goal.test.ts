import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import team from '@ltcook/team-default-minimal';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import type { GoalRecord, GoalStrategy } from '../../../runtime/src/workflow-api/index.js';
import { Gate, LifecycleAgents, temporaryDirectories } from './runtime-fixtures.js';
import { answerMandatory, approval, finishStages, fixture } from './runtime-planning-fixture.js';

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('Goal pursuit', () => {
  test.each([
    {
      kind: 'conditional',
      branches: [
        {
          passKey: 'second',
          when: { passKey: 'first', verification: 'criterion', result: 'failed' },
        },
      ],
    },
    {
      kind: 'bounded',
      slots: ['first', 'second'],
      until: { passKey: 'first', verification: 'criterion', result: 'passed' },
    },
  ] satisfies GoalStrategy[])(
    'Goal strategy $kind reconciles approved evidence and skips an explicit Pass',
    async (strategy) => {
      const f = await fixture();
      const id = f.snapshot.session.id;
      const user = { kind: 'user' } as const;
      try {
        const goal = (await f.runtime.execute(id, user, {
          type: 'goal.register',
          title: 'Verify the pursuit criterion',
          planId: f.plan.id,
          strategy,
        })) as GoalRecord;
        expect(readFileSync(goal.document.path, 'utf8')).toContain('Verify the pursuit criterion');
        await finishStages(f, 'Resolved', {
          passSpecs: [
            { key: 'first', title: 'Check the criterion', repositories: [] },
            {
              key: 'second',
              title: 'Continue when authorized',
              repositories: [],
              dependsOn: ['first'],
            },
          ],
        });
        await answerMandatory(f);
        const shown = (await f.runtime.execute(id, user, {
          type: 'planning.show',
          planId: f.plan.id,
        })) as typeof f.plan;
        const revision = shown.presented!.goal!.revision;
        const consent = approval(f);
        await expect(
          f.runtime.execute(id, user, {
            ...consent,
            goal: { goalId: goal.id, revision: '0'.repeat(64), expectedVersion: goal.version },
          }),
        ).rejects.toThrow();
        expect(f.runtime.snapshot(id).approvals).toHaveLength(0);
        expect(f.runtime.snapshot(id).passes).toHaveLength(0);
        const approved = (await f.runtime.execute(id, user, {
          ...consent,
          goal: { goalId: goal.id, revision, expectedVersion: goal.version },
        })) as typeof f.plan;
        const [first, second] = approved.passIds!;
        await expect(
          f.runtime.execute(id, user, {
            ...consent,
            goal: { goalId: goal.id, revision: '0'.repeat(64), expectedVersion: goal.version },
          }),
        ).rejects.toThrow('stored Plan approval');
        await f.runtime.execute(id, user, {
          ...consent,
          goal: { goalId: goal.id, revision, expectedVersion: goal.version },
        });
        const active = f.runtime.snapshot(id);
        expect(active.goal?.status).toBe('pursuing');
        expect(active.approvals).toHaveLength(1);
        const handoff = active.tasks.find((task) =>
          task.requestId?.endsWith(':execution-handoff'),
        )!;
        const owner = active.assignments.find(({ taskId }) => taskId === handoff.id)!;
        const leader = { kind: 'agent', nativeAgentId: owner.nativeAgentId } as const;
        const check = (await f.runtime.execute(id, leader, {
          type: 'task.create',
          passId: first!,
          title: 'Observe the criterion',
          description: 'Record the scoped verification result',
          acceptance: 'Record the Goal observation in an accepted report',
          phase: 'verification',
        })) as { id: string };
        await f.runtime.execute(id, leader, {
          type: 'report.create',
          assignmentId: owner.id,
          summary: 'Scheduled',
          evidence: 'Registered the verification Task',
        });
        await f.runtime.execute(id, leader, {
          type: 'task.update',
          taskId: handoff.id,
          status: 'completed',
        });
        const assignment = f.runtime
          .snapshot(id)
          .assignments.find(({ taskId }) => taskId === check.id)!;
        await f.runtime.execute(
          id,
          { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
          {
            type: 'report.create',
            assignmentId: assignment.id,
            outcome: 'success',
            summary: 'Observed the criterion',
            evidence: 'The diagnostic check recorded an accepted result',
            verification: [
              {
                requirement: 'criterion',
                result: 'passed',
                evidence: 'Recorded positive evidence',
                goalObservation: true,
              },
            ],
          },
        );
        expect(f.runtime.snapshot(id).goal).toMatchObject({
          status: 'completed',
          skippedPassIds: [second],
        });
        expect(f.runtime.snapshot(id).workflow?.phase).toBe('complete');
        expect(f.runtime.snapshot(id).tasks.some(({ passId }) => passId === second)).toBe(false);
      } finally {
        await f.runtime.close();
      }
    },
  );

  test('standalone approval rechecks the Goal after waiting for native idleness', async () => {
    const agents = new LifecycleAgents();
    const f = await fixture(team, false, false, true, false, 'direct', agents, true);
    const { id } = f.snapshot.session;
    const user = { kind: 'user' } as const;
    const idleCheck = new Gate();
    const release = new Gate();
    let standaloneApproval: Promise<unknown> | undefined;
    try {
      const standalone = (await f.runtime.execute(id, user, {
        type: 'planning.start',
        title: 'Separate Plan',
      })) as typeof f.plan;
      const separate = { ...f, plan: standalone };
      await finishStages(separate);
      await answerMandatory(separate);
      await finishStages(f);
      await answerMandatory(f);
      const shown = (await f.runtime.execute(id, user, {
        type: 'planning.show',
        planId: f.plan.id,
      })) as typeof f.plan;
      const goal = f.runtime.snapshot(id).goal!;
      await f.runtime.execute(id, user, {
        ...approval(f),
        goal: {
          goalId: goal.id,
          revision: shown.presented!.goal!.revision,
          expectedVersion: goal.version,
        },
      });
      await f.runtime.execute(id, user, {
        type: 'goal.control',
        action: 'pause',
        goalId: goal.id,
        expectedVersion: f.runtime.snapshot(id).goal!.version,
      });
      const paused = f.runtime.snapshot(id);
      expect(paused.goal?.status).toBe('paused');
      const inspect = agents.inspectLifecycle.bind(agents);
      let held = false;
      agents.inspectLifecycle = async (agentId) => {
        if (!held) {
          held = true;
          idleCheck.resolve();
          await release.wait();
        }
        return inspect(agentId);
      };
      standaloneApproval = f.runtime.execute(id, user, approval(separate));
      await Promise.race([
        idleCheck.wait(),
        standaloneApproval.then(() => {
          throw new Error('Standalone approval skipped the idle check');
        }),
      ]);
      await f.runtime.execute(id, user, {
        type: 'goal.control',
        action: 'resume',
        goalId: goal.id,
        expectedVersion: paused.goal!.version,
      });
      expect(f.runtime.snapshot(id).sessionMode).toEqual(paused.sessionMode);
      release.resolve();
      await expect(standaloneApproval).rejects.toThrow('Pause the active Goal');
      const resumed = f.runtime.snapshot(id);
      expect(resumed.goal?.status).toBe('pursuing');
      expect(resumed.approvals).toHaveLength(1);
      const question = resumed.questions?.find(
        ({ subject }) => subject.kind === 'plan-approval' && subject.planId === standalone.id,
      )!;
      await expect(
        f.runtime.execute(id, user, {
          type: 'question.answer',
          questionId: question.id,
          expectedRevision: question.revision,
          answer: { kind: 'option', optionId: 'revise-plan' },
        }),
      ).rejects.toThrow('Pause the active Goal');
      expect(f.runtime.snapshot(id).planning.find(({ id }) => id === standalone.id)?.stage).toBe(
        'awaiting-approval',
      );
      expect(f.runtime.snapshot(id).questions?.find(({ id }) => id === question.id)?.status).toBe(
        'pending',
      );
      expect(f.runtime.snapshot(id).goal?.status).toBe('pursuing');
    } finally {
      release.resolve();
      await standaloneApproval?.catch(() => undefined);
      await f.runtime.close();
    }
  });

  test('admits Goal edits only after pause and rejects Resume until an admitted save settles', async () => {
    const agents = new LifecycleAgents();
    const f = await fixture(team, false, false, true, false, 'direct', agents, true);
    const { id } = f.snapshot.session;
    const user = { kind: 'user' } as const;
    const settled = new Gate();
    const saveStarted = new Gate();
    let writing: ReturnType<typeof f.runtime.userWorkflowFile> | undefined;
    try {
      await finishStages(f);
      await answerMandatory(f);
      const currentGoal = () => f.runtime.snapshot(id).goal!;
      const shown = (await f.runtime.execute(id, user, {
        type: 'planning.show',
        planId: f.plan.id,
      })) as typeof f.plan;
      const presented = shown.presented!;
      const registered = currentGoal();
      await f.runtime.execute(id, user, {
        ...approval(f),
        goal: {
          goalId: registered.id,
          revision: presented.goal!.revision,
          expectedVersion: registered.version,
        },
      });
      const control = (action: 'pause' | 'resume') =>
        f.runtime.execute(id, user, {
          type: 'goal.control',
          goalId: registered.id,
          action,
          expectedVersion: currentGoal().version,
        });
      const file = currentGoal().document.path;
      const status = () => f.runtime.userWorkflowFile({ action: 'status', file });
      expect(currentGoal().status).toBe('pursuing');
      expect(await status()).toMatchObject({ kind: 'tracked', writable: false });

      await control('pause');
      expect(currentGoal().status).toBe('paused');
      const paused = await status();
      expect(paused).toMatchObject({ kind: 'tracked', writable: true });
      if (paused.kind !== 'tracked') throw new Error('Expected the managed Goal file');
      const leader = f.runtime.snapshot(id).members[0]!.binding!.nativeAgentId!;
      const nativeRequest = {
        nativeAgentId: leader,
        workspaceRoot: f.original,
        operation: 'turn',
      } as const;
      const policy = f.runtime.nativeWorkflowPolicy(nativeRequest);
      if (!policy.managed) throw new Error('Expected the managed Goal Leader');
      expect(() =>
        f.runtime.nativeWorkflowPolicy({
          ...nativeRequest,
          admission: {
            action: 'admit',
            id: 'outside-the-paused-goal',
            pid: process.pid,
            revision: policy.revision,
            workspaceIdentity: policy.workspaceIdentity,
            accessKey: policy.accessKey,
            purpose: 'prompt',
          },
        }),
      ).toThrow('Resume the Goal before starting new work');

      const inspect = agents.inspectLifecycle.bind(agents);
      let held = false;
      agents.inspectLifecycle = async (agentId) => {
        if (!held) {
          held = true;
          saveStarted.resolve();
          await settled.wait();
        }
        return inspect(agentId);
      };
      const markdown = '# Updated working Goal\n';
      writing = f.runtime.userWorkflowFile({
        action: 'write',
        file,
        expectedDigest: paused.digest,
        markdown,
      });
      await saveStarted.wait();
      await expect(control('resume')).rejects.toThrow('managed document save');
      expect(currentGoal().status).toBe('paused');
      settled.resolve();
      expect(await writing).toEqual({ kind: 'written' });
      expect(readFileSync(file, 'utf8')).toBe(markdown);
      await control('resume');
      expect(currentGoal().status).toBe('pursuing');
      expect(currentGoal().approvedLink?.revision).toBe(presented.revision);
      expect(await status()).toMatchObject({ kind: 'tracked', writable: false, pending: 1 });
    } finally {
      settled.resolve();
      await writing?.catch(() => undefined);
      await f.runtime.close();
    }
  });

  test('abandoning a required Pass leaves both its approved Plan and Goal unfinished', async () => {
    const f = await fixture();
    const { id } = f.snapshot.session;
    const user = { kind: 'user' } as const;
    try {
      const goal = (await f.runtime.execute(id, user, {
        type: 'goal.register',
        title: 'Deliver the required Pass',
        planId: f.plan.id,
      })) as GoalRecord;
      await finishStages(f, 'Resolved', {
        passSpecs: [{ key: 'required', title: 'Required Pass', repositories: [] }],
      });
      await answerMandatory(f);
      const shown = (await f.runtime.execute(id, user, {
        type: 'planning.show',
        planId: f.plan.id,
      })) as typeof f.plan;
      const approved = (await f.runtime.execute(id, user, {
        ...approval(f),
        goal: {
          goalId: goal.id,
          revision: shown.presented!.goal!.revision,
          expectedVersion: goal.version,
        },
      })) as typeof f.plan;
      const [passId] = approved.passIds!;
      await f.runtime.execute(id, user, { type: 'pass.abandon', passId: passId! });

      const snapshot = f.runtime.snapshot(id);
      expect(snapshot.goal).toMatchObject({ status: 'blocked', skippedPassIds: [] });
      expect(snapshot.workflow).toMatchObject({
        planId: approved.id,
        mode: 'execution',
        phase: 'blocked',
        pass: { id: passId },
        blockers: ['Pass Required Pass is cancelled'],
      });
      expect(snapshot.approvals).toHaveLength(1);
    } finally {
      await f.runtime.close();
    }
  });

  test('a Goal can start from the exact already approved Plan without authorizing another Pass', async () => {
    const f = await fixture();
    const id = f.snapshot.session.id;
    const user = { kind: 'user' } as const;
    try {
      await finishStages(f);
      await answerMandatory(f);
      const consent = approval(f);
      await f.runtime.execute(id, user, consent);
      const before = f.runtime.snapshot(id);
      const goal = (await f.runtime.execute(id, user, {
        type: 'goal.register',
        title: 'Pursue the existing scope',
        planId: f.plan.id,
      })) as GoalRecord;
      const shown = (await f.runtime.execute(id, user, {
        type: 'goal.show',
        goalId: goal.id,
      })) as { presented: { revision: string } };
      await expect(
        f.runtime.execute(id, user, {
          ...consent,
          goal: {
            goalId: goal.id,
            revision: shown.presented.revision,
            expectedVersion: goal.version,
          },
        }),
      ).rejects.toThrow('goal.start');
      await f.runtime.execute(id, user, {
        type: 'goal.start',
        goalId: goal.id,
        planId: f.plan.id,
        expectedVersion: goal.version,
        revision: consent.revision,
        presentationId: consent.presentationId,
        goalRevision: shown.presented.revision,
      });
      const after = f.runtime.snapshot(id);
      expect(after.approvals).toEqual(before.approvals);
      expect(after.passes).toEqual(before.passes);
      expect(after.goal?.status).toBe('pursuing');
      expect(after.sessionMode?.mode).toBe('ltcook-goal');
      await f.runtime.execute(id, user, {
        type: 'approval.create',
        scope: after.approvals[0]!.scope,
        decision: 'rejected',
      });
      expect(f.runtime.snapshot(id).goal).toMatchObject({
        status: 'blocked',
        blocker: expect.stringContaining('scope is unavailable'),
      });
      await expect(
        f.runtime.execute(id, user, { type: 'goal.show', goalId: goal.id }),
      ).resolves.toMatchObject({
        status: 'blocked',
        presented: { revision: shown.presented.revision },
      });
    } finally {
      await f.runtime.close();
    }
  });

  test.each([
    ['held acknowledgement', false],
    ['held acknowledgement', true],
    ['cold restart', false],
  ] as const)(
    'Goal preserves reportless native settlement across %s (No Team: %s)',
    async (interruption, withoutTeam) => {
      const agents = new LifecycleAgents();
      const f = await fixture(
        team,
        false,
        false,
        false,
        false,
        'direct',
        agents,
        false,
        withoutTeam,
      );
      const { id } = f.snapshot.session;
      const user = { kind: 'user' } as const;
      let runtime = f.runtime;
      const acknowledged = new Gate();
      try {
        const goal = (await runtime.execute(id, user, {
          type: 'goal.register',
          title: 'Recover the Goal',
          planId: f.plan.id,
        })) as GoalRecord;
        await finishStages(f, 'Resolved', {
          passSpecs: [{ key: 'proof', title: 'Evidence only', repositories: [] }],
        });
        await answerMandatory(f);
        const plan = (await runtime.execute(id, user, {
          type: 'planning.show',
          planId: f.plan.id,
        })) as typeof f.plan;
        await runtime.execute(id, user, {
          ...approval(f),
          goal: {
            goalId: goal.id,
            revision: plan.presented!.goal!.revision,
            expectedVersion: goal.version,
          },
        });
        const handoff = runtime
          .snapshot(id)
          .tasks.find(({ requestId }) => requestId?.endsWith(':execution-handoff'))!;
        const owner = runtime.snapshot(id).assignments.find(({ taskId }) => taskId === handoff.id)!;
        const leader = { kind: 'agent', nativeAgentId: owner.nativeAgentId } as const;
        const task = (await runtime.execute(id, leader, {
          type: 'task.create',
          passId: handoff.passId,
          phase: 'verification',
          title: 'Check the outcome',
          description: 'Check the outcome',
          acceptance: 'Record evidence',
        })) as { id: string };
        await runtime.execute(id, leader, {
          type: 'report.create',
          assignmentId: owner.id,
          summary: 'Scheduled',
          evidence: 'Verification registered',
        });
        const started = new Gate();
        const send = agents.send.bind(agents);
        agents.send = async (agentId, message) => {
          await send(agentId, message);
          if (!message.includes(`Task ID: ${task.id}.`)) return;
          if (interruption === 'held acknowledgement') {
            agents.publishTurn(agentId, { turnId: 'native-turn', pendingWork: true });
            agents.publishTurn(agentId, { pendingWork: false });
          }
          started.resolve();
          if (interruption === 'held acknowledgement') await acknowledged.wait();
        };
        const completedHandoff = runtime.execute(id, leader, {
          type: 'task.update',
          taskId: handoff.id,
          status: 'completed',
        });
        await started.wait();
        if (interruption === 'held acknowledgement') {
          expect(
            runtime.snapshot(id).assignments.find(({ taskId }) => taskId === task.id)?.status,
          ).toBe('sending');
          acknowledged.resolve();
          await completedHandoff;
        } else {
          await completedHandoff;
          expect(
            runtime.snapshot(id).assignments.find(({ taskId }) => taskId === task.id)?.status,
          ).toBe('sent');
          await runtime.close();
          runtime = createRuntime({
            databasePath: f.databasePath,
            stateDirectory: f.stateDirectory,
            team,
            agents,
          });
          await runtime.openSession({ id, workspaceRoot: f.original });
        }
        const settled = runtime.snapshot(id);
        const assignment = settled.assignments.find(({ taskId }) => taskId === task.id)!;
        expect(assignment.status).toBe('uncertain');
        expect(settled.tasks.find(({ id }) => id === task.id)?.blocker).toContain(
          'without an accepted Task report',
        );
        expect(settled.goal?.status).toBe('blocked');
        await runtime.execute(
          id,
          { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
          {
            type: 'report.create',
            assignmentId: assignment.id,
            outcome: 'success',
            summary: 'Settled',
            evidence: 'Original attempt proof',
          },
        );
        expect(runtime.snapshot(id).goal?.status).toBe('completed');
        expect(
          runtime.snapshot(id).assignments.filter(({ taskId }) => taskId === task.id),
        ).toHaveLength(1);
      } finally {
        acknowledged.resolve();
        await runtime.close();
      }
    },
  );
  test('publishes the exact Goal and retains its registered identity after retirement', async () => {
    const f = await fixture(team, false, false, true, true, 'design', undefined, true);
    const id = f.snapshot.session.id;
    const leaderId = f.snapshot.members[0]!.binding!.nativeAgentId!;
    const user = { kind: 'user' } as const;
    const checkout = f.plan.preparationCheckout!;
    const goalPath = join(checkout.path, 'agents/draft-pr/GOAL.md');
    const selection = { document: 'goal', planId: f.plan.id } as const;
    try {
      expect(f.runtime.snapshot(id).goal?.document).toMatchObject({
        id: f.goal?.document.id,
        path: goalPath,
      });
      expect(f.runtime.workflowDocument(id, selection)).toEqual({
        kind: 'local',
        markdown: '# Approved objective\n',
      });
      const planning = (await f.runtime.execute(id, user, {
        type: 'planning.continue',
        planId: f.plan.id,
      })) as typeof f.plan;
      expect(f.runtime.snapshot(id).sessionMode.mode).toBe('ltcook-goal');
      await finishStages({ ...f, plan: planning }, 'Resolved', {
        passSpecs: [
          {
            key: 'first',
            title: 'Deliver the fixture',
            repositories: [{ root: f.original, checkout }],
          },
        ],
      });
      await answerMandatory(f);
      const goal = f.runtime.snapshot(id).goal!;
      const shown = (await f.runtime.execute(id, user, {
        type: 'planning.show',
        planId: planning.id,
      })) as typeof f.plan;
      const { revision } = shown.presented!.goal!;
      const preparing = f.runtime.delivery.deliverBinding(
        id,
        leaderId,
        'status',
        undefined,
        `preparation:${planning.id}`,
      );
      const publish = { action: 'publish-document', document: 'goal' } as const;
      const signal = AbortSignal.timeout(1000);
      const immutable = { markdown: '# Approved objective\n', revision };
      expect(f.runtime.delivery.deliverPublicationDocument(preparing, publish, signal)).toEqual(
        immutable,
      );
      expect(
        f.runtime.delivery.deliverPublicationDocument(
          preparing,
          { ...publish, body: 'replacement' },
          signal,
        ),
      ).toBeUndefined();
      const request = {
        kind: 'document',
        document: 'goal',
        markdown: immutable.markdown,
        revision,
      } as const;
      const deliveryRecord = {
        id: 'interrupted-document-publication',
        action: 'publish-document',
        passId: preparing.passId,
        taskId: preparing.taskId,
        scopeId: preparing.scopeId,
        agentId: leaderId,
        repositoryIdentity: preparing.repositoryIdentity,
        worktree: preparing.worktree,
        branch: preparing.branch,
        baseRevision: preparing.baseRevision,
        targetBranch: preparing.targetBranch,
        startedAt: '2026-12-03T12:00:00Z',
        checkpoint: { step: 'published', publicationRequest: request },
      } as const;
      f.runtime.delivery.saveDeliverRecord(preparing, {
        ...deliveryRecord,
        outcome: { status: 'pending' },
      });
      const approved = (await f.runtime.execute(id, user, {
        ...approval(f),
        goal: { goalId: goal.id, revision, expectedVersion: goal.version },
      })) as typeof f.plan;
      const binding = f.runtime.delivery.deliverBinding(
        id,
        leaderId,
        'recover',
        undefined,
        preparing.scopeId,
      );
      expect(binding.scopeId).toBe(preparing.scopeId);
      const leaveGoal = {
        type: 'mode.select',
        mode: 'no-mode',
        expectedRevision: f.runtime.snapshot(id).sessionMode.revision,
      } as const;
      const pendingMode = await f.runtime.execute(id, user, leaveGoal);
      expect(pendingMode).toEqual({ mode: 'ltcook-goal', revision: leaveGoal.expectedRevision });
      expect(f.runtime.snapshot(id).goal).toMatchObject({
        status: 'pausing',
        blocker: expect.stringContaining(deliveryRecord.id),
      });
      expect(() =>
        f.runtime.delivery.saveDeliverRecord(binding, {
          ...deliveryRecord,
          id: 'late-publication-admission',
          outcome: { status: 'pending' },
        }),
      ).toThrow('Goal pause holds new publication operations');
      expect(() =>
        f.runtime.delivery.deliverBinding(
          id,
          leaderId,
          'publish-document',
          {
            step: 'publication-pending',
            publication: request,
          },
          binding.scopeId,
        ),
      ).toThrow('Goal pause holds new publication operations');
      expect(
        f.runtime.delivery.deliverBinding(
          id,
          leaderId,
          'publish-document',
          {
            step: 'publication-pending',
            publication: request,
            operationId: deliveryRecord.id,
          },
          binding.scopeId,
        ).scopeId,
      ).toBe(binding.scopeId);
      f.runtime.delivery.saveDeliverRecord(binding, {
        ...deliveryRecord,
        outcome: { status: 'success' },
      });
      await f.runtime.execute(id, user, {
        type: 'mode.set',
        mode: 'goal',
        expectedRevision: f.runtime.snapshot(id).sessionMode.revision,
      });
      expect(f.runtime.snapshot(id).goal?.status).toBe('paused');
      expect(f.runtime.snapshot(id).sessionMode.mode).toBe('no-mode');
      expect(await f.runtime.execute(id, user, leaveGoal)).toEqual(pendingMode);
      writeFileSync(goalPath, '# Changed after consent\n');
      f.runtime.delivery.retireDeliverDocuments(binding);
      f.runtime.delivery.retireDeliverDocuments(binding);
      const retired = f.runtime.snapshot(id).goal!;
      expect(retired.document.id).toBe(goal.document.id);
      expect(retired.document.path).not.toBe(goalPath);
      expect(existsSync(goalPath)).toBe(false);
      expect(
        f.runtime.workflowDocument(id, { ...selection, passId: approved.passIds![0] }),
      ).toEqual({ kind: 'local', markdown: immutable.markdown });
      expect(f.runtime.delivery.deliverPublicationDocument(binding, publish, signal)).toEqual(
        immutable,
      );
      expect(f.runtime.workflowDocument(id, { ...selection, planId: 'unrelated-plan' })).toEqual({
        kind: 'unavailable',
      });
      const relocation = `retire:${planning.id}:goal`;
      const records = new Database(f.databasePath);
      records.run(
        "UPDATE workflow_records SET value=json_set(value, '$.state', 'pending') WHERE kind='document-relocation' AND session_id=? AND id=?",
        [id, relocation],
      );
      records.close();
      await f.runtime.close();
      const recovered = createRuntime({
        databasePath: f.databasePath,
        stateDirectory: f.stateDirectory,
        team,
        agents: f.agents,
      });
      try {
        await recovered.openSession({ id, workspaceRoot: f.original });
        expect(await recovered.execute(id, user, leaveGoal)).toEqual(pendingMode);
        expect(recovered.snapshot(id).sessionMode?.mode).toBe('no-mode');
        expect(recovered.workflowDocument(id, selection)).toEqual({
          kind: 'local',
          markdown: immutable.markdown,
        });
        const persisted = new Database(f.databasePath, { readonly: true });
        try {
          expect(
            persisted
              .query(
                "SELECT json_extract(value, '$.state') AS state FROM workflow_records WHERE kind='document-relocation' AND session_id=? AND id=?",
              )
              .get(id, relocation),
          ).toEqual({ state: 'complete' });
        } finally {
          persisted.close();
        }
      } finally {
        await recovered.close();
      }
    } finally {
      await f.runtime.close();
    }
  });
});
