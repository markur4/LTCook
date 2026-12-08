import { createHash } from 'node:crypto';
import { formatPresentedPlan } from './shared/plan-markdown.js';
import { TeamSelectionSchema, nativeTeamMetadataKey } from './shared/team-catalog';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PaseoAgent, PaseoApi } from '@getpaseo/client';
import { z } from 'zod';
import { defineRpc, PluginAttachmentItemSchema } from '@getpaseo/plugin';
import {
  auditReportRpc,
  auditSourceRpc,
  globalInstructionAuditRpc,
  instructionAuditRpc,
  instructionAuditSubscription,
} from './shared/instruction-audit';
import { auditStatusSchema } from '@ltcook/inspection-contracts/instruction-audit';
import { EvalRequestSchema, EvalResponseSchema, paseoEvaluationEnvironment } from './shared/evals';
import {
  RagIndexActivitySchema,
  activityArchiveSubagentsRpc,
  activityCancelTeamChangeRpc,
  activityChangeTeamRpc,
  activityTeamRpc,
  activityHistoryPageRpc,
  activityHistorySearch,
  activitySkillDocumentRpc,
  activitySubscription,
  activityToggleRpc,
  activityToolCallRpc,
  ToolOutputCompressionDetailsSchema,
  bugScanRunRpc,
  subagentLifecycleResponse,
  TURN_SKILLS_TIMELINE_KIND,
  TurnSkillsTimelineSchema,
} from './shared/activity';
import {
  BUG_HUNTER_AGENT_METADATA,
  bugHunterDetailsSchema,
  bugHunterSubscription,
} from './shared/bughunter';
import { observeActivity, observedTimestamp } from './server/activity';
import {
  activityWorkspaceAvailable,
  observeActivityHistorySearch,
  readActivityHistoryPage,
} from './server/activity-history';
import { readToolCallDetails } from './server/activity-tool-calls';
import { readTurnSkills, type RegisteredSkill } from './server/activity-uses';
import { observeBugHunter } from './server/bughunter';
import { createPaseoDiagnosticReporter, observePaseoTimeline } from './server/paseo-diagnostics';
import { readSkillDocument } from './server/skill-documents';
import {
  codexPermissionsRpc,
  WORKFLOW_CHAT_KIND,
  WORKFLOW_QUESTION_PREVIEW_LENGTH,
  workflowAgentMetadataKey,
  workflowChatRpc,
  WorkflowChatResultSchema,
  WorkflowGoalPursuitSchema,
  workflowControlRpc,
  WorkflowControlStateSchema,
  workflowDocumentRpc,
  workingWorkflowFileRpc,
  WorkflowDocumentResultSchema,
  workflowReviewRpc,
  workflowStateSubscription,
  type WorkflowChatRequest,
  type WorkflowControlState,
} from './shared/workflow';
import { WORKSPACE_MCP_SERVER } from './shared/workspace-tools';
import { SessionWorktreesSchema, sessionWorktreesSubscription } from './shared/session-worktrees';
import { catalogDetailRpc, catalogSnapshotRpc } from './shared/catalog';
import { discardPastedTextRpc, pastedTextRpc, pastedTextSearchRpc } from './shared/pasted-text';
import { workspaceActivityRpc, workspaceServicesRpc } from './shared/workspace-services';
import {
  repositoryQuerySubscription,
  repositoryQueryWorkspaceSubscription,
} from './shared/repository-query';
import {
  ModelAliasSchema,
  ModelCatalogRequestSchema,
  ModelCatalogResponseSchema,
  ModelAliasSettingsEditSchema,
  ModelAliasSettingsResponseSchema,
  ResolvedModelDtoSchema,
  MODEL_ALIAS_METADATA_KEY,
  MODEL_REASONING_METADATA_KEY,
  RESOLVED_MODEL_METADATA_KEY,
} from '@ltcook/model-contracts';
import type { PluginServerContext } from '@getpaseo/plugin/server';
import {
  PanelDetailSourceSchema,
  TeamDetailRequestSchema,
  TeamDetailResponseSchema,
  panelDetail,
} from './shared/panel-details';
const teamDetail = defineRpc({
  name: 'ltcook.team.detail',
  input: TeamDetailRequestSchema,
  output: TeamDetailResponseSchema,
});
const evalsDiagnostics = defineRpc({
  name: 'ltcook.evals.diagnostics',
  input: EvalRequestSchema,
  output: EvalResponseSchema,
});
import {
  panelSnapshot,
  PanelSnapshotSourceSchema,
  TeamSnapshotRequestSchema,
  TeamSnapshotResponseSchema,
} from './shared/panel-snapshot';

import {
  TeamCatalogRequestSchema,
  TeamCatalogResponseSchema,
  SessionListRequestSchema,
  SessionListResponseSchema,
  SessionOpenRequestSchema,
  SessionOpenResponseSchema,
} from './shared/team-catalog';
const teamCatalog = defineRpc({
  name: 'ltcook.team.catalog',
  input: TeamCatalogRequestSchema,
  output: TeamCatalogResponseSchema,
});
const modelCatalog = defineRpc({
  name: 'ltcook.model.catalog',
  input: ModelCatalogRequestSchema,
  output: ModelCatalogResponseSchema,
});
const modelAliasSettingsRead = defineRpc({
  name: 'ltcook.model-aliases.read',
  input: z.object({ workspaceId: z.string().optional() }),
  output: ModelAliasSettingsResponseSchema,
});
const modelAliasSettingsEdit = defineRpc({
  name: 'ltcook.model-aliases.edit',
  input: ModelAliasSettingsEditSchema,
  output: ModelAliasSettingsResponseSchema,
});
const sessionList = defineRpc({
  name: 'ltcook.session.list',
  input: SessionListRequestSchema,
  output: SessionListResponseSchema,
});

const teamSnapshot = defineRpc({
  name: 'ltcook.team.snapshot',
  input: TeamSnapshotRequestSchema,
  output: TeamSnapshotResponseSchema,
});
const openSession = defineRpc({
  name: 'ltcook.session.open',
  input: SessionOpenRequestSchema,
  output: SessionOpenResponseSchema,
});

function runtimeConfig() {
  const endpoint = process.env.LTCOOK_RUNTIME_API_URL;
  const token = process.env.LTCOOK_RUNTIME_USER_TOKEN;
  if (!endpoint || !token) throw new Error('LTCook runtime API is not available');
  return {
    endpoint,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  };
}

async function runtimeRequest(
  endpoint: string,
  headers: Record<string, string>,
  path: string,
  body: unknown,
  signal?: AbortSignal,
  timeoutMs = 5000,
) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(`${endpoint}${path}`, {
    method: 'POST',
    signal: (signal ? AbortSignal.any([signal, timeout]) : timeout) as NonNullable<
      Parameters<typeof fetch>[1]
    >['signal'],
    headers,
    body: JSON.stringify(body),
  });
  let payload: unknown;
  let detail = '';
  if (!response.ok) {
    try {
      payload = await response.json();
      if (
        payload &&
        typeof payload === 'object' &&
        'error' in payload &&
        typeof payload.error === 'string'
      ) {
        detail = `: ${payload.error}`;
      }
    } catch {
      // Keep the HTTP status when the runtime does not return a JSON error.
    }
  }
  return { response, detail, payload };
}

function nativeWorkflowOwner(agent: Pick<PaseoAgent, 'provider' | 'metadata' | 'id'>): boolean {
  return (
    (agent.provider === 'pi' || agent.provider === 'codex') &&
    agent.metadata?.[workflowAgentMetadataKey] === agent.id
  );
}

function managedSessionHint(agent: PaseoAgent): string | undefined {
  if (agent.provider === 'ltcook') return agent.id;
  return agent.labels['ltcook.session'] ?? (nativeWorkflowOwner(agent) ? agent.id : undefined);
}

async function registeredSkills(
  agent: PaseoAgent,
  observerSignal: AbortSignal,
): Promise<RegisteredSkill[] | undefined> {
  const sessionId = managedSessionHint(agent);
  if (!sessionId) return undefined;
  const { value: reports } = z
    .object({
      value: z.array(
        z.object({
          id: z.string(),
          inspection: z.object({
            diagnostics: z.array(z.unknown()),
            resources: z.array(
              z.object({
                name: z.string(),
                path: z.string(),
                kind: z.enum(['skill', 'rule']),
                applicable: z.boolean(),
                loaded: z.boolean(),
              }),
            ),
          }),
        }),
      ),
    })
    .parse(
      await runtimeJson(
        '/v1/command',
        { sessionId, command: { type: 'guidance.inspect', nativeAgentId: agent.id } },
        observerSignal,
      ),
    );
  return reports
    .find((report) => report.id === agent.id && !report.inspection.diagnostics.length)
    ?.inspection.resources.filter(
      (resource) => resource.kind === 'skill' && resource.applicable && resource.loaded,
    );
}

const preparedSession = z.object({
  env: z.record(z.string(), z.string()),
  mcpServers: z
    .record(
      z.string(),
      z.object({
        type: z.literal('http'),
        url: z.string().url(),
        headers: z.record(z.string(), z.string()).optional(),
      }),
    )
    .optional(),
});

async function runtimeJson(path: string, body: unknown, signal?: AbortSignal, timeoutMs?: number) {
  const { endpoint, headers } = runtimeConfig();
  const { response, detail } = await runtimeRequest(
    endpoint,
    headers,
    path,
    body,
    signal,
    timeoutMs,
  );
  if (!response.ok) throw new Error(`LTCook request failed (${response.status})${detail}`);
  return response.json();
}

async function runtimeSessionRead<T extends { sessionId: string; leaderAgentId?: string }>(
  route: '/v1/snapshot' | '/v1/session/workflow-document',
  body: T,
  paseo: PaseoApi,
  leaderAgentId = body.leaderAgentId ?? body.sessionId,
) {
  const { sessionId } = body;
  const { endpoint, headers } = runtimeConfig();
  const result = await runtimeRequest(endpoint, headers, route, body);
  if (
    result.response.status !== 409 ||
    !result.payload ||
    typeof result.payload !== 'object' ||
    !('code' in result.payload) ||
    result.payload.code !== 'SESSION_IDENTITY_REQUIRED'
  )
    return result;
  const native = await paseo.agents.ref(leaderAgentId).refresh();
  const profileLeader = native?.agent.provider === 'ltcook' && native.agent.id === sessionId;
  const managedLeader =
    (native?.agent.provider === 'pi' || native?.agent.provider === 'codex') &&
    native.agent.labels['ltcook.member'] === 'leader' &&
    native.agent.labels['ltcook.session'] === sessionId;
  const nativeOwner = native?.agent.id === sessionId && nativeWorkflowOwner(native.agent);
  const teamSelection = profileLeader
    ? native.agent.metadata?.['ltcook.team']
    : managedLeader
      ? native.agent.labels['ltcook.team']
      : undefined;
  if (
    !native ||
    native.agent.id !== leaderAgentId ||
    !native.agent.cwd ||
    (!nativeOwner && (typeof teamSelection !== 'string' || !teamSelection))
  )
    throw new Error(
      'Saved LTCook Leader identity is unavailable. Open a supported Leader conversation.',
    );
  return runtimeRequest(endpoint, headers, route, {
    ...body,
    leaderAgentId: native.agent.id,
    workspaceRoot: native.agent.cwd,
    ...(typeof teamSelection === 'string' && { teamSelection }),
  });
}

function runtimeSnapshot(sessionId: string, paseo: PaseoApi, leaderAgentId?: string) {
  return runtimeSessionRead('/v1/snapshot', { sessionId }, paseo, leaderAgentId);
}

async function workflowIdentity(paseo: PaseoApi, agentId: string) {
  const native = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!native?.cwd || native.archivedAt || native.id !== agentId) return;
  const sessionId = managedSessionHint(native);
  if (!sessionId) return;
  return { sessionId, nativeAgentId: agentId, workspaceRoot: native.cwd };
}

async function readWorkflowControl(paseo: PaseoApi, agentId: string) {
  const identity = await workflowIdentity(paseo, agentId);
  if (!identity) throw new Error('The active conversation has no managed LTCook Session.');
  const state = WorkflowControlStateSchema.parse(
    await runtimeJson('/v1/session/workflow-state', identity),
  );
  if (state.leaderAgentId !== identity.nativeAgentId || state.sessionId !== identity.sessionId)
    throw new Error('The active LTCook Session binding changed.');
  return { identity, state };
}

const workflowGoalDocument = z.object({
  id: z.string(),
  title: z.string(),
  version: z.number(),
  planId: z.string().optional(),
  approvedRevision: z.string().optional(),
  working: z.object({ markdown: z.string().optional() }).optional(),
  presented: WorkflowGoalPursuitSchema.extend({
    markdown: z.string(),
    revision: z.string(),
  }).optional(),
});

async function readWorkflowGoal(sessionId: string, goalId: string) {
  return z.object({ value: workflowGoalDocument }).parse(
    await runtimeJson('/v1/command', {
      sessionId,
      command: { type: 'goal.show', goalId },
    }),
  ).value;
}

async function listSessions(input: z.infer<typeof SessionListRequestSchema>, paseo: PaseoApi) {
  const response = SessionListResponseSchema.parse(await runtimeJson('/v1/session/list', input));
  const sessions = await Promise.all(
    response.sessions.map(async (session) => {
      if (!session.leaderAgentId || session.blocker)
        return {
          ...session,
          status: 'unavailable',
          blocker: session.blocker ?? 'Leader binding is unavailable; inspect this Session.',
        };
      const native = await paseo.agents.ref(session.leaderAgentId).refresh();
      if (!native)
        return {
          ...session,
          status: 'unavailable',
          blocker:
            'Saved native Leader is missing; inspect this Session before starting a replacement.',
        };
      if (native.agent.archivedAt) return null;
      return {
        ...session,
        title: native.agent.title,
        status: native.agent.status ?? 'unknown',
        lastActivityAt: native.agent.updatedAt,
      };
    }),
  );
  return {
    sessions: sessions
      .filter((session) => session !== null)
      .sort((a, b) =>
        (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt),
      ),
  };
}

const activityServices = z.object({
  rag: z.object({
    indexingEnabled: z.boolean().nullable(),
    availability: z.enum(['ready', 'not-ready', 'unavailable', 'unknown']),
    activity: RagIndexActivitySchema,
    diagnostic: z.string().nullable(),
    publishedAt: z.string().optional(),
    lastCheckedAt: z.iso.datetime().optional(),
    lastQueriedAt: z.iso.datetime().optional(),
    retryAt: z.string().optional(),
  }),
  workspace: z.object({ root: z.string(), identity: z.string() }).optional(),
  task: z.string().optional(),
  lastDelivered: z
    .object({
      sourceAgentId: z.string(),
      deliveredAt: z.string(),
      bytes: z.number().int().nonnegative(),
      aab: z.number().int().nonnegative(),
    })
    .nullish(),
  subagents: z
    .array(
      z.object({
        id: z.string(),
        parentAgentId: z.string(),
        parentSubagentId: z.string().nullable().optional(),
        provider: z.string(),
        title: z.string().nullable(),
        status: z.enum(['running', 'completed', 'failed', 'canceled']),
        updatedAt: z.string(),
        cwd: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

async function repositoryWorkspaceRoot(paseo: PaseoApi, workspaceId: string) {
  const workspace = await paseo.workspaces.ref(workspaceId).refresh();
  if (!workspace || workspace.internal || workspace.archivingAt) return undefined;
  return workspace.workspaceDirectory ?? workspace.projectRootPath;
}

export default function contribute(server: PluginServerContext) {
  const chatRequests = new Map<string, Set<string>>();

  async function publishWorkflowRequest(
    paseo: PaseoApi,
    agentId: string,
    state: WorkflowControlState,
  ) {
    for (const question of state.questions ?? []) {
      if (question.status !== 'pending') continue;
      await appendWorkflowRequest(paseo, agentId, `question-${question.id}`, {
        kind: 'durable-question',
        questionId: question.id,
        promptPreview: question.prompt.slice(0, WORKFLOW_QUESTION_PREVIEW_LENGTH),
      });
    }
    const planId = state.workflow?.planId;
    if (!planId) return;
    const approvalReady =
      state.approval === 'pending' ||
      state.approval === 'rejected' ||
      (state.approval === 'approved' &&
        state.goal?.status === 'preparing' &&
        state.goal.planId === planId);
    const question =
      state.blockingDecisions?.[0] ?? (approvalReady ? undefined : state.pendingDecisions?.[0]);
    const presentationId = state.presentationId;
    const sharedApproval = state.questions?.some(
      ({ subject }) =>
        subject.kind === 'plan-approval' &&
        subject.planId === planId &&
        subject.presentationId === presentationId,
    );
    const data: WorkflowChatRequest | undefined = question
      ? {
          kind: 'question',
          planId,
          decisionId: question.id,
          promptPreview: question.prompt.slice(0, WORKFLOW_QUESTION_PREVIEW_LENGTH),
        }
      : presentationId && approvalReady && !sharedApproval
        ? { kind: 'approval', planId, presentationId }
        : undefined;
    if (!data) return;
    const key =
      data.kind === 'question'
        ? [planId, question?.id, question?.prompt]
        : [planId, presentationId];
    const id = `workflow-${createHash('sha256').update(JSON.stringify(key)).digest('hex')}`;
    await appendWorkflowRequest(paseo, agentId, id, data);
  }

  async function appendWorkflowRequest(
    paseo: PaseoApi,
    agentId: string,
    id: string,
    data: WorkflowChatRequest,
  ) {
    const emitted = chatRequests.get(agentId) ?? new Set<string>();
    chatRequests.set(agentId, emitted);
    if (emitted.has(id)) return;
    emitted.add(id);
    const timeline = paseo.agents.ref(agentId).timeline;
    try {
      const { entries } = await timeline.refetch({ direction: 'tail', limit: 50 });
      if (!entries.some(({ item }) => item.type === 'plugin' && item.id === id))
        await timeline.append({ type: 'plugin', kind: WORKFLOW_CHAT_KIND, version: 1, data, id });
    } catch {
      emitted.delete(id);
    }
  }
  const diagnosticEndpoint = process.env.LTCOOK_RUNTIME_API_URL;
  const diagnosticToken = process.env.LTCOOK_RUNTIME_USER_TOKEN;
  const reportPaseo =
    diagnosticEndpoint && diagnosticToken
      ? createPaseoDiagnosticReporter(diagnosticEndpoint, diagnosticToken)
      : undefined;
  server.handle(globalInstructionAuditRpc, async (input) =>
    globalInstructionAuditRpc.output.parse(
      await runtimeJson('/v1/instruction-audit/global', input, undefined, 30_000),
    ),
  );
  server.handle(instructionAuditRpc, async (input) =>
    auditStatusSchema.parse(await runtimeJson('/v1/instruction-audit/command', input)),
  );
  server.handle(auditSourceRpc, async (input) =>
    auditSourceRpc.output.parse(await runtimeJson('/v1/instruction-audit/source', input)),
  );
  server.handle(auditReportRpc, async (input) =>
    auditReportRpc.output.parse(await runtimeJson('/v1/instruction-audit/report', input)),
  );
  server.handle(instructionAuditSubscription, async (input, { push, signal }) => {
    const { endpoint, headers } = runtimeConfig();
    const response = await fetch(endpoint + '/v1/instruction-audit/observe', {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
      signal: signal as NonNullable<Parameters<typeof fetch>[1]>['signal'],
    });
    if (!response.ok || !response.body)
      throw new Error('Could not observe Instruction Audit in this workspace.');
    const stream = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    try {
      while (!signal.aborted) {
        const { value, done } = await stream.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) if (line) push(auditStatusSchema.parse(JSON.parse(line)));
        if (pending.length > 1_048_576) throw new Error('Invalid Instruction Audit status stream.');
      }
    } finally {
      await stream.cancel().catch(() => undefined);
    }
  });
  server.handle(workspaceActivityRpc, async (input) =>
    workspaceActivityRpc.output.parse(await runtimeJson('/v1/activity/workspace-touch', input)),
  );
  server.handle(workspaceServicesRpc, async (input) =>
    workspaceServicesRpc.output.parse(await runtimeJson('/v1/activity/workspace-services', input)),
  );
  server.handle(activityToggleRpc, async (input) =>
    activityToggleRpc.output.parse(await runtimeJson('/v1/activity/toggle', input)),
  );
  server.handle(activityArchiveSubagentsRpc, async (input, { paseo }) => {
    const parent = (await paseo.agents.ref(input.parentAgentId).refresh())?.agent;
    if (
      !parent ||
      parent.id !== input.parentAgentId ||
      parent.archivedAt ||
      !managedSessionHint(parent) ||
      parent.workspaceId !== input.workspaceId
    ) {
      throw new Error('Refresh Activity and select the managed Team Leader to archive subagents.');
    }
    const workspace = await paseo.workspaces.ref(input.workspaceId).refresh();
    if (!workspace || workspace.internal || workspace.archivingAt) {
      throw new Error('The selected Paseo workspace is unavailable.');
    }
    return activityArchiveSubagentsRpc.output.parse(
      await runtimeJson('/v1/activity/subagent-lifecycle/archive', input, undefined, 30_000),
    );
  });
  server.handle(bugHunterSubscription, (input, { paseo, signal, push }) =>
    observeBugHunter(paseo, input, signal, push, async () =>
      bugHunterDetailsSchema.parse(await runtimeJson('/v1/activity/bughunter', {}, signal)),
    ),
  );
  server.handle(bugScanRunRpc, async (input) =>
    bugScanRunRpc.output.parse(await runtimeJson('/v1/activity/bugscan', input)),
  );
  server.handle(
    repositoryQueryWorkspaceSubscription,
    async ({ workspaceId }, { paseo, signal, push }) => {
      const workspaceRoot = await repositoryWorkspaceRoot(paseo, workspaceId);
      if (signal.aborted) return;
      if (!workspaceRoot) {
        await push(null);
        return;
      }
      const { endpoint, headers } = runtimeConfig();
      const opening = new AbortController();
      const timeout = setTimeout(() => opening.abort(), 5_000);
      let cancelReader: (() => Promise<void>) | undefined;
      try {
        const response = await fetch(`${endpoint}/v1/activity/repository-query-workspace`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ workspaceId, workspaceRoot }),
          signal: AbortSignal.any([signal, opening.signal]) as NonNullable<
            Parameters<typeof fetch>[1]
          >['signal'],
        });
        if (!response.ok || !response.body)
          throw new Error('The repository workspace is unavailable.');
        const reader = response.body.getReader();
        cancelReader = () => reader.cancel();
        const decoder = new TextDecoder();
        let scopeLine = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) throw new Error('The repository workspace did not return its scope.');
          scopeLine += decoder.decode(value, { stream: true });
          const end = scopeLine.indexOf('\n');
          if (scopeLine.length > 65_536)
            throw new Error('The repository workspace scope is too large.');
          if (end < 0) continue;
          clearTimeout(timeout);
          if (signal.aborted) return;
          const scope = repositoryQueryWorkspaceSubscription.event.parse(
            JSON.parse(scopeLine.slice(0, end)),
          );
          await push(scope);
          // > The response stays open solely to own the indexing lease.
          if (scope) await reader.read();
          return;
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        clearTimeout(timeout);
        await cancelReader?.().catch(() => undefined);
      }
    },
  );
  server.handle(repositoryQuerySubscription, async (input, { paseo, signal, push }) => {
    let binding:
      { workspaceRoot: string } | { sessionId: string | undefined; workspaceRoot?: string };
    if ('workspaceId' in input) {
      const workspaceRoot = await repositoryWorkspaceRoot(paseo, input.workspaceId);
      if (!workspaceRoot) throw new Error('The repository workspace is unavailable.');
      binding = { workspaceRoot };
    } else {
      const agent = (await paseo.agents.ref(input.agentId).refresh())?.agent;
      if (!agent?.cwd || agent.archivedAt) throw new Error('The conversation is unavailable.');
      binding = {
        sessionId: managedSessionHint(agent),
        workspaceRoot: agent.cwd,
      };
    }
    if (signal.aborted) return;
    const result = repositoryQuerySubscription.event.parse(
      await runtimeJson('/v1/activity/repository-query', { ...input, ...binding }, signal, 125_000),
    );
    if (signal.aborted) return;
    if (
      'workspaceId' in input &&
      'workspaceRoot' in binding &&
      (await repositoryWorkspaceRoot(paseo, input.workspaceId)) !== binding.workspaceRoot
    ) {
      throw new Error('The repository workspace changed. Reopen Query Repo.');
    }
    if (!signal.aborted) await push(result);
  });
  server.handle(sessionWorktreesSubscription, async ({ agentId }, { paseo, signal, push }) => {
    const reference = paseo.agents.ref(agentId);
    let retry = 250;
    while (!signal.aborted) {
      const attempt = new AbortController();
      const deadline = setTimeout(() => attempt.abort(), 5000);
      let cancelReader: (() => Promise<void>) | undefined;
      try {
        const agent = (await reference.refresh())?.agent;
        if (!agent?.cwd || agent.archivedAt)
          throw new Error('The Changes conversation is unavailable.');
        if (signal.aborted) return;
        const { endpoint, headers } = runtimeConfig();
        const response = await fetch(`${endpoint}/v1/session/worktrees`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            nativeAgentId: agentId,
            workspaceRoot: agent.cwd,
            sessionId: managedSessionHint(agent),
            observe: true,
          }),
          signal: AbortSignal.any([signal, attempt.signal]) as NonNullable<
            Parameters<typeof fetch>[1]
          >['signal'],
        });
        if (!response.ok || !response.body) throw new Error('Worktree observation failed.');
        const reader = response.body.getReader();
        cancelReader = () => reader.cancel();
        const decoder = new TextDecoder();
        let pending = '';
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const frames = pending.split('\n');
          pending = frames.pop() ?? '';
          if (pending.length > 1_048_576 || frames.some((frame) => frame.length > 1_048_576))
            throw new Error('Worktree observation exceeded its frame limit.');
          for (const frame of frames) {
            const snapshot = SessionWorktreesSchema.parse(JSON.parse(frame));
            if (snapshot.agentId !== agentId)
              throw new Error('Worktree observation returned a different conversation.');
            clearTimeout(deadline);
            if (signal.aborted) return;
            retry = 250;
            await push(
              snapshot.resolution.kind === 'unavailable'
                ? { kind: 'unavailable' }
                : { kind: 'snapshot', snapshot },
            );
          }
        }
      } catch {
        if (signal.aborted) return;
      } finally {
        clearTimeout(deadline);
        attempt.abort();
        await cancelReader?.().catch(() => undefined);
      }
      if (signal.aborted) return;
      await push({ kind: 'unavailable' });
      await delay(retry, undefined, { signal }).catch(() => undefined);
      retry = Math.min(retry * 2, 4000);
    }
  });
  server.handle(activitySkillDocumentRpc, ({ agentId, ...input }, { paseo }) =>
    readSkillDocument(paseo.agents.ref(agentId), input, (agent) =>
      registeredSkills(agent, AbortSignal.timeout(5000)),
    ),
  );
  server.handle(activityToolCallRpc, async (input, { paseo }) => {
    if (!(await activityWorkspaceAvailable(paseo, input.workspaceId))) {
      return { kind: 'unavailable' as const };
    }
    return readToolCallDetails(paseo.agents.ref(input.agentId), input, async (address) => {
      const { endpoint, headers } = runtimeConfig();
      const response = await fetch(`${endpoint}/v1/tool-output-compression`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'read', ...address }),
        signal: AbortSignal.timeout(3000) as NonNullable<Parameters<typeof fetch>[1]>['signal'],
      });
      if (!response.ok) return;
      return ToolOutputCompressionDetailsSchema.safeParse(await response.json()).data;
    });
  });
  server.handle(activityHistoryPageRpc, (input, { paseo }) =>
    readActivityHistoryPage(paseo, input),
  );
  server.handle(activityHistorySearch, (input, { paseo, signal, push }) =>
    observeActivityHistorySearch(paseo, input, signal, push),
  );
  server.handle(activitySubscription, ({ agentId, reviewWorktree }, { paseo, signal, push }) =>
    observeActivity(
      paseo,
      agentId,
      signal,
      push,
      async (agent, observerSignal, timelineEpoch) => {
        const sessionId = managedSessionHint(agent);
        const { endpoint, headers } = runtimeConfig();
        const [response, lifecycle] = await Promise.all([
          fetch(`${endpoint}/v1/activity/services`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              nativeAgentId: agent.id,
              workspaceRoot: agent.cwd,
              sessionId,
              timelineEpoch,
              reviewWorktree,
            }),
            signal: AbortSignal.any([observerSignal, AbortSignal.timeout(5000)]) as NonNullable<
              Parameters<typeof fetch>[1]
            >['signal'],
          }).catch(() => undefined),
          sessionId && agent.workspaceId
            ? runtimeJson(
                '/v1/activity/subagent-lifecycle/list',
                { parentAgentId: agent.id, workspaceId: agent.workspaceId },
                observerSignal,
              ).catch(() => undefined)
            : undefined,
        ]);
        const parsed = activityServices.safeParse(
          response?.ok ? await response.json().catch(() => undefined) : undefined,
        );
        const services = parsed.success ? parsed.data : undefined;
        const subagentLifecycle = subagentLifecycleResponse.safeParse(lifecycle);
        const workspace = services?.workspace;
        const delivery = services?.lastDelivered;
        const source = delivery?.sourceAgentId
          ? (
              await paseo.agents
                .ref(delivery.sourceAgentId)
                .refresh()
                .catch(() => null)
            )?.agent.title
          : undefined;
        return {
          task: services?.task,
          subagentLifecycle: subagentLifecycle.success ? subagentLifecycle.data : undefined,
          providerSubagents: (services?.subagents ?? [])
            .filter((child) => child.parentAgentId === agent.id && !child.parentSubagentId)
            .map((child) => ({
              id: child.id,
              name: child.title || child.provider,
              worktree: child.cwd
                ? { id: child.cwd, name: path.basename(child.cwd) || child.cwd, path: child.cwd }
                : null,
              status:
                child.status === 'completed' || child.status === 'canceled'
                  ? 'finished'
                  : child.status,
              updatedAt: observedTimestamp(child.updatedAt),
              context: null,
              tools: null,
              skills: null,
              canOpenConversation: false,
            })),
          rag: {
            worktree: workspace
              ? {
                  id: workspace.identity,
                  name: path.basename(workspace.root),
                  path: workspace.root,
                }
              : null,
            provider: 'ColGREP',
            indexingEnabled: services?.rag.indexingEnabled ?? null,
            availability: services?.rag.availability ?? 'unknown',
            activity: services?.rag.activity ?? 'unknown',
            publishedAt: services?.rag.publishedAt,
            lastCheckedAt: services?.rag.lastCheckedAt,
            lastQueriedAt: services?.rag.lastQueriedAt,
            retryAt: services?.rag.retryAt,
            ...(services?.rag.diagnostic ? { diagnostic: services.rag.diagnostic } : {}),
          },
          lastHandoff: delivery
            ? {
                at: observedTimestamp(delivery.deliveredAt),
                bytes: delivery.bytes,
                sourceName: source ?? null,
                aab: delivery.aab,
              }
            : null,
        };
      },
      registeredSkills,
      reportPaseo,
    ),
  );

  server.handle(pastedTextSearchRpc, async () => ({ items: [] }));
  server.handle(discardPastedTextRpc, async ({ id }) => {
    await runtimeJson('/v1/session-memory/paste', { discard: id });
    return {};
  });
  server.handle(pastedTextRpc, async ({ query }) => {
    if (!query.trim()) return { items: [] };
    const item = PluginAttachmentItemSchema.parse(
      await runtimeJson('/v1/session-memory/paste', { text: query }),
    );
    return { items: [item] };
  });
  const observeMemory = (
    agent: { id: string; provider: string; metadata: Record<string, unknown> },
    event: Record<string, unknown> = {},
  ) => {
    if (
      agent.metadata[BUG_HUNTER_AGENT_METADATA] === true ||
      !['ltcook', 'pi', 'codex'].includes(agent.provider)
    )
      return Promise.resolve(undefined);
    return runtimeJson('/v1/session-memory/observe', { nativeAgentId: agent.id, ...event }).catch(
      () => undefined,
    );
  };
  const cleanup = [
    server.addHook('agent.turn.before', async ({ agent, turnId }) => {
      if (agent.metadata[BUG_HUNTER_AGENT_METADATA] === true) return;
      void observeMemory(agent, { turnId, outcome: 'running' });
    }),
    server.addHook('agent.turn.after', async ({ agent, turnId, outcome }, { paseo, signal }) => {
      if (agent.metadata[BUG_HUNTER_AGENT_METADATA] === true) return;
      await observeMemory(agent, { turnId, outcome: outcome.kind });
      if (
        !turnId ||
        !agent.workspaceId ||
        !['ltcook', 'pi', 'codex'].includes(agent.provider) ||
        signal.aborted
      ) {
        return;
      }
      try {
        const handle = paseo.agents.ref(agent.id);
        const timeline = handle.timeline;
        const page = await observePaseoTimeline(
          timeline,
          { direction: 'tail', projection: 'canonical', limit: 48 },
          reportPaseo,
          { signal },
        );
        if (!page.agent || page.agent.archivedAt || page.error || page.reset || signal.aborted) {
          return;
        }
        const skills = await readTurnSkills(
          page.agent,
          handle,
          { epoch: page.epoch, turnId, tail: page },
          signal,
          registeredSkills,
        );
        if (signal.aborted || !skills.length) return;
        const markerId = `${TURN_SKILLS_TIMELINE_KIND}:${turnId}`;
        const data = { skills };
        if (
          page.entries.some(({ item }) => {
            if (
              item.type !== 'plugin' ||
              item.id !== markerId ||
              item.kind !== TURN_SKILLS_TIMELINE_KIND
            ) {
              return false;
            }
            const marker = TurnSkillsTimelineSchema.safeParse(item.data);
            return marker.success && JSON.stringify(marker.data) === JSON.stringify(data);
          })
        ) {
          return;
        }
        await timeline.append({
          type: 'plugin',
          id: markerId,
          kind: TURN_SKILLS_TIMELINE_KIND,
          version: 1,
          data,
        });
      } catch {
        // > An unavailable timeline leaves the turn unmarked.
      }
    }),
    server.addHook('agent.close.after', async ({ agent }) => {
      void observeMemory(agent, { closed: true });
    }),
    server.addHook('agent.create.before', async ({ request }) => {
      if (request.config.provider.split('/')[0] !== 'ltcook') return;
      const selection = request.metadata?.['ltcook.team'];
      if (typeof selection !== 'string' || !selection)
        throw new Error('Choose an installed Team before starting LTCook.');
      const selected = ResolvedModelDtoSchema.parse(
        await runtimeJson('/v1/model/resolve', {
          teamSelection: selection,
          workspaceRoot: request.config.cwd,
          alias: request.metadata?.[MODEL_ALIAS_METADATA_KEY],
          reasoning: request.metadata?.[MODEL_REASONING_METADATA_KEY],
        }),
      );
      return {
        ...request,
        config: {
          ...request.config,
          provider: 'ltcook',
          model: `${selected.provider}/${selected.model}`,
          thinkingOptionId: selected.reasoning === 'none' ? 'off' : selected.reasoning,
        },
        metadata: { ...request.metadata, [RESOLVED_MODEL_METADATA_KEY]: selected },
      };
    }),
    server.addHook('agent.open.before', async ({ request }) => {
      if (request.purpose !== 'interactive') return;
      const isLtcook = request.provider === 'ltcook';
      const teamRequestId = request.env.LTCOOK_PASEO_TEAM_RESERVATION || undefined;
      const isManagedPi = request.provider === 'pi' && Boolean(request.labels['ltcook.session']);
      const savedModel =
        isLtcook || isManagedPi
          ? ResolvedModelDtoSchema.safeParse(request.metadata[RESOLVED_MODEL_METADATA_KEY])
          : undefined;
      if (savedModel?.success && savedModel.data.alias === 'medium')
        throw new Error('The saved @medium model alias is now @mid. Start a new Session.');
      const native = request.provider === 'pi' || request.provider === 'codex';
      const freshNative =
        native &&
        request.reason === 'create' &&
        !request.background &&
        !request.labels['ltcook.session'];
      const workspace = { nativeAgentId: request.agentId, workspaceRoot: request.cwd };
      if (
        request.provider === 'pi' &&
        request.background &&
        !isManagedPi &&
        process.env[paseoEvaluationEnvironment.arm] &&
        process.env[paseoEvaluationEnvironment.capture]
      ) {
        // > Only the disposable evaluation daemon supplies the comparison environment.
        return;
      }
      if (request.provider === 'pi') {
        // > Core-owned workers already carry their own bound launch environment.
        if (isManagedPi) {
          if (
            request.env.LTCOOK_NATIVE_AGENT_ID !== request.agentId ||
            request.env.LTCOOK_SESSION_ID !== request.labels['ltcook.session'] ||
            !request.env.LTCOOK_AGENT_API_TOKEN
          )
            throw new Error('The managed Pi launch has no verified runtime identity.');
          return;
        }
        const identity = {
          sessionId: request.agentId,
          leaderAgentId: request.agentId,
          workspaceRoot: request.cwd,
        };
        if (freshNative) {
          const team = TeamSelectionSchema.parse(
            request.metadata[nativeTeamMetadataKey.pi] ?? { kind: 'none' },
          );
          const opened = z
            .object({ sessionId: z.string(), leaderAgentId: z.string() })
            .parse(await runtimeJson('/v1/session/open', { ...identity, teamSelection: team }));
          if (opened.sessionId !== request.agentId || opened.leaderAgentId !== request.agentId)
            throw new Error('LTCook did not confirm the managed Pi binding.');
        } else {
          const policy = z.object({ managed: z.boolean() }).parse(
            await runtimeJson('/v1/workflow/native-policy', {
              ...workspace,
              operation: 'resume',
            }),
          );
          if (!policy.managed)
            throw new Error(
              'This Pi conversation has no managed binding. Start a new managed conversation.',
            );
        }
        const prepared = preparedSession.parse(
          await runtimeJson('/v1/session/prepare', {
            ...identity,
            useNativeModel: true,
            ...(teamRequestId && { teamRequestId }),
          }),
        );
        return {
          ...request,
          env: {
            ...request.env,
            ...prepared.env,
            LTCOOK_RESOLVED_MODEL: '',
            LTCOOK_WORKFLOW_FRESH_PI: freshNative ? request.agentId : '',
          },
          mcpServers: { ...request.mcpServers, ...prepared.mcpServers },
        };
      }
      if (request.provider === 'codex') {
        const policy = z.object({ managed: z.boolean() }).parse(
          await runtimeJson('/v1/workflow/native-policy', {
            ...workspace,
            operation: request.reason === 'create' ? 'create' : 'resume',
          }),
        );
        const create = freshNative && !policy.managed;
        if (create) {
          const team = TeamSelectionSchema.parse(
            request.metadata[nativeTeamMetadataKey.codex] ?? { kind: 'none' },
          );
          const opened = z.object({ sessionId: z.string(), leaderAgentId: z.string() }).parse(
            await runtimeJson('/v1/session/open', {
              workspaceRoot: request.cwd,
              sessionId: request.agentId,
              teamSelection: team,
              codex: { nativeAgentId: request.agentId },
            }),
          );
          if (opened.sessionId !== request.agentId || opened.leaderAgentId !== request.agentId)
            throw new Error('LTCook did not confirm the managed Codex binding.');
        } else if (!policy.managed) {
          throw new Error(
            'This Codex conversation has no managed binding. Start a new managed conversation.',
          );
        }
        const { token, inspectGuidance } = z
          .object({ token: z.string(), inspectGuidance: z.string().optional() })
          .parse(await runtimeJson('/v1/mcp/grant', { ...workspace, provider: 'codex' }));
        const { endpoint } = runtimeConfig();
        return {
          ...request,
          env: {
            ...request.env,
            LTCOOK_WORKSPACE_MCP: WORKSPACE_MCP_SERVER,
            LTCOOK_WORKFLOW_FRESH_CODEX: create ? request.agentId : '',
            LTCOOK_WORKSPACE_INSPECT_GUIDANCE: inspectGuidance ?? '',
            LTCOOK_RUNTIME_USER_TOKEN: '',
            LTCOOK_API_TOKEN: '',
          },
          mcpServers: {
            ...request.mcpServers,
            [WORKSPACE_MCP_SERVER]: {
              type: 'http',
              url: `${endpoint}/mcp`,
              headers: { Authorization: `Bearer ${token}` },
            },
          },
        };
      }
      if (!isLtcook) return;
      const teamSelection = request.metadata['ltcook.team'];
      if (typeof teamSelection !== 'string' || !teamSelection)
        throw new Error(
          'This LTCook conversation has no supported Team identity. Start a new Session.',
        );
      const adopt =
        !teamRequestId &&
        (request.reason === 'create' ||
          request.metadata[workflowAgentMetadataKey] !== request.agentId);
      const identity = {
        sessionId: request.agentId,
        leaderAgentId: request.agentId,
        workspaceRoot: request.cwd,
        ...(adopt && { teamSelection }),
      };
      if (!savedModel?.success || !ModelAliasSchema.safeParse(savedModel.data.alias).success)
        throw new Error(
          'This conversation has no supported saved LTCook model selection. Start a new Session.',
        );
      if (adopt) await runtimeJson('/v1/session/open', identity);
      const prepared = preparedSession.parse(
        await runtimeJson('/v1/session/prepare', {
          ...identity,
          savedModel: savedModel.data,
          ...(teamRequestId && { teamRequestId }),
        }),
      );
      return {
        ...request,
        env: { ...request.env, ...prepared.env },
        mcpServers: { ...request.mcpServers, ...prepared.mcpServers },
      };
    }),
    server.addHook('agent.create.after', async ({ agent }, { paseo }) => {
      if (agent.metadata?.[workflowAgentMetadataKey] === agent.id) return;
      if (agent.provider !== 'ltcook') return;
      await paseo.agents.ref(agent.id).setMetadata({ [workflowAgentMetadataKey]: agent.id });
    }),
    server.addHook('agent.archive.after', async ({ agent }) => {
      if (!['ltcook', 'pi', 'codex'].includes(agent.provider)) return;
      observeMemory(agent, { force: true });
      await runtimeJson('/v1/mcp/revoke', { nativeAgentId: agent.id });
    }),
  ];
  server.handle(activityChangeTeamRpc, async (input, { paseo }) => {
    const current = (await paseo.agents.ref(input.nativeAgentId).refresh())?.agent;
    if (!current || current.id !== input.nativeAgentId)
      throw new Error('The native conversation is unavailable.');
    return activityChangeTeamRpc.output.parse(await runtimeJson('/v1/session/change-team', input));
  });
  server.handle(activityCancelTeamChangeRpc, async (input, { paseo }) => {
    const current = (await paseo.agents.ref(input.nativeAgentId).refresh())?.agent;
    if (!current || current.id !== input.nativeAgentId)
      throw new Error('The native conversation is unavailable.');
    return activityCancelTeamChangeRpc.output.parse(
      await runtimeJson('/v1/session/cancel-team-change', input),
    );
  });
  server.handle(activityTeamRpc, async ({ agentId }, { paseo }) => {
    const current = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!current || current.id !== agentId) return null;
    return activityTeamRpc.output.parse(
      await runtimeJson('/v1/session/team-context', { nativeAgentId: agentId }),
    );
  });
  server.handle(teamCatalog, async () =>
    TeamCatalogResponseSchema.parse(await runtimeJson('/v1/team/catalog', {})),
  );
  server.handle(catalogSnapshotRpc, async (input) =>
    catalogSnapshotRpc.output.parse(await runtimeJson('/v1/catalog/snapshot', input)),
  );
  server.handle(catalogDetailRpc, async (input) =>
    catalogDetailRpc.output.parse(await runtimeJson('/v1/catalog/detail', input)),
  );
  server.handle(modelCatalog, async (input) =>
    ModelCatalogResponseSchema.parse(await runtimeJson('/v1/model/catalog', input)),
  );
  server.handle(modelAliasSettingsRead, async (input, { paseo }) => {
    const workspaceRoot = input.workspaceId
      ? await repositoryWorkspaceRoot(paseo, input.workspaceId)
      : undefined;
    if (input.workspaceId && !workspaceRoot)
      throw new Error('The selected Paseo workspace is unavailable.');
    return ModelAliasSettingsResponseSchema.parse(
      await runtimeJson('/v1/model/aliases/read', { ...(workspaceRoot ? { workspaceRoot } : {}) }),
    );
  });
  server.handle(modelAliasSettingsEdit, async (input) =>
    ModelAliasSettingsResponseSchema.parse(await runtimeJson('/v1/model/aliases/edit', input)),
  );
  server.handle(sessionList, async (input, { paseo }) => listSessions(input, paseo));
  server.handle(evalsDiagnostics, async (input) => {
    const { endpoint, headers } = runtimeConfig();
    const routes = {
      start: '/v1/evals/start',
      list: '/v1/evals/list',
      status: '/v1/evals/status',
      report: '/v1/evals/report',
      cancel: '/v1/evals/cancel',
      delete: '/v1/evals/delete',
    };
    const { response, detail } = await runtimeRequest(endpoint, headers, routes[input.action], {
      ...(input.setup ? { setup: input.setup } : {}),
      ...(input.staticOnly !== undefined ? { staticOnly: input.staticOnly } : {}),
      ...(input.deterministicOnly !== undefined
        ? { deterministicOnly: input.deterministicOnly }
        : {}),
      ...(input.repetitions !== undefined ? { repetitions: input.repetitions } : {}),
      ...(input.scenario ? { scenario: input.scenario } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.preset ? { preset: input.preset } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.after !== undefined ? { after: input.after } : {}),
    });
    if (!response.ok)
      throw new Error(`Agent Evals diagnostics unavailable (${response.status})${detail}`);
    return response.json();
  });
  server.handle(teamDetail, async (input, { paseo }) => {
    const { response, detail, payload } = await runtimeSnapshot(
      input.sessionId,
      paseo,
      input.leaderAgentId,
    );
    if (
      response.status === 404 &&
      payload &&
      typeof payload === 'object' &&
      'code' in payload &&
      payload.code === 'SESSION_NOT_FOUND'
    )
      return null;
    if (!response.ok)
      throw new Error(`LTCook team detail unavailable (${response.status})${detail}`);
    return panelDetail(PanelDetailSourceSchema.parse(await response.json()), input.target);
  });
  server.handle(teamSnapshot, async (input, { paseo }) => {
    const { response, detail, payload } = await runtimeSnapshot(
      input.sessionId,
      paseo,
      input.leaderAgentId,
    );
    if (
      response.status === 404 &&
      payload &&
      typeof payload === 'object' &&
      'code' in payload &&
      payload.code === 'SESSION_NOT_FOUND'
    ) {
      return null;
    }
    if (!response.ok)
      throw new Error(`LTCook team snapshot unavailable (${response.status})${detail}`);
    const snapshot = PanelSnapshotSourceSchema.parse(await response.json());
    return panelSnapshot(snapshot);
  });
  server.handle(workingWorkflowFileRpc, async (input, { paseo }) => {
    const { response } = await runtimeSessionRead(
      '/v1/session/workflow-document',
      { ...input, working: true },
      paseo,
    );
    if (!response.ok) return { kind: 'unavailable' } as const;
    const locator = z
      .object({ file: z.string().min(1) })
      .nullable()
      .parse(await response.json());
    if (!locator) return { kind: 'unavailable' } as const;
    if (input.action === 'locate') return { kind: 'file', file: locator.file } as const;
    if (input.expectedFile !== locator.file) return { kind: 'unavailable' } as const;
    const result = await runtimeJson('/v1/workflow/editor', {
      action: input.action,
      file: locator.file,
      expectedDigest: input.expectedDigest,
    });
    const parsed = workingWorkflowFileRpc.output.safeParse(result);
    return parsed.success ? parsed.data : ({ kind: 'unavailable' } as const);
  });
  server.handle(workflowDocumentRpc, async (input, { paseo }) => {
    if (!input.planId) {
      if (input.document !== 'goal' || !input.goalId || !input.leaderAgentId)
        return { kind: 'unavailable' } as const;
      const { state } = await readWorkflowControl(paseo, input.leaderAgentId);
      if (state.sessionId !== input.sessionId || state.goal?.id !== input.goalId)
        return { kind: 'unavailable' } as const;
      const goal = await readWorkflowGoal(state.sessionId, input.goalId);
      const markdown = goal.presented?.markdown ?? goal.working?.markdown;
      return markdown ? ({ kind: 'local', markdown } as const) : ({ kind: 'unavailable' } as const);
    }
    const { response, detail } = await runtimeSessionRead(
      '/v1/session/workflow-document',
      input,
      paseo,
    );
    if (!response.ok)
      throw new Error(`LTCook workflow document unavailable (${response.status})${detail}`);
    return WorkflowDocumentResultSchema.parse(await response.json());
  });
  server.handle(workflowControlRpc, async ({ agentId, command }, { paseo }) => {
    const identity = await workflowIdentity(paseo, agentId);
    if (!identity) throw new Error('The active conversation has no managed LTCook Session.');
    const confirmed = WorkflowControlStateSchema.parse(
      await runtimeJson('/v1/session/workflow-state', { ...identity, command }),
    );
    if (
      confirmed.leaderAgentId !== identity.nativeAgentId ||
      confirmed.sessionId !== identity.sessionId
    )
      throw new Error('The active LTCook Session binding changed.');
    return confirmed;
  });
  server.handle(workflowChatRpc, async ({ agentId, reply }, { paseo }) => {
    const identity = await workflowIdentity(paseo, agentId);
    if (!identity) throw new Error('The active conversation has no managed LTCook Session.');
    return WorkflowChatResultSchema.parse(
      await runtimeJson('/v1/session/workflow-state', { ...identity, reply }),
    );
  });
  server.handle(codexPermissionsRpc, async ({ agentId }, { paseo }) => {
    const { identity } = await readWorkflowControl(paseo, agentId);
    const current = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (
      current?.provider !== 'codex' ||
      current.archivedAt ||
      current.id !== identity.nativeAgentId ||
      current.cwd !== identity.workspaceRoot
    )
      return {};
    const report = codexPermissionsRpc.output.safeParse(
      current.runtimeInfo?.extra?.ltcookCodexPermissions,
    );
    return report.success ? report.data : {};
  });
  server.handle(workflowReviewRpc, async ({ agentId, planId }, { paseo }) => {
    const { state } = await readWorkflowControl(paseo, agentId);
    if (state.workflow?.planId !== planId)
      throw new Error(
        'The active Plan changed. Refresh the workflow and open the current revision.',
      );
    const { sessionId } = state;
    const planResult = await runtimeJson('/v1/command', {
      sessionId,
      command: { type: 'planning.show', planId },
    });
    const { stage, presentationId, presented } = z
      .object({
        value: z.object({
          stage: z.enum(['awaiting-approval', 'approved', 'rejected']),
          presentationId: z.string(),
          presented: z.object({
            id: z.string(),
            revision: z.string(),
            markdown: z.string(),
            passSpecs: z.unknown(),
            goal: z.object({ id: z.string(), revision: z.string() }).optional(),
            scope: z
              .object({ revision: z.string(), questionId: z.string(), tree: z.string() })
              .optional(),
          }),
        }),
      })
      .parse(planResult).value;
    if (presented.id !== presentationId) throw new Error('The stored Plan presentation changed.');
    const goalId =
      presented.goal?.id ?? (state.goal?.planId === planId ? state.goal.id : undefined);
    const goal = goalId ? await readWorkflowGoal(sessionId, goalId) : undefined;
    if (presented.goal && goal?.presented?.revision !== presented.goal.revision)
      throw new Error('The Goal changed after Plan presentation. Refresh the workflow.');
    return workflowReviewRpc.output.parse({
      planId,
      stage,
      presentationId,
      revision: presented.revision,
      markdown: formatPresentedPlan(presented),
      passSpecs: presented.passSpecs,
      blockingDecisions: state.blockingDecisions,
      ...(goal?.presented && {
        goal: {
          id: goal.id,
          title: goal.title,
          ...goal.presented,
          version: goal.version,
          approved: goal.approvedRevision === goal.presented.revision,
        },
      }),
    });
  });
  server.handle(workflowStateSubscription, async ({ agentId }, { paseo, signal, push }) => {
    let retry = 250;
    while (!signal.aborted) {
      const attempt = new AbortController();
      const deadline = setTimeout(() => attempt.abort(), 5000);
      let cancelReader: (() => Promise<void>) | undefined;
      try {
        const identity = await workflowIdentity(paseo, agentId);
        if (!identity) throw new Error('Workflow binding unavailable.');
        const { endpoint, headers } = runtimeConfig();
        const response = await fetch(`${endpoint}/v1/session/workflow-state`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...identity, observe: true }),
          signal: AbortSignal.any([signal, attempt.signal]) as NonNullable<
            Parameters<typeof fetch>[1]
          >['signal'],
        });
        if (!response.ok || !response.body) throw new Error('Workflow observation unavailable.');
        const reader = response.body.getReader();
        cancelReader = () => reader.cancel();
        const decoder = new TextDecoder();
        let pending = '';
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const frames = pending.split('\n');
          pending = frames.pop() ?? '';
          if (pending.length > 1_048_576 || frames.some((frame) => frame.length > 1_048_576))
            throw new Error('Workflow observation exceeded its frame limit.');
          for (const payload of frames) {
            const event = workflowStateSubscription.event.parse(JSON.parse(payload));
            if (
              event.kind === 'snapshot' &&
              (event.snapshot.leaderAgentId !== agentId ||
                event.snapshot.sessionId !== identity.sessionId)
            )
              throw new Error('Workflow observation returned a different Session.');
            clearTimeout(deadline);
            retry = 250;
            if (!signal.aborted) await push(event);
            if (!signal.aborted && event.kind === 'snapshot')
              await publishWorkflowRequest(paseo, agentId, event.snapshot);
          }
        }
      } catch {
        if (signal.aborted) return;
      } finally {
        clearTimeout(deadline);
        attempt.abort();
        await cancelReader?.().catch(() => undefined);
      }
      if (signal.aborted) return;
      await push({ kind: 'unavailable' });
      await delay(retry, undefined, { signal }).catch(() => undefined);
      retry = Math.min(retry * 2, 4000);
    }
  });
  server.handle(openSession, async (input, { paseo }) => {
    if (!input.newSession) {
      const existing = await listSessions(
        { workspaceRoot: input.workspaceRoot, teamSelection: input.teamSelection },
        paseo,
      );
      const selected = input.leaderAgentId
        ? existing.sessions.find((session) => session.leaderAgentId === input.leaderAgentId)
        : existing.sessions.find((session) => session.leaderAgentId && !session.blocker);
      if (selected?.leaderAgentId && !selected.blocker)
        return {
          sessionId: selected.sessionId,
          workspaceRoot: selected.workspaceRoot,
          leaderAgentId: selected.leaderAgentId,
        };
      const blocked = selected ?? existing.sessions.find((session) => session.blocker);
      if (blocked)
        throw new Error(
          `${blocked.blocker ?? 'Requested Leader is unavailable.'} Use New Session only to start a separate conversation.`,
        );
      if (input.leaderAgentId)
        throw new Error('Requested Leader is unavailable in this Workspace and Team.');
    }
    const catalog = TeamCatalogResponseSchema.parse(await runtimeJson('/v1/team/catalog', {}));
    const team = catalog.teams.find(
      (team) => team.selection === input.teamSelection && team.status === 'installed',
    );
    if (!team) throw new Error('Choose an installed Team.');
    const available = await paseo.providers.listModels('ltcook');
    const model = available.models?.find((model) => model.isDefault) ?? available.models?.[0];
    if (available.error || !model)
      throw new Error('Configure an available LTCook model in Paseo before starting a Session.');
    const agentId = crypto.randomUUID();
    const leader = await paseo.agents.create({
      agentId,
      idempotencyKey: agentId,
      cwd: input.workspaceRoot,
      config: { provider: `ltcook/${model.id}` },
      title: `${path.basename(input.workspaceRoot)} · ${team.name}`,
      metadata: { 'ltcook.team': team.selection },
    });
    return { sessionId: leader.id, leaderAgentId: leader.id, workspaceRoot: input.workspaceRoot };
  });
  return () => cleanup.forEach((dispose) => dispose());
}
