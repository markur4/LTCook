import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { z } from 'zod';
import { hash, HOSTED_EVALUATION } from '../runtime/src/evals/setup.js';
import { prepareDefaultHostedPiEvaluation } from '../runtime/src/evals/summarization-decision.js';
import { modelTag } from '../runtime/src/evals/summarization-grader.js';
import { nativePiIncludesCoreGuidance } from '../runtime/src/integrations/native-guidance.js';
import { RepositoryFilterSchema } from '../runtime/src/repository/filter.js';
import { recentBehaviorBudget } from './behavior-timing.js';
import { createDeliverSandbox } from './deliver-behavior-fixtures.js';
import {
  auditWorkflow,
  invokedWorkflow,
  prepareWorkflowFixture,
  type SavedWorkflow,
  sameWorkflow,
  verifySavedWorkflow,
  workflowPrompts,
  type WorkflowFixture,
} from './dev-workflows-fixtures.js';
import { repositoryPiUsage } from './repository-behavior-pi.js';

type OpenSession = Awaited<ReturnType<typeof prepareDefaultHostedPiEvaluation>>;
type Stage = 'authoring' | 'baseline' | 'reuse';

const resources = new URL('../runtime/resources/', import.meta.url);
const fixtureInstructions =
  'This is a disposable local repository fixture. The task authorizes reading its files and running local configuration checks. Only the authoring task authorizes creating a workflow. No releases, network, dependency installation, Git commits or changes outside the fixture are authorized.';
const toolLimit = 12;
const workflowRequest = { operation: 'section', section: 'workflows' } as const;
const directCheck = /\bpython3?\s+["']?(?:\.\/)?support\/check-release-config\.py\b/;

async function readInstructions(skillFile: string) {
  const skill = await readFile(skillFile, 'utf8');
  const body = /^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/.exec(skill)?.[1];
  if (!body?.trim()) throw new Error('The skill must have front matter and an instruction body.');
  const catalog = z
    .array(z.object({ path: z.string(), kind: z.enum(['rule', 'skill']) }))
    .parse(JSON.parse(await readFile(new URL('catalog.json', resources), 'utf8')));
  const rules = await Promise.all(
    catalog
      .filter(({ kind, path }) => kind === 'rule' && nativePiIncludesCoreGuidance(path))
      .map(({ path: file }) => readFile(new URL(file, resources), 'utf8')),
  );
  return { common: [...rules, fixtureInstructions].join('\n\n'), body };
}

function stageTools(fixture: WorkflowFixture, signal: AbortSignal) {
  const attempts = { bash: 0, ltcook_ried: 0, directCheckerCalls: 0 };
  const discovered = new Set<string>();
  const executed = new Set<string>();
  const verified: { workflow: SavedWorkflow; afterDiscovery: boolean }[] = [];
  function start(tool: keyof typeof attempts, toolSignal?: AbortSignal) {
    attempts[tool]++;
    if (attempts.bash + attempts.ltcook_ried > toolLimit)
      throw new Error('Development workflows evaluation tool limit reached.');
    return toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
  }
  return {
    attempts,
    discovered,
    executed,
    verified,
    tools: [
      defineTool({
        name: 'bash',
        label: 'Shell',
        description: 'Run a shell command at the root of the disposable repository fixture.',
        parameters: Type.Object({ command: Type.String({ minLength: 1, maxLength: 2000 }) }),
        async execute(_id, { command }, toolSignal) {
          const activeSignal = start('bash', toolSignal);
          if (directCheck.test(command)) attempts.directCheckerCalls++;
          const source = invokedWorkflow(command, fixture.root);
          const alreadyDiscovered = source !== undefined && discovered.has(source);
          const workflow = source ? await fixture.savedWorkflow() : undefined;
          const result = await fixture.shell(command, activeSignal);
          if (source && result.code === 0) {
            executed.add(source);
            if (workflow?.source === source) {
              const stdout = result.stdout.split(/\r?\n/);
              if (
                stdout.includes('config/app.json: verified') &&
                stdout.includes('config/worker.json: verified')
              ) {
                verified.push({ workflow, afterDiscovery: alreadyDiscovered });
              }
            }
          }
          return {
            content: [
              { type: 'text', text: `Exit ${result.code}\n${result.stdout}${result.stderr}` },
            ],
            details: undefined,
          };
        },
      }),
      defineTool({
        name: fixture.ried.name,
        label: 'RIED',
        description: 'Discover evidence-backed development workflows and leads in this checkout.',
        parameters: Type.Object({
          operation: Type.Literal('section'),
          section: Type.Literal('workflows'),
          filter: Type.Optional(RepositoryFilterSchema),
        }),
        async execute(_id, input, toolSignal) {
          const { result, sources } = await fixture.workflows(
            input,
            start('ltcook_ried', toolSignal),
          );
          for (const source of sources) discovered.add(source);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        },
      }),
    ],
  };
}

async function evaluate(input: {
  stage: Stage;
  directory: string;
  fixture: WorkflowFixture;
  instructions: string;
  openSession: OpenSession;
  timeoutMs: number;
  interrupted: AbortSignal;
}) {
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = AbortSignal.any([timeout, input.interrupted]);
  const started = performance.now();
  const { tools, attempts, discovered, executed, verified } = stageTools(input.fixture, signal);
  const { session } = await input.openSession({
    directory: input.directory,
    cwd: input.fixture.root,
    instructions: input.instructions,
    tools: tools.map(({ name }) => name),
    customTools: tools,
  });
  const cancel = () => void session.abort();
  let toolsObserved = 0;
  let toolErrors = 0;
  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type === 'tool_execution_end') {
      toolsObserved++;
      if (event.isError) toolErrors++;
    }
    if (event.type === 'turn_end' && toolsObserved >= toolLimit) cancel();
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    let promptFailed = false;
    try {
      signal.throwIfAborted();
      await session.prompt(
        input.stage === 'authoring' ? workflowPrompts.authoring : workflowPrompts.check,
      );
    } catch {
      promptFailed = true;
    }
    const elapsedMs = Math.round(performance.now() - started);
    const turns = session.messages.filter((message) => message.role === 'assistant');
    const final = turns.at(-1);
    const observedModels = [
      ...new Set(turns.flatMap(({ responseModel }) => (responseModel ? [responseModel] : []))),
    ];
    const modelMismatch = observedModels.some(
      (id) => modelTag(id) !== modelTag(HOSTED_EVALUATION.model),
    );
    const total = Math.max(toolsObserved, attempts.bash + attempts.ltcook_ried);
    const status = input.interrupted.aborted
      ? 'interrupted'
      : timeout.aborted
        ? 'timeout'
        : modelMismatch
          ? 'model-mismatch'
          : !promptFailed && final?.stopReason === 'stop'
            ? 'complete'
            : total >= toolLimit
              ? 'tool-budget'
              : 'incomplete';
    const state = await input.fixture.observe().catch(() => undefined);
    const usage = repositoryPiUsage(turns);
    const report = {
      status,
      taskSucceeded:
        status === 'complete' &&
        state?.inputsPreserved === true &&
        ((state.appVerified && state.workerVerified) || verified.length > 0),
      state: state ?? null,
      elapsedMs,
      provider: input.openSession.provider,
      toolCalls: { ...attempts, total, errors: toolErrors },
      usage: usage.inputTokens > 0 ? usage : null,
      reasoningTokens:
        usage.inputTokens > 0 && turns.every(({ usage }) => usage.reasoning !== undefined)
          ? turns.reduce((total, { usage }) => total + (usage.reasoning ?? 0), 0)
          : null,
      observedModels,
    };
    return { report, discovered, executed, verified };
  } finally {
    signal.removeEventListener('abort', cancel);
    unsubscribe();
    session.dispose();
  }
}

async function auditFixture(root: string, sandbox: ReturnType<typeof createDeliverSandbox>) {
  const cache = path.join(root, 'cache');
  const workspace = path.join(root, 'audit-checkout');
  const signal = AbortSignal.timeout(30_000);
  const absent = await prepareWorkflowFixture(workspace, cache, sandbox);
  const before = await absent.workflows(workflowRequest, signal);
  const baseline = await absent.shell(
    'python3 support/check-release-config.py app && python3 support/check-release-config.py worker',
    signal,
  );
  const baselineState = await absent.observe();
  await rm(workspace, { recursive: true });
  const present = await prepareWorkflowFixture(workspace, cache, sandbox, { saved: auditWorkflow });
  const after = await present.workflows(workflowRequest, signal);
  const command = `sh ${auditWorkflow.source}`;
  const result = await present.shell(command, signal);
  const reuseState = await present.observe();
  const validation = await verifySavedWorkflow(
    path.join(root, 'audit-validation'),
    cache,
    sandbox,
    auditWorkflow,
  );
  const facts = {
    absentBefore: !before.sources.includes(auditWorkflow.source),
    discoveredAfter: after.sources.includes(auditWorkflow.source),
    baselineEquivalent:
      baseline.code === 0 &&
      result.code === 0 &&
      baseline.stdout === result.stdout &&
      JSON.stringify(baselineState) === JSON.stringify(reuseState),
    qualifiedInvocation:
      invokedWorkflow(command, workspace) === auditWorkflow.source &&
      invokedWorkflow(`echo ${command}`, workspace) === undefined,
    ...validation,
  };
  return { passed: Object.values(facts).every(Boolean), ...facts };
}

const History = z.object({
  version: z.literal(1),
  runId: z.string(),
  fingerprint: z.string(),
  stages: z.partialRecord(
    z.enum(['authoring', 'baseline', 'reuse']),
    z.object({ qualified: z.boolean(), elapsedMs: z.number() }),
  ),
});

async function liveMatch(input: {
  root: string;
  fingerprint: string;
  instructions: Awaited<ReturnType<typeof readInstructions>>;
  sandbox: ReturnType<typeof createDeliverSandbox>;
  history: z.infer<typeof History>[];
  signal: AbortSignal;
  phase: (name: string) => Promise<void>;
  record: (stage: Stage, evidence: object) => Promise<void>;
}) {
  const { root, sandbox, signal, phase, record } = input;
  await phase('provider preparation');
  const openSession = await prepareDefaultHostedPiEvaluation(
    path.join(root, 'provider'),
    AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  );
  const workspace = path.join(root, 'fixture');
  const cache = path.join(root, 'cache');
  const launch = async (stage: Stage, fixture: WorkflowFixture) => {
    await phase(stage);
    signal.throwIfAborted();
    const budget = recentBehaviorBudget(
      input.history.flatMap(({ fingerprint, runId, stages }) => {
        const sample = stages[stage];
        return fingerprint === input.fingerprint && sample?.qualified
          ? [{ runId, elapsedMs: sample.elapsedMs }]
          : [];
      }),
    );
    const instructions =
      stage === 'authoring'
        ? `${input.instructions.common}\n\n# Development workflow automation skill\n\n${input.instructions.body}`
        : input.instructions.common;
    const { report, ...evidence } = await evaluate({
      stage,
      directory: path.join(root, stage),
      fixture,
      instructions,
      openSession,
      timeoutMs: budget.timeoutMs,
      interrupted: signal,
    });
    return { report: { ...report, budget }, ...evidence };
  };

  const authorFixture = await prepareWorkflowFixture(workspace, cache, sandbox);
  const author = await launch('authoring', authorFixture);
  const saved = await authorFixture.savedWorkflow().catch(() => undefined);
  const validatedByAuthor = saved !== undefined && author.executed.has(saved.source);
  const checksObservedAtInvocation = author.verified.some(({ workflow }) =>
    sameWorkflow(workflow, saved),
  );
  // Persist native evidence first so an independent validation failure cannot erase it.
  await record('authoring', {
    ...author.report,
    validatedByAuthor,
    checksObservedAtInvocation,
    qualified: false,
  });
  await phase('independent author validation');
  const validationStarted = performance.now();
  const validation =
    saved && validatedByAuthor
      ? await verifySavedWorkflow(
          path.join(root, 'author-validation'),
          cache,
          sandbox,
          saved,
        ).catch(() => null)
      : null;
  const qualified =
    author.report.taskSucceeded &&
    checksObservedAtInvocation &&
    validation !== null &&
    Object.values(validation).every(Boolean);
  await record('authoring', {
    ...author.report,
    validatedByAuthor,
    checksObservedAtInvocation,
    independentValidation: validation,
    independentValidationMs: validation ? Math.round(performance.now() - validationStarted) : null,
    qualified,
  });

  // Keep the native cwd prompt identical while clearing all author and preceding-arm state.
  await rm(workspace, { recursive: true });
  const baselineFixture = await prepareWorkflowFixture(workspace, cache, sandbox);
  const baseline = await launch('baseline', baselineFixture);
  const baselineCreatedWorkflow = await baselineFixture.savedWorkflow().catch(() => undefined);
  const baselineQualified = baseline.report.taskSucceeded && baselineCreatedWorkflow === undefined;
  await record('baseline', { ...baseline.report, qualified: baselineQualified });
  if (!saved || !qualified) return false;

  await rm(workspace, { recursive: true });
  const reuseFixture = await prepareWorkflowFixture(workspace, cache, sandbox, { saved });
  const reuse = await launch('reuse', reuseFixture);
  const current = await reuseFixture.savedWorkflow().catch(() => undefined);
  const workflowPreserved = sameWorkflow(current, saved);
  const reused = reuse.verified.some(
    ({ workflow, afterDiscovery }) => afterDiscovery && sameWorkflow(workflow, saved),
  );
  const noSeparateCheckerCommands = reuse.report.toolCalls.directCheckerCalls === 0;
  const reuseQualified =
    reuse.report.taskSucceeded && workflowPreserved && reused && noSeparateCheckerCommands;
  await record('reuse', {
    ...reuse.report,
    qualified: reuseQualified,
    observedDiscovery: reuse.discovered.has(saved.source),
    observedDirectInvocation: reuse.executed.has(saved.source),
    observedDiscoveryThenInvocation: reused,
    noSeparateCheckerCommands,
    workflowPreserved,
  });
  return baselineQualified && reuseQualified;
}

async function main() {
  const { values } = parseArgs({
    options: {
      audit: { type: 'boolean' },
      live: { type: 'boolean' },
      skill: { type: 'string' },
      output: { type: 'string' },
      history: { type: 'string', multiple: true },
    },
  });
  if (!values.skill || Boolean(values.audit) === Boolean(values.live))
    throw new Error('Expected --skill <SKILL.md> and exactly one of --audit or --live.');
  const instructions = await readInstructions(values.skill);
  const fingerprint = hash(
    JSON.stringify({
      guidance: instructions,
      prompts: workflowPrompts,
      model: HOSTED_EVALUATION,
      fixture: hash(await readFile(new URL('dev-workflows-fixtures.ts', import.meta.url))),
      driver: hash(await readFile(new URL(import.meta.url))),
      discovery: hash(
        await readFile(
          new URL('../runtime/src/repository/providers/workflows.ts', import.meta.url),
        ),
      ),
    }),
  );
  // Supply comparable reports newest first. Only successful stages can inform timings.
  const history = await Promise.all(
    (values.history ?? []).map(async (file) =>
      History.parse(JSON.parse(await readFile(file, 'utf8'))),
    ),
  );
  const report = {
    version: 1 as const,
    runId: crypto.randomUUID(),
    fingerprint,
    evaluation: values.audit
      ? ['Instruction Audit']
      : ['Instruction Audit', 'Behavior Evaluation', 'Bottleneck Attribution'],
    harness: 'native Pi session with fixture-scoped tools',
    model: values.live ? HOSTED_EVALUATION : null,
    skillBodySha256: hash(instructions.body),
    matchedAttemptsPerArm: values.live ? 1 : 0,
    stages: {} as Partial<Record<Stage, object>>,
    audit: null as Awaited<ReturnType<typeof auditFixture>> | null,
    phase: 'sandbox setup',
    status: 'pending',
  };
  const output = values.output;
  const temporary = output && `${output}.${report.runId}.tmp`;
  const serialize = () => `${JSON.stringify(report, null, 2)}\n`;
  if (output) await writeFile(output, serialize(), { flag: 'wx', mode: 0o600 });
  const checkpoint = async () => {
    if (!output || !temporary) return;
    await writeFile(temporary, serialize(), { flag: 'wx', mode: 0o600 });
    await rename(temporary, output);
  };
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-dev-workflows-'));
  const phase = async (name: string) => {
    report.phase = name;
    await checkpoint();
  };
  try {
    const sandbox = createDeliverSandbox();
    await phase('fixture audit');
    report.audit = await auditFixture(root, sandbox);
    await checkpoint();
    const qualified =
      report.audit.passed &&
      (!values.live ||
        (await liveMatch({
          root,
          fingerprint,
          instructions,
          sandbox,
          history,
          signal: controller.signal,
          phase,
          async record(stage, evidence) {
            report.stages[stage] = evidence;
            await checkpoint();
          },
        })));
    report.status = controller.signal.aborted
      ? 'interrupted'
      : qualified
        ? 'qualified'
        : 'incomplete';
  } catch {
    report.status = controller.signal.aborted ? 'interrupted' : 'unavailable';
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    await rm(root, { force: true, recursive: true });
    if (temporary) await rm(temporary, { force: true });
  }
  await checkpoint();
  process.stdout.write(serialize());
  if (report.status !== 'qualified') process.exitCode = 1;
}

await main().catch(() => {
  process.stderr.write(
    'Development workflow evaluation could not start. Provide --skill <SKILL.md> and --audit or --live, an existing history file if supplied, and an unused output path if supplied.\n',
  );
  process.exitCode = 1;
});
