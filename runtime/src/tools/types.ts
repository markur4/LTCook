import type { FileHandle } from 'node:fs/promises';
import type { Static, TObject } from 'typebox';
import { Value } from 'typebox/value';
import { invalidRepositoryFilterArgument } from '../repository/filter.js';
import type { RepositoryWorkspace } from '../repository/workspace.js';

export interface ToolContext {
  agentId: string;
  workspaceRoot: string;
  sessionId?: string;
  workspaceFileAccess: boolean;
  openWorkspaceFile?: (file: string) => Promise<FileHandle>;
  repositorySearchAccess?: boolean;
  repositoryWorkspace?: RepositoryWorkspace;
  signal: AbortSignal;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: TObject;
  outputSchema: TObject;
  invoke(input: unknown, context: ToolContext): Promise<Record<string, unknown>>;
}

/** Validate arguments and results at any transport's tool boundary. */
export function defineTool<I extends TObject, O extends TObject>(definition: {
  name: string;
  description: string;
  inputSchema: I;
  outputSchema: O;
  invalidArgument?(input: unknown): Error | undefined;
  execute(input: Static<I>, context: ToolContext): Promise<Static<O>>;
}) {
  return {
    ...definition,
    async invoke(input: unknown, context: ToolContext): Promise<Record<string, unknown>> {
      if (!Value.Check(definition.inputSchema, input)) {
        throw (
          (Object.hasOwn(definition.inputSchema.properties, 'filter') &&
            invalidRepositoryFilterArgument(input)) ||
          definition.invalidArgument?.(input) ||
          new Error('Invalid tool arguments.')
        );
      }
      context.signal.throwIfAborted();
      const output = await definition.execute(input, context);
      context.signal.throwIfAborted();
      if (!Value.Check(definition.outputSchema, output)) {
        throw new Error('Tool returned an invalid result.');
      }
      return output;
    },
  } satisfies ToolDefinition;
}
