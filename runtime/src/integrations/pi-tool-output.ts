import {
  createBashToolDefinition,
  createReadToolDefinition,
  type BashToolOptions,
  type ReadToolOptions,
  type ToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { Type, type Static, type TSchema } from 'typebox';
import { z } from 'zod';
import { countCharacters, estimateTokens } from '@ltcook/model-contracts';
import {
  ActivityAnchorSchema,
  ToolOutputCompressionDetailsSchema,
  type ToolOutputCompressionDetails,
} from '../paseo-plugin/shared/activity.js';

import { diagnosticLog, directMcpOutput, mcpTextOnly } from './tool-output-sources.js';

const recordType = 'ltcook.output-compression';
const retrievalName = 'ltcook_original_tool_output';
const location = z.object({
  workspaceId: z.string(),
  occurrence: ActivityAnchorSchema.extend({ kind: z.literal('tool') }),
});
const decision = z.object({
  location,
  decision: ToolOutputCompressionDetailsSchema.omit({ retention: true }).required({
    originalTokens: true,
    projectedTokens: true,
    omittedRanges: true,
  }),
});
const receipt = z.object({
  target: z.string(),
  cwd: z.string(),
  nativeSessionId: z.string(),
  location,
  evidence: ToolOutputCompressionDetailsSchema,
});
type Receipt = z.infer<typeof receipt>;
type Rpc = (
  pathname: string,
  value: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<Response>;
const outputBudgetBytes = 16_000;

function textReply(text: string) {
  return { content: [{ type: 'text' as const, text }], details: undefined };
}

function boundedOutput(
  original: string,
  selection:
    | { mode: 'range'; start: number; end: number }
    | { mode: 'search'; literal: string; context?: number }
    | { mode: 'full' },
) {
  const lines = original.split('\n');
  const selected = new Set<number>();
  if (selection.mode === 'search') {
    const context = selection.context ?? 2;
    for (let index = 0; index < lines.length; index++) {
      if (!lines[index]!.includes(selection.literal)) continue;
      for (
        let ordinal = Math.max(0, index - context);
        ordinal <= Math.min(lines.length - 1, index + context);
        ordinal++
      )
        selected.add(ordinal);
    }
  } else {
    const start = selection.mode === 'range' ? selection.start - 1 : 0;
    const end = selection.mode === 'range' ? Math.min(selection.end, lines.length) : lines.length;
    for (let index = start; index < end; index++) selected.add(index);
  }
  if (!selected.size) return 'No available original lines match the request.';
  let result = '';
  let count = 0;
  for (const index of selected) {
    const line = `${index + 1}: ${lines[index]}\n`;
    if (Buffer.byteLength(result) + Buffer.byteLength(line) > outputBudgetBytes - 256) break;
    result += line;
    count++;
  }
  const limit = count < selected.size ? ' Retrieval clipped by its byte limit.' : '';
  return `Original available output, ${count} of ${lines.length} retained lines returned.${limit}\n${result}`;
}

const bypassParameter = Type.Optional(
  Type.Boolean({
    description:
      'Leave unset for ordinary diagnostics, logs, tests, builds, and verification. Set true only when the raw result is needed byte-for-byte, such as a patch or structured data for automated parsing.',
  }),
);

const objectToolSchema = z.object({
  type: z.literal('object'),
  properties: z.record(z.string(), z.unknown()),
});

// > Other root keywords can constrain the added property or its relation to native arguments.
const extensibleObjectKeywords = new Set([
  '$schema',
  '$defs',
  'definitions',
  'type',
  'properties',
  'required',
  'additionalProperties',
  'title',
  'description',
  'default',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
]);

function withNativeOutput<T extends TSchema, D, S>(
  definition: ToolDefinition<T, D, S>,
): ToolDefinition<T, D, S> | undefined {
  const schema = objectToolSchema.safeParse(definition.parameters);
  if (
    !schema.success ||
    Object.hasOwn(schema.data.properties, 'nativeOutput') ||
    definition.prepareArguments ||
    Object.keys(definition.parameters).some((keyword) => !extensibleObjectKeywords.has(keyword))
  )
    return undefined;
  return {
    ...definition,
    parameters: {
      ...definition.parameters,
      properties: { ...schema.data.properties, nativeOutput: bypassParameter },
    },
    execute(id, params, signal, update, ctx) {
      const { nativeOutput: _bypass, ...native } = params as Record<string, unknown>;
      return definition.execute(id, native as Static<T>, signal, update, ctx);
    },
  };
}

/** Decorate an MCP declaration without changing the native server call. */
export function registerMcpOutputTool<T extends TSchema, D, S>(
  register: ExtensionAPI['registerTool'],
  names: Set<string>,
  definition: ToolDefinition<T, D, S>,
): void {
  const candidate = definition.exposure === 'direct' && directMcpOutput(definition.name);
  const decorated = candidate ? withNativeOutput(definition) : undefined;
  if (decorated) {
    names.add(definition.name);
    register(decorated);
  } else {
    names.delete(definition.name);
    register(definition);
  }
}

export type PiOutputSources = {
  bash?: () => BashToolOptions;
  read?: () => ReadToolOptions;
  mcp: Set<string>;
};

/** Project only model-facing text after native execution. Pass-through retrieval reads the native entry. */
export function installPiToolOutputCompression(
  pi: ExtensionAPI,
  rpc: Rpc,
  sources: PiOutputSources,
) {
  const admitted = new Map<string, { tool: string; bypass: boolean }>();
  const pending = new Map<string, Receipt>();
  const eligible = new Map<string, { exit?: number }>();
  const decoratedBuiltins = new Set<string>();

  pi.on('session_start', (_event, ctx) => {
    const tools = pi.getAllTools();
    const isBuiltin = (name: string) =>
      tools.some((tool) => tool.name === name && tool.sourceInfo.path === `builtin:${name}`);
    const bash = sources.bash;
    if (bash && isBuiltin('bash')) {
      const definition = createBashToolDefinition(ctx.cwd, bash());
      const decorated = withNativeOutput({
        ...definition,
        defaultActive: false,
        execute: (id, args, signal, update, toolCtx) =>
          createBashToolDefinition(toolCtx.cwd, bash()).execute(id, args, signal, update, toolCtx),
      });
      if (decorated) {
        pi.registerTool(decorated);
        decoratedBuiltins.add('bash');
      }
    }
    const read = sources.read;
    if (read && isBuiltin('read')) {
      const definition = createReadToolDefinition(ctx.cwd, read());
      const decorated = withNativeOutput({
        ...definition,
        defaultActive: false,
        execute: (id, args, signal, update, toolCtx) =>
          createReadToolDefinition(toolCtx.cwd, read()).execute(id, args, signal, update, toolCtx),
      });
      if (decorated) {
        pi.registerTool(decorated);
        decoratedBuiltins.add('read');
      }
    }
  });

  const identity = (ctx: ExtensionContext) => ({
    cwd: ctx.cwd,
    nativeSessionId: ctx.sessionManager.getSessionId(),
  });
  pi.registerTool({
    name: retrievalName,
    label: 'Original tool output',
    exposure: 'model-only',
    description:
      'Read original retained output from this agent session. Prefer a numbered range or literal search with context. Use full only when the entire available result is required.',
    parameters: Type.Object({
      reference: Type.String({ minLength: 1, maxLength: 256 }),
      selection: Type.Union([
        Type.Object({
          mode: Type.Literal('range'),
          start: Type.Integer({ minimum: 1 }),
          end: Type.Integer({ minimum: 1 }),
        }),
        Type.Object({
          mode: Type.Literal('search'),
          literal: Type.String({ minLength: 1, maxLength: 256 }),
          context: Type.Optional(Type.Integer({ minimum: 0, maximum: 8 })),
        }),
        Type.Object({ mode: Type.Literal('full') }),
      ]),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      const allowed = await rpc('/v1/tool-output-compression', {
        action: 'access',
        ...identity(ctx),
      }).catch(() => undefined);
      if (!allowed?.ok)
        return textReply('Original output is unavailable under the current authorization.');
      const branch = ctx.sessionManager.getBranch();
      const record = branch.find(
        (entry) =>
          entry.type === 'custom' &&
          entry.customType === recordType &&
          receipt.safeParse(entry.data).data?.target === args.reference,
      );
      const saved = record?.type === 'custom' ? receipt.safeParse(record.data).data : undefined;
      if (
        !saved ||
        saved.cwd !== ctx.cwd ||
        saved.nativeSessionId !== ctx.sessionManager.getSessionId() ||
        saved.evidence.status !== 'compressed'
      )
        return textReply('Original output reference is unavailable in this agent session.');
      const target = branch.find(({ id }) => id === args.reference);
      if (!target || target.type !== 'message' || target.message.role !== 'toolResult')
        return textReply('Original output reference has expired.');
      const [content, ...rest] = target.message.content;
      if (content?.type !== 'text' || rest.length)
        return textReply('Original text is no longer available.');
      return textReply(boundedOutput(content.text, args.selection));
    },
  });

  pi.on('tool_execution_end', (event) => {
    const call = admitted.get(event.toolCallId);
    if (!call || call.tool !== event.toolName || event.parentToolCallId) return;
    if (event.toolName === 'bash') {
      const native = z
        .object({ exit_code: z.number().int(), truncated: z.literal(false) })
        .safeParse(event.result.structuredContent);
      if (native.success && !event.result.details?.truncation)
        eligible.set(event.toolCallId, { exit: native.data.exit_code });
    } else if (event.toolName === 'read') {
      if (!event.isError && !event.result.details?.truncation) eligible.set(event.toolCallId, {});
    } else if (
      !event.result.details?.fullOutputPath &&
      mcpTextOnly.safeParse(event.result.structuredContent).success
    ) {
      eligible.set(event.toolCallId, {});
    }
  });
  pi.on('turn_end', async (event, ctx) => {
    const decisions = await Promise.all(
      event.toolResultEntryIds.map(async (target) => {
        const entry = ctx.sessionManager.getEntry(target);
        if (entry?.type !== 'message' || entry.message.role !== 'toolResult') return;
        const result = entry.message;
        const call = admitted.get(result.toolCallId);
        const native = eligible.get(result.toolCallId);
        eligible.delete(result.toolCallId);
        admitted.delete(result.toolCallId);
        if (!call || call.tool !== result.toolName || !native) return;
        const [content, ...rest] = result.content;
        // Native metadata is captured before Pi persists the model-facing text entry.
        if (content?.type !== 'text' || rest.length || !ctx.model) return;
        const response = await rpc(
          '/v1/tool-output-compression',
          {
            action: 'project',
            ...identity(ctx),
            callId: result.toolCallId,
            toolName: call.tool,
            completedAt: result.timestamp,
            text: content.text,
            bypass: call.bypass,
            provider: ctx.model.provider,
            model: ctx.model.id,
            providerEndpoint: ctx.model.baseUrl,
          },
          20_000,
        ).catch(() => undefined);
        if (!response?.ok) return;
        const parsed = decision.safeParse(await response.json().catch(() => undefined));
        if (!parsed.success) return;
        const { location, decision: value } = parsed.data;
        const { text, ...metrics } = value;
        const projection =
          value.status === 'compressed' && text
            ? [
                native.exit === undefined ? undefined : `Native exit code: ${native.exit}`,
                text,
                `Original available via ${retrievalName} (reference ${target}).`,
              ]
                .filter((line) => line !== undefined)
                .join('\n')
            : undefined;
        const projectedTokens = projection
          ? estimateTokens(countCharacters(projection))
          : value.originalTokens;
        const compressed = projection !== undefined && projectedTokens < value.originalTokens;
        const evidence: ToolOutputCompressionDetails = {
          ...metrics,
          status: compressed
            ? 'compressed'
            : value.status === 'compressed'
              ? 'unchanged'
              : value.status,
          projectedTokens: compressed ? projectedTokens : value.originalTokens,
          retention: 'retained',
          omittedRanges: compressed ? value.omittedRanges : [],
        };
        if (compressed) {
          evidence.text = projection;
          evidence.confirmation = 'committed';
        }
        const saved = { target, ...identity(ctx), location, evidence };
        pending.set(target, saved);
        return {
          entry: { type: 'custom' as const, customType: recordType, data: saved },
          edit: compressed
            ? {
                type: 'context_edit' as const,
                targetId: target,
                replacement: {
                  content: [{ type: 'text' as const, text: projection! }],
                },
              }
            : undefined,
        };
      }),
    );
    const entries = decisions.flatMap((item) =>
      item ? [item.entry, ...(item.edit ? [item.edit] : [])] : [],
    );
    if (entries.length) return { entries: [...event.entries, ...entries] };
  });

  async function publish(ctx: ExtensionContext) {
    if (!pending.size) return;
    const branch = ctx.sessionManager.getBranch();
    for (const [target, result] of pending) {
      pending.delete(target);
      const { evidence, location } = result;
      // The boundary callback only prepared drafts. Check the persisted edit before
      // recording a committed projection for this native occurrence.
      if (
        evidence.status === 'compressed' &&
        !branch.some(
          (entry) =>
            entry.type === 'context_edit' &&
            entry.targetId === target &&
            Array.isArray(entry.replacement?.content) &&
            entry.replacement.content.some(
              (part) => part.type === 'text' && part.text === evidence.text,
            ),
        )
      )
        continue;
      await rpc('/v1/tool-output-compression', {
        action: 'record',
        ...identity(ctx),
        location,
        details: evidence,
      }).catch(() => undefined);
    }
  }
  pi.on('before_provider_request', (_event, ctx) => publish(ctx));
  pi.on('agent_settled', (_event, ctx) => {
    admitted.clear();
    eligible.clear();
    return publish(ctx);
  });

  return {
    admitted(callId: string, tool: string, input: Record<string, unknown>) {
      const log =
        tool === 'read' &&
        typeof input.path === 'string' &&
        diagnosticLog(input.path) &&
        input.offset === undefined &&
        input.limit === undefined;
      if (((tool === 'bash' || log) && decoratedBuiltins.has(tool)) || sources.mcp.has(tool))
        admitted.set(callId, { tool, bypass: input.nativeOutput === true });
    },
  };
}
