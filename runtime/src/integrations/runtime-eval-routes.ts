import { localInferencePolicy } from './local-inference.js';
import { SessionRouteError } from './runtime-session-routes.js';
import { canonicalWorkspace } from '../core/workspace.js';
import type { EvalRunService } from '../evals/service.js';
import type { RuntimeController } from '../workflow-api/index.js';
import {
  EvalDeleteRequestSchema,
  EvalRunIdSchema,
  EvalStartRequestSchema,
  EvalStatusRequestSchema,
} from '../evals/contracts.js';

interface EvaluationRoutesServices {
  evaluations: EvalRunService;
  runtime?: Pick<RuntimeController, 'listSessions' | 'snapshot' | 'teamCatalog'>;
  registeredWorkspace: (id: string) => string | undefined;
}

export const evaluationRoutes = {
  async '/v1/evals/start'(parsed, { evaluations, runtime, registeredWorkspace }) {
    const input = EvalStartRequestSchema.parse(parsed);
    const setup = input.setup ?? (localInferencePolicy().enabled ? 'current' : 'synthetic');
    const request = EvalStartRequestSchema.parse({
      ...input,
      setup,
      ...(input.setup === undefined && setup === 'synthetic'
        ? { sessionId: undefined, workspaceRoot: undefined, environmentOverrides: undefined }
        : {}),
    });
    let teamSelection: string | undefined;
    const limitations: string[] = [];
    const requestedTeam = request.environmentOverrides?.LTCOOK_TEAM;
    const requestedEntry =
      requestedTeam === undefined
        ? undefined
        : runtime
            ?.teamCatalog()
            .find(
              (entry) =>
                entry.status === 'installed' &&
                (entry.selection === requestedTeam || entry.teamId === requestedTeam),
            );
    if (requestedTeam !== undefined && !requestedEntry)
      throw new SessionRouteError(400, 'The requested evaluation Team is not installed');
    if (request.sessionId) {
      if (request.setup !== 'current' || !request.workspaceRoot || !runtime)
        throw new SessionRouteError(
          400,
          'A Current Setup workspace and active Session are required',
        );
      const session = runtime.snapshot(request.sessionId).session;
      if (
        canonicalWorkspace(session.workspaceRoot) !== canonicalWorkspace(request.workspaceRoot) ||
        registeredWorkspace(request.sessionId) !== canonicalWorkspace(request.workspaceRoot)
      )
        throw new SessionRouteError(
          403,
          'Evaluation Session does not match the registered workspace',
        );
      if (session.teamId === null)
        throw new SessionRouteError(
          409,
          'Current Setup requires a Team. Synthetic Setup is available with No Team.',
        );
      const team = runtime
        .teamCatalog()
        .find((entry) => entry.teamId === session.teamId && entry.status === 'installed');
      if (!team) throw new SessionRouteError(409, 'The Session Team is not installed');
      if (requestedEntry && requestedEntry.teamId !== team.teamId)
        throw new SessionRouteError(409, 'Evaluation Team does not match the selected Session');
      teamSelection = requestedTeam ?? team.selection;
    } else if (request.setup === 'current' && request.workspaceRoot && runtime) {
      const teamIds = new Set(
        runtime
          .listSessions(request.workspaceRoot)
          .map(({ teamId }) => teamId)
          .filter((teamId) => teamId !== null),
      );
      if (teamIds.size > 1 && !requestedEntry)
        limitations.push(
          'Multiple Teams have Sessions in this workspace; using the configured runtime Team.',
        );
    }
    if (!teamSelection && requestedEntry) teamSelection = requestedTeam;
    return { runId: await evaluations.start(request, teamSelection, limitations) };
  },
  '/v1/evals/status'(parsed, { evaluations }) {
    const { runId, after } = EvalStatusRequestSchema.parse(parsed);
    return evaluations.status(runId, after);
  },
  '/v1/evals/list'(_parsed, { evaluations }) {
    return { runs: evaluations.list() };
  },
  '/v1/evals/report'(parsed, { evaluations }) {
    return evaluations.report(EvalRunIdSchema.parse(parsed).runId);
  },
  async '/v1/evals/cancel'(parsed, { evaluations }) {
    return { summary: await evaluations.cancel(EvalRunIdSchema.parse(parsed).runId) };
  },
  async '/v1/evals/delete'(parsed, { evaluations }) {
    await evaluations.delete(EvalDeleteRequestSchema.parse(parsed).runId);
    return { deleted: true };
  },
} satisfies Record<string, (body: object, services: EvaluationRoutesServices) => unknown>;
