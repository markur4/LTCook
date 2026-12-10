import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildAgentDeepLinkRoute } from '@getpaseo/protocol/agent-deep-link';
import { agentBearer } from '../../../runtime/src/integrations/runtime-api.js';
import type { startPaseoHost } from '../../../runtime/src/integrations/paseo.js';
import type {
  AgentBackend,
  PlanningRecord,
  PreparationScope,
  RuntimeController,
} from '../../../runtime/src/workflow-api/index.js';

type PaseoHost = Awaited<ReturnType<typeof startPaseoHost>>;

interface WorkflowControlsFixture {
  directory: string;
  workspace: string;
  deployment: string;
  endpoint: string;
  secret: string;
  leaderId: string;
  leaderTitle: string;
  runtime: RuntimeController;
  backend: Pick<AgentBackend, 'inspectLifecycle'>;
  host: PaseoHost;
  nativeHost: PaseoHost;
  browser(...args: string[]): Promise<string>;
  clickButton(name: string): Promise<void>;
  openExplorerPanel(name: string): Promise<void>;
  selectNewTabItem(addTab: string, name: string): Promise<void>;
  waitForComposer(title?: string): Promise<void>;
  tapNativeChoice(name: string): Promise<void>;
  setStage(name: string): void;
  releaseHandoff(): void;
  releaseVerification(): void;
  restartRuntime(): Promise<RuntimeController>;
  piEditor: { prompt: string; release(): void; sawDiff(): boolean };
  codex: { prompt: string; reply: string; calls(): number; sawDiff(): boolean; error(): unknown };
}

/** Exercise packaged workflow controls across provider, restart, and viewport changes. */
export async function exerciseWorkflowControls(fixture: WorkflowControlsFixture): Promise<void> {
  const {
    directory,
    workspace,
    deployment,
    endpoint,
    secret,
    leaderId,
    leaderTitle,
    backend,
    host,
    nativeHost,
    browser,
    clickButton,
    openExplorerPanel,
    selectNewTabItem,
    waitForComposer,
    setStage,
    releaseHandoff,
    releaseVerification,
    restartRuntime,
    piEditor,
    codex,
  } = fixture;
  let runtime = fixture.runtime;
  setStage('native-workflow-controls');
  const user = { kind: 'user' } as const;
  const owner = { kind: 'agent', nativeAgentId: leaderId } as const;
  const card = '[data-testid="ltcook-workflow"]';
  const indicator = '[data-testid="ltcook-workflow-goal-indicator"]';
  const readState = (token: string, workspaceRoot = workspace) =>
    fetch(`${endpoint}/v1/session/workflow-state`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nativeAgentId: leaderId, sessionId: leaderId, workspaceRoot }),
    });
  assert.equal((await readState(agentBearer(secret, leaderId))).status, 403);
  assert.equal((await readState(secret, deployment)).status, 404);
  assert.equal((await (await readState(secret)).json()).sessionMode?.mode, 'no-mode');
  const waitForState = async (label: string, predicate: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`LTCook missed confirmed state ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const chooseMode = async (label: string, mode: string) => {
    const { sessionMode, modeCatalog } = runtime.snapshot(leaderId);
    const currentLabel = modeCatalog?.find(({ id }) => id === sessionMode?.mode)?.name;
    assert(currentLabel, 'The fixture has a confirmed Session Mode');
    const title = `LTCook Mode: ${currentLabel}`;
    await browser('wait', `[aria-label=${JSON.stringify(title)}]`);
    await clickButton(title);
    await browser('find', 'role', 'menuitem', 'click', '--name', label, '--exact');
    await waitForState(label, () => runtime.snapshot(leaderId).sessionMode?.mode === mode);
  };
  await chooseMode('LTCook-Goal', 'ltcook-goal');
  await openExplorerPanel('Tasks');
  await browser('wait', card);
  await clickButton('New Goal');
  await browser('find', 'placeholder', 'Goal title', 'fill', 'Verify Native Modes');
  await clickButton('Register Goal');
  await waitForState(
    'registered Goal',
    () => runtime.snapshot(leaderId).goal?.status === 'preparing',
  );
  await browser('wait', indicator);
  assert.match(await browser('get', 'text', indicator), /Preparing Goal/);
  setStage('managed-working-goal-editor');
  const working = '[data-testid="ltcook-working-file-status"]';
  await browser('wait', working);
  await browser('wait', '--text', 'Editable working document');
  const goalFile = runtime.snapshot(leaderId).goal!.document.path;
  const source = '[data-testid="file-mode-source"]';
  const editor = '[data-testid="workspace-file-pane"] .cm-content[contenteditable="true"]';
  const visibleEditor = '[data-ltcook-visible-workflow-editor="true"]';
  async function openVisibleWorkingSource() {
    await browser(
      'wait',
      '--fn',
      `Array.from(document.querySelectorAll('${source}')).some(node => {
        const bounds = node.getBoundingClientRect();
        if (!node.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2))) return false;
        node.setAttribute('data-ltcook-visible-source', 'true');
        return true;
      })`,
    );
    await browser('click', '[data-ltcook-visible-source="true"]');
    await browser(
      'wait',
      '--fn',
      `Array.from(document.querySelectorAll('${editor}')).some(node => {
        if (!node.checkVisibility()) return false;
        node.setAttribute('data-ltcook-visible-workflow-editor', 'true');
        return true;
      })`,
    );
  }
  await openVisibleWorkingSource();
  await browser('click', visibleEditor);
  await browser('press', 'Control+End');
  await browser('press', 'End');
  await browser('type', visibleEditor, ' Browser-authored objective.');
  const savedDeadline = Date.now() + 10_000;
  while (!(await readFile(goalFile, 'utf8')).includes('Browser-authored objective.')) {
    if (Date.now() > savedDeadline)
      throw new Error('The native editor did not save the working Goal');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await browser('wait', '--text', 'User edits are pending delivery.');
  await clickButton('Show changes since review');
  assert.match(await browser('get', 'text', working), /\+.*Browser-authored objective/);
  await clickButton('Mark current revision reviewed');
  await browser('wait', '--text', 'User edits are pending delivery.');
  await writeFile(goalFile, `${await readFile(goalFile, 'utf8')}\nExternal Goal note.\n`);
  await browser('wait', '--text', 'The file has changes of unknown authorship.');
  const piTurn = host.api.agents.ref(leaderId).run(piEditor.prompt, { timeoutMs: 35_000 });
  try {
    await browser('wait', '--text', 'Read-only working document');
    await waitForState('Pi received the saved changes', piEditor.sawDiff);
  } finally {
    piEditor.release();
  }
  assert.equal((await piTurn).status, 'idle');
  await browser('wait', '--text', 'Editable working document');
  await browser(
    'wait',
    '--fn',
    `!document.querySelector('${working}')?.textContent?.includes('User edits are pending delivery.')`,
  );
  await chooseMode('No-Mode', 'no-mode');
  await browser('wait', '--text', 'Read-only working document');
  await chooseMode('LTCook-Goal', 'ltcook-goal');
  await browser('wait', '--text', 'Editable working document');
  assert.equal(
    (
      await browser(
        'eval',
        `Array.from(document.querySelectorAll('${working}')).filter(node => node.checkVisibility()).length`,
      )
    ).trim(),
    '1',
    'Reentering Goal reuses the native working document tab',
  );
  setStage('native-workflow-controls');
  await clickButton(leaderTitle);
  await browser('wait', card);
  await clickButton('LTCook Mode: LTCook-Goal');
  await browser('find', 'role', 'menuitem', 'click', '--name', 'LTCook-Plan', '--exact');
  await waitForState('assigned Plan', () => {
    const plan = runtime.snapshot(leaderId).planning[0];
    return plan?.stage === 'prefill' && !!plan.assignmentId;
  });
  let plan = runtime.snapshot(leaderId).planning[0]!;
  const designMarkdown = '# Verify the Native Modes Design\n';
  await writeFile(plan.design.path, designMarkdown);
  const expectedScope = (await runtime.execute(leaderId, owner, {
    type: 'scope.propose',
    planId: plan.id,
    proposal: {
      designDigest: createHash('sha256').update(designMarkdown).digest('hex'),
      simplification: 'Use the existing verification path.',
      changes: [],
    },
  })) as PreparationScope;
  const scopeCard = `[data-testid="ltcook-question-${expectedScope.questionId}"]`;
  await browser('wait', scopeCard);
  await browser('wait', '--text', 'No file changes are proposed.');
  await browser('click', `${scopeCard} [aria-label="Agree to draft"]`);
  await waitForState(
    'explicit browser scope agreement',
    () =>
      runtime
        .snapshot(leaderId)
        .questions?.some(
          ({ id, status }) => id === expectedScope.questionId && status === 'answered',
        ) === true,
  );
  await runtime.execute(leaderId, owner, {
    type: 'decision.create',
    planId: plan.id,
    category: 'intent',
    blocking: true,
    prompt: 'Should this Goal verify the existing workspace?',
  });
  await writeFile(plan.plan.path, '# Verify this exact Native Modes Plan\n');
  const submit = async (record: PlanningRecord, finalize: boolean) => {
    const assignment = runtime
      .snapshot(leaderId)
      .assignments.find(({ id }) => id === record.assignmentId)!;
    return runtime.execute(
      leaderId,
      { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
      {
        type: 'planning.submit',
        planId: record.id,
        assignmentId: assignment.id,
        summary: 'Deterministic preparation fixture',
        evidence: record.plan.path,
        ...(finalize && {
          passSpecs: [
            { key: 'verification', title: 'Verify the authorized Goal', repositories: [] },
          ],
          coverage: (
            ['intent', 'design', 'scope', 'implementation', 'verification', 'delivery'] as const
          ).map((topic) => ({
            topic,
            disposition: 'Resolved' as const,
            detail: 'Verified in the deterministic fixture',
            evidence: {
              kind: 'standing-policy' as const,
              reference: 'Native fixture coverage policy',
            },
          })),
        }),
      },
    ) as Promise<PlanningRecord>;
  };
  plan = await submit(plan, false);
  plan = await submit(plan, true);
  const reviewFor = (record: PlanningRecord) =>
    `[data-testid="ltcook-approval-${record.presentationId}"]`;
  const title = leaderTitle;
  const labels = {
    intent: 'Intent',
    'breaking-changes': 'Breaking changes',
    verification: 'Verification',
    other: 'Plan decision',
  };
  const pending = runtime
    .snapshot(leaderId)
    .decisions.filter(
      ({ planId, blocking, answer }) => planId === plan.id && blocking && answer === undefined,
    );
  assert(pending.length > 0);
  for (const decision of pending) {
    const label = labels[decision.category];
    const input = `[data-testid="ltcook-workflow-question"] [aria-label="Answer · ${label}"]`;
    const submit = `[data-testid="ltcook-workflow-question"] [aria-label="Submit answer · ${label}"]`;
    await browser('wait', input);
    await browser('fill', input, `Explicit browser answer for ${label}`);
    await browser('scrollintoview', submit);
    await browser('click', submit);
    await waitForState(`recorded ${label}`, () =>
      runtime
        .snapshot(leaderId)
        .decisions.some(
          ({ id, answer }) =>
            id === decision.id && answer === `Explicit browser answer for ${label}`,
        ),
    );
  }
  let review = reviewFor(plan);
  await browser('wait', `${review} [aria-label="Review Plan"]`);
  await browser('click', `${review} [aria-label="Review Plan"]`);
  await browser('wait', review);
  await browser('wait', '--text', 'Verify this exact Native Modes Plan');
  assert.match(
    await browser('get', 'text', review),
    /Execution scope[\s\S]*Verify the authorized Goal/,
  );
  assert.match(
    await browser('get', 'text', review),
    /Goal pursuit strategy and required evidence[\s\S]*sequential/,
  );
  async function revisePresentedPlan() {
    const previousPresentation = plan.presentationId;
    await browser('click', `${review} [aria-label="Revise Plan"]`);
    await waitForState('assigned revision', () => {
      const revised = runtime.snapshot(leaderId).planning[0];
      return revised?.stage === 'finalize' && !!revised.assignmentId;
    });
    const finalizer = runtime
      .snapshot(leaderId)
      .assignments.find(({ id }) => id === runtime.snapshot(leaderId).planning[0]?.assignmentId)!;
    await waitForState('delivered revision assignment', () =>
      runtime
        .snapshot(leaderId)
        .assignments.some(({ id, status }) => id === finalizer.id && status === 'sent'),
    );
    plan = await submit(runtime.snapshot(leaderId).planning[0]!, true);
    assert.notEqual(plan.presentationId, previousPresentation);
    review = reviewFor(plan);
    await browser('wait', `${review} [aria-label="Review Plan"]`);
    await browser('click', `${review} [aria-label="Review Plan"]`);
  }
  async function waitForIdleLeader() {
    const idleDeadline = Date.now() + 10_000;
    for (;;) {
      const observation = await backend.inspectLifecycle?.(leaderId);
      if (observation?.state === 'present' && observation.pendingWork === false) break;
      assert(Date.now() < idleDeadline, 'The native Leader settles the Plan preparation turn');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  await browser('click', `${review} [aria-label="Reject Plan"]`);
  await browser('wait', '--text', 'Plan rejected.');
  assert.equal(runtime.snapshot(leaderId).planning[0]?.stage, 'rejected');
  await revisePresentedPlan();
  await browser('wait', `${review} [aria-label="Approve & Start Goal"]`);
  await writeFile(plan.plan.path, '# Changed after presentation\n');
  await waitForIdleLeader();
  await browser('click', `${review} [aria-label="Approve & Start Goal"]`);
  await browser('wait', '--text', 'changed after presentation');
  assert.equal(
    runtime.snapshot(leaderId).approvals.filter(({ decision }) => decision === 'approved').length,
    0,
  );
  await revisePresentedPlan();
  await browser('wait', '--text', 'Changed after presentation');
  await waitForIdleLeader();
  await clickButton(title);
  await waitForComposer(title);
  const activeComposer = '[data-ltcook-acceptance-composer=visible]';
  await browser('fill', activeComposer, 'Approve');
  await browser('press', 'Enter');
  await browser('wait', '--text', 'More than one approval is available');
  assert.equal(
    runtime.snapshot(leaderId).approvals.filter(({ decision }) => decision === 'approved').length,
    0,
  );
  await browser('fill', activeComposer, 'I approve this Goal');
  await browser('press', 'Enter');
  await waitForState('approved Goal', () => runtime.snapshot(leaderId).goal?.status === 'pursuing');
  await clickButton(title);
  await waitForComposer(title);
  await browser('wait', indicator);
  assert.match(await browser('get', 'text', indicator), /Pursuing Goal/);
  assert.equal(
    (await browser('eval', `document.querySelectorAll('${indicator}').length`)).trim(),
    '1',
  );
  const snapshot = runtime.snapshot(leaderId);
  const passId = snapshot.planning[0]!.passIds![0]!;
  const handoff = snapshot.tasks.find(({ requestId }) =>
    requestId?.endsWith(':execution-handoff'),
  )!;
  const handoffAssignment = snapshot.assignments.find(({ taskId }) => taskId === handoff.id)!;
  const verification = (await runtime.execute(leaderId, owner, {
    type: 'task.create',
    passId,
    phase: 'verification',
    title: 'Verify accepted workflow evidence',
    description: 'Verify accepted workflow evidence',
    acceptance: 'Record deterministic evidence',
  })) as { id: string };
  await openExplorerPanel('Tasks');
  await browser('wait', '--text', 'Pause Goal');
  await browser('wait', '--text', 'Verify accepted workflow evidence');
  await clickButton('Verify accepted workflow evidence');
  await browser('wait', '--text', 'Acceptance: Record deterministic evidence');
  await clickButton('Close task details');
  setStage('native-goal-pause-to-edit');
  await clickButton('Pause to edit');
  await waitForState('pausing Goal', () => runtime.snapshot(leaderId).goal?.status === 'pausing');
  await browser('wait', '--text', 'Read-only working document');
  await runtime.execute(leaderId, owner, {
    type: 'report.create',
    assignmentId: handoffAssignment.id,
    summary: 'Scheduled verification',
    evidence: 'The verification Task is registered',
  });
  await runtime.execute(leaderId, owner, {
    type: 'task.update',
    taskId: handoff.id,
    status: 'completed',
  });
  releaseHandoff();
  await waitForState('paused Goal', () => runtime.snapshot(leaderId).goal?.status === 'paused');
  await browser('wait', '--text', 'Editable working document');
  setStage('native-goal-reconnect-after-pause');
  await clickButton(title);
  await browser('set', 'viewport', '390', '844');
  await waitForComposer();
  runtime = await restartRuntime();
  assert.equal(runtime.snapshot(leaderId).goal?.status, 'paused');
  await browser('reload');
  await waitForComposer();
  await browser('wait', indicator);
  assert.match(await browser('get', 'text', indicator), /Goal paused/);
  // Reconnect the existing native Session after restarting only Core in this fixture.
  const { session } = runtime.snapshot(leaderId);
  await runtime.openSession({
    id: session.id,
    workspaceRoot: session.workspaceRoot,
    teamSelection: session.teamId ?? { kind: 'none' },
  });
  await browser('set', 'viewport', '1440', '1000');
  const pausedIndicator = `${indicator} [aria-label="Goal paused"]`;
  await browser('wait', pausedIndicator);
  await browser('click', pausedIndicator);
  await clickButton('Goal');
  await clickButton('Open working Goal');
  await browser('wait', '--text', 'Editable working document');
  await openVisibleWorkingSource();

  setStage('native-goal-save-before-resume');
  const resumedEdit = 'Paused Goal edit saved before resuming.';
  const pausedGoalFile = runtime.snapshot(leaderId).goal!.document.path;
  const originalWorkflowFile = runtime.userWorkflowFile;
  assert(originalWorkflowFile);
  const pendingSave = Promise.withResolvers<void>();
  const pendingResume = Promise.withResolvers<void>();
  const originalExecute = runtime.execute;
  let saveStarted = false;
  let resumeStarted = false;
  runtime.userWorkflowFile = async (request) => {
    if (
      request.action === 'write' &&
      request.file === pausedGoalFile &&
      request.markdown.includes(resumedEdit)
    ) {
      saveStarted = true;
      await pendingSave.promise;
    }
    return originalWorkflowFile.call(runtime, request);
  };
  runtime.execute = async (sessionId, actor, command) => {
    if (sessionId === leaderId && command.type === 'goal.control' && command.action === 'resume') {
      resumeStarted = true;
      assert((await readFile(pausedGoalFile, 'utf8')).includes(resumedEdit));
      await pendingResume.promise;
    }
    return originalExecute.call(runtime, sessionId, actor, command);
  };
  const inputHeld = `document.querySelector('${visibleEditor}')?.getAttribute('contenteditable') === 'false'`;
  try {
    await browser('click', visibleEditor);
    await browser('press', 'Control+End');
    await browser('press', 'End');
    await browser('type', visibleEditor, ` ${resumedEdit}`);
    await clickButton(title);
    await browser('wait', '[aria-label="Resume Goal"]');
    await clickButton('Resume Goal');
    await waitForState('pending editor save', () => saveStarted);
    await browser('wait', '--fn', inputHeld);
    assert.equal(resumeStarted, false);
    assert.equal(runtime.snapshot(leaderId).goal?.status, 'paused');
    assert(!(await readFile(pausedGoalFile, 'utf8')).includes(resumedEdit));
    pendingSave.resolve();
    await waitForState('resume entered Core', () => resumeStarted);
    assert.equal((await browser('eval', inputHeld)).trim(), 'true');
    assert.equal(runtime.snapshot(leaderId).goal?.status, 'paused');
  } finally {
    pendingSave.resolve();
    pendingResume.resolve();
    runtime.userWorkflowFile = originalWorkflowFile;
    runtime.execute = originalExecute;
  }
  await waitForState('resumed Goal', () => runtime.snapshot(leaderId).goal?.status === 'pursuing');
  assert.equal((await browser('eval', inputHeld)).trim(), 'true');
  assert((await readFile(pausedGoalFile, 'utf8')).includes(resumedEdit));
  await browser('set', 'viewport', '390', '844');
  await waitForState('assigned verification', () =>
    runtime.snapshot(leaderId).assignments.some(({ taskId }) => taskId === verification.id),
  );
  const assigned = runtime
    .snapshot(leaderId)
    .assignments.find(({ taskId }) => taskId === verification.id)!;
  await runtime.execute(
    leaderId,
    { kind: 'agent', nativeAgentId: assigned.nativeAgentId },
    {
      type: 'report.create',
      assignmentId: assigned.id,
      outcome: 'success',
      summary: 'Verified',
      evidence: 'The packaged controls followed authoritative Goal state',
    },
  );
  releaseVerification();
  await waitForState(
    'completed Goal',
    () => runtime.snapshot(leaderId).goal?.status === 'completed',
  );
  assert.equal(
    runtime.snapshot(leaderId).approvals.filter(({ decision }) => decision === 'approved').length,
    1,
  );
  // > Codex is a frozen fallback; the managed Codex and Design-to-Plan stages need LTCOOK_TEST_CODEX=1.
  if (process.env.LTCOOK_TEST_CODEX !== '1') {
    console.log(
      JSON.stringify({
        result: 'passed',
        workflow: 'confirmed Modes, exact Goal review, and compact resume without Codex',
      }),
    );
    return;
  }
  setStage('native-workflow-codex-controls');
  const managedWorkspace = path.join(directory, 'managed-codex');
  await mkdir(managedWorkspace);
  const codexConfig = { model: 'gpt-5.4' };
  const managed = await runtime.openSession({
    workspaceRoot: managedWorkspace,
    teamSelection: 'default-minimal',
    codex: codexConfig,
  });
  const codexId = managed.members.find(({ member }) => member.key === 'leader')?.binding
    ?.nativeAgentId;
  assert(
    codexId,
    managed.members.find(({ member }) => member.key === 'leader')?.binding?.blocker ??
      'The fixture launches a real managed Codex Leader',
  );
  const managedTurn = await host.api.agents.ref(codexId).run(codex.prompt, { timeoutMs: 35_000 });
  const providerError = codex.error();
  if (providerError) throw providerError;
  assert.equal(managedTurn.status, 'idle', managedTurn.error);
  assert.equal(codex.calls(), 1);
  const { serverId } = (await (await fetch(`http://${host.listen}/api/status`)).json()) as {
    serverId: string;
  };
  const openAgent = async (agentId: string) => {
    await browser(
      'open',
      `http://${nativeHost.listen}${buildAgentDeepLinkRoute({ serverId, agentId })}`,
    );
    await waitForComposer();
  };
  const showNativeFeatures = async () => {
    if ((await browser('snapshot')).includes('button "Open agent features"'))
      await clickButton('Open agent features');
  };
  await browser('set', 'viewport', '1440', '1000');
  await openAgent(codexId);
  await browser('wait', '[aria-label="LTCook Mode: No-Mode"]');
  await clickButton('LTCook Mode: No-Mode');
  await browser('find', 'text', 'Codex permission details', 'click', '--exact');
  await browser('wait', '--text', 'Confirmed at thread start');
  const permissions = await browser('snapshot');
  assert.match(permissions, /policy never · reviewer user · sandbox [a-z]+ · profile /i);
  assert.match(permissions, /Turn request · policy never · reviewer user · profile /);
  await showNativeFeatures();
  const nativeFeatures = await browser('snapshot');
  assert.match(nativeFeatures, /button "Select agent mode \(Full access\)"/i);
  assert.doesNotMatch(nativeFeatures, /Full Access in Chat/i);
  assert.doesNotMatch(
    nativeFeatures,
    /(?:button|switch) "(?:Plan|Toggle plan mode)"|agent-feature-plan_mode/,
  );
  assert.equal(runtime.snapshot(managed.session.id).sessionMode?.mode, 'no-mode');
  await clickButton('Select agent mode (Full access)');
  const accessOptions = await browser('snapshot');
  assert.match(accessOptions, /"Full Access"/i);
  assert.match(accessOptions, /"Read-only"/i);
  assert.doesNotMatch(accessOptions, /Full Access in Chat/i);
  await browser('press', 'Escape');
  await clickButton('LTCook Mode: No-Mode');
  await browser('find', 'role', 'menuitem', 'click', '--name', 'LTCook-Design', '--exact');
  await waitForState(
    'Codex Design Mode',
    () => runtime.snapshot(managed.session.id).sessionMode?.mode === 'ltcook-design',
  );
  await browser('wait', '[aria-label="LTCook Mode: LTCook-Design"]');
  await browser('wait', working);
  await browser('wait', '--text', 'DESIGN.md');
  const codexDesign = runtime.snapshot(managed.session.id).planning[0]!;
  const designTemplate = await readFile(
    new URL('../../../modules/modes/ltcook-design/templates/DESIGN.md', import.meta.url),
    'utf8',
  );
  assert.equal(await readFile(codexDesign.design.path, 'utf8'), designTemplate);

  setStage('managed-codex-document-delivery');
  const codexGoal = (await runtime.execute(managed.session.id, user, {
    type: 'goal.register',
    title: 'Verify Codex user edit delivery',
  })) as { document: { path: string } };
  const workingCodexGoal = codexGoal.document.path;
  const before = await readFile(workingCodexGoal, 'utf8');
  assert.deepEqual(
    await runtime.userWorkflowFile?.({
      action: 'write',
      file: workingCodexGoal,
      expectedDigest: createHash('sha256').update(before).digest('hex'),
      markdown: `${before}\nCODEX_USER_DOCUMENT_EDIT\n`,
    }),
    { kind: 'written' },
  );
  const codexEditTurn = await host.api.agents.ref(codexId).run(codex.prompt, { timeoutMs: 35_000 });
  assert.equal(codexEditTurn.status, 'idle', codexEditTurn.error);
  assert(codex.sawDiff(), 'The real Codex provider request includes the authenticated user diff');
  const ackDeadline = Date.now() + 10_000;
  for (;;) {
    const status = await runtime.userWorkflowFile?.({ action: 'status', file: workingCodexGoal });
    if (status?.kind === 'tracked' && status.pending === 0) break;
    assert(Date.now() < ackDeadline, 'Codex acknowledges the offered revision');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  setStage('native-workflow-regular-codex-creation');
  await browser('find', 'role', 'button', 'click', '--name', 'New workspace', '--exact');
  await waitForComposer();
  const selectCodex = async () => {
    await browser('find', 'role', 'button', 'click', '--name', 'Select model');
    if ((await browser('snapshot')).includes('textbox "Search models..."'))
      await browser('click', '[role="dialog"] [aria-label="Back"]');
    await browser('find', 'role', 'button', 'click', '--name', 'Codex');
    await browser('find', 'role', 'button', 'click', '--name', 'GPT-6.2-Sol');
    await waitForComposer();
  };
  await selectCodex();
  await browser('fill', '[data-ltcook-acceptance-composer=visible]', codex.prompt);
  await clickButton('Create');
  await browser('wait', '--text', codex.reply);
  await browser('wait', '[aria-label="LTCook Mode: No-Mode"]');
  const regular = (await host.api.agents.list()).entries.find(
    ({ agent }) =>
      agent.id !== codexId &&
      agent.provider === 'codex' &&
      agent.metadata?.['ltcook.workflowAgentId'] === agent.id,
  )?.agent;
  assert(regular?.runtimeInfo?.sessionId, 'Regular creation returns a managed native thread');
  assert.equal(runtime.managedSessionForAgent(regular.id), regular.id);
  assert.equal(codex.calls(), 3);
  await waitForComposer();
  await browser('fill', activeComposer, "Let's plan this");
  await browser('press', 'Enter');
  await browser('wait', '[aria-label="LTCook Mode: LTCook-Plan"]');
  assert.equal(
    (await host.api.agents.ref(regular.id).refresh())?.agent.runtimeInfo?.sessionId,
    regular.runtimeInfo.sessionId,
  );

  const newAgentTab = async () => {
    const newTab =
      '[data-testid="workspace-new-tab-button"]:not([data-testid="workspace-explorer-sidebar"] *)';
    await browser('press', 'Escape');
    await selectNewTabItem(newTab, 'Agent');
    await waitForComposer();
    await selectCodex();
  };
  await newAgentTab();
  await browser('fill', '[data-ltcook-acceptance-composer=visible]', codex.prompt);
  await clickButton('Send message');
  await browser('wait', '--text', codex.reply);
  await browser('wait', '[aria-label="LTCook Mode: No-Mode"]');
  const inExistingWorkspace = (await host.api.agents.list()).entries.find(
    ({ agent }) =>
      agent.workspaceId === regular.workspaceId &&
      agent.id !== regular.id &&
      agent.metadata?.['ltcook.workflowAgentId'] === agent.id,
  )?.agent;
  assert(inExistingWorkspace?.runtimeInfo?.sessionId);
  assert.equal(runtime.managedSessionForAgent(inExistingWorkspace.id), inExistingWorkspace.id);
  assert(codex.calls() >= 4, 'Both normal Codex conversations completed their first prompt');
  setStage('native-design-to-plan');
  await clickButton('LTCook Mode: No-Mode');
  await browser('find', 'role', 'menuitem', 'click', '--name', 'LTCook-Design', '--exact');
  await browser('wait', working);
  await browser('wait', '--text', 'DESIGN.md');
  const draft = runtime.snapshot(inExistingWorkspace.id).planning[0]!;
  assert(draft.preparationOnly);
  assert.equal(await readFile(draft.design.path, 'utf8'), designTemplate);
  const command = await fetch(`${endpoint}/v1/command`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: inExistingWorkspace.id,
      command: { type: 'planning.design.start', title: 'Alternative Design from CLI' },
    }),
  });
  assert.equal(command.status, 200);
  const alternative = runtime
    .snapshot(inExistingWorkspace.id)
    .planning.find(({ title }) => title === 'Alternative Design from CLI');
  assert(alternative?.preparationOnly);
  await clickButton('LTCook Mode: LTCook-Design');
  await browser(
    'find',
    'role',
    'menuitem',
    'click',
    '--name',
    `LTCook-Plan · ${draft.title} · ${draft.id.slice(0, 8)}`,
    '--exact',
  );
  await waitForState(
    'the same preparation entering Plan',
    () =>
      runtime.snapshot(inExistingWorkspace.id).sessionMode?.mode === 'ltcook-plan' &&
      runtime.snapshot(inExistingWorkspace.id).planning[0]?.preparationOnly !== true,
  );
  const advanced = runtime.snapshot(inExistingWorkspace.id).planning[0]!;
  assert.equal(advanced.id, draft.id);
  assert.equal(advanced.design.path, draft.design.path);
  assert(!advanced.preparationOnly);
  assert(
    runtime.snapshot(inExistingWorkspace.id).planning.find(({ id }) => id === alternative.id)
      ?.preparationOnly,
  );

  assert.doesNotMatch(await browser('snapshot'), /Unmanaged Codex/);
  console.log(
    JSON.stringify({
      result: 'passed',
      workflow: 'confirmed Modes, exact Goal review, compact resume, and Codex controls',
    }),
  );
}
