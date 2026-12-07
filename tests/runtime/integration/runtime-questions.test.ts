import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import { CoordinationStore } from '../../../runtime/src/storage/coordination.js';
import team from '@ltcook/team-default-minimal';
import type {
  PreparationScope,
  QuestionDraft,
  QuestionRecord,
} from '../../../runtime/src/workflow-api/index.js';
import { FakeAgents, Gate } from './runtime-fixtures.js';
import { finishStages, fixture } from './runtime-planning-fixture.js';

test('a managed owner asks before a Plan, resumes, and receives one confirmed answer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-questions-'));
  const workspaceRoot = join(directory, 'workspace');
  mkdirSync(workspaceRoot);
  const id = 'no-team-owner';
  const agents = new FakeAgents();
  agents.agents.set(id, { id, status: 'ready', workspaceRoot });
  const options = {
    databasePath: join(directory, 'coordination.sqlite'),
    stateDirectory: join(directory, 'state'),
    agents,
  };
  let runtime = createRuntime(options);
  const user = { kind: 'user' } as const;
  const owner = { kind: 'agent', nativeAgentId: id } as const;
  const draft: QuestionDraft = {
    requestId: 'repository-boundary',
    subject: { kind: 'session' },
    prompt: 'Which repository should this change cover?',
    evidence: 'The current workspace contains the related client.',
    whyNow: 'The repository choice affects the later Design.',
    reason: 'The request does not name its target repository.',
    blocking: false,
    options: [
      { id: 'client', label: 'Client', consequence: 'Keep the change in this workspace.' },
      {
        id: 'shared',
        label: 'Shared library',
        consequence: 'Investigate the shared library first.',
      },
    ],
  };
  try {
    await runtime.openSession({
      id,
      workspaceRoot,
      leaderAgentId: id,
      teamSelection: { kind: 'none' },
    });
    await runtime.openSession({ id, workspaceRoot });
    const ask = { type: 'question.ask', question: draft } as const;
    const pending = (await runtime.execute(id, owner, ask)) as QuestionRecord;
    expect(pending.status).toBe('pending');
    expect(runtime.snapshot(id).planning).toEqual([]);
    expect(await runtime.execute(id, owner, { type: 'question.list' })).toEqual([pending]);
    expect(await runtime.execute(id, owner, ask)).toEqual(pending);
    await expect(
      runtime.execute(id, owner, {
        ...ask,
        question: { ...draft, prompt: 'A materially different question?' },
      }),
    ).rejects.toThrow('different content');

    await runtime.close();
    runtime = createRuntime(options);
    await runtime.openSession({ id, workspaceRoot });
    const text = {
      type: 'question.answer',
      questionId: pending.id,
      expectedRevision: pending.revision,
      answer: { kind: 'text', text: 'Start in the client.' },
    } as const;
    await expect(runtime.execute(id, owner, text)).rejects.toThrow('authenticated user');
    const replies = await Promise.allSettled([
      runtime.execute(id, user, text),
      runtime.execute(id, user, { ...text, answer: { kind: 'option', optionId: 'shared' } }),
    ]);
    expect(replies[0]?.status).toBe('fulfilled');
    expect(replies[1]?.status).toBe('rejected');
    const record = runtime.snapshot(id).questions?.[0];
    expect(record).toMatchObject({ status: 'answered', answer: text.answer, answeredBy: 'user' });
    expect(await runtime.execute(id, user, text)).toEqual(record);

    const native = { nativeAgentId: id, workspaceRoot, operation: 'turn' } as const;
    const policy = runtime.nativeWorkflowPolicy(native);
    if (!policy.managed) throw new Error('Expected the managed owner');
    const turn = {
      action: 'admit',
      id: randomUUID(),
      pid: process.pid,
      revision: policy.revision,
      purpose: 'prompt',
      workspaceIdentity: policy.workspaceIdentity,
      accessKey: policy.accessKey,
    } as const;
    const admitted = runtime.nativeWorkflowPolicy({ ...native, admission: turn });
    if (!admitted.managed || !admitted.questionAnswers)
      throw new Error('Expected the confirmed answer');
    expect(admitted.questionAnswers.text).toContain(text.answer.text);
    runtime.nativeWorkflowPolicy({
      ...native,
      admission: {
        action: 'acknowledge-questions',
        id: turn.id,
        receipt: admitted.questionAnswers.receipt,
      },
    });
    runtime.nativeWorkflowPolicy({ ...native, admission: { action: 'settle', id: turn.id } });
    const next = runtime.nativeWorkflowPolicy({
      ...native,
      admission: { ...turn, id: randomUUID() },
    });
    expect(next).not.toHaveProperty('questionAnswers');
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('scope consent carries from Design into Plan and preserves only small estimate corrections', async () => {
  const f = await fixture(team, false, false, false, false, 'design');
  const id = f.snapshot.session.id;
  const user = { kind: 'user' } as const;
  try {
    writeFileSync(f.plan.design.path, '# Scoped Design\n');
    let designDigest = createHash('sha256').update(readFileSync(f.plan.design.path)).digest('hex');
    const propose = (added: number, estimateCorrection?: string) =>
      f.runtime.execute(id, user, {
        type: 'scope.propose',
        planId: f.plan.id,
        proposal: {
          designDigest,
          changes: [
            {
              path: 'src/feature.ts',
              purpose: 'Handle scoped input.',
              estimate: { kind: 'lines', added, removed: 2 },
            },
          ],
          simplification: 'Reuse the existing command handler.',
          estimateCorrection,
        },
      }) as Promise<PreparationScope>;
    const first = await propose(20);
    const question = f.runtime.snapshot(id).questions?.find(({ id }) => id === first.questionId);
    expect(question?.attachment?.markdown).toContain('feature.ts  [+20 −2]');
    expect(readFileSync(f.plan.design.path, 'utf8')).toBe('# Scoped Design\n');
    expect(await propose(20)).toMatchObject({
      questionId: first.questionId,
      revision: first.revision,
    });
    const agreement = {
      type: 'question.answer',
      questionId: first.questionId,
      expectedRevision: question!.revision,
      answer: { kind: 'option', optionId: 'agree' },
    } as const;
    writeFileSync(f.plan.design.path, '# Edited Design\n');
    await expect(f.runtime.execute(id, user, agreement)).rejects.toThrow('scope changed');
    designDigest = createHash('sha256').update(readFileSync(f.plan.design.path)).digest('hex');
    expect(await propose(20)).toMatchObject({ questionId: first.questionId });
    await f.runtime.execute(id, user, agreement);
    await f.runtime.execute(id, user, {
      type: 'mode.action',
      expectedRevision: f.runtime.snapshot(id).sessionMode!.revision,
      action: { name: 'continue-to-plan', planId: f.plan.id },
    });
    const readScope = () => f.runtime.execute(id, user, { type: 'scope.show', planId: f.plan.id });
    expect(await readScope()).toMatchObject({ accepted: true, revision: first.revision });
    expect(await propose(22, 'The fixture adds two assertions.')).toMatchObject({
      questionId: first.questionId,
    });
    const expanded = await propose(24, 'The new estimate includes more cases.');
    expect(expanded.questionId).not.toBe(first.questionId);
    expect(await readScope()).toMatchObject({ accepted: false, revision: expanded.revision });
    expect(f.runtime.snapshot(id).passes).toHaveLength(0);
  } finally {
    await f.runtime.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test('a concurrent Plan rejection cannot be overwritten by an earlier waiting revision', async () => {
  const f = await fixture();
  const id = f.snapshot.session.id;
  const user = { kind: 'user' } as const;
  const ready = new Gate();
  const release = new Gate();
  let revising: Promise<unknown> | undefined;
  try {
    await finishStages(f);
    await f.runtime.execute(id, user, {
      type: 'mode.set',
      mode: 'design',
      expectedRevision: f.runtime.snapshot(id).sessionMode!.revision,
    });
    const question = f.runtime
      .snapshot(id)
      .questions?.find(({ subject }) => subject.kind === 'plan-approval')!;
    const inspect = f.agents.inspect.bind(f.agents);
    let held = false;
    f.agents.inspect = async (agent) => {
      if (!held) {
        held = true;
        ready.resolve();
        await release.wait();
      }
      return inspect(agent);
    };
    const answer = (optionId: string) =>
      f.runtime.execute(id, user, {
        type: 'question.answer',
        questionId: question.id,
        expectedRevision: question.revision,
        answer: { kind: 'option', optionId },
      });
    revising = answer('revise-plan');
    await Promise.race([
      ready.wait(),
      revising.then(() => {
        throw new Error('Review skipped the native idle check');
      }),
    ]);
    const rejected = await answer('reject-plan');
    release.resolve();
    await expect(revising).rejects.toThrow('changed');
    expect(f.runtime.snapshot(id).planning[0]?.stage).toBe('rejected');
    expect(await answer('reject-plan')).toEqual(rejected);
    expect(f.runtime.snapshot(id).approvals).toHaveLength(0);
  } finally {
    release.resolve();
    await revising?.catch(() => undefined);
    await f.runtime.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test('the frozen Plan Question requires explicit consent and records one execution approval', async () => {
  const f = await fixture(team, false, false, false, false, 'direct');
  const id = f.snapshot.session.id;
  const user = { kind: 'user' } as const;
  try {
    await finishStages(f);
    const shown = f.runtime.snapshot(id);
    expect(shown.decisions).toEqual([]);
    expect(shown.passes).toEqual([]);
    const question = shown.questions?.find(
      ({ subject }) => subject.kind === 'plan-approval' && subject.planId === f.plan.id,
    )!;
    expect(question.subject).toMatchObject({
      presentationId: shown.planning[0]?.presentationId,
      revision: shown.planning[0]?.revision,
    });
    const consent = {
      type: 'question.answer',
      questionId: question.id,
      expectedRevision: question.revision,
      answer: { kind: 'option', optionId: 'approve-plan' },
    } as const;
    await expect(f.runtime.execute(id, user, { ...consent, expectedRevision: 10 })).rejects.toThrow(
      'changed',
    );
    const confirmed = await f.runtime.execute(id, user, consent);
    expect(confirmed).toMatchObject({ status: 'answered', answer: consent.answer });
    expect(await f.runtime.execute(id, user, consent)).toEqual(confirmed);
    expect(f.runtime.snapshot(id).approvals).toHaveLength(1);
    expect(f.runtime.snapshot(id).passes).toHaveLength(1);
    expect(f.runtime.snapshot(id).sessionMode?.mode).toBe('no-mode');
  } finally {
    await f.runtime.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test('a legacy verification placeholder stops blocking without gaining an answer', async () => {
  const f = await fixture();
  const id = f.snapshot.session.id;
  const user = { kind: 'user' } as const;
  let runtime = f.runtime;
  const placeholder = {
    id: 'legacy-verification',
    sessionId: id,
    planId: f.plan.id,
    category: 'verification',
    prompt: 'What validation and potentially lengthy verification is authorized?',
    blocking: true,
  };
  try {
    await runtime.close();
    const store = new CoordinationStore(f.databasePath);
    try {
      store.putRecord(id, 'decision', placeholder);
      store.putRecord(id, 'decision', {
        ...placeholder,
        id: 'legacy-answered',
        answer: 'Use the existing test suite.',
      });
    } finally {
      store.close();
    }
    runtime = createRuntime({
      databasePath: f.databasePath,
      stateDirectory: f.stateDirectory,
      team,
      agents: f.agents,
    });
    await runtime.openSession({ id, workspaceRoot: f.original });
    const decisions = await runtime.execute(id, user, {
      type: 'planning.questions',
      planId: f.plan.id,
    });
    expect(decisions).toEqual([
      { ...placeholder, id: 'legacy-answered', answer: 'Use the existing test suite.' },
    ]);
    await runtime.close();
    const reopened = new CoordinationStore(f.databasePath);
    try {
      expect(reopened.record(id, 'decision', placeholder.id)).toEqual(placeholder);
    } finally {
      reopened.close();
    }
  } finally {
    await runtime.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
