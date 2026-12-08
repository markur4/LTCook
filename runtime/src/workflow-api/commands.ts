import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { modeIdPattern } from '../paseo-plugin/shared/mode-selection.js';
import { QuestionCommandSchemas } from './questions.js';
import { ScopeCommandSchemas } from './scope.js';

export const WorkStatusSchema = Type.Union([
  Type.Literal('pending'),
  Type.Literal('running'),
  Type.Literal('blocked'),
  Type.Literal('completed'),
  Type.Literal('failed'),
  Type.Literal('cancelled'),
]);
export const TaskPhaseSchema = Type.Union([
  Type.Literal('implementation'),
  Type.Literal('review'),
  Type.Literal('verification'),
  Type.Literal('integration'),
  Type.Literal('cleanup'),
  Type.Literal('integration-fix'),
  Type.Literal('system-fix'),
  Type.Literal('verification-fix'),
  Type.Literal('review-fix'),
]);
export type WorkStatus = Static<typeof WorkStatusSchema>;
export type TaskPhase = Static<typeof TaskPhaseSchema>;

const CoverageSchema = Type.Array(
  Type.Object(
    {
      topic: Type.Union(
        (['intent', 'design', 'scope', 'implementation', 'verification', 'delivery'] as const).map(
          (value) => Type.Literal(value),
        ),
      ),
      disposition: Type.Union(
        (['Resolved', 'Defaulted', 'Unresolved', 'Not applicable'] as const).map((value) =>
          Type.Literal(value),
        ),
      ),
      detail: Type.String(),
      evidence: Type.Optional(
        Type.Union([
          Type.Object(
            {
              kind: Type.Union([Type.Literal('repository'), Type.Literal('standing-policy')]),
              reference: Type.String({ minLength: 1 }),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            { kind: Type.Literal('user-answer'), questionId: Type.String({ minLength: 1 }) },
            { additionalProperties: false },
          ),
        ]),
      ),
    },
    { additionalProperties: false },
  ),
);
const ApprovalScopeSchema = Type.Object(
  {
    action: Type.String({ minLength: 1 }),
    resourceId: Type.String({ minLength: 1 }),
    revision: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
const VerificationResultSchema = Type.Union([
  Type.Literal('passed'),
  Type.Literal('failed'),
  Type.Literal('inconclusive'),
]);
const VerificationEntrySchema = Type.Object(
  {
    requirement: Type.String({ minLength: 1 }),
    result: VerificationResultSchema,
    evidence: Type.String({ minLength: 1 }),
    goalObservation: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);
export const SessionModeSchema = Type.String({ pattern: modeIdPattern.source });
export type SessionMode = Static<typeof SessionModeSchema>;

const planContext = { planId: Type.String({ minLength: 1 }) };
const PassCheckoutIntentSchema = Type.Object(
  {
    kind: Type.Union([Type.Literal('create'), Type.Literal('adopt')]),
    path: Type.String({ minLength: 1 }),
    branch: Type.String({ minLength: 1 }),
    startRevision: Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' }),
    targetBranch: Type.String({ minLength: 1 }),
    signaturesRequired: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type PassCheckoutIntent = Static<typeof PassCheckoutIntentSchema>;
const MinimumString = Type.String({ minLength: 1 });
const PlanRevisionSchema = Type.String({ pattern: '^[a-f0-9]{64}$' });
const GoalEvidenceSchema = Type.Object(
  { passKey: MinimumString, verification: MinimumString, result: VerificationResultSchema },
  { additionalProperties: false },
);
const GoalStrategySchema = Type.Union([
  Type.Object({ kind: Type.Literal('sequential') }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal('conditional'),
      branches: Type.Array(
        Type.Object(
          { passKey: MinimumString, when: GoalEvidenceSchema },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('bounded'),
      slots: Type.Array(MinimumString, { minItems: 1, uniqueItems: true }),
      until: GoalEvidenceSchema,
    },
    { additionalProperties: false },
  ),
]);
export type GoalEvidence = Static<typeof GoalEvidenceSchema>;
export type GoalStrategy = Static<typeof GoalStrategySchema>;
const goalContext = { goalId: MinimumString, expectedVersion: Type.Integer({ minimum: 1 }) };
const PassReviewRequirementSchema = Type.Object(
  {
    mode: Type.Union([Type.Literal('independent'), Type.Literal('self')]),
    required: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type PassReviewRequirement = Static<typeof PassReviewRequirementSchema>;
const PlanPassSpecSchema = Type.Object(
  {
    key: MinimumString,
    title: MinimumString,
    dependsOn: Type.Optional(Type.Array(MinimumString)),
    reviewRequirement: Type.Optional(PassReviewRequirementSchema),
    repositories: Type.Array(
      Type.Object(
        {
          root: MinimumString,
          checkout: PassCheckoutIntentSchema,
          baseFromPass: Type.Optional(MinimumString),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type PlanPassSpec = Static<typeof PlanPassSpecSchema>;
/** The single command definition used by HTTP, native tools, and public types. */
export const RuntimeCommandSchema = Type.Union([
  Type.Object({ type: Type.Literal('mode.show') }, { additionalProperties: false }),
  Type.Object(
    { type: Type.Literal('workflow.follow-up.retry'), followUpId: MinimumString },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('workflow.chat'),
      requestId: Type.String({ minLength: 1, maxLength: 200 }),
      text: Type.String({ minLength: 1, maxLength: 4000 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('goal.show'), goalId: Type.Optional(MinimumString) },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('goal.register'),
      title: MinimumString,
      markdown: Type.Optional(MinimumString),
      strategy: Type.Optional(GoalStrategySchema),
      requiredEvidence: Type.Optional(Type.Array(GoalEvidenceSchema)),
      planId: Type.Optional(MinimumString),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('goal.start'),
      ...goalContext,
      ...planContext,
      revision: PlanRevisionSchema,
      presentationId: Type.Optional(MinimumString),
      goalRevision: PlanRevisionSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('goal.control'),
      ...goalContext,
      action: Type.Union([Type.Literal('pause'), Type.Literal('resume'), Type.Literal('abandon')]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('mode.set'),
      mode: SessionModeSchema,
      expectedRevision: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('mode.select'),
      mode: SessionModeSchema,
      expectedRevision: Type.Integer({ minimum: 0 }),
      planId: Type.Optional(MinimumString),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('mode.action'),
      expectedRevision: Type.Integer({ minimum: 0 }),
      action: Type.Union([
        Type.Object(
          {
            name: Type.Literal('continue-to-plan'),
            ...planContext,
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            name: Type.Literal('finish-design'),
            ...planContext,
            expectedDigest: PlanRevisionSchema,
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            name: Type.Literal('present-plan'),
            ...planContext,
            presentationId: MinimumString,
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            name: Type.Union([
              Type.Literal('pause-goal'),
              Type.Literal('resume-goal'),
              Type.Literal('complete-goal'),
            ]),
            ...goalContext,
          },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('planning.design.start'),
      title: Type.String({ minLength: 1 }),
      goalId: Type.Optional(MinimumString),
      checkout: Type.Optional(PassCheckoutIntentSchema),
      validationPaths: Type.Optional(Type.Array(MinimumString, { maxItems: 100 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('planning.start'),
      designPath: Type.Optional(Type.String({ minLength: 1 })),
      title: Type.String({ minLength: 1 }),
      goalId: Type.Optional(MinimumString),
      checkout: Type.Optional(PassCheckoutIntentSchema),
      validationPaths: Type.Optional(Type.Array(MinimumString, { maxItems: 100 })),
      prepareOnly: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('planning.continue'),
      ...planContext,
      expectedPresentationId: Type.Optional(MinimumString),
      reviewFeedback: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
      checkout: Type.Optional(PassCheckoutIntentSchema),
      validationPaths: Type.Optional(
        Type.Array(MinimumString, { maxItems: 100, uniqueItems: true }),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('planning.abandon'), ...planContext },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('pass.abandon'), passId: MinimumString },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('planning.show'),
      ...planContext,
      workingDocument: Type.Optional(Type.Union([Type.Literal('design'), Type.Literal('plan')])),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('planning.questions'), ...planContext },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('planning.approve'),
      ...planContext,
      revision: PlanRevisionSchema,
      presentationId: Type.Optional(MinimumString),
      goal: Type.Optional(
        Type.Object(
          { ...goalContext, revision: PlanRevisionSchema },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('pass.worktree.release'),
      passId: Type.String({ minLength: 1 }),
      repositoryRoot: Type.Optional(MinimumString),
      integratedRevision: Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('planning.reject'),
      ...planContext,
      revision: Type.Optional(PlanRevisionSchema),
      presentationId: Type.Optional(MinimumString),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('planning.submit'),
      ...planContext,
      assignmentId: Type.String(),
      summary: Type.String(),
      evidence: Type.String(),
      coverage: Type.Optional(CoverageSchema),
      checkout: Type.Optional(PassCheckoutIntentSchema),
      passSpecs: Type.Optional(Type.Array(PlanPassSpecSchema, { minItems: 1 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('decision.create'),
      ...planContext,
      category: Type.Union(
        (['intent', 'breaking-changes', 'verification', 'other'] as const).map((value) =>
          Type.Literal(value),
        ),
      ),
      prompt: Type.String({ minLength: 1 }),
      blocking: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('decision.answer'),
      ...planContext,
      decisionId: Type.String(),
      expectedPrompt: Type.Optional(MinimumString),
      answer: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('guidance.inspect'), nativeAgentId: Type.Optional(Type.String()) },
    { additionalProperties: false },
  ),
  ...QuestionCommandSchemas,
  ...ScopeCommandSchemas,
  Type.Object(
    {
      type: Type.Literal('guidance.loaded'),
      waitUntilReady: Type.Optional(Type.Boolean()),
      inspection: Type.Object(
        {
          resources: Type.Array(
            Type.Object(
              {
                name: Type.String(),
                path: Type.String(),
                scope: Type.Union(
                  (['core', 'team', 'mode', 'project', 'user'] as const).map((v) =>
                    Type.Literal(v),
                  ),
                ),
                kind: Type.Union([Type.Literal('rule'), Type.Literal('skill')]),
                applicable: Type.Boolean(),
                loaded: Type.Boolean(),
                explicitOnly: Type.Optional(Type.Boolean()),
              },
              { additionalProperties: false },
            ),
          ),
          diagnostics: Type.Array(
            Type.Object(
              {
                source: Type.String(),
                reason: Type.String(),
                conflict: Type.Optional(Type.Boolean()),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('pass.create'),
      title: Type.String(),
      planRef: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('pass.update'), passId: Type.String(), status: WorkStatusSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('task.create'),
      workType: Type.Optional(
        Type.Union([
          Type.Literal('design'),
          Type.Literal('task.investigate'),
          Type.Literal('task.execute'),
        ]),
      ),
      passId: Type.Optional(Type.String()),
      title: Type.String(),
      description: Type.String(),
      acceptance: Type.String(),
      phase: Type.Optional(TaskPhaseSchema),
      requestId: Type.Optional(Type.String({ minLength: 1 })),
      scheduled: Type.Optional(Type.Boolean()),
      assigneeKey: Type.Optional(Type.String({ minLength: 1 })),
      dependencyIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      verificationRequirements: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      approvalScopes: Type.Optional(Type.Array(ApprovalScopeSchema)),
      correctionOfTaskId: Type.Optional(Type.String({ minLength: 1 })),
      repositoryRoot: Type.Optional(MinimumString),
      reviewBatch: Type.Optional(Type.Union([Type.Literal('intermediate'), Type.Literal('final')])),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('task.update'),
      taskId: Type.String(),
      status: Type.Optional(WorkStatusSchema),
      dependencyIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      blocker: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('task.retry'),
      taskId: Type.String(),
      requestId: Type.String({ minLength: 1 }),
      correctionTaskId: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('step.create'),
      taskId: Type.String(),
      title: Type.String(),
      position: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('step.update'), stepId: Type.String(), status: WorkStatusSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('assignment.create'),
      taskId: Type.String(),
      memberKey: Type.Optional(Type.String()),
      message: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('report.create'),
      assignmentId: Type.String(),
      summary: Type.String(),
      evidence: Type.String(),
      outcome: Type.Optional(Type.Union([Type.Literal('success'), Type.Literal('failure')])),
      verification: Type.Optional(Type.Array(VerificationEntrySchema)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('review.create'),
      passId: Type.String(),
      assignmentId: Type.Optional(Type.String()),
      revision: Type.Optional(Type.Integer({ minimum: 1 })),
      verification: Type.Optional(Type.Array(VerificationEntrySchema)),
      outcome: Type.Union([Type.Literal('accepted'), Type.Literal('changes-requested')]),
      summary: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('approval.create'),
      scope: Type.Object(
        { action: Type.String(), resourceId: Type.String(), revision: Type.String() },
        { additionalProperties: false },
      ),
      decision: Type.Union([Type.Literal('approved'), Type.Literal('rejected')]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('team.spawn'), memberKey: Type.String() },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('team.message'), memberKey: Type.String(), message: Type.String() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('team.close'),
      memberKey: Type.String(),
      agentId: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('team.release'),
      memberKey: Type.String(),
      agentId: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('team.handoff'),
      assignmentId: Type.String({ minLength: 1 }),
      summary: Type.String({ minLength: 1, maxLength: 4096 }),
    },
    { additionalProperties: false },
  ),
]);
export type RuntimeCommand = Static<typeof RuntimeCommandSchema>;
type CommandInput<T extends RuntimeCommand['type']> = Omit<
  Extract<RuntimeCommand, { type: T }>,
  'type'
>;
export type CreatePassInput = CommandInput<'pass.create'>;
export type UpdatePassInput = CommandInput<'pass.update'>;
export type CreateTaskInput = CommandInput<'task.create'>;
export type RetryTaskInput = CommandInput<'task.retry'>;
export type UpdateTaskInput = CommandInput<'task.update'>;
export type CreateStepInput = CommandInput<'step.create'>;
export type UpdateStepInput = CommandInput<'step.update'>;
export const RuntimeCommandInputSchema = Type.Object(
  { command: RuntimeCommandSchema },
  { additionalProperties: false },
);
export type RuntimeCommandInput = Static<typeof RuntimeCommandInputSchema>;
export type CreateAssignmentInput = CommandInput<'assignment.create'>;
export type CreateReportInput = CommandInput<'report.create'>;
export type CreateReviewInput = CommandInput<'review.create'>;
export type CreateApprovalInput = CommandInput<'approval.create'>;
export function isRuntimeCommand(value: unknown): value is RuntimeCommand {
  return Value.Check(RuntimeCommandSchema, value);
}

/** Agent tool schemas are projected from the authoritative command union. */
const AgentNonTaskCommandSchema = Type.Exclude(
  RuntimeCommandSchema,
  Type.Object({
    type: Type.Union([
      Type.Literal('planning.start'),
      Type.Literal('mode.set'),
      Type.Literal('workflow.follow-up.retry'),
      Type.Literal('mode.select'),
      Type.Literal('workflow.chat'),
      Type.Literal('mode.action'),
      Type.Literal('goal.register'),
      Type.Literal('goal.start'),
      Type.Literal('goal.control'),
      Type.Literal('planning.design.start'),
      Type.Literal('planning.continue'),
      Type.Literal('planning.abandon'),
      Type.Literal('pass.abandon'),
      Type.Literal('planning.approve'),
      Type.Literal('planning.reject'),
      Type.Literal('decision.answer'),
      Type.Literal('question.answer'),
      Type.Literal('approval.create'),
      Type.Literal('pass.create'),
      Type.Literal('task.create'),
    ]),
  }),
);
const TaskCreateCommandSchema = Type.Extract(
  RuntimeCommandSchema,
  Type.Object({ type: Type.Literal('task.create') }),
);
// > Agent execution Tasks require the active Pass; user backlog Tasks remain optional.
export const AgentRuntimeCommandSchema = Type.Union([
  // > Keep command alternatives at one level so native validation selects the relevant error.
  ...AgentNonTaskCommandSchema.anyOf,
  Type.Object(TaskCreateCommandSchema.properties, {
    additionalProperties: false,
    // > One branch per command tag lets native Pi select its validation errors by type.
    // > Missing workType defaults to execution, so it also requires a nonempty Pass.
    if: { properties: { workType: { const: 'task.execute' } } },
    then: { required: ['passId'], properties: { passId: { type: 'string', minLength: 1 } } },
  }),
]);
export const AgentRuntimeCommandInputSchema = Type.Object(
  { command: AgentRuntimeCommandSchema },
  { additionalProperties: false },
);
