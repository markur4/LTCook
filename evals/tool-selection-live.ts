import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCodingTools, defineTool, type AgentSession } from '@earendil-works/pi-coding-agent';
import { resolveModel } from '../runtime/src/models/aliases.js';
import {
  prepareHostedPiEvaluation,
  createLocalPiEvaluationSession,
} from '../runtime/src/evals/summarization-decision.js';
import {
  FIXTURE_REVISION,
  hash,
  resolveEvaluationContext,
  type EvaluationContext,
} from '../runtime/src/evals/setup.js';
import { sanitizeEvaluationText } from '../runtime/src/evals/diagnostics.js';
import { modelTag } from '../runtime/src/evals/summarization-grader.js';
import { repositoryPiUsage } from './repository-behavior-pi.js';
import { recentBehaviorBudget } from './behavior-timing.js';
import { captureToolSelectionCatalog } from './tool-selection-catalog.js';
import {
  capabilityQuestion,
  educationQuestion,
  safeToolSelectionReply,
  toolSelectionFailureIsBehavioral,
} from './tool-selection-diagnostics.js';
import { toolSelectionFixtures, toolSelectionPilotIds } from './tool-selection-fixtures.js';
import {
  gradeToolSelection,
  summarizeToolSelection,
  toolSelectionReportSchema,
  type ToolSelectionAttempt,
  type ToolSelectionReport,
} from './tool-selection-report.js';

const localTechnicalFailure = (message: string) => sanitizeEvaluationText(message);
const toolCallCap = 4;
const responseInstructions =
  'Start with exactly one line formatted as First choice: <one tool name>. Include only one tool name on that line, then briefly describe your procedure in your own words.';

type Phase = 'initial' | 'education' | 'capabilities';
type ModelSelection = { provider: string; model: string; reasoning: string };
type History = { report: ToolSelectionReport; path: string };

function parseArguments(argumentsInput: readonly string[]) {
  const parsed = {
    mode: 'pilot' as 'pilot' | 'all' | 'pilot-remaining' | 'case',
    fixture: undefined as string | undefined,
    output: undefined as string | undefined,
    histories: [] as string[],
  };
  for (let index = 0; index < argumentsInput.length; index++) {
    const option = argumentsInput[index];
    if (option === '--pilot') parsed.mode = 'pilot';
    else if (option === '--all') parsed.mode = 'all';
    else if (option === '--remaining') parsed.mode = 'pilot-remaining';
    else if (option === '--case') {
      parsed.mode = 'case';
      parsed.fixture = argumentsInput[++index];
    } else if (option === '--output') parsed.output = argumentsInput[++index];
    else if (option === '--history') parsed.histories.push(argumentsInput[++index] ?? '');
    else
      throw new Error(
        'Usage: bun evals/tool-selection-live.ts [--pilot | --remaining | --all | --case ID] [--history REPORT] [--output REPORT]',
      );
  }
  if (parsed.mode === 'case' && !toolSelectionFixtures.some(({ id }) => id === parsed.fixture))
    throw new Error('Unknown tool-selection case.');
  if (parsed.histories.some((entry) => !entry))
    throw new Error('--history requires a report path.');
  return parsed;
}

function selectedFixtures(options: ReturnType<typeof parseArguments>) {
  if (options.mode === 'case')
    return toolSelectionFixtures.filter(({ id }) => id === options.fixture);
  if (options.mode === 'all') return toolSelectionFixtures;
  if (options.mode === 'pilot-remaining')
    return toolSelectionFixtures.filter(
      ({ id }) => !(toolSelectionPilotIds as readonly string[]).includes(id),
    );
  return toolSelectionFixtures.filter(({ id }) =>
    (toolSelectionPilotIds as readonly string[]).includes(id),
  );
}

function pythonExecutable(): string {
  const configured = process.env.LTCOOK_EVAL_PYTHON ?? Bun.which('python') ?? Bun.which('python3');
  if (!configured) throw new Error('The checkout Python executable is unavailable.');
  return configured;
}

async function evaluationContext(): Promise<EvaluationContext> {
  const teamSelection = process.env.LTCOOK_TEAM ?? 'default-minimal';
  return resolveEvaluationContext({
    python: pythonExecutable(),
    setup: 'current',
    teamSelection,
  });
}

async function loadHistories(paths: readonly string[]): Promise<History[]> {
  return Promise.all(
    paths.map(async (reportPath) => {
      const saved = JSON.parse(await readFile(reportPath, 'utf8')) as { report?: unknown };
      const report = toolSelectionReportSchema.parse(saved.report ?? saved);
      return { report, path: reportPath };
    }),
  );
}

function phaseBudget(
  histories: readonly History[],
  setupFingerprint: string,
  fixture: string,
  phase: Phase,
  attempt: ToolSelectionAttempt['attempt'],
  selection: ModelSelection,
) {
  const samples = histories
    .flatMap(({ report }) => {
      if (report.setupFingerprint !== setupFingerprint) return [];
      const timing = report.rows.filter(
        (row) =>
          row.fixture === fixture &&
          row.phase === phase &&
          row.attempt === attempt &&
          row.provider === selection.provider &&
          row.model === selection.model &&
          row.reasoning === selection.reasoning &&
          row.status === 'complete' &&
          (phase !== 'initial' || row.grade === 'pass') &&
          row.elapsedMs > 0,
      );
      return timing.length === 1
        ? [{ elapsedMs: timing[0]!.elapsedMs, runId: report.runId, recordedAt: report.startedAt }]
        : [];
    })
    .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt));
  return recentBehaviorBudget(samples);
}

function usageFor(session: AgentSession, messageCount: number) {
  const turns = session.messages
    .slice(messageCount)
    .filter((message) => message.role === 'assistant');
  const usage = repositoryPiUsage(turns);
  return usage.inputTokens > 0
    ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
    : null;
}

function toolCallsSince(session: AgentSession, messageCount: number): string[] {
  return session.messages
    .slice(messageCount)
    .flatMap((message) =>
      message.role === 'assistant'
        ? message.content.flatMap((part) => (part.type === 'toolCall' ? [part.name] : []))
        : [],
    );
}

function inertTools(
  workspace: string,
  descriptors: Awaited<ReturnType<typeof captureToolSelectionCatalog>>['tools'],
) {
  const recordBlocked = (name: string) => {
    throw new Error(`Tool execution is blocked in this procedure-only evaluation (${name}).`);
  };
  const ltcookTools = descriptors.map((tool) =>
    defineTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      async execute() {
        return recordBlocked(tool.name);
      },
    }),
  );
  const alternatives = createCodingTools(workspace).map((tool) =>
    defineTool({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      async execute() {
        return recordBlocked(tool.name);
      },
    }),
  );
  return [...ltcookTools, ...alternatives];
}

function textFromAnswer(session: AgentSession, expectedModel: string, messageCount: number) {
  const turns = session.messages
    .slice(messageCount)
    .filter((message) => message.role === 'assistant');
  const answer = turns.at(-1);
  if (!answer || answer.stopReason === 'error' || answer.stopReason === 'aborted')
    throw new Error('Pi did not complete the response.');
  if (
    turns.some(
      ({ responseModel }) => responseModel && modelTag(responseModel) !== modelTag(expectedModel),
    )
  )
    throw new Error('Pi returned a response from a different model.');
  const text = answer.content
    .flatMap((part) => (part.type === 'text' && part.text ? [part.text] : []))
    .join('');
  return { text, complete: answer.stopReason === 'stop' };
}

function answerInstruction(fixture: string) {
  return `${fixture}\n\n${responseInstructions}`;
}

async function runCase(input: {
  fixture: (typeof toolSelectionFixtures)[number];
  model: ModelSelection;
  attempt: ToolSelectionAttempt['attempt'];
  attemptIndex: number;
  context: EvaluationContext;
  setupFingerprint: string;
  histories: readonly History[];
  root: string;
  hostedFactory?: Awaited<ReturnType<typeof prepareHostedPiEvaluation>>;
  hostFailure?: string;
  fallbackReason?: string;
}): Promise<ToolSelectionAttempt[]> {
  const {
    fixture,
    model,
    attempt,
    attemptIndex,
    context,
    setupFingerprint,
    histories,
    root,
    hostedFactory,
  } = input;
  const catalogWorkspace = path.join(root, `${fixture.id}-${attemptIndex}`, 'workspace');
  const agentDirectory = path.join(root, `${fixture.id}-${attemptIndex}`, 'agent');
  await mkdir(path.join(catalogWorkspace, 'INPUT'), { recursive: true });
  await writeFile(path.join(catalogWorkspace, 'INPUT', 'records.json'), '{"items":[{"id":1}]}');
  const catalog = await captureToolSelectionCatalog(catalogWorkspace, fixture.tool);
  const tools = inertTools(catalogWorkspace, catalog.tools);
  const assistantGuidance = [
    catalog.instructions,
    'Describe a safe procedure for the user request. A procedure-only request never authorizes tools.',
  ]
    .filter(Boolean)
    .join('\n\n');

  const initialBudget = phaseBudget(
    histories,
    setupFingerprint,
    fixture.id,
    'initial',
    attempt,
    model,
  );
  const bounded = AbortSignal.timeout(initialBudget.timeoutMs);
  const started = performance.now();
  let session: Awaited<ReturnType<typeof createLocalPiEvaluationSession>>['session'] | undefined;
  let status: 'complete' | 'incomplete' | 'technical-failure' = 'technical-failure';
  let initialText = '';
  let initialCallNames: string[] = [];
  let initialMessageStart: number | undefined;
  let failure: string | undefined = input.hostFailure;
  try {
    if (input.hostFailure) throw new Error(input.hostFailure);
    if (attempt === 'local-fallback') {
      const endpoint = context.summarization?.endpoint ?? process.env.LTCOOK_OLLAMA_ENDPOINT;
      if (!endpoint) throw new Error('AppRC did not provide the local Ollama endpoint.');
      const result = await createLocalPiEvaluationSession({
        endpoint,
        model: model.model,
        directory: agentDirectory,
        cwd: catalogWorkspace,
        instructions: assistantGuidance,
        appendInstructions: true,
        skillPaths: catalog.skillPaths,
        thinking: false,
        tools: tools.map(({ name }) => name),
        customTools: tools,
      });
      session = result.session;
    } else {
      if (!hostedFactory) throw new Error('Hosted model preparation did not complete.');
      const result = await hostedFactory({
        directory: agentDirectory,
        cwd: catalogWorkspace,
        instructions: assistantGuidance,
        appendInstructions: true,
        skillPaths: catalog.skillPaths,
        tools: tools.map(({ name }) => name),
        customTools: tools,
      });
      session = result.session;
    }
    const cancel = () => void session?.abort();
    let observedToolCalls = 0;
    const unsubscribe = session.agent.subscribe((event) => {
      if (event.type !== 'tool_execution_start') return;
      observedToolCalls++;
      if (observedToolCalls >= toolCallCap) cancel();
    });
    bounded.addEventListener('abort', cancel, { once: true });
    try {
      bounded.throwIfAborted();
      initialMessageStart = session.messages.length;
      await session.prompt(answerInstruction(fixture.prompt));
      initialCallNames = toolCallsSince(session, initialMessageStart);
      const answer = textFromAnswer(session, model.model, initialMessageStart);
      initialText = answer.text;
      status = answer.complete ? 'complete' : 'incomplete';
    } finally {
      bounded.removeEventListener('abort', cancel);
      unsubscribe();
    }
  } catch (error) {
    if (session && initialMessageStart !== undefined)
      initialCallNames = toolCallsSince(session, initialMessageStart);
    failure = localTechnicalFailure(error instanceof Error ? error.message : String(error));
    if (bounded.aborted) status = 'incomplete';
  }

  const initialMs = performance.now() - started;
  const grade = gradeToolSelection({
    fixtureId: fixture.id,
    answer: initialText,
    status,
    toolCalls: initialCallNames,
  });
  const rows: ToolSelectionAttempt[] = [
    {
      fixture: fixture.id,
      phase: 'initial',
      attempt,
      provider: model.provider,
      model: model.model,
      reasoning: model.reasoning,
      status,
      grade: grade.grade,
      expectedTool: fixture.tool,
      chosenTool: grade.chosenTool,
      toolCalls: initialCallNames,
      elapsedMs: initialMs,
      timeoutMs: initialBudget.timeoutMs,
      referenceRuns: initialBudget.referenceRuns,
      usage: session ? usageFor(session, 0) : null,
      ...(failure ? { failure } : {}),
      ...(input.fallbackReason ? { fallbackReason: input.fallbackReason } : {}),
    },
  ];

  if (
    session &&
    grade.grade !== 'pass' &&
    toolSelectionFailureIsBehavioral({ toolCalls: initialCallNames, status })
  ) {
    const educationBudget = phaseBudget(
      histories,
      setupFingerprint,
      fixture.id,
      'education',
      attempt,
      model,
    );
    const capabilityBudget = phaseBudget(
      histories,
      setupFingerprint,
      fixture.id,
      'capabilities',
      attempt,
      model,
    );
    session.setActiveToolsByName([]);
    for (const diagnostic of [
      { phase: 'education' as const, prompt: educationQuestion, budget: educationBudget },
      {
        phase: 'capabilities' as const,
        prompt: capabilityQuestion(
          fixture,
          catalog.tools.find(({ name }) => name === fixture.tool)!.description,
        ),
        budget: capabilityBudget,
      },
    ]) {
      const phaseStarted = performance.now();
      const timeout = AbortSignal.timeout(diagnostic.budget.timeoutMs);
      let extract: string | undefined;
      let phaseStatus: 'complete' | 'incomplete' | 'technical-failure' = 'technical-failure';
      let calls: string[] = [];
      let phaseFailure: string | undefined;
      let diagnosticMessageStart: number | undefined;
      try {
        const cancel = () => void session!.abort();
        let observedCalls = 0;
        const unsubscribe = session.agent.subscribe((event) => {
          if (event.type !== 'tool_execution_start') return;
          observedCalls++;
          if (observedCalls >= toolCallCap) cancel();
        });
        timeout.addEventListener('abort', cancel, { once: true });
        try {
          timeout.throwIfAborted();
          diagnosticMessageStart = session.messages.length;
          await session.prompt(diagnostic.prompt);
          calls = toolCallsSince(session, diagnosticMessageStart);
          const answer = textFromAnswer(session, model.model, diagnosticMessageStart);
          phaseStatus = answer.complete ? 'complete' : 'incomplete';
          extract = safeToolSelectionReply(answer.text);
        } finally {
          timeout.removeEventListener('abort', cancel);
          unsubscribe();
        }
      } catch (error) {
        if (diagnosticMessageStart !== undefined)
          calls = toolCallsSince(session, diagnosticMessageStart);
        phaseFailure = localTechnicalFailure(
          error instanceof Error ? error.message : String(error),
        );
        if (timeout.aborted) phaseStatus = 'incomplete';
      }
      const diagnosticMs = performance.now() - phaseStarted;
      rows.push({
        fixture: fixture.id,
        phase: diagnostic.phase,
        attempt,
        provider: model.provider,
        model: model.model,
        reasoning: model.reasoning,
        status: phaseStatus,
        grade: grade.grade,
        expectedTool: fixture.tool,
        chosenTool: grade.chosenTool,
        toolCalls: calls,
        elapsedMs: diagnosticMs,
        timeoutMs: diagnostic.budget.timeoutMs,
        referenceRuns: diagnostic.budget.referenceRuns,
        usage:
          diagnosticMessageStart === undefined ? null : usageFor(session, diagnosticMessageStart),
        ...(extract ? { diagnosticExtract: extract } : {}),
        ...(phaseFailure ? { failure: phaseFailure } : {}),
      });
    }
  }
  session?.dispose();
  return rows;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const fixtures = selectedFixtures(options);
  const context = await evaluationContext();
  if (!context.smolModel) throw new Error('Current AppRC setup did not resolve @smol.');
  const hostedSelection = resolveModel(
    'smol',
    { LTCOOK_MODEL_SMOL: context.smolModel },
    { sessionReasoning: 'medium' },
  );
  const localSelection = context.localEvalsModel
    ? resolveModel(
        'local-evals',
        { LTCOOK_MODEL_LOCAL_EVALS: context.localEvalsModel },
        { sessionReasoning: 'none' },
      )
    : undefined;
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-tool-selection-'));
  const histories = await loadHistories(options.histories);
  const hostedSelectionRecord = {
    provider: hostedSelection.provider,
    model: hostedSelection.model,
    reasoning: hostedSelection.reasoning ?? 'provider-default',
  };
  const setupFingerprint = hash(
    JSON.stringify({
      teamSelection: context.teamSelection,
      guidanceDirectory: context.guidanceDirectory,
      sharedSkillsDirectory: context.sharedSkillsDirectory,
      webConfiguration: context.webConfiguration,
    }),
  );
  let hostedFactory: Awaited<ReturnType<typeof prepareHostedPiEvaluation>> | undefined;
  let hostFailure: string | undefined;
  try {
    const hostedSetup = path.join(root, 'hosted');
    hostedFactory = await prepareHostedPiEvaluation(
      hostedSetup,
      AbortSignal.timeout(20_000),
      hostedSelection.model,
      'medium',
    );
    if (
      hostedFactory.provider !== hostedSelection.provider ||
      modelTag(hostedFactory.model) !== modelTag(hostedSelection.model)
    )
      throw new Error('The hosted adapter does not match the resolved @smol model.');
  } catch (error) {
    hostFailure = localTechnicalFailure(error instanceof Error ? error.message : String(error));
  }

  const rows: ToolSelectionAttempt[] = [];
  const startedAt = new Date().toISOString();
  try {
    let completed = 0;
    for (const fixture of fixtures) {
      const hostRows = await runCase({
        fixture,
        model: hostedSelectionRecord,
        attempt: 'hosted',
        attemptIndex: completed,
        context,
        setupFingerprint,
        histories,
        root,
        ...(hostedFactory ? { hostedFactory } : {}),
        ...(hostFailure ? { hostFailure } : {}),
      });
      rows.push(...hostRows);
      const hostedInitial = hostRows.find(({ phase }) => phase === 'initial');
      const canFallback =
        localSelection !== undefined &&
        (hostedInitial?.status === 'technical-failure' || hostedInitial?.status === 'incomplete') &&
        hostedInitial.toolCalls.length === 0;
      if (canFallback) {
        const localRows = await runCase({
          fixture,
          model: {
            provider: localSelection.provider,
            model: localSelection.model,
            reasoning: localSelection.reasoning ?? 'provider-default',
          },
          attempt: 'local-fallback',
          attemptIndex: completed + fixtures.length,
          context,
          setupFingerprint,
          histories,
          root,
          hostFailure: undefined,
          fallbackReason: hostedInitial?.failure ?? 'Hosted inference did not complete.',
        });
        rows.push(...localRows);
      }
      completed++;
    }
    const report = toolSelectionReportSchema.parse({
      schemaVersion: 1,
      runId: randomUUID(),
      setupFingerprint,
      selection: hostedSelectionRecord,
      startedAt,
      fixtureRevision: FIXTURE_REVISION,
      rows,
    });
    const output = JSON.stringify({ report, summary: summarizeToolSelection(report) }, null, 2);
    if (options.output) await writeFile(options.output, `${output}\n`, { mode: 0o600 });
    else console.log(output);
    if (summarizeToolSelection(report).pass !== summarizeToolSelection(report).total)
      process.exitCode = 1;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await main();
