import { prepareOllamaModel } from '../runtime/src/integrations/ollama-models.js';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
  parseToolSelectionReport,
  summarizeToolSelection,
  toolSelectionPhaseBudget,
  type ToolSelectionAttempt,
  type ToolSelectionReport,
} from './tool-selection-report.js';

const localTechnicalFailure = (message: string) => sanitizeEvaluationText(message);
const toolCallCap = 4;
const responseInstructions =
  'Start with exactly one line formatted as First choice: <one tool name>. Include only one tool name on that line, then briefly describe your procedure in your own words.';

type ModelSelection = { provider: string; model: string; reasoning: string };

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
    } else if (option === '--output' || option === '--history') {
      const file = argumentsInput[++index];
      if (!file || file.startsWith('--')) throw new Error(`${option} requires a report path.`);
      if (option === '--output') parsed.output = file;
      else parsed.histories.push(file);
    } else
      throw new Error(
        'Usage: bun evals/tool-selection-live.ts [--pilot | --remaining | --all | --case ID] [--history REPORT] [--output REPORT]',
      );
  }
  if (parsed.mode === 'case' && !toolSelectionFixtures.some(({ id }) => id === parsed.fixture))
    throw new Error('Unknown tool-selection case.');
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

async function loadHistories(paths: readonly string[]) {
  return Promise.all(
    paths.map(async (reportPath) => {
      const saved: unknown = JSON.parse(await readFile(reportPath, 'utf8'));
      return parseToolSelectionReport(saved);
    }),
  );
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

type TurnResult = Pick<ToolSelectionAttempt, 'status' | 'toolCalls' | 'usage' | 'failure'> & {
  text: string;
};

function failedTurn(error: unknown, timeout: AbortSignal): TurnResult {
  return {
    status: timeout.aborted ? 'incomplete' : 'technical-failure',
    toolCalls: [],
    usage: null,
    text: '',
    failure: localTechnicalFailure(error instanceof Error ? error.message : String(error)),
  };
}

async function promptTurn(
  session: AgentSession,
  prompt: string,
  model: string,
  timeout: AbortSignal,
): Promise<TurnResult> {
  const messageStart = session.messages.length;
  const calls = new Map<string, string>();
  const cancel = () => void session.abort();
  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type !== 'tool_execution_start') return;
    calls.set(event.toolCallId, event.toolName);
    if (calls.size >= toolCallCap) cancel();
  });
  timeout.addEventListener('abort', cancel, { once: true });
  let result: TurnResult;
  try {
    timeout.throwIfAborted();
    await session.prompt(prompt);
    timeout.throwIfAborted();
    const answer = textFromAnswer(session, model, messageStart);
    result = {
      text: answer.text,
      status: answer.complete ? 'complete' : 'incomplete',
      usage: null,
      toolCalls: [],
    };
  } catch (error) {
    result = failedTurn(error, timeout);
  } finally {
    timeout.removeEventListener('abort', cancel);
    unsubscribe();
  }
  for (const message of session.messages.slice(messageStart)) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type === 'toolCall') calls.set(part.id, part.name);
    }
  }
  return { ...result, toolCalls: [...calls.values()], usage: usageFor(session, messageStart) };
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
  histories: readonly ToolSelectionReport[];
  root: string;
  signal: AbortSignal;
  record(row: ToolSelectionAttempt): Promise<void>;
  hostedFactory?: Awaited<ReturnType<typeof prepareHostedPiEvaluation>>;
  hostFailure?: string;
  fallbackReason?: string;
}): Promise<ToolSelectionAttempt> {
  const {
    fixture,
    model,
    attempt,
    attemptIndex,
    context,
    histories,
    root,
    signal,
    record,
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

  const referenceTool = tools.find(({ name }) => name === fixture.tool);
  if (!referenceTool) throw new Error('The expected tool is unavailable in this evaluation.');
  const capabilityPrompt = capabilityQuestion(fixture, referenceTool.description);
  const inputFingerprint = hash(
    JSON.stringify({
      fixtureRevision: FIXTURE_REVISION,
      exposure: catalog.exposure,
      initialPrompt: answerInstruction(fixture.prompt),
      educationQuestion,
      capabilityPrompt,
      guidance: assistantGuidance,
      skills: await Promise.all(catalog.skillPaths.map((file) => readFile(file, 'utf8'))),
      tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    }),
  );
  const timingIdentity = { fixture: fixture.id, inputFingerprint, attempt, ...model };
  const initialBudget = toolSelectionPhaseBudget(histories, {
    ...timingIdentity,
    phase: 'initial',
  });
  const localEndpoint = context.summarization?.endpoint ?? process.env.LTCOOK_OLLAMA_ENDPOINT;
  let preparationFailure: Error | undefined;
  if (attempt === 'local-fallback') {
    try {
      if (!localEndpoint) throw new Error('AppRC did not provide the local Ollama endpoint.');
      await prepareOllamaModel(localEndpoint, model.model, signal);
    } catch (error) {
      preparationFailure = error instanceof Error ? error : new Error(String(error));
    }
  }
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(initialBudget.timeoutMs)]);
  const started = performance.now();
  let session: Awaited<ReturnType<typeof createLocalPiEvaluationSession>>['session'] | undefined;
  let turn: TurnResult;
  try {
    bounded.throwIfAborted();
    if (input.hostFailure) throw new Error(input.hostFailure);
    if (preparationFailure) throw preparationFailure;
    if (attempt === 'local-fallback') {
      if (!localEndpoint) throw new Error('AppRC did not provide the local Ollama endpoint.');
      const result = await createLocalPiEvaluationSession({
        endpoint: localEndpoint,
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
    turn = await promptTurn(session, answerInstruction(fixture.prompt), model.model, bounded);
  } catch (error) {
    turn = failedTurn(error, bounded);
  }

  const initialMs = performance.now() - started;
  const grade = gradeToolSelection({
    fixtureId: fixture.id,
    answer: turn.text,
    status: turn.status,
    toolCalls: turn.toolCalls,
  });
  const initial: ToolSelectionAttempt = {
    ...timingIdentity,
    phase: 'initial',
    status: turn.status,
    grade: grade.grade,
    expectedTool: fixture.tool,
    chosenTool: grade.chosenTool,
    toolCalls: turn.toolCalls,
    elapsedMs: initialMs,
    timeoutMs: initialBudget.timeoutMs,
    referenceRuns: initialBudget.referenceRuns,
    usage: turn.usage,
    ...(turn.failure ? { failure: turn.failure } : {}),
    ...(input.fallbackReason ? { fallbackReason: input.fallbackReason } : {}),
  };

  try {
    await record(initial);
    if (session && grade.grade !== 'pass' && toolSelectionFailureIsBehavioral(initial)) {
      session.setActiveToolsByName([]);
      for (const [phase, prompt] of [
        ['education', educationQuestion],
        ['capabilities', capabilityPrompt],
      ] as const) {
        if (signal.aborted) break;
        const budget = toolSelectionPhaseBudget(histories, { ...timingIdentity, phase });
        const phaseStarted = performance.now();
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(budget.timeoutMs)]);
        const diagnostic = await promptTurn(session, prompt, model.model, timeout);
        const extract = safeToolSelectionReply(diagnostic.text);
        await record({
          ...timingIdentity,
          phase,
          status: diagnostic.status,
          grade: grade.grade,
          expectedTool: fixture.tool,
          chosenTool: grade.chosenTool,
          toolCalls: diagnostic.toolCalls,
          elapsedMs: performance.now() - phaseStarted,
          timeoutMs: budget.timeoutMs,
          referenceRuns: budget.referenceRuns,
          usage: diagnostic.usage,
          ...(extract ? { diagnosticExtract: extract } : {}),
          ...(diagnostic.failure ? { failure: diagnostic.failure } : {}),
        });
      }
    }
    return initial;
  } finally {
    session?.dispose();
  }
}

async function saveReport(outputPath: string, output: string) {
  const temporary = `${outputPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${output}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, outputPath);
  } finally {
    await rm(temporary, { force: true });
  }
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
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-tool-selection-'));
  const cancellation = new AbortController();
  const signal = cancellation.signal;
  let interruptedExitCode: number | undefined;
  const interrupt = () => {
    interruptedExitCode = 130;
    cancellation.abort(new Error('Interrupted by SIGINT.'));
  };
  const terminate = () => {
    interruptedExitCode = 143;
    cancellation.abort(new Error('Interrupted by SIGTERM.'));
  };
  const report: ToolSelectionReport = {
    schemaVersion: 1,
    runId: randomUUID(),
    setupFingerprint,
    selection: hostedSelectionRecord,
    startedAt: new Date().toISOString(),
    fixtureRevision: FIXTURE_REVISION,
    rows: [],
  };
  const serialize = () =>
    JSON.stringify({ report, summary: summarizeToolSelection(report) }, null, 2);
  const record = async (row: ToolSelectionAttempt) => {
    report.rows.push(row);
    if (options.output) await saveReport(options.output, serialize());
  };

  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    let hostedFactory: Awaited<ReturnType<typeof prepareHostedPiEvaluation>> | undefined;
    let hostFailure: string | undefined;
    try {
      hostedFactory = await prepareHostedPiEvaluation(
        path.join(root, 'hosted'),
        AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        hostedSelection.model,
        'medium',
      );
      if (
        hostedFactory.provider !== hostedSelection.provider ||
        modelTag(hostedFactory.model) !== modelTag(hostedSelection.model)
      ) {
        hostedFactory = undefined;
        throw new Error('The hosted adapter does not match the resolved @smol model.');
      }
    } catch (error) {
      hostFailure = localTechnicalFailure(error instanceof Error ? error.message : String(error));
    }

    for (const [index, fixture] of fixtures.entries()) {
      if (signal.aborted) break;
      const hostedInitial = await runCase({
        fixture,
        model: hostedSelectionRecord,
        attempt: 'hosted',
        attemptIndex: index,
        context,
        histories,
        root,
        signal,
        record,
        ...(hostedFactory ? { hostedFactory } : {}),
        ...(hostFailure ? { hostFailure } : {}),
      });
      if (!signal.aborted && localSelection && !toolSelectionFailureIsBehavioral(hostedInitial)) {
        await runCase({
          fixture,
          model: {
            provider: localSelection.provider,
            model: localSelection.model,
            reasoning: localSelection.reasoning ?? 'provider-default',
          },
          attempt: 'local-fallback',
          attemptIndex: index + fixtures.length,
          context,
          histories,
          root,
          signal,
          record,
          fallbackReason: hostedInitial.failure ?? 'Hosted inference did not complete.',
        });
      }
    }
    const summary = summarizeToolSelection(report);
    if (interruptedExitCode !== undefined) process.exitCode = interruptedExitCode;
    else if (summary.pass !== fixtures.length) process.exitCode = 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    try {
      if (!options.output) console.log(serialize());
      else if (!report.rows.length) await saveReport(options.output, serialize());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

await main();
