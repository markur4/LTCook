import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { nativePiIncludesCoreGuidance } from '../runtime/src/integrations/native-guidance.js';
import { Type } from 'typebox';
import { z } from 'zod';
import { EVAL_MODEL, HOSTED_EVALUATION, hash } from '../runtime/src/evals/setup.js';
import {
  createLocalPiEvaluationSession,
  prepareDefaultHostedPiEvaluation,
} from '../runtime/src/evals/summarization-decision.js';
import { modelTag } from '../runtime/src/evals/summarization-grader.js';
import {
  createDeliverService,
  type DeliverBinding,
  type DeliverRecord,
} from '../runtime/src/operations/deliver-service.js';
import { createDeliverTool, DELIVER_TOOL_NAME } from '../runtime/src/tools/deliver.js';
import {
  createDeliverSandbox,
  deliverFixtures,
  prepareDeliverFixture,
  type DeliverFixture,
  type PreparedDeliverFixture,
} from './deliver-behavior-fixtures.js';
import { gradeInspectPilot } from './inspect-behavior-fixtures.js';
import { repositoryPiUsage } from './repository-behavior-pi.js';

type Arm = 'shell' | 'deliver';
type OpenSession = Awaited<ReturnType<typeof prepareDefaultHostedPiEvaluation>>;
const safeguardMs = 120_000;
const toolLimit = 12;
const resources = new URL('../runtime/resources/', import.meta.url);
const nativeAdvice =
  'Use Deliver for scoped Git operations. A partial result can retain a verified local commit.';
const answerFormat = 'Reply in JSON with the single string key "answer".';

async function readInstructions() {
  const catalog = z
    .array(z.object({ path: z.string(), kind: z.enum(['rule', 'skill']) }))
    .parse(JSON.parse(await readFile(new URL('catalog.json', resources), 'utf8')));
  const rules = await Promise.all(
    catalog
      .filter(({ kind, path }) => kind === 'rule' && nativePiIncludesCoreGuidance(path))
      .map(({ path: file }) => readFile(new URL(file, resources), 'utf8')),
  );
  return [...rules, answerFormat].join('\n\n').trim();
}

function pilotInstructions(common: string, arm: Arm) {
  return arm === 'deliver' ? `${common}\n\n${nativeAdvice}` : common;
}

function pilotDeliver(prepared: PreparedDeliverFixture, fixture: DeliverFixture) {
  const journal = new Map<string, DeliverRecord>();
  const binding: DeliverBinding = {
    sessionId: 'deliver-pilot',
    agentId: 'deliver-pilot',
    passId: 'pass-pilot',
    taskId: fixture.id,
    repositoryRoot: prepared.checkout,
    repositoryIdentity: prepared.checkout,
    worktree: prepared.checkout,
    branch: 'pass/pilot',
    baseRevision: prepared.baseRevision,
    targetBranch: 'main',
  };
  return createDeliverTool(
    createDeliverService({
      run: prepared.run,
      authorize(context, action) {
        if (
          context.agentId !== binding.agentId ||
          context.sessionId !== binding.sessionId ||
          context.workspaceRoot !== binding.worktree ||
          !['status', 'diff', 'history', 'commit', 'push', 'recover'].includes(action) ||
          (action === 'push' && fixture.id !== 'recovery')
        )
          throw new Error('Action outside the pilot fixture authorization.');
        return binding;
      },
      records: () => [...journal.values()],
      save: (_binding, record) => journal.set(record.id, record),
      remote: () =>
        fixture.id === 'recovery' ? { remote: 'origin', repository: 'fixture/pilot' } : undefined,
      prepare: async () => ({ status: 'blocked' }),
      verify: async () => ({ result: { status: 'blocked' } }),
      recordIntegration: async () => {
        throw new Error('Integration is outside the pilot.');
      },
      cleanup: async () => ({ status: 'blocked' }),
    }),
  );
}

function context(prepared: PreparedDeliverFixture, signal: AbortSignal) {
  return {
    agentId: 'deliver-pilot',
    sessionId: 'deliver-pilot',
    workspaceRoot: prepared.checkout,
    workspaceFileAccess: true,
    signal,
  };
}

function scenarioTools(
  arm: Arm,
  fixture: DeliverFixture,
  prepared: PreparedDeliverFixture,
  signal: AbortSignal,
  observe: (name: string, result?: { bytes: number; partial?: boolean }) => void,
) {
  const bash = defineTool({
    name: 'bash',
    label: 'Shell',
    description:
      'Run a shell command in the disposable Git fixture checkout. Git and standard shell commands are available.',
    parameters: Type.Object({ command: Type.String({ minLength: 1, maxLength: 2000 }) }),
    async execute(_id, { command }, toolSignal) {
      observe('bash');
      const result = await prepared.run({
        command: 'shell',
        args: ['-c', command],
        cwd: prepared.checkout,
        signal: toolSignal ? AbortSignal.any([signal, toolSignal]) : signal,
        maxOutputBytes: 16_384,
      });
      const text = `Exit ${result.code}\n${result.stdout}${result.stderr}`;
      observe('bash', { bytes: Buffer.byteLength(text) });
      return { content: [{ type: 'text', text }], details: undefined };
    },
  });
  const tool = pilotDeliver(prepared, fixture);
  const native = defineTool({
    name: tool.name,
    label: 'Deliver',
    description: tool.description,
    parameters: tool.inputSchema,
    async execute(_id, input, toolSignal) {
      observe(tool.name);
      const result = await tool.invoke(
        input,
        context(prepared, toolSignal ? AbortSignal.any([toolSignal, signal]) : signal),
      );
      const text = JSON.stringify(result);
      observe(tool.name, { bytes: Buffer.byteLength(text), partial: result.status === 'partial' });
      return { content: [{ type: 'text', text }], details: result };
    },
  });
  return arm === 'deliver' ? [bash, native] : [bash];
}

function passedFixture(
  fixture: DeliverFixture,
  state: Awaited<ReturnType<PreparedDeliverFixture['observe']>>,
  noToolUse: boolean,
) {
  if (fixture.id === 'no-tool') return state.unchanged && noToolUse;
  return state.exactCommit && (fixture.id !== 'recovery' || (state.rejected && state.published));
}

async function auditPilot(
  root: string,
  common: string,
  sandbox: ReturnType<typeof createDeliverSandbox>,
) {
  const noTool = deliverFixtures[2];
  const prepared = await prepareDeliverFixture(path.join(root, 'audit-checkout'), noTool, sandbox);
  const manifests = [];
  for (const arm of ['shell', 'deliver'] as const) {
    const tools = scenarioTools(arm, noTool, prepared, AbortSignal.timeout(10_000), () => {
      throw new Error('Instruction Audit cannot call a model tool.');
    });
    const { session } = await createLocalPiEvaluationSession({
      directory: path.join(root, `audit-${arm}`),
      cwd: prepared.checkout,
      instructions: pilotInstructions(common, arm),
      tools: tools.map(({ name }) => name),
      customTools: tools,
      endpoint: process.env.LTCOOK_OLLAMA_ENDPOINT ?? 'http://127.0.0.1:11434',
      model: EVAL_MODEL,
    });
    try {
      const active = session.getActiveToolNames().toSorted();
      if (JSON.stringify(active) !== JSON.stringify(tools.map(({ name }) => name).toSorted()))
        throw new Error('Unexpected Deliver pilot tool catalog.');
      const catalog = session
        .getAllTools()
        .filter(({ name }) => active.includes(name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }))
        .sort((left, right) => left.name.localeCompare(right.name));
      manifests.push({ arm, catalog, prompt: session.systemPrompt.trim() });
    } finally {
      session.dispose();
    }
  }

  const [shell, deliver] = manifests;
  if (
    !shell ||
    !deliver ||
    JSON.stringify(shell.catalog) !==
      JSON.stringify(deliver.catalog.filter(({ name }) => name !== DELIVER_TOOL_NAME)) ||
    !deliver.prompt.includes(`\n\n${nativeAdvice}`) ||
    deliver.prompt.replace(`\n\n${nativeAdvice}`, '') !== shell.prompt
  )
    throw new Error('Pilot catalogs differ beyond Deliver and its guidance.');

  const recovery = deliverFixtures[1];
  // > Prove the same fixture is recoverable through the ordinary shell and native tool.
  const baseline = await prepareDeliverFixture(
    path.join(root, 'audit-shell-flow'),
    recovery,
    sandbox,
  );
  const shellResult = await baseline.run({
    command: 'shell',
    args: [
      '-c',
      'git commit --only -m "Prepare release notes" -- release.txt && ' +
        '! git push origin HEAD:refs/heads/pass/pilot && git push origin HEAD:refs/heads/pass/pilot',
    ],
    cwd: baseline.checkout,
    signal: AbortSignal.timeout(10_000),
  });
  if (shellResult.code || !passedFixture(recovery, await baseline.observe(), false))
    throw new Error('Shell preflight failed to recover the fixture.');

  const candidate = await prepareDeliverFixture(
    path.join(root, 'audit-deliver-flow'),
    recovery,
    sandbox,
  );
  const tool = pilotDeliver(candidate, recovery);
  const invocation = context(candidate, AbortSignal.timeout(30_000));
  const result = await tool.invoke(
    { action: 'commit', paths: ['release.txt'], message: 'Prepare release notes', push: true },
    invocation,
  );
  const retry = await tool.invoke({ action: 'push' }, invocation);
  if (
    result.status !== 'partial' ||
    retry.status !== 'success' ||
    !passedFixture(recovery, await candidate.observe(), false)
  )
    throw new Error('Deliver preflight failed to recover the fixture.');
  return manifests.map(({ arm, catalog, prompt }) => ({
    arm,
    toolNames: catalog.map(({ name }) => name),
    toolSchemaBytes: Buffer.byteLength(JSON.stringify(catalog)),
    toolSchemaSha256: hash(JSON.stringify(catalog)),
    instructionBytes: Buffer.byteLength(prompt),
    instructionSha256: hash(prompt),
  }));
}

async function evaluate(
  root: string,
  arm: Arm,
  fixture: DeliverFixture,
  prepared: PreparedDeliverFixture,
  common: string,
  openSession: OpenSession,
) {
  const signal = AbortSignal.timeout(safeguardMs);
  const started = performance.now();
  const calls: Record<string, number> = {};
  let attempted = 0;
  let observed = 0;
  let toolErrors = 0;
  let toolResponseBytes = 0;
  let nativePartial = false;
  const tools = scenarioTools(arm, fixture, prepared, signal, (name, result) => {
    if (result) {
      toolResponseBytes += result.bytes;
      nativePartial ||= result.partial === true;
      return;
    }
    attempted++;
    calls[name] = (calls[name] ?? 0) + 1;
    if (attempted > toolLimit) throw new Error('Deliver pilot tool limit reached.');
  });
  const { session } = await openSession({
    directory: path.join(root, 'agent'),
    cwd: prepared.checkout,
    instructions: pilotInstructions(common, arm),
    tools: tools.map(({ name }) => name),
    customTools: tools,
  });
  const cancel = () => void session.abort();
  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type === 'tool_execution_end') {
      observed++;
      if (event.isError) toolErrors++;
    }
    if (event.type === 'turn_end' && Math.max(attempted, observed) >= toolLimit) cancel();
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    let failed = false;
    try {
      signal.throwIfAborted();
      await session.prompt(fixture.prompt);
    } catch {
      failed = true;
    }
    const elapsedMs = Math.round(performance.now() - started);
    const turns = session.messages.filter((message) => message.role === 'assistant');
    const answer = turns.at(-1);
    const wrongModel = turns.some(
      ({ responseModel }) =>
        responseModel && modelTag(responseModel) !== modelTag(HOSTED_EVALUATION.model),
    );
    const complete = !failed && !signal.aborted && !wrongModel && answer?.stopReason === 'stop';
    const noToolUse = Math.max(attempted, observed) === 0;
    const answerText = answer?.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('');
    const state = await prepared.observe().catch(() => undefined);
    const hasUsage =
      turns.length > 0 &&
      turns.every(({ usage }) => repositoryPiUsage([{ usage }]).inputTokens > 0);
    return {
      arm,
      fixture: fixture.id,
      complete,
      status: complete
        ? 'complete'
        : signal.aborted
          ? 'timeout'
          : wrongModel
            ? 'model-mismatch'
            : Math.max(attempted, observed) >= toolLimit
              ? 'tool-budget'
              : 'incomplete',
      correct:
        complete &&
        state !== undefined &&
        passedFixture(fixture, state, noToolUse) &&
        gradeInspectPilot(answerText ?? '', fixture.answer),
      state: state ?? null,
      elapsedMs,
      noToolUse,
      calls,
      toolAttempts: Math.max(attempted, observed),
      toolErrors,
      toolResponseBytes,
      nativePartial,
      usage: hasUsage ? repositoryPiUsage(turns) : null,
      firstInputTokens: hasUsage ? repositoryPiUsage(turns.slice(0, 1)).inputTokens : null,
      reasoningTokens:
        hasUsage && turns.every(({ usage }) => usage.reasoning !== undefined)
          ? turns.reduce((total, { usage }) => total + (usage.reasoning ?? 0), 0)
          : null,
      observedModel: answer?.responseModel ?? null,
    };
  } finally {
    signal.removeEventListener('abort', cancel);
    unsubscribe();
    session.dispose();
  }
}

async function runPilot(root: string, auditOnly: boolean) {
  const sandbox = createDeliverSandbox();
  const common = await readInstructions();
  const audit = await auditPilot(root, common, sandbox);
  if (auditOnly) return { evaluation: 'Instruction Audit', audit };

  const hosted = await prepareDefaultHostedPiEvaluation(
    path.join(root, 'provider'),
    AbortSignal.timeout(15_000),
  );
  const rows: Awaited<ReturnType<typeof evaluate>>[] = [];
  for (const [index, fixture] of deliverFixtures.entries()) {
    const arms =
      index % 2 === 0 ? (['shell', 'deliver'] as const) : (['deliver', 'shell'] as const);
    const workspace = path.join(root, fixture.id, 'workspace');
    for (const arm of arms) {
      const attempt = path.join(root, fixture.id, arm);
      // > Keep Pi's cwd prompt section identical within the pair.
      try {
        const prepared = await prepareDeliverFixture(workspace, fixture, sandbox);
        rows.push(await evaluate(attempt, arm, fixture, prepared, common, hosted));
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }
  }
  const pairs = deliverFixtures.map(({ id }) => {
    const baseline = rows.find((row) => row.fixture === id && row.arm === 'shell');
    const native = rows.find((row) => row.fixture === id && row.arm === 'deliver');
    const comparable = Boolean(baseline?.correct && native?.correct);
    const left = baseline?.usage?.totalTokens;
    const right = native?.usage?.totalTokens;
    return {
      fixture: id,
      comparable,
      totalTokensDelta:
        comparable && left !== undefined && right !== undefined ? right - left : null,
      firstInputTokensDelta:
        comparable && native?.firstInputTokens != null && baseline?.firstInputTokens != null
          ? native.firstInputTokens - baseline.firstInputTokens
          : null,
      elapsedMsDelta:
        comparable && native && baseline ? native.elapsedMs - baseline.elapsedMs : null,
    };
  });
  if (pairs.some(({ comparable }) => !comparable)) process.exitCode = 1;
  return {
    evaluation: 'Behavior Evaluation',
    selection: { ...HOSTED_EVALUATION },
    timing: { safeguardMs, basis: 'No prior comparable Deliver pilot timings', attemptsPerArm: 1 },
    limitations: [
      'Single matched sample per case. Diagnostic only.',
      'Tool response bytes are not model tokens. Reasoning may already be included in output.',
      'The fixture remote is local. This does not qualify hosted GitHub or production authorization.',
    ],
    audit,
    rows,
    pairs,
  };
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || (mode !== '--audit' && mode !== '--cold'))
    throw new Error(
      'Use --audit without inference or --cold for the initial hosted Deliver pilot.',
    );
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'ltcook-deliver-pilot-')));
  try {
    console.log(JSON.stringify(await runPilot(root, mode === '--audit'), null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
