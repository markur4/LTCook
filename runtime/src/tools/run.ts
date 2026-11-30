import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { defineTool, type ToolContext } from './types.js';

export const RUN_TOOL_NAME = 'ltcook_run';

const action = Type.Enum([
  'tasks',
  'exec',
  'prepare_env',
  'status',
  'list',
  'wait',
  'logs',
  'cancel',
  'retry',
]);
const name = Type.String({ minLength: 1, maxLength: 256 });
const arg = Type.String({ maxLength: 4096, pattern: '^[^\\x00]*$' });
const args = Type.Array(arg, { maxItems: 128 });
const limit = Type.Integer({ minimum: 1, maximum: 100 });
const line = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const runId = Type.String({
  pattern: '^run-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$',
});

export const runInput = Type.Object(
  {
    action: Type.Optional(action),
    task: Type.Optional(name),
    argv: Type.Optional(Type.Array(arg, { minItems: 1, maxItems: 128 })),
    args: Type.Optional(args),
    profile: Type.Optional(name),
    cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
    background: Type.Optional(Type.Boolean()),
    run: Type.Optional(runId),
    stream: Type.Optional(Type.Enum(['stdout', 'stderr', 'all'])),
    pattern: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    context: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
    head: Type.Optional(limit),
    tail: Type.Optional(limit),
    startLine: Type.Optional(line),
    endLine: Type.Optional(line),
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    limit: Type.Optional(limit),
  },
  { additionalProperties: false },
);

export type RunInput = Static<typeof runInput>;
export type RunAction = Static<typeof action>;
export type RunRequest = Omit<RunInput, 'action'> & { action: RunAction };
export type RunLogQuery = Pick<
  RunInput,
  'stream' | 'pattern' | 'context' | 'head' | 'tail' | 'startLine' | 'endLine' | 'cursor' | 'limit'
>;

const fields: Record<RunAction, ReadonlySet<keyof RunInput>> = {
  tasks: new Set(['profile', 'limit']),
  exec: new Set(['task', 'argv', 'args', 'profile', 'cwd', 'timeout', 'background']),
  prepare_env: new Set(['profile', 'timeout', 'background']),
  status: new Set(['run']),
  list: new Set(['limit']),
  wait: new Set(['run', 'timeout']),
  logs: new Set([
    'run',
    'stream',
    'pattern',
    'context',
    'head',
    'tail',
    'startLine',
    'endLine',
    'cursor',
    'limit',
  ]),
  cancel: new Set(['run']),
  retry: new Set(['run']),
};

const needsRun = new Set<RunAction>(['status', 'wait', 'logs', 'cancel', 'retry']);

export function validRunInput(input: unknown): input is RunInput {
  if (!Value.Check(runInput, input)) return false;
  const action = input.action ?? 'exec';
  if (
    Object.keys(input).some(
      (key) => key !== 'action' && !fields[action].has(key as keyof RunInput),
    ) ||
    (needsRun.has(action) && !input.run)
  )
    return false;
  if (action === 'exec') {
    if ((input.task === undefined) === (input.argv === undefined)) return false;
    if (input.argv && (input.args || !input.argv[0]?.trim())) return false;
    const bytes = (input.argv ?? input.args ?? []).reduce(
      (size, value) => size + Buffer.byteLength(value),
      0,
    );
    return bytes <= 32_768;
  }
  if (action === 'logs') {
    if (input.context !== undefined && !input.pattern) return false;
    if (input.head !== undefined && input.tail !== undefined) return false;
    if ((input.head || input.tail) && (input.startLine || input.endLine)) return false;
    if (input.startLine && input.endLine && input.startLine > input.endLine) return false;
  }
  return true;
}

const runOutput = Type.Object({
  status: Type.Enum(['success', 'failure', 'partial', 'blocked', 'pending', 'running', 'unknown']),
  run: Type.Optional(runId),
  code: Type.Optional(Type.String()),
});

export type RunResult = Static<typeof runOutput> & Record<string, unknown>;

export function isRunEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.LTCOOK_RUN_ENABLED === 'true';
}

export function createRunTool(
  invoke: (input: RunRequest, context: ToolContext) => Promise<RunResult>,
) {
  return defineTool({
    name: RUN_TOOL_NAME,
    description:
      'Run a repository task or direct argv in the authorized checkout. Use tasks to find names. ' +
      'Background execution returns a run ID for wait, logs, status, or cancel.',
    inputSchema: runInput,
    outputSchema: runOutput,
    execute(input, context) {
      if (!validRunInput(input)) throw new Error('Invalid arguments for this Run action.');
      return invoke({ ...input, action: input.action ?? 'exec' }, context);
    },
  });
}
