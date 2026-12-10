import { prepareOllamaModel } from '../runtime/src/integrations/ollama-models.js';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { z } from 'zod';
import { assertEvaluationSandbox } from '../runtime/src/evals/runner.js';
import { EVAL_MODEL, HOSTED_EVALUATION, hash } from '../runtime/src/evals/setup.js';
import {
  createLocalPiEvaluationSession,
  prepareDefaultHostedPiEvaluation,
} from '../runtime/src/evals/summarization-decision.js';
import { modelTag } from '../runtime/src/evals/summarization-grader.js';
import { createInspectTool } from '../runtime/src/tools/inspect.js';
import { createRepoLocateTool } from '../runtime/src/tools/repo-locate.js';
import { createRepoSearchTool } from '../runtime/src/tools/repo-search.js';
import { repositoryEvidenceText } from '../runtime/src/tools/repository-evidence-text.js';
import { INSPECT_TOOL_NAME, isRepositoryTool } from '../runtime/src/tools/workspace-tools.js';
import {
  createInspectWorkloadFixtures,
  gradeInspectPilot,
  inspectAnswerPartMatches,
  inspectPilotFixtures,
  type InspectPilotFixture,
  type InspectWorkloadFixture,
} from './inspect-behavior-fixtures.js';
import {
  inspectAttemptBudget,
  inspectColdTimeoutMs,
  inspectTimingReportSchema,
  summarizeInspectWorkload,
  type InspectTimingSelection,
} from './inspect-behavior-report.js';
import { repositoryPiUsage } from './repository-behavior-pi.js';

const core = new URL('../runtime/resources/', import.meta.url);
const inspectRule = 'rules/file-exploration.md';
const toolLimit = 16;
const ordinaryCli = [
  'cat',
  'head',
  'tail',
  'sed',
  'awk',
  'wc',
  'cut',
  'tr',
  'grep',
  'sort',
  'uniq',
];
const answerInstructions =
  'Answer the fixture question using the available evidence. Return only JSON with one string field named answer.';
type Arm = 'A' | 'B' | 'C';
const executeFile = promisify(execFile);
const pins = [
  { name: 'jq', version: 'jq-1.8.2' },
  { name: 'yq', version: 'v4.54.3' },
] as const;

function linkedFiles(executable: string): string[] {
  const result = spawnSync('/usr/bin/ldd', [executable], {
    encoding: 'utf8',
    timeout: 3000,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
  });
  const output = (result.stdout ?? '') + (result.stderr ?? '');
  if (result.status === 1 && /not a dynamic executable|statically linked/.test(output)) return [];
  if (result.status !== 0 || output.includes('=> not found'))
    throw new Error('Could not resolve pinned shell and CLI runtime libraries.');

  return output.split('\n').flatMap((line) => {
    const [left, right] = line.trim().split(/\s+=>\s+/);
    return [left, right].flatMap((entry) => {
      const file = entry?.split(/\s+/, 1)[0];
      return file?.startsWith('/') ? [file] : [];
    });
  });
}

async function prepareShell() {
  assertEvaluationSandbox();
  const shell = '/bin/bash';
  const libraries = new Set(linkedFiles(shell));
  const ordinaryMounts = ['--ro-bind', shell, shell, '--dir', '/tools'];
  for (const name of ordinaryCli) {
    const binary = `/usr/bin/${name}`;
    for (const library of linkedFiles(binary)) libraries.add(library);
    ordinaryMounts.push('--ro-bind', binary, `/tools/${name}`);
  }
  for (const file of libraries) ordinaryMounts.push('--ro-bind', file, file);
  const pinnedMounts: string[] = [];
  const pinnedLibraries = new Set<string>();
  const tools = await Promise.all(
    pins.map(async ({ name, version }) => {
      const binary = Bun.which(name);
      if (!binary) throw new Error(`Inspect evaluation requires pinned ${name} ${version}.`);
      const reported = spawnSync(binary, ['--version'], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        timeout: 3000,
      });
      if (reported.status !== 0 || reported.stdout.trim().split(/\s+/).at(-1) !== version)
        throw new Error(`Inspect evaluation requires pinned ${name} ${version}.`);
      for (const library of linkedFiles(binary)) pinnedLibraries.add(library);
      pinnedMounts.push('--ro-bind', binary, `/tools/${name}`);
      return { name, version, sha256: hash(await readFile(binary)) };
    }),
  );
  for (const file of pinnedLibraries)
    if (!libraries.has(file)) pinnedMounts.push('--ro-bind', file, file);
  return {
    tools,
    async run(workspace: string, command: string, signal: AbortSignal, arm: Arm) {
      const { stdout, stderr } = await executeFile(
        'bwrap',
        [
          '--unshare-all',
          '--die-with-parent',
          '--clearenv',
          '--setenv',
          'PATH',
          '/tools',
          '--setenv',
          'HOME',
          '/tmp',
          '--tmpfs',
          '/tmp',
          ...ordinaryMounts,
          ...(arm === 'A' ? [] : pinnedMounts),
          '--ro-bind',
          workspace,
          '/workspace',
          '--chdir',
          '/workspace',
          '--',
          shell,
          '--noprofile',
          '--norc',
          '-c',
          command,
        ],
        { signal, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 8192 },
      );
      return stdout + stderr;
    },
  };
}

async function readInstructions() {
  const catalog = z
    .array(z.object({ path: z.string(), kind: z.enum(['rule', 'skill']) }))
    .parse(JSON.parse(await readFile(new URL('catalog.json', core), 'utf8')));
  const rules = await Promise.all(
    catalog
      .filter(({ kind, path }) => kind === 'rule' && path !== inspectRule)
      .map(({ path }) => readFile(new URL(path, core), 'utf8')),
  );
  return {
    common: rules.join('\n\n'),
    inspect: await readFile(new URL(inspectRule, core), 'utf8'),
  };
}

type PreparedShell = Awaited<ReturnType<typeof prepareShell>>;
type OpenPiSession = Awaited<ReturnType<typeof prepareDefaultHostedPiEvaluation>>;
type PilotSessionFactory = (input: Parameters<OpenPiSession>[0]) => ReturnType<OpenPiSession>;

function armInstructions(instructions: Awaited<ReturnType<typeof readInstructions>>, arm: Arm) {
  return [instructions.common, answerInstructions, ...(arm === 'C' ? [instructions.inspect] : [])]
    .join('\n\n')
    .trim();
}

function scenarioTools(
  arm: Arm,
  {
    workspace,
    shell,
    signal,
    observe,
    observeText,
  }: {
    workspace: string;
    shell: PreparedShell;
    signal: AbortSignal;
    observe: (name: string, command?: string) => void;
    observeText: (text: string) => void;
  },
) {
  const bash = defineTool({
    name: 'bash',
    label: 'Shell',
    description:
      'Run shell commands in the read-only fixture. Use relative fixture paths. ' +
      'Common file and text commands are available.',
    parameters: Type.Object({ command: Type.String({ minLength: 1, maxLength: 2000 }) }),
    async execute(_id, { command }, toolSignal) {
      observe('bash', command);
      const text = await shell
        .run(workspace, command, toolSignal ? AbortSignal.any([signal, toolSignal]) : signal, arm)
        .catch(() => {
          throw new Error('Fixture shell command failed or exceeded its limits.');
        });
      observeText(text);
      return { content: [{ type: 'text', text }], details: undefined };
    },
  });
  const search = createRepoSearchTool();
  const repositoryTools = [search, createRepoLocateTool(search)];
  const suite = [...repositoryTools, ...(arm === 'C' ? [createInspectTool()] : [])];
  return [
    bash,
    ...suite.map((tool) =>
      defineTool({
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        async execute(_id, input, toolSignal) {
          observe(tool.name);
          const result = await tool.invoke(input, {
            agentId: 'inspect-evaluation',
            workspaceRoot: workspace,
            workspaceFileAccess: true,
            repositorySearchAccess: true,
            signal: toolSignal ? AbortSignal.any([signal, toolSignal]) : signal,
          });
          const text = isRepositoryTool(tool.name)
            ? repositoryEvidenceText(tool.name, result)
            : JSON.stringify(result);
          observeText(text);
          return { content: [{ type: 'text', text }], details: result };
        },
      }),
    ),
  ];
}

export function inspectArmOrder(index: number): readonly Arm[] {
  const orders: readonly (readonly Arm[])[] = [
    ['A', 'B', 'C'],
    ['B', 'C', 'A'],
    ['C', 'A', 'B'],
    ['A', 'C', 'B'],
    ['C', 'B', 'A'],
    ['B', 'A', 'C'],
  ];
  return orders[index % orders.length]!;
}

const scriptPattern =
  /(?:^|[\s'"=])(?:\/tmp\/[^\s'";]+\.(?:sh|py|js)|[^\s'";/]+\.(?:sh|py|js))(?=[\s'";]|$)/;

function prefillTokens(usage: { input: number; cacheRead: number; cacheWrite: number }) {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

async function evaluate({
  fixture,
  arm,
  directory,
  workspace,
  shell,
  instructions,
  openSession,
  expectedModel,
  budget,
  diagnostic,
}: {
  fixture: InspectPilotFixture;
  arm: Arm;
  directory: string;
  workspace: string;
  shell: PreparedShell;
  instructions: string;
  openSession: PilotSessionFactory;
  expectedModel: string;
  budget: ReturnType<typeof inspectAttemptBudget>;
  diagnostic?: boolean;
}) {
  const signal = AbortSignal.timeout(budget.timeoutMs);
  const started = performance.now();
  const toolCalls: Record<string, number> = {};
  let completedToolAttempts = 0;
  let observedToolAttempts = 0;
  let firstTool: string | null = null;
  let toolErrors = 0;
  let toolTextBytes = 0;
  let observedWholeFileEchoes = 0;
  let scriptReferenceCommands = 0;
  const toolList = scenarioTools(arm, {
    workspace,
    shell,
    signal,
    observe(name, command) {
      toolCalls[name] = (toolCalls[name] ?? 0) + 1;
      if (completedToolAttempts >= toolLimit)
        throw new Error('Inspect evaluation tool cap reached.');
      completedToolAttempts++;
      if (command && scriptPattern.test(command)) scriptReferenceCommands++;
    },
    observeText(text) {
      toolTextBytes += Buffer.byteLength(text);
      if (fixture.file?.content && text.includes(fixture.file.content)) observedWholeFileEchoes++;
    },
  });

  function emptyOutcome() {
    return {
      arm,
      fixture: fixture.id,
      complete: false,
      correct: false,
      noToolUse: firstTool === null && completedToolAttempts === 0 && observedToolAttempts === 0,
      timedOut: signal.aborted,
      toolCalls,
      firstTool,
      toolAttempts: Math.max(observedToolAttempts, completedToolAttempts),
      toolErrors,
      toolTextBytes,
      observedWholeFileEchoes,
      scriptReferenceCommands,
      usage: null,
      firstInputTokens: null,
      reasoningTokens: null,
      observedModel: null,
      elapsedMs: Math.round(performance.now() - started),
      budget,
    };
  }

  let session: Awaited<ReturnType<typeof openSession>>['session'];
  try {
    ({ session } = await openSession({
      directory,
      cwd: workspace,
      instructions,
      tools: toolList.map(({ name }) => name),
      customTools: toolList,
    }));
  } catch {
    return { ...emptyOutcome(), status: 'setup-failed' as const };
  }

  const cancel = () => void session.abort();
  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type === 'tool_execution_start') firstTool ??= event.toolName;
    if (event.type === 'tool_execution_end') {
      observedToolAttempts++;
      if (event.isError) toolErrors++;
    }
    if (
      event.type === 'turn_end' &&
      Math.max(observedToolAttempts, completedToolAttempts) >= toolLimit
    )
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
    const turns = session.messages.filter((message) => message.role === 'assistant');
    const first = turns[0];
    const answer = turns.at(-1);
    const wrongModel = turns.some(
      ({ responseModel }) => responseModel && modelTag(responseModel) !== modelTag(expectedModel),
    );
    const firstInputTokens = first ? prefillTokens(first.usage) || null : null;
    const complete = !failed && !signal.aborted && !wrongModel && answer?.stopReason === 'stop';
    const answerText = answer?.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('');
    const inspectSteps = diagnostic
      ? turns.flatMap(({ content }) =>
          content.flatMap((part) => {
            if (part.type !== 'toolCall' || part.name !== INSPECT_TOOL_NAME) return [];
            const request = z
              .object({ mode: z.string().optional(), paths: z.array(z.string()).optional() })
              .safeParse(part.arguments);
            const reply = session.messages.find(
              (message) => message.role === 'toolResult' && message.toolCallId === part.id,
            );
            const result = z
              .object({
                queryComplete: z.boolean(),
                totalMatches: z.number().optional(),
                diagnostics: z.array(z.object({ code: z.string() })).optional(),
              })
              .safeParse(reply?.role === 'toolResult' ? reply.details : undefined);
            return [
              {
                mode: request.success ? (request.data.mode ?? 'auto') : 'invalid',
                paths: request.data?.paths,
                error: reply?.role === 'toolResult' && reply.isError,
                complete: result.data?.queryComplete,
                matches: result.data?.totalMatches,
                diagnosticCodes: result.data?.diagnostics?.map(({ code }) => code) ?? [],
              },
            ];
          }),
        )
      : undefined;
    const hasCompleteUsage =
      turns.length > 0 && turns.every(({ usage }) => prefillTokens(usage) > 0);
    const status = complete
      ? 'complete'
      : signal.aborted
        ? 'timeout'
        : wrongModel
          ? 'model-mismatch'
          : Math.max(observedToolAttempts, completedToolAttempts) >= toolLimit
            ? 'tool-budget'
            : 'incomplete';
    return {
      ...emptyOutcome(),
      complete,
      correct: complete && gradeInspectPilot(answerText ?? '', fixture.answer),
      status,
      usage: hasCompleteUsage ? repositoryPiUsage(turns) : null,
      firstInputTokens,
      reasoningTokens:
        hasCompleteUsage && turns.every(({ usage }) => usage.reasoning !== undefined)
          ? turns.reduce((total, { usage }) => total + (usage.reasoning ?? 0), 0)
          : null,
      observedModel: answer?.responseModel ?? null,
      ...(diagnostic
        ? {
            inspectSteps,
            answerPartMatches: inspectAnswerPartMatches(answerText ?? '', fixture.answer),
          }
        : {}),
    };
  } finally {
    signal.removeEventListener('abort', cancel);
    unsubscribe();
    session.dispose();
  }
}

async function preparePilot(directory: string) {
  const shell = await prepareShell();
  const instructions = await readInstructions();
  const preflight = path.join(directory, 'preflight');
  await mkdir(preflight);
  await writeFile(path.join(preflight, 'catalog.txt'), 'fixture access\n');
  const ordinaryProbe = "head -n 1 catalog.txt | cat | sed -n 1p | awk '{$1=$1; print}'";
  for (const arm of ['A', 'B', 'C'] as const) {
    const supportsPins =
      arm === 'A' ? '! command -v jq && ! command -v yq' : 'jq --version && yq --version';
    const observed = await shell
      .run(preflight, `${ordinaryProbe} && ${supportsPins}`, AbortSignal.timeout(5000), arm)
      .catch(() => '');
    if (
      !observed.startsWith('fixture access\n') ||
      (arm !== 'A' && !pins.every(({ version }) => observed.includes(version)))
    )
      throw new Error(`Fixture shell audit failed for arm ${arm}.`);
  }
  return { shell, instructions };
}

const openLocalSession: PilotSessionFactory = (input) =>
  createLocalPiEvaluationSession({
    ...input,
    endpoint: process.env.LTCOOK_OLLAMA_ENDPOINT ?? 'http://127.0.0.1:11434',
    model: EVAL_MODEL,
  });

async function auditCatalog(
  directory: string,
  { shell, instructions }: Awaited<ReturnType<typeof preparePilot>>,
) {
  const manifests = [];
  for (const arm of ['A', 'B', 'C'] as const) {
    const workspace = path.join(directory, 'preflight');
    const toolList = scenarioTools(arm, {
      workspace,
      shell,
      signal: AbortSignal.timeout(5000),
      observe: () => {
        throw new Error('Instruction Audit cannot execute model tools.');
      },
      observeText: () => undefined,
    });
    const { session } = await openLocalSession({
      directory: path.join(directory, `audit-${arm}`),
      cwd: workspace,
      instructions: armInstructions(instructions, arm),
      tools: toolList.map(({ name }) => name),
      customTools: toolList,
    });
    try {
      const active = session.getActiveToolNames().toSorted();
      const tools = session
        .getAllTools()
        .filter(({ name }) => active.includes(name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }))
        .sort((left, right) => left.name.localeCompare(right.name));
      if (
        tools.length !== active.length ||
        JSON.stringify(active) !== JSON.stringify(toolList.map(({ name }) => name).toSorted())
      )
        throw new Error(`Unexpected native Pi tool catalog for arm ${arm}.`);
      manifests.push({ arm, tools, prompt: session.systemPrompt.trim() });
    } finally {
      session.dispose();
    }
  }
  const [a, b, c] = manifests;
  if (!a || !b || !c) throw new Error('Instruction Audit requires three matched catalogs.');
  const shared = (tools: typeof b.tools) => JSON.stringify(tools);
  const cShared = c.tools.filter(({ name }) => name !== INSPECT_TOOL_NAME);
  // > Pi places the cwd section after the custom preamble. Remove the rule
  // > together with its separator to preserve the shared section boundary.
  const addition = `\n\n${instructions.inspect.trim()}`;
  if (
    shared(a.tools) !== shared(b.tools) ||
    shared(b.tools) !== shared(cShared) ||
    c.tools.length !== b.tools.length + 1 ||
    a.prompt !== b.prompt ||
    a.prompt.includes(instructions.inspect.trim()) ||
    !c.prompt.includes(addition) ||
    c.prompt.replace(addition, '') !== b.prompt
  )
    throw new Error(
      'Inspect is not the only catalog and Core guidance difference between B and C.',
    );

  return manifests.map(({ arm, tools, prompt }) => ({
    arm,
    tools: tools.map(({ name }) => name),
    ordinaryCli,
    pinnedCli: arm === 'A' ? [] : shell.tools,
    toolSchemaBytes: Buffer.byteLength(shared(tools)),
    toolSchemaSha256: hash(shared(tools)),
    instructionBytes: Buffer.byteLength(prompt),
    inspectCoreBytes: arm === 'C' ? Buffer.byteLength(instructions.inspect.trim()) : 0,
  }));
}

async function runMatrix(
  openSession: PilotSessionFactory,
  selection: InspectTimingSelection,
  directory: string,
  { shell, instructions }: Awaited<ReturnType<typeof preparePilot>>,
  audit: Awaited<ReturnType<typeof auditCatalog>> | undefined,
  history: Parameters<typeof inspectAttemptBudget>[0],
  selectedCase?: InspectWorkloadFixture,
) {
  const workloadFixtures = selectedCase
    ? [selectedCase]
    : audit
      ? createInspectWorkloadFixtures()
      : undefined;
  const fixtures = workloadFixtures ?? inspectPilotFixtures;
  const timing =
    audit && !selectedCase
      ? {
          cohort: 'full' as const,
          runId: randomUUID(),
          recordedAt: Date.now(),
          setup: hash(
            JSON.stringify({
              version: 1,
              fixtures,
              instructions,
              answerInstructions,
              audit,
              toolLimit,
              worker: hash(
                await readFile(
                  new URL('../runtime/dist/repository/inspect/worker.js', import.meta.url),
                ),
              ),
            }),
          ),
        }
      : undefined;
  const rows: Awaited<ReturnType<typeof evaluate>>[] = [];
  for (const [index, fixture] of fixtures.entries()) {
    const workspace = path.join(directory, fixture.id);
    await mkdir(workspace);
    if (fixture.file)
      await writeFile(path.join(workspace, fixture.file.path), fixture.file.content, {
        mode: 0o600,
      });
    const arms = selectedCase
      ? (['C', 'A', 'B'] as const)
      : audit
        ? inspectArmOrder(index)
        : index % 2 === 0
          ? (['B', 'C'] as const)
          : (['C', 'B'] as const);
    for (const arm of arms) {
      const result = await evaluate({
        fixture,
        arm,
        directory: path.join(directory, `agent-${fixture.id}-${arm}`),
        workspace,
        shell,
        instructions: armInstructions(instructions, arm),
        openSession,
        expectedModel: selection.model,
        budget: timing
          ? inspectAttemptBudget(history, selection, timing.setup, fixture.id, arm)
          : { timeoutMs: inspectColdTimeoutMs, referenceRuns: [] },
        diagnostic: selectedCase !== undefined,
      });
      rows.push(result);
      if (audit) process.stderr.write(JSON.stringify(result) + '\n');
    }
  }

  const pairs = fixtures.map(({ id }) => {
    const baseline = rows.find(({ fixture, arm }) => fixture === id && arm === 'B');
    const inspect = rows.find(({ fixture, arm }) => fixture === id && arm === 'C');
    const comparable = baseline?.correct && inspect?.correct;
    const directAnswer = id !== 'unused-inspect' || (baseline?.noToolUse && inspect?.noToolUse);
    return {
      fixture: id,
      comparable: Boolean(comparable && directAnswer),
      inspectMinusBaselineTokens:
        comparable && directAnswer && baseline.usage && inspect.usage
          ? inspect.usage.totalTokens - baseline.usage.totalTokens
          : null,
      firstInputDelta:
        id === 'unused-inspect' &&
        comparable &&
        directAnswer &&
        baseline.firstInputTokens !== null &&
        inspect.firstInputTokens !== null
          ? inspect.firstInputTokens - baseline.firstInputTokens
          : null,
    };
  });
  return {
    evaluation: 'Behavior Evaluation',
    attribution: 'Bottleneck Attribution',
    selection,
    cli: shell.tools,
    repetitions: 1,
    coldTimeoutMs: inspectColdTimeoutMs,
    limits: [
      'Only exact file echoes and shell script-name references are observable without inspecting private tool arguments or disposable shell state.',
      'Tool result bytes are measured independently of context tokens. Tool-result tokenization is unavailable.',
      'Arm A has an ordinary fixture shell with no pinned structured CLI. Isolation excludes unrelated host executables.',
    ],
    rows,
    pairs,
    ...(selectedCase ? { diagnosticCase: selectedCase.id, audit } : {}),
    ...(timing && workloadFixtures
      ? { timing, audit, workload: summarizeInspectWorkload(rows, workloadFixtures) }
      : {}),
  };
}

function historyPaths(mode: string | undefined, rest: string[]) {
  if (mode === '--case' && rest.length === 1 && rest[0] && !rest[0].startsWith('-')) return [];
  if (mode === '--full' && rest.length === 1 && rest[0] === '--cold') return [];
  if (mode === '--full' && rest.length > 0 && rest.length % 2 === 0) {
    const paths: string[] = [];
    for (let index = 0; index < rest.length; index += 2) {
      const file = rest[index + 1]!;
      if (rest[index] !== '--history' || !file || file.startsWith('--')) break;
      paths.push(file);
    }
    if (paths.length * 2 === rest.length) return paths;
  }
  if (
    mode !== '--full' &&
    !rest.length &&
    (!mode || ['--local', '--preflight', '--audit'].includes(mode))
  )
    return [];
  throw new Error(
    'Usage: bun evals/inspect-behavior-live.ts [--local | --preflight | --audit | --case ID | --full --cold | --full --history REPORT ...]',
  );
}

async function loadHistory(paths: string[]) {
  return Promise.all(
    paths.map(async (file) => {
      const value: unknown = JSON.parse(await readFile(file, 'utf8'));
      const parsed = inspectTimingReportSchema.safeParse(value);
      if (!parsed.success)
        throw new Error(
          'Inspect timing history requires a sanitized full report with setup metadata.',
        );
      return parsed.data;
    }),
  );
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  const history = await loadHistory(historyPaths(mode, rest));
  const selectedCase =
    mode === '--case'
      ? createInspectWorkloadFixtures().find(({ id }) => id === rest[0])
      : undefined;
  if (mode === '--case' && !selectedCase) throw new Error('Unknown Inspect evaluation case.');
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-inspect-eval-'));
  try {
    const prepared = await preparePilot(directory);
    const full = mode === '--full' || selectedCase !== undefined;
    if (mode === '--preflight') console.log(JSON.stringify({ cli: prepared.shell.tools }, null, 2));
    else if (mode === '--audit')
      console.log(
        JSON.stringify(
          { evaluation: 'Instruction Audit', arms: await auditCatalog(directory, prepared) },
          null,
          2,
        ),
      );
    else {
      const audit = full ? await auditCatalog(directory, prepared) : undefined;
      let report: Awaited<ReturnType<typeof runMatrix>>;
      if (mode === '--local') {
        await prepareOllamaModel(
          process.env.LTCOOK_OLLAMA_ENDPOINT ?? 'http://127.0.0.1:11434',
          EVAL_MODEL,
          AbortSignal.timeout(3_600_000),
        );
        report = await runMatrix(
          openLocalSession,
          { provider: 'ollama', model: EVAL_MODEL, reasoning: 'none' },
          directory,
          prepared,
          audit,
          history,
        );
      } else {
        const hosted = await prepareDefaultHostedPiEvaluation(
          path.join(directory, 'provider'),
          AbortSignal.timeout(15_000),
        );
        report = await runMatrix(
          hosted,
          { ...HOSTED_EVALUATION },
          directory,
          prepared,
          audit,
          history,
          selectedCase,
        );
      }
      console.log(JSON.stringify(report, null, 2));
      if (
        report.rows.some(({ complete }) => !complete) ||
        report.pairs.some(({ comparable }) => !comparable)
      )
        process.exitCode = 1;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
