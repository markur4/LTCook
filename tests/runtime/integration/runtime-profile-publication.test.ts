import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'bun:test';
import defaultTeam from '@ltcook/team-default-minimal';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import type {
  WorkflowFollowUpPorts,
  WorkflowFollowUpSource,
} from '../../../runtime/src/core/workflow-follow-ups.js';
import {
  hasStandingWorkflowGrant,
  loadUserWorkflowProfile,
  type UserWorkflowProfile,
} from '../../../runtime/src/integrations/user-workflow-profile.js';
import { createUserWorkflowPublication } from '../../../runtime/src/integrations/workflow-follow-up-delivery.js';
import { createDeliverRemote } from '../../../runtime/src/operations/deliver-remote.js';
import type { DeliverBinding } from '../../../runtime/src/operations/deliver-service.js';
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

test('Plan publication only admits scoped history above a confirmed GitHub target base', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ltcook-publication-history-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const commit = (title: string) =>
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--no-gpg-sign',
      '-m',
      title,
    );
  try {
    git('init', '-b', 'main');
    git('remote', 'add', 'origin', 'https://github.com/owner/repo.git');
    writeFileSync(path.join(directory, 'old.ts'), 'export const value = 1;\n');
    git('add', 'old.ts');
    commit('Public starting revision');
    const publicBase = git('rev-parse', 'HEAD');
    let remoteTarget = publicBase;
    git('switch', '-c', target.branch);
    const workingPlan = 'agents/draft-pr/PLAN.md';
    mkdirSync(path.join(directory, 'agents/draft-pr'), { recursive: true });
    writeFileSync(path.join(directory, workingPlan), '# Working Plan stays local\n');
    git('add', workingPlan);
    commit('Local starting revision');
    const localBase = git('rev-parse', 'HEAD');
    git('mv', 'old.ts', 'new.ts');
    commit('Move the planned file');
    const binding: DeliverBinding = {
      sessionId,
      agentId: 'owner',
      passId: 'preparation',
      taskId: 'prepare',
      scopeId: 'review',
      planId: 'plan',
      repositoryIdentity: 'fixture',
      remoteRepository: target.repository,
      gitDirectory: git('rev-parse', '--absolute-git-dir'),
      repositoryRoot: directory,
      worktree: directory,
      worktreeIncarnation: 'worktree',
      baseRevision: localBase,
      branch: target.branch,
      targetBranch: target.targetBranch,
    };
    const source: WorkflowFollowUpSource = {
      title: 'Prepared change',
      markdown: '# Presented Plan\n',
      roots: [directory],
      binding,
      paths: new Set(['old.ts', 'new.ts', workingPlan]),
    };
    const event = {
      type: 'plan.presented',
      id: 'presentation',
      planId: 'plan',
      revision: 'plan-1',
    } as const;
    let pushes = 0;
    const publisher = createUserWorkflowPublication(
      { guidance: [], subscriptions: [{ ...subscription, event: event.type }], standingGrants: [] },
      () => ({
        workflowFollowUpSource: () => source,
        verifyWorkflowFollowUpPublication: () => source,
        bindFollowUpDelivery: () => binding,
        delivery: { assertPublishableMarkdown() {}, deliverJournal: () => [] },
      }),
      {
        async invokeFollowUp(input, context, authorize) {
          expect(input.action).toBe('push');
          remoteTarget = '0'.repeat(40);
          await authorize(context, 'push', binding, {
            step: 'push',
            head: git('rev-parse', 'HEAD'),
          });
          pushes++;
          return { status: 'success' };
        },
      },
      directory,
      () =>
        createDeliverRemote({
          beforeMutation() {
            throw new Error('The publication fixture cannot mutate GitHub.');
          },
          async run({ args }) {
            const output = (stdout: string, code = 0) => ({ code, stdout, stderr: '' });
            if (args.includes('repos/owner/repo')) return output('{"private":true}');
            if (args.includes('list')) return output('[]');
            if (args.includes('ls-remote')) {
              const ref = args.at(-1);
              return ref === 'refs/heads/main'
                ? output(`${remoteTarget}\t${ref}\n`)
                : output('', 2);
            }
            throw new Error('Unexpected mocked remote command.');
          },
        }),
    );
    const signal = AbortSignal.timeout(10_000);
    const targets = () => publisher.targets(sessionId, event, signal);
    expect(await targets()).toEqual({
      reason: 'Confirm the work branch starting revision on the GitHub target branch.',
    });

    binding.baseRevision = publicBase;
    expect(await targets()).toEqual({
      reason: 'No verified work-branch diff or eligible Design snapshot is available.',
    });

    binding.branch = 'review/clean-move';
    git('switch', '-c', binding.branch, 'main');
    git('mv', 'old.ts', 'new.ts');
    commit('Move the planned file on the public base');
    const allowed = await targets();
    expect(allowed).toMatchObject([{ source: `git:${git('rev-parse', 'HEAD')}` }]);
    if (!Array.isArray(allowed) || !allowed[0]) throw new Error('Expected a verified destination');
    await expect(
      publisher.publish(
        sessionId,
        {
          id: 'approved-publication',
          event,
          status: 'publishing',
          target: allowed[0],
        },
        undefined,
        signal,
      ),
    ).rejects.toThrow('Confirm the work branch starting revision');
    expect(pushes).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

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
