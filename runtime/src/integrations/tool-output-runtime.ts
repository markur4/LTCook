import { createHash } from 'node:crypto';
import type { PaseoApi } from '@getpaseo/client';
import { countCharacters, estimateTokens } from '@ltcook/model-contracts';
import { z } from 'zod';
import { canonicalWorkspace } from '../core/workspace.js';
import { isOpenAiProvider, assertOfficialEndpoint } from './codex-auth.js';
import {
  ActivityAnchorSchema,
  ToolOutputCompressionDetailsSchema,
} from '../paseo-plugin/shared/activity.js';
import {
  timelineAnchor,
  timelineTime,
  type TimelineItem,
} from '../paseo-plugin/server/activity-uses.js';
import {
  createHostedToolOutputCompression,
  extractorPrincipal,
} from '../services/tool-output-compression.js';
import type { RuntimeActor, RuntimeController } from '../workflow-api/index.js';

import { diagnosticLog, directMcpOutput, mcpNativeText } from './tool-output-sources.js';

import {
  boundedOutput,
  originalOutputToolName,
  type OriginalOutputRequest,
} from './tool-output-retrieval.js';

const location = z.object({
  workspaceId: z.string().min(1).max(256),
  occurrence: ActivityAnchorSchema.extend({ kind: z.literal('tool') }),
});
const source = z.object({
  nativeSessionId: z.string().min(1).max(256),
  cwd: z.string().min(1).max(4096),
});
const requestSchema = z.discriminatedUnion('action', [
  source.extend({
    action: z.literal('project'),
    callId: z.string().min(1).max(512),
    toolName: z.string().min(1).max(256),
    completedAt: z.number().safe().nonnegative(),
    text: z.string().max(64_000),
    bypass: z.boolean(),
    provider: z.string().min(1).max(128),
    model: z.string().min(1).max(256),
    providerEndpoint: z.string().min(1).max(2048),
  }),
  source.extend({ action: z.literal('access') }),
  source.extend({
    action: z.literal('record'),
    location,
    details: ToolOutputCompressionDetailsSchema.omit({ originalText: true }).extend({
      text: z.string().max(5000).optional(),
      confirmation: z.literal('committed').optional(),
    }),
  }),
  location.extend({
    action: z.literal('read'),
    agentId: z.string().min(1).max(256),
  }),
]);

const codexRequest = z
  .object({
    version: z.literal(1),
    sessionId: z.string().min(1).max(256),
    nativeSessionId: z.string().min(1).max(256),
    cwd: z.string().min(1).max(4096),
  })
  .and(
    z.discriminatedUnion('action', [
      z.object({
        action: z.literal('project'),
        toolUseId: z.string().min(1).max(512),
        text: z.string().max(32_000),
        header: z.string().max(512),
        principal: extractorPrincipal,
      }),
      z.object({
        action: z.literal('commit'),
        reference: z.string().regex(/^[a-f0-9]{64}$/),
        text: z.string().max(5000),
      }),
    ]),
  );

const codexEvidence = location.extend({
  nativeSessionId: z.string(),
  agentId: z.string(),
  cwd: z.string(),
  nativeHash: z.string(),
  preparedHash: z.string(),
  details: ToolOutputCompressionDetailsSchema,
});

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function codexNativeText(item: TimelineItem | undefined) {
  if (
    item?.type === 'tool_call' &&
    item.name === 'shell' &&
    (item.status === 'completed' || item.status === 'failed') &&
    item.detail.type === 'shell'
  )
    return item.detail.output;
}

function nativeAvailableText(item: TimelineItem | undefined): string | undefined {
  if (item?.type !== 'tool_call' || (item.status !== 'completed' && item.status !== 'failed'))
    return;
  // > Pi assigns nested calls parent/sequence IDs. Paseo retains the ID without a parent field.
  if (item.callId.includes('/')) return;
  const { name, detail } = item;
  if (name === 'bash' && detail.type === 'shell') return detail.output;
  if (
    name === 'read' &&
    detail.type === 'read' &&
    detail.filePath &&
    diagnosticLog(detail.filePath) &&
    detail.offset === undefined &&
    detail.limit === undefined
  )
    return detail.content;
  if (directMcpOutput(name) && detail.type === 'unknown') {
    const result = mcpNativeText.safeParse(detail.output);
    if (result.success) return result.data.content[0].text;
  }
}

function evidenceKey(agentId: string, value: z.infer<typeof location>) {
  const { workspaceId, occurrence } = value;
  return createHash('sha256')
    .update(
      JSON.stringify([
        agentId,
        workspaceId,
        occurrence.epoch,
        occurrence.position,
        occurrence.turnId ?? null,
        occurrence.id,
      ]),
    )
    .digest('hex');
}

type AuthorizationRuntime = Pick<
  RuntimeController,
  | 'resolvePassWorktree'
  | 'managedSessionForAgent'
  | 'managedCodexAgent'
  | 'isAgentBound'
  | 'readToolOutputEvidence'
  | 'recordToolOutputEvidence'
>;
type Compression = ReturnType<typeof createHostedToolOutputCompression>;
type ProviderApproval = (provider: string, endpoint: string) => boolean;
export type ToolOutputDependencies = {
  extractor?: Compression;
  permitsProvider?: ProviderApproval;
};

function matchesExtractorProvider(environment: NodeJS.ProcessEnv): ProviderApproval {
  return (provider, endpoint) => {
    if (!isOpenAiProvider(provider) || environment.LTCOOK_MODEL_SMOL?.split('/')[0] !== provider)
      return false;
    try {
      assertOfficialEndpoint(provider, endpoint);
      return true;
    } catch {
      return false;
    }
  };
}

/** Project only fresh output supplied by a managed native agent. Retain evidence against Paseo's canonical occurrence. */
export function createToolOutputRuntime(
  environment: NodeJS.ProcessEnv,
  {
    extractor = createHostedToolOutputCompression(environment),
    permitsProvider = matchesExtractorProvider(environment),
  }: ToolOutputDependencies = {},
) {
  let host: PaseoApi | undefined;
  const enabled = environment.LTCOOK_TOOL_OUTPUT_COMPRESSION_ENABLED !== 'false';
  async function codexScope(
    runtime: AuthorizationRuntime,
    agentId: string,
    sessionId: string,
    cwd: string,
    signal: AbortSignal,
  ) {
    if (
      !host ||
      !runtime.managedCodexAgent?.(agentId, cwd) ||
      !runtime.isAgentBound(sessionId, agentId)
    )
      return;
    const handle = host.agents.ref(agentId);
    const [resolved, definition] = await Promise.all([
      runtime.resolvePassWorktree(sessionId, agentId, signal),
      handle.refresh(),
    ]);
    const agent = definition?.agent;
    const thread = agent?.runtimeInfo?.sessionId ?? agent?.persistence?.sessionId;
    if (
      !agent ||
      !thread ||
      agent.provider !== 'codex' ||
      agent.archivedAt ||
      (resolved.kind !== 'original' && resolved.kind !== 'assigned') ||
      canonicalWorkspace(resolved.path) !== canonicalWorkspace(cwd) ||
      canonicalWorkspace(agent.cwd) !== canonicalWorkspace(cwd)
    )
      return;
    return { handle, agent, thread };
  }

  async function readCodexOriginal(
    {
      handle,
      agent,
    }: Pick<NonNullable<Awaited<ReturnType<typeof codexScope>>>, 'handle' | 'agent'>,
    evidence: z.infer<typeof codexEvidence>,
  ) {
    const { occurrence } = evidence;
    const page = await handle.timeline
      .refetch({
        direction: 'after',
        cursor: { epoch: occurrence.epoch, seq: Math.max(0, occurrence.position - 1) },
        projection: 'canonical',
        limit: 8,
      })
      .catch(() => undefined);
    if (
      !page?.agent ||
      page.agent.id !== agent.id ||
      page.agent.workspaceId !== agent.workspaceId ||
      page.agent.archivedAt ||
      page.epoch !== occurrence.epoch ||
      page.reset ||
      page.gap ||
      page.staleCursor ||
      page.error
    )
      return { status: 'unavailable' as const };
    const exact = page.entries.filter(
      (entry) =>
        entry.seqEnd === occurrence.position &&
        entry.turnId === occurrence.turnId &&
        entry.item.type === 'tool_call' &&
        entry.item.callId === occurrence.id,
    );
    if (!exact.length) return { status: 'expired' as const };
    const text = exact.length === 1 ? codexNativeText(exact[0]?.item) : undefined;
    if (text === undefined || digest(text) !== evidence.nativeHash)
      return { status: 'unavailable' as const };
    return { status: 'retained' as const, text };
  }

  return {
    attach(api: PaseoApi) {
      host = api;
    },
    async projectCodex(
      runtime: AuthorizationRuntime,
      agentId: string,
      payload: unknown,
      signal: AbortSignal,
    ) {
      if (!enabled) return;
      const request = codexRequest.parse(payload);
      const scope = await codexScope(runtime, agentId, request.sessionId, request.cwd, signal);
      if (!scope || scope.thread !== request.nativeSessionId) return;
      const { handle, agent } = scope;
      if (!agent.workspaceId) return;
      if (request.action === 'commit') {
        const saved = codexEvidence.safeParse(
          runtime.readToolOutputEvidence(request.sessionId, request.reference),
        );
        if (!saved.success) return;
        const value = saved.data;
        if (
          value.agentId !== agentId ||
          value.workspaceId !== agent.workspaceId ||
          value.nativeSessionId !== scope.thread ||
          value.cwd !== canonicalWorkspace(request.cwd) ||
          value.preparedHash !== digest(request.text)
        )
          return;
        const original = await readCodexOriginal(scope, value);
        if (original.status !== 'retained') return;
        runtime.recordToolOutputEvidence(request.sessionId, request.reference, {
          ...value,
          details: { ...value.details, text: request.text, confirmation: 'committed' },
        });
        return { version: 1 };
      }

      const deadline = AbortSignal.any([signal, AbortSignal.timeout(600)]);
      let page = await handle.timeline.refetch({
        direction: 'tail',
        projection: 'canonical',
        limit: 64,
      });
      const turnId = page.agent?.activeTurn?.turnId;
      if (!turnId) return;
      const matching = () =>
        page.entries.filter(
          (entry) =>
            entry.turnId === turnId &&
            entry.item.type === 'tool_call' &&
            entry.item.callId === request.toolUseId &&
            codexNativeText(entry.item) === request.text,
        );
      let matches = matching();
      // Paseo can receive the independent native completion event after the callback.
      while (
        !matches.length &&
        !deadline.aborted &&
        page.agent?.activeTurn?.turnId === turnId &&
        !page.gap &&
        !page.error
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        page = await handle.timeline.refetch({
          direction: 'tail',
          projection: 'canonical',
          limit: 64,
        });
        matches = matching();
      }
      if (
        !page.epoch ||
        page.gap ||
        page.reset ||
        page.error ||
        page.agent?.id !== agentId ||
        page.agent.activeTurn?.turnId !== turnId ||
        matches.length !== 1
      )
        return;
      const call = matches[0]!;
      const occurrence = timelineAnchor(
        call.item,
        page.epoch,
        call.seqEnd,
        timelineTime(call.timestamp),
        call.turnId,
      );
      if (!occurrence || occurrence.kind !== 'tool') return;
      const location = {
        workspaceId: agent.workspaceId,
        occurrence: { ...occurrence, kind: 'tool' as const },
      };
      const reference = evidenceKey(agentId, location);
      const originalTokens = estimateTokens(countCharacters(request.header + request.text));
      const decision = await extractor.project({
        text: request.text,
        partition: 'openai-codex',
        principal: request.principal,
        authorized: permitsProvider('openai-codex', 'https://chatgpt.com/backend-api'),
        signal,
      });
      const { text, ...metrics } = decision;
      const projection =
        text && decision.status === 'compressed'
          ? text +
            `
Original available via ${originalOutputToolName} (reference ${reference}).`
          : undefined;
      const framed = projection && request.header + projection;
      const projectedTokens = framed ? estimateTokens(countCharacters(framed)) : originalTokens;
      if (
        !projection ||
        !framed ||
        projection.length >= request.text.length ||
        Buffer.byteLength(projection) >= Buffer.byteLength(request.text) ||
        projectedTokens >= originalTokens
      ) {
        runtime.recordToolOutputEvidence(request.sessionId, reference, {
          ...metrics,
          ...(decision.status === 'compressed' && {
            status: 'unchanged',
            reason: 'projection-overhead',
          }),
          originalTokens,
          projectedTokens: originalTokens,
          retention: 'retained',
          omittedRanges: [],
        });
        return;
      }
      signal.throwIfAborted();
      runtime.recordToolOutputEvidence(request.sessionId, reference, {
        ...location,
        agentId,
        nativeSessionId: scope.thread,
        cwd: canonicalWorkspace(request.cwd),
        nativeHash: digest(request.text),
        preparedHash: digest(framed),
        details: { ...metrics, originalTokens, projectedTokens, retention: 'retained' },
      });
      return { version: 1, text: projection };
    },
    async retrieveCodex(
      runtime: AuthorizationRuntime,
      agentId: string,
      cwd: string,
      { reference, selection }: OriginalOutputRequest,
      signal: AbortSignal,
    ) {
      const sessionId = runtime.managedSessionForAgent(agentId);
      if (!sessionId) return 'Original output is unavailable under the current authorization.';
      const scope = await codexScope(runtime, agentId, sessionId, cwd, signal);
      const saved = codexEvidence.safeParse(runtime.readToolOutputEvidence(sessionId, reference));
      if (
        !scope ||
        !saved.success ||
        saved.data.agentId !== agentId ||
        saved.data.workspaceId !== scope.agent.workspaceId ||
        saved.data.nativeSessionId !== scope.thread ||
        saved.data.cwd !== canonicalWorkspace(cwd)
      )
        return 'Original output reference is unavailable in this agent session.';
      const original = await readCodexOriginal(scope, saved.data);
      signal.throwIfAborted();
      switch (original.status) {
        case 'retained':
          return boundedOutput(original.text, selection);
        case 'expired':
          return 'Original output reference has expired from native retention.';
        case 'unavailable':
          return 'Original output is currently unavailable from native retention.';
      }
    },
    async handle(
      runtime: AuthorizationRuntime,
      actor: RuntimeActor,
      sessionId: string | undefined,
      payload: unknown,
      signal: AbortSignal,
    ): Promise<unknown> {
      const request = requestSchema.parse(payload);
      if (!host) return undefined;
      if (request.action === 'read') {
        if (actor.kind !== 'user') return undefined;
        const definition = await host.agents.ref(request.agentId).refresh();
        const agent = definition?.agent;
        if (!agent || agent.archivedAt || agent.workspaceId !== request.workspaceId)
          return undefined;
        const session = runtime.managedSessionForAgent(agent.id) ?? agent.labels['ltcook.session'];
        if (!session) return;
        const saved = runtime.readToolOutputEvidence(session, evidenceKey(agent.id, request));
        const codex = codexEvidence.safeParse(saved);
        if (!codex.success) return saved;
        if (codex.data.details.confirmation !== 'committed') return;
        const original = await readCodexOriginal(
          { handle: host.agents.ref(agent.id), agent },
          codex.data,
        );
        return {
          ...codex.data.details,
          retention: original.status,
        };
      }

      if (
        actor.kind !== 'agent' ||
        !sessionId ||
        !runtime.isAgentBound(sessionId, actor.nativeAgentId)
      )
        return undefined;
      const handle = host.agents.ref(actor.nativeAgentId);
      const [resolved, definition] = await Promise.all([
        runtime.resolvePassWorktree(sessionId, actor.nativeAgentId, signal),
        handle.refresh(),
      ]);
      const agent = definition?.agent;
      if (
        !agent ||
        agent.archivedAt ||
        (agent.provider !== 'pi' && agent.provider !== 'ltcook') ||
        (agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId) !==
          request.nativeSessionId ||
        (resolved.kind !== 'original' && resolved.kind !== 'assigned') ||
        canonicalWorkspace(resolved.path) !== canonicalWorkspace(request.cwd) ||
        canonicalWorkspace(agent.cwd) !== canonicalWorkspace(request.cwd)
      )
        return undefined;
      if (request.action === 'access') return { allowed: true };
      if (!enabled) return undefined;
      if (request.action === 'record') {
        const { workspaceId, occurrence } = request.location;
        if (workspaceId !== agent.workspaceId) return undefined;
        const page = await handle.timeline.refetch({
          direction: 'after',
          cursor: { epoch: occurrence.epoch, seq: Math.max(0, occurrence.position - 1) },
          projection: 'canonical',
          limit: 8,
        });
        if (page.epoch !== occurrence.epoch || page.gap || page.error) return undefined;
        const entry = page.entries.find(
          (entry) => entry.seqEnd === occurrence.position && entry.turnId === occurrence.turnId,
        );
        const item = entry?.item;
        if (item?.type !== 'tool_call' || item.callId !== occurrence.id) return undefined;
        const native = nativeAvailableText(item);
        if (native === undefined) return undefined;
        const details = request.details;
        const originalTokens = estimateTokens(countCharacters(native));
        if (details.status === 'compressed') {
          if (!details.text || details.confirmation !== 'committed') return undefined;
          if (estimateTokens(countCharacters(details.text)) >= originalTokens) return undefined;
        } else if (details.text !== undefined || details.confirmation !== undefined) {
          return undefined;
        }
        runtime.recordToolOutputEvidence(sessionId, evidenceKey(agent.id, request.location), {
          ...details,
          originalTokens,
          projectedTokens:
            details.text === undefined
              ? originalTokens
              : estimateTokens(countCharacters(details.text)),
        });
        return { recorded: true };
      }

      const page = await handle.timeline.refetch({
        direction: 'tail',
        projection: 'canonical',
        limit: 64,
      });
      if (!page.epoch || !page.agent || page.agent.id !== agent.id || page.error || page.gap)
        return undefined;
      const turnId = page.agent.activeTurn?.turnId;
      const calls = page.entries.filter(
        (entry) =>
          entry.item.type === 'tool_call' &&
          entry.item.name === request.toolName &&
          entry.item.callId === request.callId &&
          (entry.item.status === 'completed' || entry.item.status === 'failed') &&
          turnId &&
          entry.turnId === turnId &&
          Math.abs(timelineTime(entry.timestamp) - request.completedAt) <= 5000,
      );
      if (calls.length !== 1) return undefined;
      const call = calls[0]!;
      // > The agent bearer scopes the caller. Native Paseo state independently establishes
      // > which result can be disclosed. Incomplete native timeline text stays native.
      const native = nativeAvailableText(call.item);
      if (native === undefined || native !== request.text) return undefined;
      const occurrence = timelineAnchor(
        call.item,
        page.epoch,
        call.seqEnd,
        timelineTime(call.timestamp),
        call.turnId,
      );
      if (!occurrence) return undefined;

      // Reuse the current provider's disclosure boundary. Local and different
      // provider agents cannot send their original output to the host extractor.
      const observedModel = page.agent.runtimeInfo?.model;
      const decision = await extractor.project({
        text: native,
        partition: request.provider,
        authorized:
          !request.bypass &&
          observedModel === `${request.provider}/${request.model}` &&
          permitsProvider(request.provider, request.providerEndpoint),
        signal,
      });
      return {
        location: { workspaceId: agent.workspaceId, occurrence },
        decision: request.bypass
          ? { ...decision, status: 'bypassed', reason: 'native-output-requested' }
          : decision,
      };
    },
  };
}
