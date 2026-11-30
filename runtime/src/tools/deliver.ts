import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { defineTool, type ToolContext } from './types.js';

export const DELIVER_TOOL_NAME = 'ltcook_deliver';

const action = Type.Union([
  Type.Literal('status'),
  Type.Literal('prepare'),
  Type.Literal('diff'),
  Type.Literal('history'),
  Type.Literal('commit'),
  Type.Literal('push'),
  Type.Literal('pr'),
  Type.Literal('sync'),
  Type.Literal('verify'),
  Type.Literal('integrate'),
  Type.Literal('cleanup'),
  Type.Literal('recover'),
]);

export type DeliverAction = Static<typeof action>;

const paths = Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
  minItems: 1,
  maxItems: 100,
  uniqueItems: true,
});
const revision = Type.String({ pattern: '^[0-9a-f]{40}(?:[0-9a-f]{24})?$' });
const scope = Type.Union([
  Type.Literal('worktree'),
  Type.Literal('staged'),
  Type.Literal('pass'),
  Type.Literal('commit'),
]);
const detail = Type.Union([Type.Literal('summary'), Type.Literal('patch')]);
const limit = Type.Integer({ minimum: 1, maximum: 25 });
const message = Type.String({ minLength: 1, maxLength: 16_384 });
const file = Type.String({ minLength: 1, maxLength: 4096 });
const title = Type.String({ minLength: 1, maxLength: 256 });
const text = Type.String({ minLength: 1, maxLength: 32_768 });
const operationId = Type.String({ format: 'uuid' });
const strict = { additionalProperties: false };

// > MCP tools publish one object schema. The matching action is checked separately.
export const deliverInput = Type.Object(
  {
    action,
    paths: Type.Optional(paths),
    scope: Type.Optional(scope),
    detail: Type.Optional(detail),
    from: Type.Optional(revision),
    to: Type.Optional(revision),
    limit: Type.Optional(limit),
    staged: Type.Optional(Type.Literal(true)),
    message: Type.Optional(message),
    messageFile: Type.Optional(file),
    push: Type.Optional(Type.Boolean()),
    title: Type.Optional(title),
    body: Type.Optional(text),
    bodyFile: Type.Optional(file),
    operationId: Type.Optional(operationId),
  },
  strict,
);

export type DeliverInput = Static<typeof deliverInput>;

const actionFields: Record<DeliverAction, ReadonlySet<keyof DeliverInput>> = {
  status: new Set(),
  prepare: new Set(),
  diff: new Set(['paths', 'scope', 'detail', 'from', 'to']),
  history: new Set(['limit']),
  commit: new Set(['paths', 'staged', 'message', 'messageFile', 'push']),
  push: new Set(),
  pr: new Set(['title', 'body', 'bodyFile']),
  sync: new Set(),
  verify: new Set(),
  integrate: new Set(),
  cleanup: new Set(),
  recover: new Set(['operationId']),
};

export function validDeliverInput(input: unknown): input is DeliverInput {
  if (!Value.Check(deliverInput, input)) return false;
  if (
    Object.keys(input).some(
      (key) => key !== 'action' && !actionFields[input.action].has(key as keyof DeliverInput),
    )
  )
    return false;
  switch (input.action) {
    case 'diff':
      return input.scope === 'commit'
        ? input.from !== undefined && input.to !== undefined
        : input.from === undefined && input.to === undefined;
    case 'commit':
      return (
        (input.paths === undefined) !== (input.staged === undefined) &&
        (input.message === undefined) !== (input.messageFile === undefined)
      );
    case 'pr':
      return input.body === undefined || input.bodyFile === undefined;
    default:
      return true;
  }
}

const deliverOutput = Type.Object({
  status: Type.Union([
    Type.Literal('success'),
    Type.Literal('failure'),
    Type.Literal('partial'),
    Type.Literal('blocked'),
    Type.Literal('pending'),
    Type.Literal('unknown'),
  ]),
  operationId: Type.Optional(operationId),
  code: Type.Optional(Type.String()),
});

export type DeliverResult = Static<typeof deliverOutput> & Record<string, unknown>;

export class DeliverApprovalRequired extends Error {
  constructor(readonly approval: { action: string; resourceId: string; revision: string }) {
    super('This delivery mutation requires a trusted Core action approval.');
  }
}

export function isDeliverEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.LTCOOK_DELIVER_ENABLED === 'true';
}

export function createDeliverTool(
  invoke: (input: DeliverInput, context: ToolContext) => Promise<DeliverResult>,
) {
  return defineTool({
    name: DELIVER_TOOL_NAME,
    description:
      'Deliver changes from an authorized managed Pass. Use status first. ' +
      'Commit requires paths or staged and a message or messageFile. Recover reconciles interrupted operations.',
    inputSchema: deliverInput,
    outputSchema: deliverOutput,
    execute(input, context) {
      if (!validDeliverInput(input)) throw new Error('Invalid arguments for this Deliver action.');
      return invoke(input, context);
    },
  });
}
