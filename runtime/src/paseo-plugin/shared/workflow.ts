import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import { z } from 'zod';
import { canonicalModeId, modeIdPattern } from './mode-selection.js';

const pullRequestUrl = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;
const commentUrl =
  /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*#issuecomment-[1-9]\d*$/;
const published = z.object({
  kind: z.literal('published'),
  url: z.string().regex(commentUrl),
  parts: z.array(z.string().regex(commentUrl)).optional(),
});
const unavailable = z.object({ kind: z.literal('unavailable') });
const tasksScopeId = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();
const documentLink = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }),
  published,
  unavailable,
]);

export const WorkflowSnapshotSchema = z.object({
  planId: z.string(),
  mode: z.enum(['preparation', 'execution', 'complete']),
  phase: z.enum([
    'design',
    'planning',
    'implementation',
    'verification',
    'review',
    'integration',
    'cleanup',
    'complete',
    'blocked',
    'abandoned',
  ]),
  approvalPending: z.boolean(),
  pass: z
    .object({ id: z.string(), title: z.string(), index: z.number(), total: z.number() })
    .optional(),
  progress: z.object({ completed: z.number(), total: z.number() }),
  blockers: z.array(z.string()),
  documents: z.object({
    goal: documentLink.optional(),
    design: documentLink,
    plan: documentLink,
    tasks: documentLink,
  }),
  tasksScopeId,
  pullRequest: z.string().regex(pullRequestUrl).optional(),
  planAnchorPullRequest: z.string().regex(pullRequestUrl).optional(),
});
export type WorkflowSnapshot = z.infer<typeof WorkflowSnapshotSchema>;

export const WorkflowDocumentRequestSchema = z.object({
  sessionId: z.string().min(1),
  leaderAgentId: z.string().min(1).optional(),
  planId: z.string().min(1).optional(),
  goalId: z.string().min(1).optional(),
  passId: z.string().min(1).optional(),
  document: z.enum(['goal', 'design', 'plan', 'tasks']),
  tasksScopeId,
});
export const WorkflowDocumentResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), markdown: z.string() }),
  published,
  unavailable,
]);
export const workflowDocumentRpc = defineRpc({
  name: 'ltcook.team.workflow-document',
  input: WorkflowDocumentRequestSchema,
  output: WorkflowDocumentResultSchema,
});

export const workingWorkflowFileRpc = defineRpc({
  name: 'ltcook.team.working-document',
  input: WorkflowDocumentRequestSchema.required({ leaderAgentId: true }).extend({
    action: z.enum(['locate', 'status', 'review']),
    expectedFile: z.string().min(1).max(4096).optional(),
    expectedDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  output: z.discriminatedUnion('kind', [
    unavailable,
    z.object({ kind: z.literal('file'), file: z.string() }),
    z.object({ kind: z.literal('busy'), reason: z.string() }),
    z.object({ kind: z.literal('conflict') }),
    z.object({
      kind: z.literal('tracked'),
      writable: z.boolean(),
      reviewable: z.boolean(),
      reason: z.string().optional(),
      digest: z.string(),
      diff: z.string(),
      pending: z.number().int().nonnegative(),
      external: z.boolean(),
    }),
  ]),
});
export type WorkingWorkflowFile = z.infer<typeof workingWorkflowFileRpc.output>;

export const workflowAgentMetadataKey = 'ltcook.workflowAgentId';
const workflowId = z.string().min(1);
const codexPermissionValue = z
  .string()
  .regex(/^[a-z0-9._:-]{1,96}$/i)
  .optional();
const codexPermissionSelection = z.object({
  policy: codexPermissionValue,
  reviewer: codexPermissionValue,
  profile: codexPermissionValue,
});
export const codexPermissionsRpc = defineRpc({
  name: 'ltcook.team.codex-permissions',
  input: z.object({ agentId: workflowId }),
  output: z.object({
    observed: codexPermissionSelection
      .extend({
        source: z.enum(['start', 'resume']),
        sandbox: codexPermissionValue,
        parentProfile: codexPermissionValue,
      })
      .optional(),
    turnRequest: codexPermissionSelection.optional(),
  }),
});
export type CodexPermissions = z.infer<typeof codexPermissionsRpc.output>;
const workflowRevision = z.string().regex(/^[a-f0-9]{64}$/);
const controlVersion = z.number().int().nonnegative();
const WorkflowDecisionSchema = z.object({
  id: workflowId,
  category: z.enum(['intent', 'breaking-changes', 'verification', 'other']),
  prompt: z.string().min(1),
});
export type WorkflowDecision = z.infer<typeof WorkflowDecisionSchema>;
const QuestionAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('option'), optionId: workflowId }),
  z.strictObject({ kind: z.literal('text'), text: z.string().trim().min(1).max(4000) }),
]);
const WorkflowQuestionSchema = z.object({
  id: workflowId,
  subject: z.object({
    kind: z.enum([
      'session',
      'design',
      'plan',
      'task',
      'scope',
      'plan-approval',
      'workflow-publication',
    ]),
    planId: workflowId.optional(),
    presentationId: workflowId.optional(),
    followUpId: workflowId.optional(),
  }),
  revision: z.number().int().positive(),
  status: z.enum(['pending', 'answered', 'superseded']),
  prompt: z.string().min(1),
  evidence: z.string().min(1),
  reason: z.string().min(1),
  whyNow: z.string().min(1),
  blocking: z.boolean(),
  options: z.array(z.object({ id: workflowId, label: z.string(), consequence: z.string() })),
  recommendation: z.string().optional(),
  attachment: z.object({ markdown: z.string() }).optional(),
  answer: QuestionAnswerSchema.optional(),
});
export type WorkflowQuestion = z.infer<typeof WorkflowQuestionSchema>;

const WorkflowPassScopeSchema = z.array(
  z.object({
    key: workflowId,
    title: workflowId,
    dependsOn: z.array(workflowId).optional(),
    reviewRequirement: z
      .object({ mode: z.enum(['independent', 'self']), required: z.boolean() })
      .optional(),
    repositories: z.array(
      z.object({
        root: workflowId,
        baseFromPass: workflowId.optional(),
        checkout: z.object({
          kind: z.enum(['create', 'adopt']),
          path: workflowId,
          branch: workflowId,
          startRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
          targetBranch: workflowId,
          signaturesRequired: z.boolean().optional(),
        }),
      }),
    ),
  }),
);

const modeIdSchema = z.string().regex(modeIdPattern);
const modeGoalTarget = { goalId: workflowId, expectedVersion: controlVersion };
const modeActionSchema = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('continue-to-plan'), planId: workflowId }),
  z.strictObject({
    name: z.literal('finish-design'),
    planId: workflowId,
    expectedDigest: workflowRevision,
  }),
  z.strictObject({
    name: z.literal('present-plan'),
    planId: workflowId,
    presentationId: workflowId,
  }),
  z.strictObject({ name: z.literal('pause-goal'), ...modeGoalTarget }),
  z.strictObject({ name: z.literal('resume-goal'), ...modeGoalTarget }),
  z.strictObject({ name: z.literal('complete-goal'), ...modeGoalTarget }),
]);
export const SessionModeSchema = modeIdSchema.transform(canonicalModeId);
export const WorkflowControlStateSchema = z.object({
  sessionId: workflowId,
  leaderAgentId: workflowId,
  sessionMode: z.object({ mode: SessionModeSchema, revision: controlVersion }),
  modeCatalog: z.array(z.object({ id: modeIdSchema, name: workflowId })),
  modeSelections: z
    .array(
      z.object({
        id: modeIdSchema,
        name: workflowId,
        available: z.boolean(),
        preparation: z
          .array(z.object({ id: workflowId, title: z.string(), continuesDesign: z.boolean() }))
          .optional(),
      }),
    )
    .optional(),
  modeDocument: z
    .object({
      document: z.enum(['design', 'plan', 'goal']),
      planId: workflowId.optional(),
      goalId: workflowId.optional(),
    })
    .optional(),
  modeActions: z.array(modeActionSchema).optional(),
  nativeAccess: z
    .object({
      kind: z.enum(['read-only', 'checkout-write', 'full-access']),
      reason: z.string(),
    })
    .optional(),
  canContinue: z.boolean().optional(),
  canRevise: z.boolean().optional(),
  presentationId: workflowId.optional(),
  blockingDecisions: z.array(WorkflowDecisionSchema).optional(),
  pendingDecisions: z.array(WorkflowDecisionSchema).optional(),
  questions: z.array(WorkflowQuestionSchema).optional(),
  workflowFollowUps: z
    .array(
      z.object({
        id: workflowId,
        event: z.enum(['design.finished', 'plan.presented']),
        planId: workflowId,
        revision: workflowRevision,
        repository: workflowId.optional(),
        status: z.enum(['pending', 'declined', 'publishing', 'published', 'blocked', 'uncertain']),
        detail: z.string().optional(),
        url: z
          .string()
          .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/[1-9]\d*$/)
          .optional(),
      }),
    )
    .optional(),
  approval: z.enum(['none', 'pending', 'approved', 'rejected', 'revoked']).optional(),
  activePasses: z.array(z.object({ id: workflowId, title: z.string() })).optional(),
  goal: z
    .object({
      id: workflowId,
      title: z.string(),
      version: controlVersion,
      status: z.enum([
        'preparing',
        'pursuing',
        'pausing',
        'paused',
        'blocked',
        'completed',
        'abandoned',
      ]),
      blocker: z.string().optional(),
      planId: workflowId.optional(),
      approvedRevision: workflowRevision.optional(),
      presentedRevision: workflowRevision.optional(),
    })
    .optional(),
  workflow: WorkflowSnapshotSchema.optional(),
});
export type WorkflowControlState = z.infer<typeof WorkflowControlStateSchema>;

export const WORKFLOW_CHAT_KIND = 'workflow-request';
export const WORKFLOW_QUESTION_PREVIEW_LENGTH = 2_000;
export const WorkflowChatSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('durable-question'),
    questionId: workflowId,
    promptPreview: z.string().max(WORKFLOW_QUESTION_PREVIEW_LENGTH),
  }),
  z.object({
    kind: z.literal('question'),
    planId: workflowId,
    decisionId: workflowId,
    promptPreview: z.string().max(WORKFLOW_QUESTION_PREVIEW_LENGTH),
  }),
  z.object({ kind: z.literal('approval'), planId: workflowId, presentationId: workflowId }),
]);
export type WorkflowChatRequest = z.infer<typeof WorkflowChatSchema>;

const focused = z.strictObject({ agentId: workflowId });
export const workflowStateSubscription = defineSubscription({
  name: 'ltcook.session.workflow-state',
  input: focused,
  event: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('snapshot'), snapshot: WorkflowControlStateSchema }),
    z.object({ kind: z.literal('unavailable') }),
  ]),
});

const planConsent = {
  planId: workflowId,
  presentationId: workflowId,
  revision: workflowRevision,
};
const preparation = { title: workflowId, goalId: workflowId.optional() };
export const WorkflowControlCommandSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('workflow.follow-up.retry'),
    followUpId: workflowId,
  }),
  z.strictObject({
    type: z.literal('mode.set'),
    mode: SessionModeSchema,
    expectedRevision: controlVersion,
  }),
  z.strictObject({
    type: z.literal('mode.select'),
    mode: SessionModeSchema,
    expectedRevision: controlVersion,
    planId: workflowId.optional(),
  }),
  z.strictObject({
    type: z.literal('mode.action'),
    expectedRevision: controlVersion,
    action: modeActionSchema,
  }),
  z.strictObject({ type: z.literal('planning.design.start'), ...preparation }),
  z.strictObject({ type: z.literal('planning.start'), ...preparation }),
  z.strictObject({
    type: z.literal('planning.continue'),
    planId: workflowId,
    expectedPresentationId: workflowId.optional(),
  }),
  z.strictObject({
    type: z.literal('question.answer'),
    questionId: workflowId,
    expectedRevision: z.number().int().positive(),
    answer: QuestionAnswerSchema,
  }),
  z.strictObject({
    type: z.literal('decision.answer'),
    planId: workflowId,
    decisionId: workflowId,
    expectedPrompt: workflowId,
    answer: z.string().trim().min(1),
  }),
  z.strictObject({
    type: z.literal('goal.register'),
    title: workflowId,
    markdown: z.string().min(1).optional(),
    planId: workflowId.optional(),
  }),
  z.strictObject({
    type: z.literal('goal.control'),
    goalId: workflowId,
    expectedVersion: controlVersion,
    action: z.enum(['pause', 'resume', 'abandon']),
  }),
  z.strictObject({
    type: z.literal('planning.approve'),
    ...planConsent,
    goal: z
      .strictObject({
        goalId: workflowId,
        revision: workflowRevision,
        expectedVersion: controlVersion,
      })
      .optional(),
  }),
  z.strictObject({ type: z.literal('planning.reject'), ...planConsent }),
  z.strictObject({
    type: z.literal('goal.start'),
    ...planConsent,
    goalId: workflowId,
    expectedVersion: controlVersion,
    goalRevision: workflowRevision,
  }),
]);
export type WorkflowControlCommand = z.infer<typeof WorkflowControlCommandSchema>;
export const workflowControlRpc = defineRpc({
  name: 'ltcook.session.workflow-control',
  input: focused.extend({ command: WorkflowControlCommandSchema.optional() }),
  output: WorkflowControlStateSchema,
});

export const WorkflowChatReplySchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  text: z.string().min(1).max(4000),
});
export const WorkflowChatResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ordinary') }),
  z.object({ kind: z.literal('applied') }),
  z.object({ kind: z.literal('choose'), message: z.string() }),
]);
export const workflowChatRpc = defineRpc({
  name: 'ltcook.session.workflow-chat',
  input: focused.extend({ reply: WorkflowChatReplySchema }),
  output: WorkflowChatResultSchema,
});

const WorkflowGoalEvidenceSchema = z.object({
  passKey: workflowId,
  verification: workflowId,
  result: z.enum(['passed', 'failed', 'inconclusive']),
});
export const WorkflowGoalPursuitSchema = z.object({
  strategy: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('sequential') }),
    z.object({
      kind: z.literal('conditional'),
      branches: z.array(z.object({ passKey: workflowId, when: WorkflowGoalEvidenceSchema })),
    }),
    z.object({
      kind: z.literal('bounded'),
      slots: z.array(workflowId),
      until: WorkflowGoalEvidenceSchema,
    }),
  ]),
  requiredEvidence: z.array(WorkflowGoalEvidenceSchema),
});

export const workflowReviewRpc = defineRpc({
  name: 'ltcook.session.workflow-review',
  input: focused.extend({ planId: workflowId }),
  output: z.object({
    ...planConsent,
    markdown: z.string(),
    passSpecs: WorkflowPassScopeSchema,
    stage: z.enum(['awaiting-approval', 'approved', 'rejected']),
    goal: z
      .object({
        ...WorkflowGoalPursuitSchema.shape,
        id: workflowId,
        title: z.string(),
        revision: workflowRevision,
        markdown: z.string(),
        version: controlVersion,
        approved: z.boolean(),
      })
      .optional(),
    blockingDecisions: z.array(WorkflowDecisionSchema).optional(),
  }),
});
