import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import defaultTeam from '@ltcook/team-default';
import { expect, test } from 'bun:test';
import { PassScheduler } from '../../../runtime/src/core/pass-scheduler.js';
import { CoordinationStore } from '../../../runtime/src/storage/coordination.js';
import type { Task } from '../../../runtime/src/workflow-api/index.js';

function fixture(reviewBeforeIntegration: boolean) {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-integration-gate-'));
  const store = new CoordinationStore(join(directory, 'coordination.sqlite'));
  const session = store.createSession({
    teamId: defaultTeam.definition.id,
    workspaceRoot: '/worktree',
  });
  const pass = store.createPass(session.id, { title: 'Deliver scoped change' });
  store.updatePass(session.id, { passId: pass.id, status: 'running' });
  const makeTask = (title: string, attributes: Partial<Task> = {}) =>
    store.createTask(session.id, {
      passId: pass.id,
      title,
      description: title,
      acceptance: title,
      ...attributes,
    });
  const handoff = makeTask('Handoff', {
    requestId: `${pass.id}:execution-handoff`,
    scheduled: false,
  });
  store.updateTask(session.id, { taskId: handoff.id, status: 'completed' });
  for (const memberKey of ['senior', 'reviewer']) {
    store.putBinding({
      sessionId: session.id,
      teamId: session.teamId,
      memberKey,
      nativeAgentId: memberKey,
      workspaceRoot: session.workspaceRoot,
      state: 'bound',
    });
  }
  const scheduler = new PassScheduler(store, {
    isClosed: () => false,
    executionAllowed: () => true,
    teamFor: () => defaultTeam,
    async deliverAssignment(assignment) {
      store.updateAssignment(session.id, assignment.id, 'sent');
    },
    emit() {},
    reviewBeforeIntegration: () => reviewBeforeIntegration,
  });
  const assignments = (taskId: string) =>
    store.listAssignments(session.id).filter((assignment) => assignment.taskId === taskId);
  const reviewTask = () => store.listTasks(session.id).find((task) => task.phase === 'review')!;
  const finishReview = (task: Task) => {
    const assignment = assignments(task.id).at(-1)!;
    return store.createReview(session.id, {
      passId: pass.id,
      assignmentId: assignment.id,
      nativeAgentId: assignment.nativeAgentId,
      kind: 'independent',
      revision: store.getPass(session.id, pass.id).revision,
      outcome: 'accepted',
      summary: 'Reviewed',
      verification: [
        { requirement: 'deliver.reviewed-head', result: 'passed', evidence: 'a'.repeat(40) },
      ],
    });
  };
  const finishTask = (task: Task) => {
    const assignment = assignments(task.id).at(-1)!;
    store.createReport(
      session.id,
      {
        assignmentId: assignment.id,
        nativeAgentId: assignment.nativeAgentId,
        outcome: 'success',
        summary: 'Completed',
        evidence: 'Observed the result',
      },
      { preservePassRevision: reviewBeforeIntegration && task.phase === 'integration' },
    );
  };
  return {
    store,
    session,
    pass,
    scheduler,
    makeTask,
    reviewTask,
    assignments,
    finishReview,
    finishTask,
    close() {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('Deliver finishes review and waits for integration approval before dispatch and completion', async () => {
  const f = fixture(true);
  try {
    const approval = { action: 'integration', resourceId: 'target', revision: 'checked' };
    const integrate = f.makeTask('Integrate', {
      phase: 'integration',
      assigneeKey: 'senior',
      approvalScopes: [approval],
    });
    await f.scheduler.schedule(f.session);
    expect(f.assignments(integrate.id)).toHaveLength(0);
    const review = f.reviewTask();
    expect(review.verificationRequirements).toEqual(['deliver.reviewed-head']);
    expect(f.assignments(review.id)).toHaveLength(1);
    const accepted = f.finishReview(review);
    await f.scheduler.schedule(f.session);
    expect(f.assignments(integrate.id)).toHaveLength(0);
    expect(f.store.getPass(f.session.id, f.pass.id).status).toBe('running');

    f.store.createApproval(f.session.id, { scope: approval, decision: 'approved' });
    await f.scheduler.schedule(f.session);
    expect(f.assignments(integrate.id)).toHaveLength(1);
    expect(f.store.getPass(f.session.id, f.pass.id).revision).toBe(accepted.revision);
    f.finishTask(integrate);
    expect(f.store.getPass(f.session.id, f.pass.id).status).toBe('running');
    await f.scheduler.schedule(f.session);
    expect(f.store.getPass(f.session.id, f.pass.id).status).toBe('completed');
  } finally {
    f.close();
  }
});

test('an integration correction invalidates review and reopens the same review Task', async () => {
  const f = fixture(true);
  try {
    const approval = { action: 'integration', resourceId: 'target', revision: 'checked' };
    const integrate = f.makeTask('Integrate', {
      phase: 'integration',
      assigneeKey: 'senior',
      approvalScopes: [approval],
    });
    await f.scheduler.schedule(f.session);
    const review = f.reviewTask();
    const accepted = f.finishReview(review);
    const correction = f.makeTask('Correct the candidate', {
      phase: 'integration-fix',
      assigneeKey: 'senior',
      correctionOfTaskId: integrate.id,
    });
    await f.scheduler.schedule(f.session);
    expect(f.assignments(correction.id)).toHaveLength(1);
    f.finishTask(correction);
    f.store.createApproval(f.session.id, { scope: approval, decision: 'approved' });
    await f.scheduler.schedule(f.session);
    expect(f.reviewTask().id).toBe(review.id);
    expect(f.assignments(review.id)).toHaveLength(2);
    expect(f.assignments(integrate.id)).toHaveLength(0);
    expect(f.store.getPass(f.session.id, f.pass.id).revision).toBeGreaterThan(accepted.revision);
    f.finishReview(review);
    await f.scheduler.schedule(f.session);
    expect(f.assignments(integrate.id)).toHaveLength(1);
  } finally {
    f.close();
  }
});

test('legacy scheduling dispatches integration before the review gate', async () => {
  const f = fixture(false);
  try {
    const integrate = f.makeTask('Integrate', {
      phase: 'integration',
      assigneeKey: 'senior',
    });
    await f.scheduler.schedule(f.session);
    expect(f.assignments(integrate.id)).toHaveLength(1);
    expect(f.reviewTask()).toBeUndefined();
  } finally {
    f.close();
  }
});
