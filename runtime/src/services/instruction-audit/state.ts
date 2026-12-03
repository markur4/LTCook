import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { automaticAuditDispatchSchema, type AutomaticAuditDispatch } from './scheduler.js';
import {
  auditCategorySchema,
  auditFindingSchema,
  auditReportSchema,
  auditSettingsSchema,
  type AuditSettings,
} from '@ltcook/inspection-contracts/instruction-audit';

const storedAnchorSchema = z.strictObject({
  fileHash: z.string(),
  evidenceHash: z.string(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
const storedEvidenceSchema = z.strictObject({
  id: z.string(),
  sourceId: z.string(),
  rootId: z.string(),
  rootIdentity: z.string(),
  scopeHash: z.string(),
  path: z.string(),
  anchor: storedAnchorSchema,
});
const storedFindingSchema = auditFindingSchema.extend({
  category: auditCategorySchema,
  evidence: z.array(storedEvidenceSchema),
  lastMode: z.enum(['manual', 'continuous']),
  lastModel: z.string().nullable(),
  modelIdentity: z.string().optional(),
});
const storedReportSchema = auditReportSchema.extend({
  evidence: z.array(storedEvidenceSchema),
});
const modeRevision = z.strictObject({
  manual: z.number().int().nonnegative(),
  continuous: z.number().int().nonnegative(),
});
const fingerprint = z.strictObject({ id: z.string(), hash: z.string() });
const batchSchema = z.strictObject({
  findings: z.array(
    z.strictObject({
      id: z.string(),
      category: auditCategorySchema,
      explanation: z.string(),
      evidence: z.array(z.strictObject({ sourceId: z.string(), anchor: storedAnchorSchema })),
      confirmed: z.literal(true).optional(),
    }),
  ),
  resolutions: z.array(z.string()),
  unverifiedClaims: z.array(z.strictObject({ caseId: z.string(), category: auditCategorySchema })),
  unchecked: z.array(z.string()),
});
const automaticAuditState = z
  .strictObject({
    dirty: z.boolean(),
    checked: z
      .strictObject({
        revision: z.string(),
        modelKey: z.string(),
        complete: z.boolean(),
        sources: z.array(fingerprint),
      })
      .optional(),
    checkpoint: z
      .strictObject({
        key: z.string(),
        batches: z.record(z.string(), batchSchema),
      })
      .optional(),
    retryAt: z.number().nonnegative().optional(),
    pause: z.string().optional(),
  })
  .default({ dirty: false });
const workspaceAuditState = z.strictObject({
  identity: z.string(),
  settings: auditSettingsSchema,
  generation: modeRevision,
  authorizationRevision: modeRevision,
  grants: z.strictObject({ manual: z.string().optional(), continuous: z.string().optional() }),
  automatic: automaticAuditState,
  baseline: z.boolean(),
  partial: z.boolean(),
  snapshotRevision: z.string().optional(),
  findings: z.array(storedFindingSchema),
  reports: z.array(storedReportSchema),
});
const auditStoreSchema = z.strictObject({
  version: z.literal(1),
  workspaces: z.record(z.string(), workspaceAuditState),
  dispatches: z.array(automaticAuditDispatchSchema).default([]),
});

export type StoredAuditWorkspace = z.infer<typeof workspaceAuditState>;
export type StoredAuditFinding = z.infer<typeof storedFindingSchema>;
export type StoredAuditReport = z.infer<typeof storedReportSchema>;
export type StoredAuditEvidence = z.infer<typeof storedEvidenceSchema>;

export const defaultAuditSettings: AuditSettings = {
  manual: { model: 'mid', reasoning: 'high' },
  continuous: { model: 'smol', reasoning: 'high' },
  enabled: false,
};

function initialState(identity: string): StoredAuditWorkspace {
  return {
    identity,
    settings: structuredClone(defaultAuditSettings),
    generation: { manual: 0, continuous: 0 },
    authorizationRevision: { manual: 0, continuous: 0 },
    grants: {},
    automatic: { dirty: false },
    baseline: false,
    partial: false,
    findings: [],
    reports: [],
  };
}

/** Only the runtime writes this versioned private state. A failed write keeps the prior view. */
export class InstructionAuditState {
  private data: z.infer<typeof auditStoreSchema>;

  constructor(private readonly file: string) {
    try {
      this.data = auditStoreSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      this.data = { version: 1, workspaces: {}, dispatches: [] };
    }
  }

  workspace(id: string, identity: string): StoredAuditWorkspace {
    const value = Object.hasOwn(this.data.workspaces, id) ? this.data.workspaces[id] : undefined;
    return value?.identity === identity ? structuredClone(value) : initialState(identity);
  }

  identities(): { id: string; identity: string }[] {
    return Object.entries(this.data.workspaces).map(([id, value]) => ({
      id,
      identity: value.identity,
    }));
  }

  update(
    id: string,
    identity: string,
    apply: (previous: StoredAuditWorkspace) => void,
  ): StoredAuditWorkspace {
    const updated = this.workspace(id, identity);
    apply(updated);
    const next = {
      ...this.data,
      workspaces: { ...this.data.workspaces, [id]: workspaceAuditState.parse(updated) },
    };
    this.save(next);
    this.data = next;
    return updated;
  }

  dispatches(): readonly AutomaticAuditDispatch[] {
    return this.data.dispatches;
  }

  updateDispatches(
    apply: (previous: readonly AutomaticAuditDispatch[]) => AutomaticAuditDispatch[],
  ): void {
    const next = {
      ...this.data,
      dispatches: z.array(automaticAuditDispatchSchema).parse(apply(this.data.dispatches)),
    };
    this.save(next);
    this.data = next;
  }

  private save(next: z.infer<typeof auditStoreSchema>): void {
    mkdirSync(path.dirname(this.file), { mode: 0o700, recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
