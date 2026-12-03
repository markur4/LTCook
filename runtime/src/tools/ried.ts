import { Type } from 'typebox';
import type { RiedService } from '../repository/discovery.js';
import { riedInputSchema } from '../repository/requests.js';
import { RepositoryDiagnosticSchema, RepositoryFreshnessSchema } from '../repository/results.js';
import { RepositoryFilterReportSchema } from '../repository/filter.js';
import { defineTool } from './types.js';

export const riedToolDefinition = {
  name: 'ltcook_ried',
  description:
    'Read workspace inventory, current Git details, a bounded directory map, or a targeted source outline. Use the workflows section to find evidenced development commands and leads, and use text or regex filters to match workflow names. Maps, directory outlines, and repository, recipe, workflow, and detailed Git sections support includePaths and excludePaths with workspace-relative globs.',
  inputSchema: riedInputSchema,
  outputSchema: Type.Object({
    value: Type.Object(
      {
        schemaVersion: Type.Literal(1),
        workspaceRoot: Type.String(),
        provider: Type.String(),
        capturedAt: Type.String(),
        freshness: RepositoryFreshnessSchema,
        partial: Type.Boolean(),
        truncated: Type.Boolean(),
        status: Type.Union([Type.Literal('fresh'), Type.Literal('partial'), Type.Literal('stale')]),
        diagnostics: Type.Array(Type.String()),
        diagnosticDetails: Type.Array(RepositoryDiagnosticSchema),
        filter: Type.Optional(RepositoryFilterReportSchema),
      },
      { additionalProperties: true },
    ),
  }),
};

export function createRiedTool(ried: RiedService) {
  return defineTool({
    ...riedToolDefinition,
    async execute(input, context) {
      const { repositoryWorkspace } = context;
      await repositoryWorkspace?.assertUnchanged();
      const value = await ried.get(
        {
          id: context.agentId,
          workspaceRoot: context.workspaceRoot,
          ...(repositoryWorkspace && { boundWorkspace: true, repositoryWorkspace }),
        },
        input,
        context.workspaceFileAccess,
      );
      await repositoryWorkspace?.assertUnchanged();
      return { value };
    },
  });
}
