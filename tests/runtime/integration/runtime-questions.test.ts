import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import type { QuestionDraft, QuestionRecord } from '../../../runtime/src/workflow-api/index.js';
import { FakeAgents } from './runtime-fixtures.js';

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
