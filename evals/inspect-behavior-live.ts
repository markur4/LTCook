import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { z } from 'zod';
import { assertEvaluationSandbox } from '../runtime/src/evals/runner.js';
import { EVAL_MODEL, LUNA_EVALUATION, hash } from '../runtime/src/evals/setup.js';
import {
  createLocalPiEvaluationSession,
  prepareLunaPiEvaluation,
} from '../runtime/src/evals/summarization-decision.js';
import { modelTag } from '../runtime/src/evals/summarization-grader.js';
import { createInspectTool } from '../runtime/src/tools/inspect.js';
import {
  gradeInspectPilot,
  inspectPilotFixtures,
  type InspectPilotFixture,
} from './inspect-behavior-fixtures.js';
import { repositoryPiUsage } from './repository-behavior-pi.js';

const core = new URL('../runtime/resources/', import.meta.url);
const inspectRule = 'rules/structured-file-inspection.md';
const attemptTimeoutMs = 120_000;
const toolLimit = 16;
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
  const mounts = ['--ro-bind', shell, shell, '--dir', '/tools'];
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
      for (const library of linkedFiles(binary)) libraries.add(library);
      mounts.push('--ro-bind', binary, `/tools/${name}`);
      return { name, version, sha256: hash(await readFile(binary)) };
    }),
  );
  for (const file of libraries) mounts.push('--ro-bind', file, file);
  return {
    tools,
    async run(workspace: string, command: string, signal: AbortSignal) {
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
          ...mounts,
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
type OpenPiSession = Awaited<ReturnType<typeof prepareLunaPiEvaluation>>;
type PilotSessionFactory = (input: Parameters<OpenPiSession>[0]) => ReturnType<OpenPiSession>;

async function evaluate({
  fixture,
  arm,
  directory,
  workspace,
  shell,
  instructions,
  openSession,
  expectedModel,
}: {
  fixture: InspectPilotFixture;
  arm: 'B' | 'C';
  directory: string;
  workspace: string;
  shell: PreparedShell;
  instructions: string;
  openSession: PilotSessionFactory;
  expectedModel: string;
}) {
  const signal = AbortSignal.timeout(attemptTimeoutMs);
  const started = performance.now();
  const toolCalls: Record<string, number> = {};
  let completedToolAttempts = 0;
  let toolErrors = 0;
  let toolTextBytes = 0;
  function observe(name: string) {
    toolCalls[name] = (toolCalls[name] ?? 0) + 1;
    if (completedToolAttempts >= toolLimit) throw new Error('Inspect evaluation tool cap reached.');
    completedToolAttempts++;
  }

  const bash = defineTool({
    name: 'bash',
    label: 'Shell',
    description:
      'Run shell commands in the read-only fixture. Pinned jq and yq are on PATH. Use relative fixture paths.',
    parameters: Type.Object({ command: Type.String({ minLength: 1, maxLength: 2000 }) }),
    async execute(_id, { command }, toolSignal) {
      observe('bash');
      const bounded = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
      try {
        const text = await shell.run(workspace, command, bounded);
        toolTextBytes += Buffer.byteLength(text);
        return { content: [{ type: 'text', text }], details: undefined };
      } catch {
        toolErrors++;
        throw new Error('Fixture shell command failed or exceeded its limits.');
      }
    },
  });
  const toolOptions = { directory, cwd: workspace, instructions };
  if (arm === 'C') {
    const inspect = createInspectTool();
    const nativeInspect = defineTool({
      name: inspect.name,
      label: 'Inspect',
      description: inspect.description,
      parameters: inspect.inputSchema,
      async execute(_id, input, toolSignal) {
        observe(inspect.name);
        try {
          const result = await inspect.invoke(input, {
            agentId: 'inspect-evaluation',
            workspaceRoot: workspace,
            workspaceFileAccess: true,
            signal: toolSignal ? AbortSignal.any([signal, toolSignal]) : signal,
          });
          const text = JSON.stringify(result);
          toolTextBytes += Buffer.byteLength(text);
          return { content: [{ type: 'text', text }], details: result };
        } catch {
          toolErrors++;
          throw new Error('Inspect could not complete the fixture request.');
        }
      },
    });
    const { session } = await openSession({
      ...toolOptions,
      tools: [bash.name, nativeInspect.name],
      customTools: [bash, nativeInspect],
    });
    return report(session);
  }
  const { session } = await openSession({
    ...toolOptions,
    tools: [bash.name],
    customTools: [bash],
  });
  return report(session);

  async function report(session: Awaited<ReturnType<typeof openSession>>['session']) {
    const cancel = () => void session.abort();
    const unsubscribe = session.agent.subscribe((event) => {
      if (event.type === 'turn_end' && completedToolAttempts >= toolLimit) cancel();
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
      const answer = turns.at(-1);
      const expectedModelUsed = turns.every(
        ({ responseModel }) =>
          !responseModel || modelTag(responseModel) === modelTag(expectedModel),
      );
      const complete =
        !failed && !signal.aborted && expectedModelUsed && answer?.stopReason === 'stop';
      const answerText = answer?.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('');
      const hasCompleteUsage =
        turns.length > 0 &&
        turns.every(({ usage }) => usage.input + usage.cacheRead + usage.cacheWrite > 0);
      return {
        arm,
        fixture: fixture.id,
        complete,
        correct: complete && gradeInspectPilot(answerText ?? '', fixture.answer),
        noToolUse: completedToolAttempts === 0,
        timedOut: signal.aborted,
        toolCalls,
        toolErrors,
        toolTextBytes,
        usage: hasCompleteUsage ? repositoryPiUsage(turns) : null,
        reasoningTokens: null,
        observedModel: answer?.responseModel ?? null,
        elapsedMs: Math.round(performance.now() - started),
      };
    } finally {
      signal.removeEventListener('abort', cancel);
      unsubscribe();
      session.dispose();
    }
  }
}

async function preparePilot(directory: string) {
  const shell = await prepareShell();
  const instructions = await readInstructions();
  const preflight = path.join(directory, 'preflight');
  await mkdir(preflight);
  const expected = await shell
    .run(preflight, 'jq --version && yq --version', AbortSignal.timeout(5000))
    .catch(() => '');
  if (!pins.every(({ version }) => expected.includes(version)))
    throw new Error('The pinned CLI tools are unavailable inside the fixture sandbox.');
  return { shell, instructions };
}

async function runPilot(
  openSession: PilotSessionFactory,
  selection: { provider: string; model: string; reasoning: string },
  directory: string,
  { shell, instructions }: Awaited<ReturnType<typeof preparePilot>>,
) {
  const rows: Awaited<ReturnType<typeof evaluate>>[] = [];
  for (const [index, fixture] of inspectPilotFixtures.entries()) {
    const workspace = path.join(directory, fixture.id);
    await mkdir(workspace);
    if (fixture.file)
      await writeFile(path.join(workspace, fixture.file.path), fixture.file.content, {
        mode: 0o600,
      });
    const arms = index % 2 === 0 ? (['B', 'C'] as const) : (['C', 'B'] as const);
    for (const arm of arms) {
      rows.push(
        await evaluate({
          fixture,
          arm,
          directory: path.join(directory, `agent-${fixture.id}-${arm}`),
          workspace,
          shell,
          instructions: [
            instructions.common,
            ...(arm === 'C' ? [instructions.inspect] : []),
            'Answer the fixture question using the available evidence. Return only JSON with one string field named answer.',
          ].join('\n\n'),
          openSession,
          expectedModel: selection.model,
        }),
      );
    }
  }

  const pairs = inspectPilotFixtures.map(({ id }) => {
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
    };
  });
  return {
    evaluation: 'Behavior Evaluation',
    attribution: 'Bottleneck Attribution',
    selection,
    cli: shell.tools,
    repetitions: 1,
    attemptTimeoutMs,
    rows,
    pairs,
  };
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || (mode && mode !== '--local' && mode !== '--preflight'))
    throw new Error('Usage: bun evals/inspect-behavior-live.ts [--local | --preflight]');
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-inspect-eval-'));
  try {
    const prepared = await preparePilot(directory);
    if (mode === '--preflight') console.log(JSON.stringify({ cli: prepared.shell.tools }, null, 2));
    else {
      let report: Awaited<ReturnType<typeof runPilot>>;
      if (mode === '--local') {
        report = await runPilot(
          (input) =>
            createLocalPiEvaluationSession({
              ...input,
              endpoint: process.env.LTCOOK_OLLAMA_ENDPOINT ?? 'http://127.0.0.1:11434',
              model: EVAL_MODEL,
            }),
          { provider: 'ollama', model: EVAL_MODEL, reasoning: 'none' },
          directory,
          prepared,
        );
      } else {
        const hosted = await prepareLunaPiEvaluation(
          path.join(directory, 'provider'),
          AbortSignal.timeout(15_000),
        );
        report = await runPilot(
          hosted,
          { provider: hosted.provider, ...LUNA_EVALUATION },
          directory,
          prepared,
        );
      }
      console.log(JSON.stringify(report, null, 2));
      if (report.pairs.some(({ comparable }) => !comparable)) process.exitCode = 1;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
