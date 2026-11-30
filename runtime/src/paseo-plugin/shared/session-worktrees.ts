import { defineSubscription } from '@getpaseo/plugin';
import { z } from 'zod';

const checkoutPath = z.string().min(1);
const identity = z.string().min(1);
const worktree = z.object({
  path: checkoutPath,
  branch: z.string().optional(),
  identity: identity.optional(),
});

export const ReviewWorktreeSchema = z.object({ path: checkoutPath, identity });
export type ReviewWorktree = z.infer<typeof ReviewWorktreeSchema>;

export const SessionWorktreesSchema = z.object({
  agentId: z.string().min(1),
  sessionId: z.string().min(1),
  original: checkoutPath,
  resolution: z.union([
    worktree.extend({
      kind: z.enum(['original', 'assigned']),
      passId: z.string().optional(),
    }),
    z.object({
      kind: z.enum(['pending', 'invalid', 'ambiguous', 'unavailable']),
      passId: z.string().optional(),
      reason: z.string().optional(),
    }),
  ]),
  available: z.array(worktree),
});

export const sessionWorktreesSubscription = defineSubscription({
  name: 'ltcook.session.worktrees',
  input: z.object({ agentId: z.string().min(1) }),
  event: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('snapshot'), snapshot: SessionWorktreesSchema }),
    z.object({ kind: z.literal('unavailable') }),
  ]),
});
