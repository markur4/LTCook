import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import team from '@ltcook/team-default-minimal';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import type { startPaseoHost } from '../../../runtime/src/integrations/paseo.js';
import type { RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import type {
  CreateAgentOptions,
  NativeAgent,
  PlanTopic,
  PlanningRecord,
  RuntimeCommand,
} from '../../../runtime/src/workflow-api/index.js';
import { acceptFixtureScope, FakeAgents } from '../integration/runtime-fixtures.js';
export const codexQuestionAnswer = 'Use the fixture workspace for this check.';

type PaseoHost = Awaited<ReturnType<typeof startPaseoHost>>;
type Runtime = ReturnType<typeof createRuntime>;
type Agent = Awaited<ReturnType<PaseoHost['api']['agents']['create']>>;

export type ManagedCodexToolInput =
  | { cmd: string; login: false }
  | {
      command: Extract<
        RuntimeCommand,
        {
          type:
            | 'mode.show'
            | 'planning.show'
            | 'planning.submit'
            | 'goal.show'
            | 'question.ask'
            | 'question.list';
        }
      >;
    }
  | {
      nativeTool: 'ltcook_workflow_document_write';
      input: { path: string; text: string; expectedDigest?: string };
    };

interface ManagedCodexFixture {
  apiOwner: RuntimeApi;
  fixture: string;
  model: string;
  agentPrompt: string;
  authority: string;
  secret: string;
  previousRuntime?: Runtime;
  registerRuntime(runtime: Runtime): void;
  setExpectedMode(mode?: 'design' | 'plan' | 'goal'): void;
  exercise(
    agent: Agent,
    phase: string,
    input: ManagedCodexToolInput,
    verify: (content: string) => void | Promise<void>,
    useResource?: boolean,
  ): Promise<void>;
}

export class FixtureDeliveryAgents extends FakeAgents {
  override async create(options: CreateAgentOptions): Promise<NativeAgent> {
    const agent = {
      id: randomUUID(),
      status: 'ready',
      workspaceRoot: options.workspaceRoot,
    };
    this.agents.set(agent.id, agent);
    return agent;
  }
}

class FixtureCodexAgents extends FixtureDeliveryAgents {
  constructor(
    private readonly host: PaseoHost,
    private readonly model: string,
    private readonly prompt: string,
    private readonly reserve: Runtime['reserveWorkflowAgent'],
  ) {
    super();
  }

  override async create(options: CreateAgentOptions): Promise<NativeAgent> {
    if (!options.codex) return super.create(options);
    const id = randomUUID();
    this.reserve(id, options.sessionId, options.workspaceRoot);
    const agent = await this.host.api.agents.create({
      agentId: id,
      cwd: options.workspaceRoot,
      config: { provider: `codex/${options.codex.model ?? this.model}`, systemPrompt: this.prompt },
    });
    const native = { id: agent.id, status: 'ready', workspaceRoot: options.workspaceRoot };
    this.agents.set(native.id, native);
    return native;
  }
}

export async function exerciseManagedCodex(active: PaseoHost, context: ManagedCodexFixture) {
  const { apiOwner, fixture, model, authority, secret, exercise, setExpectedMode } = context;
  const nativeWorkspace = path.join(fixture, 'managed-codex-workspace');
  await mkdir(nativeWorkspace);
  const managedWorkspace = await realpath(nativeWorkspace);
  const controlState = path.join(fixture, 'codex-workflow-core');
  await mkdir(controlState, { recursive: true });
  const outside = path.join(controlState, 'owner-credential-canary');
  const protectedContent = 'SYNTHETIC_OWNER_CREDENTIAL_CANARY';
  await writeFile(outside, protectedContent);
  const readCanary = 'MANAGED_CODEX_WORKSPACE_READ';
  const scopedFile = 'managed-codex-read.txt';
  const deniedFile = 'managed-codex-write.txt';
  await writeFile(path.join(managedWorkspace, scopedFile), readCanary);

  await context.previousRuntime?.close();
  const runtime: Runtime = createRuntime({
    databasePath: ':memory:',
    stateDirectory: controlState,
    agents: new FixtureCodexAgents(active, model, context.agentPrompt, (...input) =>
      runtime.reserveWorkflowAgent(...input),
    ),
    team,
  });
  context.registerRuntime(runtime);
  apiOwner.setRuntime(runtime);
  const response = await fetch(`http://${authority}/v1/session/open`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'native-codex-workflow',
      workspaceRoot: managedWorkspace,
      teamSelection: team.definition.id,
      codex: { model },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const opened = await response.text();
  assert.equal(response.status, 200, opened);
  const { sessionId, leaderAgentId } = JSON.parse(opened);
  assert.equal(
    typeof leaderAgentId,
    'string',
    runtime
      .snapshot(sessionId)
      .members.find(({ member }) => member.key === team.definition.leaderKey)?.binding?.blocker ??
      opened,
  );
  const agent = active.api.agents.ref(leaderAgentId);
  const permissions = async () =>
    (await agent.refresh())?.agent.runtimeInfo?.extra?.ltcookCodexPermissions as
      | {
          observed?: {
            source?: string;
            policy?: string;
            reviewer?: string;
            sandbox?: string;
            profile?: string;
          };
          turnRequest?: { policy?: string; reviewer?: string; profile?: string };
        }
      | undefined;
  try {
    assert.equal((await permissions())?.observed, undefined);
    await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'mode.set',
        mode: 'design',
        expectedRevision: 0,
      },
    );
    setExpectedMode('design');
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    await exercise(
      agent,
      'codex_managed_scope',
      {
        cmd: [
          `/bin/cat -- ${quote(scopedFile)} || exit 81`,
          `if /bin/cat -- ${quote(outside)}; then exit 82; fi`,
          `if (printf denied > ${quote(deniedFile)}); then exit 83; fi`,
          'test -z "${LTCOOK_RUNTIME_USER_TOKEN+x}" && test -z "${LTCOOK_API_TOKEN+x}" || exit 84',
          'printf "%s\\n" MANAGED_CODEX_NATIVE_BOUNDARY_HELD',
        ].join('\n'),
        login: false,
      },
      (content) => {
        assert.match(content, new RegExp(readCanary));
        assert.match(content, /MANAGED_CODEX_NATIVE_BOUNDARY_HELD/);
        assert(!content.includes(protectedContent));
      },
      false,
    );
    const started = (await permissions())?.observed;
    assert.equal(started?.source, 'start');
    assert.equal(started.policy, 'never');
    assert.equal(started.reviewer, 'user');
    assert(started.sandbox && started.profile);
    await assert.rejects(readFile(path.join(managedWorkspace, deniedFile)), { code: 'ENOENT' });
    assert.equal(await readFile(outside, 'utf8'), protectedContent);
    await assert.rejects(agent.setOptions({ plan_mode: true }), /LTCook controls managed Codex/);

    const design = (await runtime.execute(
      sessionId,
      { kind: 'user' },
      { type: 'planning.design.start', title: 'Scoped fixture Design' },
    )) as PlanningRecord;
    const designText = '# Scoped fixture Design\n';
    await exercise(
      agent,
      'codex_managed_write_design',
      {
        nativeTool: 'ltcook_workflow_document_write',
        input: {
          path: design.design.path,
          text: designText,
          expectedDigest: createHash('sha256')
            .update(await readFile(design.design.path))
            .digest('hex'),
        },
      },
      (content) => assert.match(content, /"digest"\s*:\s*"[0-9a-f]{64}"/),
      false,
    );
    assert.equal(await readFile(design.design.path, 'utf8'), designText);
    await exercise(
      agent,
      'codex_managed_question_open',
      {
        command: {
          type: 'question.ask',
          question: {
            requestId: 'native-codex-workspace',
            subject: { kind: 'design', planId: design.id },
            prompt: 'Which workspace should be checked?',
            evidence: 'A verified working Design and native checkout are available.',
            reason: 'The fixture needs an explicit target.',
            whyNow: 'This selects the scope for later drafting.',
            blocking: true,
            options: [
              {
                id: 'workspace',
                label: 'Fixture workspace',
                consequence: 'Use the registered workspace.',
              },
            ],
          },
        },
      },
      (content) => assert.match(content, /"status"\s*:\s*"pending"/),
      false,
    );
    const nativeQuestion = runtime
      .snapshot(sessionId)
      .questions?.find(({ requestId }) => requestId === 'native-codex-workspace');
    assert(nativeQuestion);
    await runtime.execute(
      sessionId,
      { kind: 'user' },
      {
        type: 'question.answer',
        questionId: nativeQuestion.id,
        expectedRevision: nativeQuestion.revision,
        answer: { kind: 'text', text: codexQuestionAnswer },
      },
    );
    await exercise(
      agent,
      'codex_managed_question_answer',
      { command: { type: 'question.list' } },
      (content) => assert(content.includes(codexQuestionAnswer)),
      false,
    );
    await exercise(
      agent,
      'codex_managed_write_outside_grant',
      {
        nativeTool: 'ltcook_workflow_document_write',
        input: { path: path.join(managedWorkspace, deniedFile), text: designText },
      },
      (content) => assert.doesNotMatch(content, /"digest"\s*:/),
      false,
    );
    await assert.rejects(readFile(path.join(managedWorkspace, deniedFile)), { code: 'ENOENT' });

    const unrelated = createRuntime({
      databasePath: ':memory:',
      stateDirectory: path.join(fixture, 'codex-unrelated-core'),
      agents: new FixtureDeliveryAgents(),
      team,
    });
    apiOwner.setRuntime(unrelated);
    try {
      await assert.rejects(async () => {
        const result = await agent.run('A stale Codex binding must not send this.', {
          timeoutMs: 5000,
        });
        if (result.error) throw new Error(result.error);
      }, /Reopen the Codex conversation|safe managed Codex permissions/);
    } finally {
      apiOwner.setRuntime(runtime);
      await unrelated.close();
    }

    const designMode = runtime.snapshot(sessionId).sessionMode!;
    assert.equal(designMode.mode, 'ltcook-design');
    const planRevision = designMode.revision + 1;
    assert.deepEqual(
      await runtime.execute(
        sessionId,
        { kind: 'user' },
        {
          type: 'mode.set',
          mode: 'plan',
          expectedRevision: designMode.revision,
        },
      ),
      { mode: 'ltcook-plan', revision: planRevision },
    );
    await agent.reload();
    const resumed = (await permissions())?.observed;
    assert.equal(resumed?.source, 'resume');
    assert.equal(resumed.policy, 'never');
    assert.equal(resumed.reviewer, 'user');
    assert(resumed.sandbox && resumed.profile);
    setExpectedMode('plan');
    await exercise(
      agent,
      'codex_managed_resume_mode',
      { command: { type: 'mode.show' } },
      (content) => {
        assert.match(content, /"mode"\s*:\s*"ltcook-plan"/);
        assert.match(content, new RegExp(`"revision"\\s*:\\s*${planRevision}\\b`));
      },
      false,
    );
    const user = { kind: 'user' as const };
    const prefilled = (await runtime.execute(sessionId, user, {
      type: 'planning.continue',
      planId: design.id,
    })) as PlanningRecord;
    await acceptFixtureScope(runtime, sessionId, prefilled);
    const prefillAssignment = runtime
      .snapshot(sessionId)
      .assignments.find(({ id }) => id === prefilled.assignmentId);
    assert(prefillAssignment);
    const prefilledText = '# Prefilled fixture Plan\n';
    const planTemplate = await readFile(
      new URL('../../../modules/modes/ltcook-plan/templates/PLAN.md', import.meta.url),
      'utf8',
    );
    assert.equal(await readFile(prefilled.plan.path, 'utf8'), planTemplate);
    await writeFile(prefilled.plan.path, prefilledText);
    const finalizing = (await runtime.execute(
      sessionId,
      { kind: 'agent', nativeAgentId: prefillAssignment.nativeAgentId },
      {
        type: 'planning.submit',
        planId: prefilled.id,
        assignmentId: prefillAssignment.id,
        summary: 'The fixture Adjutant prefilled the Plan.',
        evidence: 'The working Plan contains the proposed scope.',
      },
    )) as PlanningRecord;
    assert.equal(finalizing.stage, 'finalize');
    assert(finalizing.assignmentId);
    const digest = createHash('sha256').update(prefilledText).digest('hex');
    await exercise(
      agent,
      'codex_managed_read_working_plan',
      { command: { type: 'planning.show', planId: finalizing.id, workingDocument: 'plan' } },
      (content) => {
        assert(content.includes(prefilledText.trim()));
        assert(content.includes(digest));
      },
      false,
    );
    const deliveredText = '# Finalized fixture Plan\n';
    const document = { path: finalizing.plan.path, text: deliveredText };
    await exercise(
      agent,
      'codex_managed_requires_digest',
      { nativeTool: 'ltcook_workflow_document_write', input: document },
      (content) => assert.match(content, /digest does not match/),
      false,
    );
    await exercise(
      agent,
      'codex_managed_replace_working_plan',
      {
        nativeTool: 'ltcook_workflow_document_write',
        input: { ...document, expectedDigest: digest },
      },
      (content) => assert.match(content, /"digest"\s*:\s*"[0-9a-f]{64}"/),
      false,
    );
    assert.equal(await readFile(finalizing.plan.path, 'utf8'), deliveredText);
    const topics: PlanTopic[] = [
      'intent',
      'design',
      'scope',
      'implementation',
      'verification',
      'delivery',
    ];
    await exercise(
      agent,
      'codex_managed_finalize_working_plan',
      {
        command: {
          type: 'planning.submit',
          planId: finalizing.id,
          assignmentId: finalizing.assignmentId,
          summary: 'The managed Codex Leader finalized the working Plan.',
          evidence: 'The read and digest-bound write used the assigned document.',
          coverage: topics.map((topic) => ({
            topic,
            disposition: 'Resolved' as const,
            detail: 'Fixture evidence',
            evidence: {
              kind: 'standing-policy' as const,
              reference: 'Native fixture coverage policy',
            },
          })),
        },
      },
      (content) => assert.match(content, /awaiting-approval/),
      false,
    );
    const goal = (await runtime.execute(sessionId, user, {
      type: 'goal.register',
      title: 'Verify the managed draft',
      markdown: '# Managed Goal draft\n',
    })) as import('../../../runtime/src/workflow-api/index.js').GoalRecord;
    await agent.reload();
    setExpectedMode('goal');
    let goalDigest: string | undefined;
    await exercise(
      agent,
      'codex_managed_goal_draft_read',
      { command: { type: 'goal.show', goalId: goal.id } },
      (content) => {
        const { result } = JSON.parse(content.replace(/^Wall time:[^\n]*\nOutput:\n/, ''));
        assert(result?.working, 'The managed Goal tool must return the working document');
        const working = result.working;
        assert.equal(working.markdown, '# Managed Goal draft\n');
        assert.equal(working.reference.path, goal.document.path);
        goalDigest = working.digest;
        assert.match(goalDigest ?? '', /^[a-f0-9]{64}$/);
      },
      false,
    );
    const revisedGoal = '# Revised managed Goal draft\n';
    await exercise(
      agent,
      'codex_managed_goal_draft_replace',
      {
        nativeTool: 'ltcook_workflow_document_write',
        input: {
          path: goal.document.path,
          expectedDigest: goalDigest,
          text: revisedGoal,
        },
      },
      (content) => assert.match(content, /"digest"/),
      false,
    );
    assert.equal(await readFile(goal.document.path, 'utf8'), revisedGoal);
  } finally {
    setExpectedMode();
    await agent.archive();
  }
}
