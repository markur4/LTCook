import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import team from '@ltcook/team-default-minimal';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import { RiedService } from '../../../runtime/src/repository/discovery.js';
import type {
  GoalRecord,
  PlanningRecord,
  PreparationScope,
  QuestionRecord,
  RuntimeController,
  RuntimeEvent,
} from '../../../runtime/src/workflow-api/index.js';
import {
  FakeAgents,
  LifecycleAgents,
  lifecycleMemory,
  temporaryDirectories,
} from './runtime-fixtures.js';

export async function fixture(
  selected = team,
  failSends = false,
  verifyArchive = false,
  gitBacked = false,
  prepareOnly = false,
  entry: 'legacy' | 'direct' | 'design' = 'legacy',
  nativeAgents?: FakeAgents,
  goalBeforePreparation = false,
  withoutTeam = false,
  onEvent?: (event: RuntimeEvent) => void,
) {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-planning-'));
  temporaryDirectories.push(directory);
  const agents =
    nativeAgents ?? (verifyArchive || gitBacked ? new LifecycleAgents() : new FakeAgents());
  const memory = verifyArchive ? lifecycleMemory() : undefined;
  agents.failSends = failSends;
  const original = gitBacked ? join(directory, 'original') : directory;
  if (gitBacked) {
    const create = agents.create.bind(agents);
    agents.create = async (options) => {
      const agent = { ...(await create(options)), workspaceRoot: options.workspaceRoot };
      agents.agents.set(agent.id, agent);
      return agent;
    };
    mkdirSync(original);
    execFileSync('git', ['init', '-b', 'main'], { cwd: original });
    execFileSync(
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
        'Fixture base',
      ],
      { cwd: original },
    );
  }
  const databasePath = join(directory, 'coordination.sqlite');
  const stateDirectory = join(directory, 'runtime');
  const ried = gitBacked
    ? new RiedService(join(directory, 'ried'), undefined, () => undefined)
    : undefined;
  const runtime = createRuntime({
    databasePath,
    stateDirectory,
    team: selected,
    agents,
    memory,
    ried,
    onEvent,
  });
  const sessionId = 'planning-session';
  if (withoutTeam) {
    agents.agents.set(sessionId, { id: sessionId, status: 'ready' });
    if (agents instanceof LifecycleAgents)
      agents.observations.set(sessionId, {
        state: 'present',
        id: sessionId,
        parentAgentId: null,
        workspaceRoot: original,
        pendingWork: false,
        descendants: 'clear',
      });
  }
  const snapshot = await runtime.openSession({
    id: sessionId,
    workspaceRoot: original,
    ...(withoutTeam && { leaderAgentId: sessionId, teamSelection: { kind: 'none' } }),
  });
  if (withoutTeam) await runtime.openSession({ id: sessionId, workspaceRoot: original });
  const goal = goalBeforePreparation
    ? ((await runtime.execute(
        snapshot.session.id,
        { kind: 'user' },
        {
          type: 'goal.register',
          title: 'Deliver the managed fixture',
          markdown: '# Approved objective\n',
        },
      )) as GoalRecord)
    : undefined;
  const designPath = join(stateDirectory, 'documents/designs/Design-2026_11_14-16_00-framework.md');
  if (entry === 'legacy') writeFileSync(designPath, '# Design\n');
  const plan = (await runtime.execute(
    snapshot.session.id,
    { kind: 'user' },
    {
      type: entry === 'design' ? 'planning.design.start' : 'planning.start',
      ...(entry === 'legacy' ? { designPath } : {}),
      title: 'Framework',
      ...(goal && { goalId: goal.id }),
      ...(prepareOnly && {
        prepareOnly: true,
        validationPaths: ['validation.txt'],
        checkout: {
          kind: 'create',
          path: join(directory, 'first-pass'),
          branch: 'first-pass',
          startRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: original,
            encoding: 'utf8',
          }).trim(),
          targetBranch: 'main',
        },
      }),
    },
  )) as import('../../../runtime/src/workflow-api/index.js').PlanningRecord;
  return {
    directory,
    original,
    agents,
    databasePath,
    stateDirectory,
    runtime,
    snapshot,
    plan,
    memory,
    ried,
    goal,
  };
}
export async function acceptFixtureScope(
  runtime: RuntimeController,
  sessionId: string,
  plan: PlanningRecord,
) {
  if (!plan.scopeRequired) return;
  const user = { kind: 'user' } as const;
  const current = (await runtime.execute(sessionId, user, {
    type: 'scope.show',
    planId: plan.id,
  })) as (PreparationScope & { accepted: boolean }) | undefined;
  if (current?.accepted) return current;
  const scoped = (await runtime.execute(sessionId, user, {
    type: 'scope.propose',
    planId: plan.id,
    proposal: {
      designDigest: createHash('sha256').update(readFileSync(plan.design.path)).digest('hex'),
      changes: [],
      simplification: 'The fixture needs no source edits during preparation.',
    },
  })) as PreparationScope;
  const question = runtime
    .snapshot(sessionId)
    .questions?.find(({ id }) => id === scoped.questionId) as QuestionRecord;
  await runtime.execute(sessionId, user, {
    type: 'question.answer',
    questionId: question.id,
    expectedRevision: question.revision,
    answer: { kind: 'option', optionId: 'agree' },
  });
  return scoped;
}

export async function finishStages(
  f: Awaited<ReturnType<typeof fixture>>,
  coverageDisposition: 'Resolved' | 'Unresolved' = 'Resolved',
  scope: Pick<
    Extract<
      import('../../../runtime/src/workflow-api/index.js').RuntimeCommand,
      { type: 'planning.submit' }
    >,
    'checkout' | 'passSpecs'
  > = {},
) {
  const designTemplate = readFileSync(
    new URL('../../../modules/modes/ltcook-design/templates/DESIGN.md', import.meta.url),
    'utf8',
  );
  const design = existsSync(f.plan.design.path) ? readFileSync(f.plan.design.path, 'utf8') : '';
  if (!design || design === designTemplate) writeFileSync(f.plan.design.path, '# Design\n');
  await acceptFixtureScope(f.runtime, f.snapshot.session.id, f.plan);
  writeFileSync(f.plan.plan.path, '# Plan\n');
  const first = f.runtime
    .snapshot(f.snapshot.session.id)
    .assignments.find((item) => item.id === f.plan.assignmentId)!;
  await f.runtime.execute(
    first.sessionId,
    { kind: 'agent', nativeAgentId: first.nativeAgentId },
    {
      type: 'planning.submit',
      planId: f.plan.id,
      assignmentId: first.id,
      summary: 'Prefilled',
      evidence: f.plan.plan.path,
    },
  );
  await finishFinalStage(f, coverageDisposition, scope);
}
export async function finishFinalStage(
  f: Awaited<ReturnType<typeof fixture>>,
  coverageDisposition: 'Resolved' | 'Unresolved',
  scope: Pick<
    Extract<
      import('../../../runtime/src/workflow-api/index.js').RuntimeCommand,
      { type: 'planning.submit' }
    >,
    'checkout' | 'passSpecs'
  >,
) {
  const sessionId = f.snapshot.session.id;
  const record = f.runtime.snapshot(sessionId).planning.find(({ id }) => id === f.plan.id)!;
  const final = f.runtime
    .snapshot(sessionId)
    .assignments.find((item) => item.id === record.assignmentId)!;
  await f.runtime.execute(
    sessionId,
    { kind: 'agent', nativeAgentId: final.nativeAgentId },
    {
      type: 'planning.submit',
      planId: record.id,
      assignmentId: final.id,
      summary: 'Finalized',
      ...scope,
      evidence: record.plan.path,
      coverage: ['intent', 'design', 'scope', 'implementation', 'verification', 'delivery'].map(
        (topic) => ({
          topic: topic as import('../../../runtime/src/workflow-api/index.js').PlanTopic,
          disposition: coverageDisposition,
          detail: 'Investigated',
          evidence: {
            kind: 'standing-policy' as const,
            reference: 'Planning fixture acceptance policy',
          },
        }),
      ),
    },
  );
}
export function approval(f: Awaited<ReturnType<typeof fixture>>) {
  const record = f.runtime
    .snapshot(f.snapshot.session.id)
    .planning.find(({ id }) => id === f.plan.id);
  return {
    type: 'planning.approve' as const,
    planId: f.plan.id,
    revision: record?.revision ?? '0'.repeat(64),
    presentationId: record?.presentationId,
  };
}
export async function answerMandatory(f: Awaited<ReturnType<typeof fixture>>) {
  const decisions = f.runtime
    .snapshot(f.snapshot.session.id)
    .decisions.filter(({ planId }) => planId === f.plan.id);
  for (const decision of decisions)
    await f.runtime.execute(
      f.snapshot.session.id,
      { kind: 'user' },
      {
        type: 'decision.answer',
        planId: f.plan.id,
        decisionId: decision.id,
        answer: `Explicit answer for ${decision.category}`,
      },
    );
}
