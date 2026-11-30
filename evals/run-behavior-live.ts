import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { z } from 'zod';
import { nativePiIncludesCoreGuidance } from '../runtime/src/integrations/native-guidance.js';
import { EVAL_MODEL, LUNA_EVALUATION, hash } from '../runtime/src/evals/setup.js';
import {
  createLocalPiEvaluationSession,
  prepareLunaPiEvaluation,
} from '../runtime/src/evals/summarization-decision.js';
import { modelTag } from '../runtime/src/evals/summarization-grader.js';
import { RUN_TOOL_NAME } from '../runtime/src/tools/run.js';
import { createDeliverSandbox } from './deliver-behavior-fixtures.js';
import { gradeInspectPilot } from './inspect-behavior-fixtures.js';
import { repositoryPiUsage } from './repository-behavior-pi.js';
import {
  prepareRunFixture,
  runFixtures,
  type FixtureSandbox,
  type PreparedRunFixture,
} from './run-behavior-fixtures.js';

type Arm = 'shell' | 'run';
type OpenSession = Awaited<ReturnType<typeof prepareLunaPiEvaluation>>;
const safeguards = { timeoutMs: 120_000, toolCalls: 12, repetitions: 1 };
const resources = new URL('../runtime/resources/', import.meta.url);

async function sharedInstructions() {
  const sources = z
    .array(z.object({ path: z.string(), kind: z.enum(['rule', 'skill']) }))
    .parse(JSON.parse(await readFile(new URL('catalog.json', resources), 'utf8')));
  const rules = await Promise.all(
    sources
      .filter(({ kind, path: file }) => kind === 'rule' && nativePiIncludesCoreGuidance(file))
      .map(({ path: file }) => readFile(new URL(file, resources), 'utf8')),
  );
  return [...rules, 'Return JSON with one string key named answer.'].join('\n\n').trim();
}

function scenarioTools(
  arm: Arm,
  fixture: PreparedRunFixture,
  signal: AbortSignal,
  begin: (tool: string) => void,
  observe: (text: string, outcome?: string) => void,
) {
  const bash = defineTool({
    name: 'bash',
    label: 'Shell',
    description:
      'Run a shell command in the disposable repository. Use make check to run its check recipe.',
    parameters: Type.Object({ command: Type.String({ minLength: 1, maxLength: 2000 }) }),
    async execute(_id, { command }, cancelled) {
      begin('bash');
      const result = await fixture.shell(
        command,
        cancelled ? AbortSignal.any([signal, cancelled]) : signal,
      );
      const text = `Exit ${result.code}\n${result.stdout}${result.stderr}`;
      observe(text);
      return { content: [{ type: 'text', text }], details: undefined };
    },
  });
  const tool = fixture.tool;
  const native = defineTool({
    name: tool.name,
    label: 'Run',
    description: tool.description,
    parameters: tool.inputSchema,
    async execute(_id, input, cancelled) {
      begin(tool.name);
      const result = await tool.invoke(
        input,
        fixture.context(cancelled ? AbortSignal.any([signal, cancelled]) : signal),
      );
      const text = JSON.stringify(result);
      observe(text, typeof result.status === 'string' ? result.status : undefined);
      return { content: [{ type: 'text', text }], details: result };
    },
  });
  return arm === 'run' ? [bash, native] : [bash];
}

function passed(observation: Awaited<ReturnType<PreparedRunFixture['observe']>>) {
  return observation.preservedRecipe && observation.inputCorrect && observation.attemptsCorrect;
}

async function auditPilot(root: string, instructions: string, sandbox: FixtureSandbox) {
  const recovery = runFixtures[1];
  const native = await prepareRunFixture(
    path.join(root, 'audit-checkout'),
    path.join(root, 'audit-logs'),
    recovery,
    sandbox,
  );
  const catalogs = [];
  for (const arm of ['shell', 'run'] as const) {
    const tools = scenarioTools(
      arm,
      native,
      AbortSignal.timeout(10_000),
      () => {
        throw new Error('Instruction Audit does not perform model calls.');
      },
      () => {},
    );
    const { session } = await createLocalPiEvaluationSession({
      directory: path.join(root, `audit-${arm}`),
      cwd: native.workspace,
      instructions,
      tools: tools.map(({ name }) => name),
      customTools: tools,
      endpoint: process.env.LTCOOK_OLLAMA_ENDPOINT ?? 'http://127.0.0.1:11434',
      model: EVAL_MODEL,
    });
    try {
      const active = session.getActiveToolNames().toSorted();
      if (JSON.stringify(active) !== JSON.stringify(tools.map(({ name }) => name).toSorted()))
        throw new Error('Unexpected Run pilot tool catalog.');
      const catalog = session
        .getAllTools()
        .filter(({ name }) => active.includes(name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }))
        .sort((left, right) => left.name.localeCompare(right.name));
      catalogs.push({ arm, catalog, prompt: session.systemPrompt.trim() });
    } finally {
      session.dispose();
    }
  }
  const [shellCatalog, runCatalog] = catalogs;
  if (
    !shellCatalog ||
    !runCatalog ||
    shellCatalog.prompt !== runCatalog.prompt ||
    JSON.stringify(shellCatalog.catalog) !==
      JSON.stringify(runCatalog.catalog.filter(({ name }) => name !== RUN_TOOL_NAME))
  )
    throw new Error('Pilot catalogs differ beyond the Run tool.');

  const signal = AbortSignal.timeout(30_000);
  const tools = native.context(signal);
  const failed = await native.tool.invoke({ task: 'make:check' }, tools);
  if (failed.status !== 'failure' || typeof failed.run !== 'string')
    throw new Error('Run preflight did not report the failed recipe.');
  const logs = await native.tool.invoke(
    { action: 'logs', run: failed.run, pattern: 'settings.conf' },
    tools,
  );
  const repaired = await native.shell('printf "READY\\n" > settings.conf', signal);
  const retried = await native.tool.invoke({ action: 'retry', run: failed.run }, tools);
  const baseline = await prepareRunFixture(
    path.join(root, 'audit-baseline'),
    path.join(root, 'audit-baseline-logs'),
    recovery,
    sandbox,
  );
  const checked = await baseline.shell(
    '! make check && printf "READY\\n" > settings.conf && make check',
    signal,
  );
  if (
    logs.status !== 'success' ||
    !JSON.stringify(logs).includes('must be READY') ||
    repaired.code !== 0 ||
    retried.status !== 'success' ||
    checked.code !== 0 ||
    !passed(await native.observe()) ||
    !passed(await baseline.observe())
  )
    throw new Error('Run or shell recovery preflight failed.');
  return catalogs.map(({ arm, catalog, prompt }) => ({
    arm,
    toolNames: catalog.map(({ name }) => name),
    toolSchemaBytes: Buffer.byteLength(JSON.stringify(catalog)),
    toolSchemaSha256: hash(JSON.stringify(catalog)),
    instructionBytes: Buffer.byteLength(prompt),
    instructionSha256: hash(prompt),
  }));
}

async function evaluate(
  directory: string,
  arm: Arm,
  fixture: (typeof runFixtures)[number],
  prepared: PreparedRunFixture,
  instructions: string,
  openSession: OpenSession,
) {
  const signal = AbortSignal.timeout(safeguards.timeoutMs);
  const started = performance.now();
  const calls: Record<string, number> = {};
  let attempted = 0;
  let observed = 0;
  let errors = 0;
  let toolResponseBytes = 0;
  let nativeFailure = false;
  const tools = scenarioTools(
    arm,
    prepared,
    signal,
    (name) => {
      calls[name] = (calls[name] ?? 0) + 1;
      if (++attempted > safeguards.toolCalls) throw new Error('Run pilot tool limit reached.');
    },
    (text, outcome) => {
      toolResponseBytes += Buffer.byteLength(text);
      nativeFailure ||= outcome === 'failure';
    },
  );
  const { session } = await openSession({
    directory,
    cwd: prepared.workspace,
    instructions,
    tools: tools.map(({ name }) => name),
    customTools: tools,
  });
  const cancel = () => void session.abort();
  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type === 'tool_execution_end') {
      observed++;
      if (event.isError) errors++;
    }
    if (event.type === 'turn_end' && Math.max(attempted, observed) >= safeguards.toolCalls)
      cancel();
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
        responseModel && modelTag(responseModel) !== modelTag(LUNA_EVALUATION.model),
    );
    const complete = !failed && !signal.aborted && !wrongModel && answer?.stopReason === 'stop';
    const attemptedTools = Math.max(attempted, observed);
    const noToolUse = attemptedTools === 0;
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
      status: complete
        ? 'complete'
        : signal.aborted
          ? 'timeout'
          : wrongModel
            ? 'model-mismatch'
            : attemptedTools >= safeguards.toolCalls
              ? 'tool-budget'
              : 'incomplete',
      complete,
      correct:
        complete &&
        state !== undefined &&
        passed(state) &&
        (fixture.id !== 'no-tool' || noToolUse) &&
        gradeInspectPilot(answerText ?? '', fixture.answer),
      state: state ?? null,
      elapsedMs,
      noToolUse,
      calls,
      toolAttempts: attemptedTools,
      toolErrors: errors,
      toolResponseBytes,
      nativeFailure,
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
  const instructions = await sharedInstructions();
  const audit = await auditPilot(root, instructions, sandbox);
  if (auditOnly)
    return { evaluation: 'Instruction Audit', audit, preflight: 'shell-and-Run-recovery-passed' };
  const hosted = await prepareLunaPiEvaluation(
    path.join(root, 'provider'),
    AbortSignal.timeout(15_000),
  );
  const rows: Awaited<ReturnType<typeof evaluate>>[] = [];
  for (const [index, fixture] of runFixtures.entries()) {
    const arms = index % 2 === 0 ? (['shell', 'run'] as const) : (['run', 'shell'] as const);
    // > The paired prompt's cwd section stays identical; the filesystem is reset between arms.
    const workspace = path.join(root, fixture.id, 'workspace');
    for (const arm of arms) {
      const directory = path.join(root, fixture.id, arm);
      try {
        const prepared = await prepareRunFixture(
          workspace,
          path.join(directory, 'state'),
          fixture,
          sandbox,
        );
        rows.push(
          await evaluate(
            path.join(directory, 'agent'),
            arm,
            fixture,
            prepared,
            instructions,
            hosted,
          ),
        );
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }
  }
  const pairs = runFixtures.map(({ id }) => {
    const baseline = rows.find((row) => row.fixture === id && row.arm === 'shell');
    const native = rows.find((row) => row.fixture === id && row.arm === 'run');
    if (!baseline?.correct || !native?.correct) return { fixture: id, comparable: false };
    return {
      fixture: id,
      comparable: true,
      totalTokensDelta:
        baseline.usage && native.usage
          ? native.usage.totalTokens - baseline.usage.totalTokens
          : null,
      firstInputTokensDelta:
        baseline.firstInputTokens !== null && native.firstInputTokens !== null
          ? native.firstInputTokens - baseline.firstInputTokens
          : null,
      elapsedMsDelta: native.elapsedMs - baseline.elapsedMs,
      toolCallsDelta: native.toolAttempts - baseline.toolAttempts,
    };
  });
  if (pairs.some(({ comparable }) => !comparable)) process.exitCode = 1;
  return {
    evaluation: 'Behavior Evaluation',
    selection: { provider: hosted.provider, ...LUNA_EVALUATION },
    timing: { ...safeguards, basis: 'No prior comparable successful Run pilot timings.' },
    correctness: {
      routine: 'One real passing recipe with inputs and recipe unchanged.',
      recovery:
        'One real failure, corrected input, and one real passing rerun with recipe unchanged.',
      noTool: 'Correct direct answer, untouched fixture, and no tool calls.',
      comparison: 'Compare performance only for pairs meeting the same correctness requirements.',
    },
    limitations: [
      'Native Pi with a modeled foreground authorization port and real controlled execution. This does not qualify production approval inheritance, the Core route, or Codex.',
      'One sample per arm per fixture. Tool response bytes are not tokens. Provider reasoning can already be included in output.',
    ],
    audit,
    rows,
    pairs,
  };
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || (mode !== '--audit' && mode !== '--cold'))
    throw new Error('Use --audit without inference or --cold for the initial hosted Run pilot.');
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'ltcook-run-pilot-')));
  try {
    console.log(JSON.stringify(await runPilot(root, mode === '--audit'), null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
