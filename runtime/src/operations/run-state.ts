import { z } from 'zod';
import type { RunBinding, RunRecord } from './run-service.js';

const name = z.string().min(1).max(256);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const runId = z.string().regex(/^run-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
const binding = z.strictObject({
  sessionId: name,
  passId: name,
  taskId: name,
  agentId: name,
  worktree: z.string().min(1).max(4096),
  worktreeIncarnation: name,
});
const record = z.strictObject({
  id: runId,
  binding,
  state: z.enum(['pending', 'running', 'success', 'failure', 'partial', 'unknown']),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  task: name.optional(),
  background: z.literal(true).optional(),
  profile: name,
  fingerprint: digest,
  contextFingerprint: digest.optional(),
  mutationPath: z.string().min(1).max(4096).optional(),
  retry: z.strictObject({ task: name, profile: name }).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});

export const runStateInput = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('authorize'), sessionId: name, nativeAgentId: name }),
  z.strictObject({
    operation: z.literal('records'),
    sessionId: name,
    nativeAgentId: name,
    run: runId.optional(),
  }),
  z.strictObject({
    operation: z.literal('save'),
    sessionId: name,
    nativeAgentId: name,
    record,
    settlement: digest.optional(),
  }),
]);

export type RunStateRequest = z.output<typeof runStateInput>;
export type RunStateReply =
  | { binding: RunBinding; stateDirectory: string }
  | { records: readonly RunRecord[] }
  | { saved: true; settlement?: string };
