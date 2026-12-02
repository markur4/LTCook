import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import { ModelAliasSchema, ReasoningEffortSchema } from '@ltcook/model-contracts';
import { z } from 'zod';
import { catalogSnapshotSchema } from './catalog.js';

export const auditModeSchema = z.enum(['manual', 'continuous']);
export const auditModelSchema = z.strictObject({
  model: ModelAliasSchema,
  reasoning: ReasoningEffortSchema,
});
export const auditSettingsSchema = z.strictObject({
  manual: auditModelSchema,
  continuous: auditModelSchema,
  enabled: z.boolean(),
});
export const auditCategorySchema = z.enum([
  'contradiction',
  'ambiguity',
  'redundancy',
  'verbosity',
  'outdated-guidance',
  'unavailable-tools',
  'unavailable-skills',
  'applicability-conflict',
  'unexpected-exposure',
  'missing-capability',
  'delivery-failure',
]);
export const auditEvidenceSchema = z.object({
  id: z.string(),
  label: z.string(),
  catalogEntryId: z.string().optional(),
  locationAvailable: z.literal(false).optional(),
});
const scopeId = z.string().min(1).max(256);
const workspaceId = scopeId;
export const auditScopeSchema = z.strictObject({ workspaceId, agentId: scopeId.optional() });
export const auditSessionIdentitySchema = z.strictObject({
  agentId: scopeId,
  nativeSessionId: scopeId,
  checkoutId: scopeId,
});
const auditCatalogSchema = catalogSnapshotSchema.pick({
  id: true,
  capturedAt: true,
  scope: true,
  session: true,
});
export const auditFindingSchema = z.object({
  id: z.string(),
  category: auditCategorySchema,
  explanation: z.string(),
  status: z.enum(['active', 'stale', 'disputed', 'resolved']),
  confidence: z.enum(['confirmed', 'potential', 'advisory']),
  sources: z.array(auditEvidenceSchema),
  catalog: auditCatalogSchema.optional(),
});
export const auditProviderBoundarySchema = z.strictObject({
  revision: z.string(),
  provider: z.string(),
  endpoint: z.string(),
  dataHandling: z.string(),
  sources: z.array(z.string()),
  session: auditSessionIdentitySchema.optional(),
});
const auditCoverageSchema = z.object({
  category: z.string(),
  status: z.enum(['assessed', 'partial', 'not-assessed']),
  detail: z.string(),
});
const globalInstructionAuditResultSchema = z.strictObject({
  status: z.enum(['complete', 'incomplete']),
  coverage: z.array(auditCoverageSchema),
  findings: z.array(
    auditFindingSchema
      .pick({ id: true, category: true, explanation: true, confidence: true })
      .extend({ sources: z.array(auditEvidenceSchema.pick({ id: true, label: true })) }),
  ),
});
export type GlobalInstructionAuditResult = z.infer<typeof globalInstructionAuditResultSchema>;
export const auditReportSchema = z.object({
  id: z.string(),
  mode: auditModeSchema,
  startedAt: z.number(),
  finishedAt: z.number(),
  status: z.enum(['complete', 'incomplete', 'cancelled', 'failed', 'outdated']),
  model: z.string().nullable(),
  coverage: z.array(auditCoverageSchema),
  findings: z.array(auditFindingSchema),
  catalog: auditCatalogSchema.optional(),
  detail: z.string().optional(),
});
const auditReportLinkSchema = auditReportSchema.pick({ id: true, finishedAt: true, catalog: true });
export const auditStatusSchema = z.object({
  workspaceId,
  agentId: scopeId.optional(),
  settings: auditSettingsSchema,
  continuousAvailable: z.boolean(),
  phase: z.enum([
    'idle',
    'monitoring',
    'queued',
    'auditing',
    'paused',
    'budget-limited',
    'incomplete',
    'error',
  ]),
  manualRunning: z.boolean(),
  conflictCount: z.number().int().nonnegative().nullable(),
  partial: z.boolean(),
  conflicts: z.array(auditFindingSchema),
  detail: z.string().optional(),
  grant: z.strictObject({ manual: z.boolean(), continuous: z.boolean() }),
  approval: z
    .strictObject({ mode: auditModeSchema, boundary: auditProviderBoundarySchema })
    .nullable(),
  modelChoices: z.array(
    z.strictObject({
      model: ModelAliasSchema,
      label: z.string(),
      reasoning: z.array(ReasoningEffortSchema),
      defaultReasoning: ReasoningEffortSchema,
    }),
  ),
  lastAudit: auditReportLinkSchema.nullable(),
  latestReport: auditReportLinkSchema.nullable(),
});
export const auditCommandSchema = z.discriminatedUnion('action', [
  auditScopeSchema.extend({ action: z.literal('status') }),
  auditScopeSchema.extend({
    action: z.literal('configure'),
    mode: auditModeSchema,
    model: auditModelSchema,
  }),
  auditScopeSchema.extend({
    action: z.literal('run'),
    consent: z.enum(['static', 'once', 'remember']).optional(),
    boundaryRevision: z.string().optional(),
  }),
  auditScopeSchema.extend({
    action: z.literal('continuous'),
    enabled: z.boolean(),
    boundaryRevision: z.string().optional(),
  }),
  auditScopeSchema.extend({ action: z.literal('revoke'), mode: auditModeSchema }),
]);
export const instructionAuditRpc = defineRpc({
  name: 'ltcook.instruction-audit.command',
  input: auditCommandSchema,
  output: auditStatusSchema,
});
export const instructionAuditSubscription = defineSubscription({
  name: 'ltcook.instruction-audit.observe',
  input: auditScopeSchema,
  event: auditStatusSchema,
});
export const globalInstructionAuditRpc = defineRpc({
  name: 'ltcook.instruction-audit.global',
  input: z.strictObject({}),
  output: globalInstructionAuditResultSchema,
});
export const auditSourceRpc = defineRpc({
  name: 'ltcook.instruction-audit.source',
  input: auditScopeSchema.extend({ sourceId: z.string() }),
  output: z
    .object({ workspaceId, path: z.string(), lineStart: z.number(), lineEnd: z.number() })
    .nullable(),
});
export const auditReportRpc = defineRpc({
  name: 'ltcook.instruction-audit.report',
  input: auditScopeSchema.extend({ runId: z.string() }),
  output: auditReportSchema.nullable(),
});

export type AuditMode = z.infer<typeof auditModeSchema>;
export type AuditModel = z.infer<typeof auditModelSchema>;
export type AuditSettings = z.infer<typeof auditSettingsSchema>;
export type AuditStatus = z.infer<typeof auditStatusSchema>;
export type AuditCommand = z.infer<typeof auditCommandSchema>;
export type AuditReport = z.infer<typeof auditReportSchema>;
export type AuditFinding = z.infer<typeof auditFindingSchema>;
export type AuditProviderBoundary = z.infer<typeof auditProviderBoundarySchema>;

export type AuditScope = z.infer<typeof auditScopeSchema>;
export type AuditSessionIdentity = z.infer<typeof auditSessionIdentitySchema>;
