import {
  createBashToolDefinition,
  type BashToolOptions,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { z } from 'zod';
import { countCharacters, estimateTokens } from '@ltcook/model-contracts';
import {
  ActivityAnchorSchema,
  ToolOutputCompressionDetailsSchema,
  type ToolOutputCompressionDetails,
} from '../paseo-plugin/shared/activity.js';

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

/** Project only model-facing text after native execution. Pass-through retrieval reads the native entry. */
export function installPiToolOutputCompression(
  pi: ExtensionAPI,
  rpc: Rpc,
  bashOptions: () => BashToolOptions,
) {
  const admitted = new Map<string, boolean>();
  const pending = new Map<string, Receipt>();
  const exits = new Map<string, number>();

  const bash = createBashToolDefinition(process.cwd(), bashOptions());
  pi.registerTool({
    ...bash,
    defaultActive: false,
    parameters: Type.Object({
      ...bash.parameters.properties,
      nativeOutput: Type.Optional(
        Type.Boolean({
          description: 'Keep native output for this invocation when exact data is needed.',
        }),
      ),
    }),
    execute(id, { nativeOutput: _bypass, ...args }, signal, update, ctx) {
      return createBashToolDefinition(ctx.cwd, bashOptions()).execute(
        id,
        args,
        signal,
        update,
        ctx,
      );
    },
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
    if (event.toolName !== 'bash' || event.parentToolCallId || !admitted.has(event.toolCallId))
      return;
    const native = z
      .object({ exit_code: z.number().int(), truncated: z.literal(false) })
      .safeParse(event.result.structuredContent);
    if (native.success && !event.result.details?.truncation)
      exits.set(event.toolCallId, native.data.exit_code);
  });
  pi.on('turn_end', async (event, ctx) => {
    const decisions = await Promise.all(
      event.toolResultEntryIds.map(async (target) => {
        const entry = ctx.sessionManager.getEntry(target);
        if (
          entry?.type !== 'message' ||
          entry.message.role !== 'toolResult' ||
          entry.message.toolName !== 'bash'
        )
          return;
        const result = entry.message;
        const bypass = admitted.get(result.toolCallId);
        const exit = exits.get(result.toolCallId);
        exits.delete(result.toolCallId);
        admitted.delete(result.toolCallId);
        if (bypass === undefined || exit === undefined) return;
        const [content, ...rest] = result.content;
        // Only a completed single text result with an authoritative exit status is qualified.
        if (content?.type !== 'text' || rest.length || !ctx.model) return;
        const response = await rpc(
          '/v1/tool-output-compression',
          {
            action: 'project',
            ...identity(ctx),
            callId: result.toolCallId,
            completedAt: result.timestamp,
            text: content.text,
            bypass,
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
            ? `Native exit code: ${exit}\n${text}\nOriginal available via ${retrievalName} (reference ${target}).`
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
    exits.clear();
    return publish(ctx);
  });

  return {
    admitted(callId: string, bypass: boolean) {
      admitted.set(callId, bypass);
    },
  };
}
