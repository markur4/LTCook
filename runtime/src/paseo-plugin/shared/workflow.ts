import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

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
  planId: z.string().min(1),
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
