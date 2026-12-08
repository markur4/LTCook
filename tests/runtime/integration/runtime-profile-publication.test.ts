import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'bun:test';
import defaultTeam from '@ltcook/team-default-minimal';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import type { WorkflowFollowUpPorts } from '../../../runtime/src/core/workflow-follow-ups.js';
import {
  hasStandingWorkflowGrant,
  loadUserWorkflowProfile,
  type UserWorkflowProfile,
} from '../../../runtime/src/integrations/user-workflow-profile.js';
import type { PlanningRecord } from '../../../runtime/src/workflow-api/index.js';
import { FakeAgents } from './runtime-fixtures.js';
import {
  fixture as planningFixture,
  finishFinalStage,
  finishStages,
} from './runtime-planning-fixture.js';

const user = { kind: 'user' } as const;
const sessionId = 'publication-fixture';
const target = {
  repository: 'owner/repo',
  targetBranch: 'main',
  branch: 'review/workflow',
  visibility: 'private',
  scopeId: 'repository-bound-scope',
  source: 'confirmed-workflow-revision',
} as const;
const subscription = {
  event: 'design.finished',
  repository: target.repository,
  targetBranch: target.targetBranch,
} as const;

async function eventually(fn: () => boolean) {
  const end = Date.now() + 2000;
  while (!fn()) {
    if (Date.now() >= end) throw new Error('The publication receipt did not settle');
    await Bun.sleep(10);
  }
}

async function finishDesign(runtime: ReturnType<typeof createRuntime>, markdown: string) {
  const plan = (await runtime.execute(sessionId, user, {
    type: 'planning.design.start',
    title: 'Workflow proposal',
  })) as PlanningRecord;
  writeFileSync(plan.design.path, markdown);
  const action = {
    type: 'mode.action',
    expectedRevision: runtime.snapshot(sessionId).sessionMode!.revision,
    action: {
      name: 'finish-design',
      planId: plan.id,
      expectedDigest: createHash('sha256').update(markdown).digest('hex'),
    },
  } as const;
  await runtime.execute(sessionId, user, action);
  await runtime.execute(sessionId, user, action);
  return plan;
}

function fixture(
  directory: string,
  profile?: UserWorkflowProfile,
  publication?: Pick<WorkflowFollowUpPorts, 'targets' | 'publish'>,
) {
  const agents = new FakeAgents();
  return async () => {
    const runtime = createRuntime({
      databasePath: path.join(directory, 'coordination.sqlite'),
      stateDirectory: path.join(directory, 'runtime'),
      team: defaultTeam,
      agents,
      userWorkflowProfile: profile,
      userWorkflowPublication: publication,
    });
    await runtime.openSession({ id: sessionId, workspaceRoot: directory });
    return runtime;
  };
}

test('a User profile keeps stage resources and standing publication authority scoped to their exact targets', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ltcook-user-profile-'));
  try {
    expect(loadUserWorkflowProfile(directory)).toBeUndefined();
    const root = path.join(directory, 'workflows');
    mkdirSync(root);
    writeFileSync(path.join(root, 'design.md'), '# Release review guidance\n');
    const file = path.join(root, 'profile.json');
    const config = {
      version: 1,
      guidance: [{ stage: 'design', file: 'design.md' }],
      subscriptions: [subscription],
      standingGrants: [{ ...subscription, branch: target.branch, visibility: 'private' }],
    };
    writeFileSync(file, JSON.stringify(config));
    const profile = loadUserWorkflowProfile(directory)!;
    expect(profile.guidance[0]).toMatchObject({
      stage: 'design',
      markdown: '# Release review guidance\n',
    });
    expect(hasStandingWorkflowGrant(profile, { ...target, ...subscription })).toBe(true);
    expect(
      hasStandingWorkflowGrant(profile, { ...target, ...subscription, visibility: 'public' }),
    ).toBe(false);
    expect(hasStandingWorkflowGrant(profile, { ...target, ...subscription, branch: 'other' })).toBe(
      false,
    );
    symlinkSync(path.join(root, 'design.md'), path.join(root, 'other.md'));
    writeFileSync(
      file,
      JSON.stringify({ ...config, guidance: [{ stage: 'design', file: 'other.md' }] }),
    );
    expect(() => loadUserWorkflowProfile(directory)).toThrow(
      'regular files inside the profile directory',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('profile off leaves confirmed Design available locally and never calls publication ports', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ltcook-publication-off-'));
  let queries = 0;
  const runtime = await fixture(directory, undefined, {
    async targets() {
      queries += 1;
      return [target];
    },
    async publish() {
      throw new Error('A disabled profile must never publish');
    },
  })();
  try {
    const document = await finishDesign(runtime, '# Ready to review locally\n');
    expect(runtime.snapshot(sessionId).workflowFollowUps).toBeUndefined();
    expect(runtime.snapshot(sessionId).planning[0]?.id).toBe(document.id);
    expect(queries).toBe(0);
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('authenticated publication remains separate from execution and reconciles an uncertain Design issue after restart', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ltcook-publication-replay-'));
  const profile = { guidance: [], subscriptions: [subscription], standingGrants: [] };
  let calls = 0;
  const observedIssues = new Set<string>();
  const start = fixture(directory, profile, {
    async targets() {
      return [target];
    },
    async publish(_id, receipt) {
      calls += 1;
      if (observedIssues.has(receipt.id))
        return { kind: 'published', url: 'https://github.com/owner/repo/issues/1' };
      observedIssues.add(receipt.id);
      return { kind: 'uncertain', reason: 'GitHub response did not arrive.' };
    },
  });
  let runtime = await start();
  try {
    await finishDesign(runtime, '# Confirmed Design\n');
    await eventually(
      () =>
        runtime
          .snapshot(sessionId)
          .questions?.some(({ subject }) => subject.kind === 'workflow-publication') === true,
    );
    const question = runtime
      .snapshot(sessionId)
      .questions!.find(({ subject }) => subject.kind === 'workflow-publication')!;
    expect(calls).toBe(0);
    const answer = {
      type: 'question.answer',
      questionId: question.id,
      expectedRevision: question.revision,
    } as const;
    await expect(
      runtime.execute(sessionId, user, {
        ...answer,
        answer: { kind: 'text', text: 'Looks good' },
      }),
    ).rejects.toThrow('Choose Publish or Keep local');
    await runtime.execute(sessionId, user, {
      ...answer,
      answer: { kind: 'option', optionId: 'publish' },
    });
    await eventually(
      () =>
        runtime
          .snapshot(sessionId)
          .workflowFollowUps?.some(({ status }) => status === 'uncertain') === true,
    );
    expect(runtime.snapshot(sessionId).approvals).toHaveLength(0);
    await runtime.close();
    runtime = await start();
    await eventually(
      () =>
        runtime
          .snapshot(sessionId)
          .workflowFollowUps?.some(({ status }) => status === 'published') === true,
    );
    expect(runtime.snapshot(sessionId).workflowFollowUps).toMatchObject([
      { status: 'published', url: 'https://github.com/owner/repo/issues/1' },
    ]);
    expect(calls).toBe(2);
    expect(observedIssues.size).toBe(1);
    expect(runtime.snapshot(sessionId).approvals).toHaveLength(0);
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a standalone Plan can be reviewed locally after failed push or declined publication and reuse its draft after re-presentation', async () => {
  const planSubscription = { ...subscription, event: 'plan.presented' } as const;
  const revisions: string[] = [];
  let pushSucceeds = false;
  const f = await planningFixture(
    defaultTeam,
    false,
    false,
    false,
    false,
    'legacy',
    undefined,
    false,
    false,
    undefined,
    {
      userWorkflowProfile: { guidance: [], subscriptions: [planSubscription], standingGrants: [] },
      userWorkflowPublication: {
        async targets() {
          return [target];
        },
        async publish(_id, receipt, issueUrl) {
          expect(issueUrl).toBeUndefined();
          revisions.push(receipt.event.revision);
          return pushSucceeds
            ? { kind: 'published', url: 'https://github.com/owner/repo/pull/42' }
            : { kind: 'blocked', reason: 'Git rejected the authorized branch push.' };
        },
      },
    },
  );
  const { runtime } = f;
  const id = f.snapshot.session.id;
  async function answerPublication(optionId: 'publish' | 'decline-publication') {
    const active = () =>
      runtime
        .snapshot(id)
        .questions?.find(
          ({ subject, status }) => subject.kind === 'workflow-publication' && status === 'pending',
        );
    await eventually(() => active() !== undefined);
    const question = active()!;
    await runtime.execute(id, user, {
      type: 'question.answer',
      questionId: question.id,
      expectedRevision: question.revision,
      answer: { kind: 'option', optionId },
    });
  }
  const revise = async (markdown: string) => {
    await runtime.execute(id, user, { type: 'planning.continue', planId: f.plan.id });
    writeFileSync(f.plan.plan.path, markdown);
    await finishFinalStage(f, 'Resolved', {});
  };
  try {
    await finishStages(f);
    const first = runtime.snapshot(id).planning[0]!.revision!;
    expect(revisions).toEqual([]);
    await answerPublication('publish');
    await eventually(
      () =>
        runtime.snapshot(id).workflowFollowUps?.some(({ status }) => status === 'blocked') === true,
    );
    const current = runtime.snapshot(id);
    expect(current.planning[0]).toMatchObject({ stage: 'awaiting-approval', revision: first });
    expect(current.approvals).toHaveLength(0);
    pushSucceeds = true;
    await runtime.execute(id, user, {
      type: 'workflow.follow-up.retry',
      followUpId: current.workflowFollowUps![0].id,
    });
    await eventually(
      () =>
        runtime.snapshot(id).workflowFollowUps?.some(({ status }) => status === 'published') ===
        true,
    );
    await revise('# Plan with material review feedback\n');
    const second = runtime.snapshot(id).planning[0]!.revision!;
    await answerPublication('publish');
    await eventually(
      () =>
        runtime.snapshot(id).workflowFollowUps?.filter(({ status }) => status === 'published')
          .length === 2,
    );
    expect(first).not.toEqual(second);
    expect(revisions).toEqual([first, first, second]);
    expect(new Set(runtime.snapshot(id).workflowFollowUps!.map(({ url }) => url))).toEqual(
      new Set(['https://github.com/owner/repo/pull/42']),
    );
    await revise('# Plan for private review\n');
    await answerPublication('decline-publication');
    await eventually(
      () =>
        runtime.snapshot(id).workflowFollowUps?.some(({ status }) => status === 'declined') ===
        true,
    );
    expect(revisions).toHaveLength(3);
    expect(runtime.snapshot(id).approvals).toHaveLength(0);
  } finally {
    await runtime.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
