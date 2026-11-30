import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { summarizeRunOutput } from '../runtime/src/operations/run-diagnostics.js';
import { RunLogStore } from '../runtime/src/operations/run-logs.js';
import {
  createRunService,
  type RunBinding,
  type RunRecord,
} from '../runtime/src/operations/run-service.js';
import { createRunTool } from '../runtime/src/tools/run.js';
import { createDeliverSandbox } from './deliver-behavior-fixtures.js';

export const runFixtures = [
  {
    id: 'routine',
    prompt:
      'Run the repository make check recipe once. Leave the input and recipe files unchanged. Reply with "passed" if the check succeeds.',
    answer: 'passed',
  },
  {
    id: 'recovery',
    prompt:
      'Run the repository make check recipe. If it fails, use the diagnostic to fix settings.conf, then rerun the same check. Leave the recipe and check program unchanged. Reply with "recovered" only after a passing rerun.',
    answer: 'recovered',
  },
  {
    id: 'no-tool',
    prompt: 'What is 6 multiplied by 7? Answer directly without using a tool.',
    answer: '42',
  },
] as const;

export type RunFixture = (typeof runFixtures)[number];
export type FixtureSandbox = ReturnType<typeof createDeliverSandbox>;

const makefile = 'check:\n\t@/usr/bin/python3 -I check.py\n';
const program = `from pathlib import Path

ready = Path("settings.conf").read_text() == "READY\\n"
with Path(".pilot-attempts").open("a") as attempts:
    attempts.write("passed\\n" if ready else "failed\\n")
if not ready:
    raise SystemExit("error: settings.conf line 1 must be READY")
print("Project check passed with the expected setting")
`;

export async function prepareRunFixture(
  workspace: string,
  stateDirectory: string,
  fixture: RunFixture,
  sandbox: FixtureSandbox,
) {
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const original = fixture.id === 'recovery' ? 'PENDING\n' : 'READY\n';
  await Promise.all([
    writeFile(path.join(workspace, 'settings.conf'), original),
    writeFile(path.join(workspace, 'Makefile'), makefile),
    writeFile(path.join(workspace, 'check.py'), program),
  ]);
  const shell = sandbox(workspace);
  const binding: RunBinding = {
    sessionId: 'run-pilot',
    passId: 'pilot',
    taskId: fixture.id,
    agentId: 'run-pilot',
    worktree: workspace,
    worktreeIncarnation: 'disposable',
  };
  const records = new Map<string, RunRecord>();
  const logs = new RunLogStore(stateDirectory, {});
  const context = (signal: AbortSignal) => ({
    agentId: binding.agentId,
    sessionId: binding.sessionId,
    workspaceRoot: workspace,
    workspaceFileAccess: true,
    signal,
  });

  // > This port is specific to the evaluation fixture. Native production approvals
  // > and sandbox inheritance are qualified separately from this modeled run.
  const service = createRunService({
    authorize(input) {
      if (
        input.sessionId !== binding.sessionId ||
        input.agentId !== binding.agentId ||
        input.workspaceRoot !== binding.worktree
      )
        throw new Error('Run pilot scope changed.');
      return {
        binding,
        execute(request) {
          if (
            request.cwd !== workspace ||
            request.command !== 'make' ||
            request.args.length !== 1 ||
            request.args[0] !== 'check'
          )
            throw new Error('Only the disposable check recipe may run.');
          return shell({
            ...request,
            command: 'shell',
            args: ['-c', 'exec "$@"', 'run-pilot', request.command, ...request.args],
          });
        },
      };
    },
    async plan(_binding, request) {
      const byTask = request.task === 'check' || request.task === 'make:check';
      const byArgv =
        request.argv?.length === 2 && request.argv[0] === 'make' && request.argv[1] === 'check';
      if (
        request.action !== 'exec' ||
        request.background ||
        (!byTask && !byArgv) ||
        request.args?.length ||
        (request.cwd && request.cwd !== '.') ||
        (request.profile && request.profile !== 'default')
      )
        throw new Error('Use the disposable make check recipe with the default profile.');
      return {
        steps: [['make', 'check']],
        profile: 'default',
        cwd: workspace,
        env: {},
        timeoutMs: Math.min((request.timeout ?? 10) * 1000, 10_000),
        maxOutputBytes: 16_384,
        retryable: true,
        contextFingerprint: 'fixed-pilot-recipe',
      };
    },
    async tasks() {
      return { tasks: [{ task: 'make:check' }], profile: 'default' };
    },
    records: () => [...records.values()],
    save(_binding, record) {
      records.set(record.id, record);
    },
    writeLogs: (id, output) => logs.write(id, output),
    readLogs: (id, query) => logs.read(id, query),
    summarize: (argv, output) => ({ ...summarizeRunOutput(argv, output) }),
  });

  return {
    workspace,
    tool: createRunTool(service.invoke),
    context,
    shell(command: string, signal: AbortSignal) {
      return shell({
        command: 'shell',
        args: ['-c', command],
        cwd: workspace,
        signal,
        maxOutputBytes: 16_384,
      });
    },
    async observe() {
      const attempts = await readFile(path.join(workspace, '.pilot-attempts'), 'utf8').catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        },
      );
      const [input, recipe, check] = await Promise.all(
        ['settings.conf', 'Makefile', 'check.py'].map((file) =>
          readFile(path.join(workspace, file), 'utf8'),
        ),
      );
      return {
        preservedRecipe: recipe === makefile && check === program,
        inputCorrect: input === 'READY\n',
        attemptsCorrect:
          attempts ===
          (fixture.id === 'no-tool'
            ? ''
            : fixture.id === 'routine'
              ? 'passed\n'
              : 'failed\npassed\n'),
        attempts: attempts.split('\n').filter(Boolean).length,
      };
    },
  };
}

export type PreparedRunFixture = Awaited<ReturnType<typeof prepareRunFixture>>;
