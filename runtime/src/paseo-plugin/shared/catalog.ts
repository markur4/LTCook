import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

const id = z.string().min(1).max(256);
const harness = z.enum(['pi', 'codex']);

export const managedPiRegistryDomain = 'Managed Pi native registry';

export const catalogScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('global') }),
  z.strictObject({ kind: z.literal('harness'), harness }),
  z.strictObject({ kind: z.literal('workspace'), workspaceId: id }),
  z.strictObject({ kind: z.literal('team'), teamId: id }),
  z.strictObject({ kind: z.literal('role'), teamId: id, role: id }),
  z.strictObject({ kind: z.literal('agent'), agentId: id }),
]);

const catalogScopeOptionSchema = z.strictObject({
  scope: catalogScopeSchema,
  label: z.string().min(1).max(256),
});

export const catalogCategorySchema = z.enum(['tools', 'instructions', 'skills']);
export const catalogSourceSchema = z.enum([
  'harness-pi',
  'harness-codex',
  'model-provider',
  'ltcook',
  'ltcook-team',
  'paseo',
  'user',
  'repository',
  'third-party',
  'session',
]);
export const catalogClaimSchema = z.enum([
  'discovered',
  'registered',
  'configured',
  'applicable',
  'active',
  'exposed',
  'executable',
  'loaded',
  'selected',
  'invoked',
]);

export const catalogObservationSchema = z.strictObject({
  claim: catalogClaimSchema,
  state: z.enum(['confirmed', 'excluded', 'unknown']),
  freshness: z.enum(['current', 'historical', 'stale', 'unknown']),
  observedAt: z.number().int().nonnegative(),
  provenance: z.string(),
  reason: z.string().optional(),
  agentId: id.optional(),
  nativeSessionId: id.optional(),
  checkoutId: id.optional(),
});

export const catalogCoverageSchema = z.strictObject({
  source: catalogSourceSchema,
  category: catalogCategorySchema,
  claim: catalogClaimSchema,
  domain: z.string(),
  state: z.enum(['complete', 'partial', 'unknown']),
  reason: z.string().optional(),
});

const catalogProvenanceSchema = z.strictObject({
  origin: z.string(),
  path: z.string().optional(),
  mechanism: z.string().optional(),
});

export const catalogEntrySchema = z.strictObject({
  id,
  category: catalogCategorySchema,
  name: z.string(),
  description: z.string().optional(),
  source: catalogSourceSchema,
  scopes: z.array(catalogScopeSchema),
  provenance: z.array(catalogProvenanceSchema),
  observations: z.array(catalogObservationSchema),
  namespace: z.string().optional(),
  transport: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  restrictions: z.array(z.string()).optional(),
  dependencies: z.array(z.string()).optional(),
  instructionOrder: z.number().int().nonnegative().optional(),
  precedence: z.array(z.string()).optional(),
  supportingFiles: z.array(z.string()).optional(),
});

export const catalogSnapshotSchema = z.strictObject({
  id,
  scope: catalogScopeSchema,
  capturedAt: z.number().int().nonnegative(),
  scopeOptions: z.array(catalogScopeOptionSchema).optional(),
  session: z
    .strictObject({
      agentId: id,
      nativeSessionId: id.optional(),
      checkoutId: id.optional(),
      workspaceId: id.optional(),
      harness: harness.optional(),
      model: z.string().optional(),
      teamId: id.optional(),
      role: id.optional(),
      live: z.boolean().optional(),
    })
    .optional(),
  entries: z.array(catalogEntrySchema),
  coverage: z.array(catalogCoverageSchema),
});

const catalogSourceTargetSchema = z.strictObject({
  workspaceId: id,
  path: z.string(),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive().optional(),
});

export const catalogDetailSchema = z.strictObject({
  snapshotId: id,
  entry: catalogEntrySchema,
  supportingFile: z.string().min(1).max(1024).optional(),
  content: z.string().optional(),
  contentStatus: z.enum(['available', 'changed', 'unavailable']).optional(),
  reason: z.string().optional(),
  sourceTarget: catalogSourceTargetSchema.optional(),
});

export const catalogSnapshotRequestSchema = z
  .strictObject({
    scope: catalogScopeSchema,
    refresh: z.boolean().optional(),
    snapshotId: id.optional(),
  })
  .refine(({ snapshotId, refresh }) => !snapshotId || !refresh, {
    message: 'A retained Catalog snapshot cannot be refreshed.',
  });
export const catalogDetailRequestSchema = z.strictObject({
  snapshotId: id,
  entryId: id,
  supportingFile: z.string().min(1).max(1024).optional(),
});

export type CatalogScope = z.infer<typeof catalogScopeSchema>;
export type CatalogScopeOption = z.infer<typeof catalogScopeOptionSchema>;
export type CatalogSource = z.infer<typeof catalogSourceSchema>;
export type CatalogCategory = z.infer<typeof catalogCategorySchema>;
export type CatalogClaim = z.infer<typeof catalogClaimSchema>;
export type CatalogObservation = z.infer<typeof catalogObservationSchema>;
export type CatalogCoverage = z.infer<typeof catalogCoverageSchema>;
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;
export type CatalogSnapshot = z.infer<typeof catalogSnapshotSchema>;
export type CatalogDetail = z.infer<typeof catalogDetailSchema>;

export const catalogSnapshotRpc = defineRpc({
  name: 'ltcook.catalog.snapshot',
  input: catalogSnapshotRequestSchema,
  output: catalogSnapshotSchema,
});
export const catalogDetailRpc = defineRpc({
  name: 'ltcook.catalog.detail',
  input: catalogDetailRequestSchema,
  output: catalogDetailSchema.nullable(),
});
