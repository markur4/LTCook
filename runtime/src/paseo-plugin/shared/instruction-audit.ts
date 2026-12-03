import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import {
  auditCommandSchema,
  auditReportSchema,
  auditScopeSchema,
  auditStatusSchema,
  globalInstructionAuditRequestSchema,
  globalInstructionAuditResultSchema,
} from '@ltcook/inspection-contracts/instruction-audit';
import { z } from 'zod';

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
  input: globalInstructionAuditRequestSchema,
  output: globalInstructionAuditResultSchema,
});
export const auditSourceRpc = defineRpc({
  name: 'ltcook.instruction-audit.source',
  input: auditScopeSchema.extend({ sourceId: z.string() }),
  output: z
    .object({
      workspaceId: auditScopeSchema.shape.workspaceId,
      path: z.string(),
      lineStart: z.number(),
      lineEnd: z.number(),
    })
    .nullable(),
});
export const auditReportRpc = defineRpc({
  name: 'ltcook.instruction-audit.report',
  input: auditScopeSchema.extend({ runId: z.string() }),
  output: auditReportSchema.nullable(),
});
