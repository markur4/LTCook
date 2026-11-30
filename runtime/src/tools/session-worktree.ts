import { Type } from 'typebox';
import type { SessionWorktrees } from '../integrations/session-worktrees.js';
import { WORKTREE_TOOL_DESCRIPTION, WORKTREE_TOOL_NAME } from './workspace-tools.js';
import { defineTool } from './types.js';

export const worktreeToolInput = Type.Object(
  {
    operation: Type.Union([Type.Literal('use'), Type.Literal('release')]),
    path: Type.String({ minLength: 1, maxLength: 8192 }),
    passId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);

export function createSessionWorktreeTool(worktrees: SessionWorktrees) {
  return defineTool({
    name: WORKTREE_TOOL_NAME,
    description: WORKTREE_TOOL_DESCRIPTION,
    inputSchema: worktreeToolInput,
    outputSchema: Type.Object({ ok: Type.Literal(true) }),
    async execute({ operation, path, passId }, context) {
      if (passId !== undefined)
        throw new Error('Managed Pass worktrees are recorded by LTCook Core.');
      if (operation === 'use') await worktrees.register(context, path, context.signal);
      else await worktrees.clear(context, path);
      return { ok: true as const };
    },
  });
}
