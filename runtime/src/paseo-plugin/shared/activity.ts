import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import { z } from 'zod';
import { ReviewWorktreeSchema } from './session-worktrees';
import { TeamSelectionSchema } from './team-catalog';

const id = z.string().min(1);
const count = z.number().int().nonnegative();
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);

const contextUsage = z.object({
  usedTokens: count,
  budgetTokens: count.positive(),
  observedAt: timestamp,
  estimated: z.boolean().optional(),
});
const worktree = z.object({
  id,
  name: z.string(),
  path: z.string(),
});
export const ActivityAnchorSchema = z.object({
  epoch: id,
  position: count,
  kind: z.enum(['message', 'tool']),
  id,
  at: timestamp,
  turnId: id.optional(),
});

const toolCallStatus = z.enum(['running', 'success', 'failed', 'cancelled', 'unknown']);
const toolCall = z.object({
  id,
  name: z.string(),
  kind: z.enum(['tool', 'shell']),
  executable: id.optional(),
  description: z.string().optional(),
  preview: z.string().optional(),
  startedAt: timestamp,
  finishedAt: timestamp.optional(),
  durationMs: z.number().nonnegative().optional(),
  status: toolCallStatus,
  target: ActivityAnchorSchema.optional(),
  firstPosition: count.optional(),
  skillId: id.optional(),
  skillDocumentAvailable: z.boolean().optional(),
});
const skillLoad = z.object({
  id,
  name: z.string(),
  description: z.string().optional(),
  preview: z.string().optional(),
  loadedAt: timestamp,
  occurrences: z.array(ActivityAnchorSchema).default([]),
  documentAvailable: z.boolean().optional(),
});
const agentActivity = z.object({
  id,
  workspaceId: id.optional(),
  name: z.string(),
  task: z.string().optional(),
  worktree: worktree.nullable(),
  status: z.enum(['running', 'finished', 'idle', 'waiting', 'failed', 'unknown']),
  updatedAt: timestamp,
  context: contextUsage.nullable(),
  tools: z.array(toolCall).nullable(),
  timelineEpoch: id.optional(),
  skills: z.array(skillLoad).nullable(),
  canOpenConversation: z.boolean(),
});
export const RagIndexActivitySchema = z.enum([
  'idle',
  'queued',
  'indexing',
  'updating',
  'paused',
  'retrying',
  'error',
  'unknown',
]);

const ragStatus = z.object({
  indexingEnabled: z.boolean().nullable(),
  worktree: worktree.nullable(),
  provider: z.string(),
  availability: z.enum(['ready', 'not-ready', 'unavailable', 'unknown']),
  activity: RagIndexActivitySchema,
  diagnostic: z.string().optional(),
  publishedAt: z.string().optional(),
  lastCheckedAt: z.iso.datetime().optional(),
  lastQueriedAt: z.iso.datetime().optional(),
  retryAt: z.string().optional(),
});
const handoff = z.object({
  at: timestamp,
  bytes: count,
  sourceName: z.string().nullable(),
  aab: count,
});
const diagnosticFinding = z.object({
  id,
  code: id,
  component: id,
  source: z.enum(['ltcook', 'paseo']).optional(),
  scope: z.enum(['installation', 'workspace']),
  firstAt: timestamp,
  lastAt: timestamp,
  count,
  status: z.enum(['open', 'recovered']),
  message: z.string(),
  nextAction: z.string(),
  recovery: z.string(),
  huntId: id.optional(),
  coverage: z.enum(['complete', 'incomplete']).optional(),
});

export const bugScanDiagnostics = z.object({
  intake: z.enum(['waiting', 'ready', 'error']),
  lastSuccessfulIntake: timestamp.optional(),
  paseoLastObservedAt: timestamp.optional(),
  intakeError: z.string().optional(),
  blocker: z.string().optional(),
  repairBlocker: z.string().optional(),
  findings: z.array(diagnosticFinding).optional(),
  aggregates: z.array(
    z.object({
      key: id,
      component: id,
      operation: id,
      code: id,
      message: z.string().optional(),
      count,
      threshold: count.optional(),
      firstAt: timestamp,
      lastAt: timestamp,
      minDurationMs: z.number().nonnegative().optional(),
      maxDurationMs: z.number().nonnegative().optional(),
      huntId: id.optional(),
      status: z.enum(['observed', 'below-threshold', 'queued', 'running', 'investigated']),
    }),
  ),
});
export const bugScanActivity = z.object({
  id: z.string().optional(),
  enabled: z.boolean().default(true),
  status: z.enum([
    'idle',
    'queued',
    'running',
    'completed',
    'blocked',
    'failed',
    'paused',
    'budget-exhausted',
    'recovered-before-investigation',
  ]),
  failure: z.string().optional(),
  diagnostics: bugScanDiagnostics.optional(),
  fix: z
    .object({
      id: z.string(),
      status: z.string(),
      failure: z.string().optional(),
      implemented: z.boolean(),
      verified: z.boolean(),
      integrated: z.boolean(),
      installed: z.boolean(),
      recovered: z.boolean(),
    })
    .optional(),
  findings: z.array(
    z.object({
      confidence: z.enum(['demonstrated', 'hypothesis']),
      cause: z.string(),
      remedy: z.string().optional(),
      technicalDebt: z.array(
        z.object({
          problem: z.string(),
          decision: z.enum(['immediate', 'deferred']),
          rationale: z.string(),
        }),
      ),
    }),
  ),
});

const subagentLifecycleStatus = z.object({
  agentId: id,
  name: z.string().optional(),
  lifetime: z.enum(['persistent', 'one-shot', 'reusable']),
  state: z.enum(['available', 'blocked', 'archiving', 'archived', 'external', 'uncertain']),
  canArchive: z.boolean(),
  canArchiveInBulk: z.boolean(),
  blocker: z.string().optional(),
});

export const subagentLifecycleListRequest = z.strictObject({
  parentAgentId: id,
  workspaceId: id,
});
export const subagentLifecycleArchiveRequest = subagentLifecycleListRequest.extend({
  agentIds: z.array(id).min(1).optional(),
});
export const subagentLifecycleResponse = z.object({
  members: z.array(subagentLifecycleStatus),
});
export type SubagentLifecycleStatus = z.infer<typeof subagentLifecycleStatus>;

export const activityArchiveSubagentsRpc = defineRpc({
  name: 'ltcook.activity.archive-subagents',
  input: subagentLifecycleArchiveRequest,
  output: subagentLifecycleResponse,
});

const teamChangeInput = z.strictObject({
  nativeAgentId: id,
  expectedRevision: count,
  requestId: id.max(128),
});
const teamChangeRequest = teamChangeInput.extend({ targetTeam: TeamSelectionSchema });
export const SessionTeamBindingSchema = z.object({
  applied: TeamSelectionSchema,
  revision: count,
  provider: z.discriminatedUnion('supported', [
    z.object({ supported: z.literal(true) }),
    z.object({ supported: z.literal(false), reason: id }),
  ]),
  change: teamChangeRequest
    .extend({
      state: z.enum(['queued', 'applying', 'recovering', 'applied', 'cancelled', 'failed']),
      awaitingRelease: z.literal(true).optional(),
      blockers: z.array(
        z.object({
          reason: id,
          agentId: id.optional(),
          taskId: id.optional(),
          passId: id.optional(),
        }),
      ),
    })
    .optional(),
});
export const activityChangeTeamRpc = defineRpc({
  name: 'ltcook.activity.change-team',
  input: teamChangeRequest,
  output: SessionTeamBindingSchema,
});
export const activityCancelTeamChangeRpc = defineRpc({
  name: 'ltcook.activity.cancel-team-change',
  input: teamChangeInput,
  output: SessionTeamBindingSchema,
});

export const SessionTeamContextSchema = z.object({
  sessionId: id,
  workspaceRoot: z.string(),
  ownerAgentId: id,
  teamId: id.nullable(),
  teamName: id.nullable(),
  teamBinding: SessionTeamBindingSchema,
  work: z.array(z.object({ agentId: id, title: z.string() })),
  members: z.array(
    z.object({
      key: id,
      name: id,
      agentId: id.nullable(),
      roles: z.array(z.string()),
      readOnly: z.boolean(),
      lifetime: z.enum(['persistent', 'temporary']),
      binding: z
        .object({
          state: z.enum(['creating', 'bound', 'missing', 'uncertain', 'closed']),
          blocker: id.optional(),
        })
        .nullish(),
    }),
  ),
  review: z.object({ mode: z.enum(['self', 'independent']), required: z.boolean() }).optional(),
  routing: z.record(z.string(), z.string()).optional(),
  rules: z.array(z.string()),
  blockers: z.array(z.string()),
});
export const activityTeamRpc = defineRpc({
  name: 'ltcook.activity.team',
  input: z.strictObject({ agentId: id }),
  output: SessionTeamContextSchema.nullable(),
});
export type SessionTeamContext = z.infer<typeof SessionTeamContextSchema>;

export const ActivitySnapshotSchema = z.object({
  selectedAgentId: id,
  revision: count,
  capturedAt: timestamp,
  agent: agentActivity,
  subagents: z.array(agentActivity).nullable(),
  subagentLifecycle: subagentLifecycleResponse.optional(),
  rag: ragStatus,
  lastHandoff: handoff.nullable(),
  activityScopeLabel: z.string(),
});

export const activitySubscription = defineSubscription({
  name: 'ltcook.activity',
  input: z.object({ agentId: id, reviewWorktree: ReviewWorktreeSchema.optional() }),
  event: ActivitySnapshotSchema,
});

export const activityToggleRpc = defineRpc({
  name: 'ltcook.activity.toggle',
  input: z.strictObject({ feature: z.enum(['rag-index', 'bughunter']), enabled: z.boolean() }),
  output: z.object({ enabled: z.boolean() }),
});

export const bugScanRunRpc = defineRpc({
  name: 'ltcook.activity.bugscan',
  input: z.strictObject({
    action: z.enum(['run', 'pause', 'resume', 'pause-fix', 'resume-fix']),
    id: id.optional(),
  }),
  output: z.object({ accepted: z.literal(true) }),
});

export const TURN_SKILLS_TIMELINE_KIND = 'turn-skills';
export const TurnSkillsTimelineSchema = z.object({ skills: z.array(skillLoad).min(1) });

export const activitySkillDocumentRpc = defineRpc({
  name: 'ltcook.activity.skill-document',
  input: z.object({
    agentId: id,
    skillId: id,
    occurrence: ActivityAnchorSchema.optional(),
    view: z.enum(['preview', 'full']),
  }),
  output: z.object({ name: id, markdown: z.string() }),
});

const outputLineRange = z
  .tuple([count.positive(), count.positive()])
  .refine(([start, end]) => start <= end)
  .readonly();

export const ToolOutputCompressionDetailsSchema = z.object({
  status: z.enum(['compressed', 'unchanged', 'bypassed', 'fallback', 'failed', 'unsupported']),
  reason: z.string().optional(),
  originalTokens: count.optional(),
  projectedTokens: count.optional(),
  text: z.string().optional(),
  originalText: z.string().optional(),
  confirmation: z.enum(['committed', 'confirmed']).optional(),
  omittedRanges: z.array(outputLineRange).readonly().optional(),
  retention: z.enum(['retained', 'clipped', 'unavailable', 'expired']).optional(),
  metrics: z
    .object({
      model: id,
      reasoning: z.literal('off'),
      latencyMs: z.number().nonnegative(),
      cache: z.enum(['hit', 'miss']),
      extractorTokens: count.optional(),
      avoidedTokens: count.optional(),
    })
    .optional(),
});

const toolCallDetails = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('available'),
    name: id,
    target: ActivityAnchorSchema,
    status: toolCallStatus,
    cwd: z.string().optional(),
    exitCode: z.number().int().optional(),
    incomplete: z.boolean().optional(),
    outputUnavailable: z.boolean().optional(),
    compression: ToolOutputCompressionDetailsSchema.optional(),
    sections: z.array(
      z.object({
        title: id,
        text: z.string(),
        language: z.enum(['bash', 'json', 'diff', 'text']),
      }),
    ),
  }),
  z.object({ kind: z.literal('unavailable') }),
]);

export const activityToolCallRpc = defineRpc({
  name: 'ltcook.activity.tool-call',
  input: z.strictObject({
    workspaceId: id,
    agentId: id,
    occurrence: ActivityAnchorSchema.extend({ kind: z.literal('tool') }),
  }),
  output: toolCallDetails,
});

const historyCursor = z.strictObject({
  epoch: id,
  floor: count,
  through: count,
  before: count.positive(),
});
const historyAddress = z.strictObject({
  workspaceId: id,
  agentId: id,
  cursor: historyCursor.optional(),
});
const historyPage = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('page'),
    epoch: id,
    calls: z.array(toolCall),
    scannedCalls: count,
    next: historyCursor.nullable(),
  }),
  z.object({ kind: z.enum(['unavailable', 'replaced', 'retry']) }),
]);

export const activityHistoryPageRpc = defineRpc({
  name: 'ltcook.activity.history-page',
  input: historyAddress,
  output: historyPage,
});

export const activityHistorySearch = defineSubscription({
  name: 'ltcook.activity.history-search',
  input: historyAddress.extend({ query: z.string().trim().min(1).max(256) }),
  event: z.union([historyPage, z.object({ kind: z.literal('starting'), cursor: historyCursor })]),
});

export type ActivityHistoryCursor = z.infer<typeof historyCursor>;
export type ActivityHistoryPage = z.infer<typeof historyPage>;
export type ActivityHistoryEvent = z.infer<typeof activityHistorySearch.event>;

export type ActivitySnapshot = z.infer<typeof ActivitySnapshotSchema>;
export type AgentActivity = z.infer<typeof agentActivity>;
export type ContextUsage = z.infer<typeof contextUsage>;
export type RagStatus = z.infer<typeof ragStatus>;
export type ActivityAnchor = z.infer<typeof ActivityAnchorSchema>;
export type ToolCall = z.infer<typeof toolCall>;
export type ToolCallDetails = z.infer<typeof toolCallDetails>;
export type ToolOutputCompressionDetails = z.infer<typeof ToolOutputCompressionDetailsSchema>;
export type SkillLoad = z.infer<typeof skillLoad>;
