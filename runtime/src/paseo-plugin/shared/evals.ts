import { z } from 'zod';
export const paseoEvaluationEnvironment = {
  arm: 'LTCOOK_PASEO_EVAL_ARM',
  capture: 'LTCOOK_PASEO_EVAL_CAPTURE',
  education: 'LTCOOK_PASEO_EVAL_EDUCATION',
  reference: 'LTCOOK_PASEO_EVAL_REFERENCE',
  referenceDigest: 'LTCOOK_PASEO_EVAL_REFERENCE_DIGEST',
} as const;

export const EvalRequestSchema = z.object({
  action: z.enum(['start', 'list', 'status', 'report', 'cancel', 'delete']),
  preset: z
    .enum(['quick', 'audit', 'behavior', 'bottlenecks', 'full', 'paseo-comparison'])
    .optional(),
  setup: z.enum(['current', 'synthetic']).optional(),
  staticOnly: z.boolean().optional(),
  deterministicOnly: z.boolean().optional(),
  repetitions: z.number().int().positive().optional(),
  scenario: z.enum(['read-only', 'no-op', 'targeted-fix', 'summarization']).optional(),
  workspaceRoot: z.string().optional(),
  sessionId: z.string().optional(),
  runId: z.string().uuid().optional(),
  after: z.number().int().nonnegative().optional(),
});
export const EvalResponseSchema = z.unknown();
