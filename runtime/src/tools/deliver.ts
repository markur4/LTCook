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
  Type.Literal('publish-document'),
  Type.Literal('publish-index'),
  Type.Literal('set-lifecycle'),
  Type.Literal('abandon'),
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
const text = Type.String({ minLength: 1, maxLength: 262_144 });
const document = Type.Union([
  Type.Literal('goal'),
  Type.Literal('design'),
  Type.Literal('plan'),
  Type.Literal('tasks'),
  Type.Literal('report'),
]);
const label = Type.Union([
  Type.Literal('preparing'),
  Type.Literal('planned'),
  Type.Literal('in-progress'),
  Type.Literal('failed-implementation'),
  Type.Literal('failed-integration'),
  Type.Literal('abandoned'),
  Type.Null(),
]);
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
    document: Type.Optional(document),
    path: Type.Optional(file),
    label: Type.Optional(label),
    operationId: Type.Optional(operationId),
    deliveryScopeId: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
  },
  strict,
);

export type DeliverInput = Static<typeof deliverInput>;

const actionFields: Record<DeliverAction, ReadonlySet<keyof DeliverInput>> = {
  status: new Set(['deliveryScopeId']),
  prepare: new Set(),
  diff: new Set(['paths', 'scope', 'detail', 'from', 'to']),
  history: new Set(['limit']),
  commit: new Set(['paths', 'staged', 'message', 'messageFile', 'push']),
  push: new Set(),
  pr: new Set(['title', 'body', 'bodyFile']),
  'publish-document': new Set(['document', 'path', 'body', 'deliveryScopeId']),
  'publish-index': new Set(['body', 'deliveryScopeId']),
  'set-lifecycle': new Set(['label', 'deliveryScopeId']),
  abandon: new Set(['deliveryScopeId']),
  sync: new Set(),
  verify: new Set(),
  integrate: new Set(),
  cleanup: new Set(),
  recover: new Set(['operationId', 'deliveryScopeId']),
};

export function validDeliverInput(input: unknown): input is DeliverInput {
  if (!Value.Check(deliverInput, input)) return false;
  if (input.deliveryScopeId && /[\0\r\n]/.test(input.deliveryScopeId)) return false;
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
      return (
        input.body === undefined || (input.bodyFile === undefined && input.body.length <= 16_000)
      );
    case 'publish-document':
      return input.document === 'goal'
        ? input.path === undefined && input.body === undefined
        : input.document !== undefined && (input.path === undefined || input.body === undefined);
    case 'publish-index':
      return input.body !== undefined && input.body.length <= 16_000;
    case 'set-lifecycle':
      return input.label !== undefined;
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

export const deliverDescription =
  'Deliver changes from an authorized managed preparation or Pass checkout. ' +
  'Inspect status, diff, and history. Commit, push, publish the bound PR and its records, integrate, and clean up within the current authorization. ' +
  'Use abandon for an explicitly abandoned bound PR and its recoverable linked-checkout retirement. Check the separate retirement result. Use recover for interrupted operations. ' +
  'Use ordinary authorized Git or GitHub operations for work outside a managed delivery context.';

export function createDeliverTool(
  invoke: (input: DeliverInput, context: ToolContext) => Promise<DeliverResult>,
) {
  return defineTool({
    name: DELIVER_TOOL_NAME,
    description: deliverDescription,
    inputSchema: deliverInput,
    outputSchema: deliverOutput,
    execute(input, context) {
      if (!validDeliverInput(input)) throw new Error('Invalid arguments for this Deliver action.');
      return invoke(input, context);
    },
  });
}
