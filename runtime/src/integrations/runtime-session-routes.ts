import type { ServerResponse } from 'node:http';
import { canonicalWorkspace } from '../core/workspace.js';
import { ResolvedModelSchema, type ResolvedModel } from '../models/aliases.js';
import { isRuntimeCommand } from '../workflow-api/commands.js';
import type { CreateAgentOptions, RuntimeActor, RuntimeController } from '../workflow-api/index.js';
import type { SessionActivation } from './session-activation.js';

export const SESSION_OPEN_PATH = '/v1/session/open';

export type PrepareSession = (
  options: CreateAgentOptions,
  leaderAgentId: string,
  savedModel?: ResolvedModel,
) => Promise<{ env: Record<string, string>; mcpServers?: Record<string, unknown> }>;

type SessionRuntime = Pick<
  RuntimeController,
  | 'snapshot'
  | 'workflowDocument'
  | 'teamCatalog'
  | 'listSessions'
  | 'execute'
  | 'isAgentBound'
  | 'managedCodexAgent'
>;

interface SessionRouteBody {
  sessionId?: string;
  workspaceRoot?: string;
  teamSelection?: string;
  leaderAgentId?: string;
  shellEnvironment?: unknown;
  savedModel?: unknown;
  command?: unknown;
  planId?: unknown;
  passId?: unknown;
  document?: unknown;
  tasksScopeId?: unknown;
}

interface SessionRouteServices {
  runtime: SessionRuntime;
  activation: SessionActivation;
  prepareSession?: PrepareSession;
}

type SessionHandler = (
  input: SessionRouteBody,
  response: ServerResponse,
  actor: RuntimeActor,
  services: SessionRouteServices,
) => void | Promise<void>;

function authenticatedSnapshot(
  sessionId: string,
  input: SessionRouteBody,
  { runtime, activation }: SessionRouteServices,
) {
  const requestedWorkspace = input.workspaceRoot
    ? canonicalWorkspace(input.workspaceRoot)
    : undefined;
  const registeredWorkspace = activation.registeredWorkspace(sessionId);
  if (!registeredWorkspace) {
    if (!requestedWorkspace || typeof input.leaderAgentId !== 'string' || !input.leaderAgentId)
      throw new Error('Session is not active in this runtime');
    const snapshot = runtime.snapshot(sessionId);
    const selected = runtime
      .teamCatalog()
      .find(
        (team) =>
          team.status === 'installed' &&
          (team.selection === input.teamSelection || team.teamId === input.teamSelection),
      );
    const leader = snapshot.members.find(
      (member) => member.member.key === snapshot.definition.leaderKey,
    );
    if (
      (selected?.teamId !== snapshot.session.teamId &&
        !(
          input.teamSelection === undefined &&
          runtime.managedCodexAgent?.(input.leaderAgentId, requestedWorkspace)
        )) ||
      requestedWorkspace !== canonicalWorkspace(snapshot.session.workspaceRoot) ||
      leader?.binding?.state !== 'bound' ||
      leader.binding.nativeAgentId !== input.leaderAgentId
    )
      throw new Error('Saved Session identity does not match its native Leader');
    // > History reads retain metadata without activating or reconciling native agents.
    return snapshot;
  }
  if (requestedWorkspace && registeredWorkspace !== requestedWorkspace)
    throw new Error('Session does not belong to the requested workspace');
  const snapshot = runtime.snapshot(sessionId);
  if (canonicalWorkspace(snapshot.session.workspaceRoot) !== registeredWorkspace)
    throw new Error('Session does not belong to its registered workspace');
  return snapshot;
}

const sessionRoutes = {
  async [SESSION_OPEN_PATH](input, response, actor, { runtime, activation }) {
    const { workspaceRoot, sessionId, teamSelection, leaderAgentId, shellEnvironment } = input;
    const codex = 'codex' in input ? input.codex : undefined;
    if (
      codex !== undefined &&
      (!codex ||
        typeof codex !== 'object' ||
        Array.isArray(codex) ||
        leaderAgentId !== undefined ||
        Object.keys(codex).some((key) => key !== 'model' && key !== 'nativeAgentId') ||
        ('nativeAgentId' in codex &&
          (actor.kind !== 'user' ||
            typeof codex.nativeAgentId !== 'string' ||
            !codex.nativeAgentId ||
            codex.nativeAgentId !== sessionId)) ||
        ('model' in codex && (typeof codex.model !== 'string' || !codex.model)))
    ) {
      throw new Error('Invalid managed Codex Session configuration');
    }
    if (
      typeof workspaceRoot !== 'string' ||
      !workspaceRoot ||
      typeof sessionId !== 'string' ||
      !sessionId ||
      ((typeof teamSelection !== 'string' || !teamSelection) &&
        !(
          codex &&
          typeof codex === 'object' &&
          'nativeAgentId' in codex &&
          teamSelection === undefined
        )) ||
      (shellEnvironment !== undefined &&
        (!shellEnvironment ||
          typeof shellEnvironment !== 'object' ||
          Array.isArray(shellEnvironment) ||
          !Object.values(shellEnvironment).every((value) => typeof value === 'string')))
    ) {
      response
        .writeHead(400)
        .end(
          '{"error":"workspaceRoot, sessionId and teamSelection are required; shellEnvironment must be a string mapping when supplied"}',
        );
      return;
    }
    const result = await activation.open(runtime, {
      workspaceRoot,
      sessionId,
      teamSelection,
      leaderAgentId,
      shellEnvironment: shellEnvironment as Record<string, string> | undefined,
      ...(codex
        ? {
            codex: {
              model: 'model' in codex ? (codex.model as string) : undefined,
              ...('nativeAgentId' in codex && { nativeAgentId: sessionId }),
            },
          }
        : {}),
    });
    if ('conflict' in result) {
      response.writeHead(409).end(JSON.stringify({ error: result.conflict }));
      return;
    }
    const { snapshot } = result;
    response.writeHead(200).end(
      JSON.stringify({
        sessionId: snapshot.session.id,
        workspaceRoot: snapshot.session.workspaceRoot,
        teamId: snapshot.session.teamId,
        teamInstanceId: snapshot.session.teamInstanceId,
        leaderAgentId:
          snapshot.members.find((item) => item.member.key === snapshot.definition.leaderKey)
            ?.binding?.nativeAgentId ?? null,
      }),
    );
  },
  async '/v1/session/prepare'(input, response, actor, { runtime, prepareSession }) {
    if (actor.kind !== 'user') {
      response.writeHead(403).end('{"error":"user authentication required"}');
      return;
    }
    if (!prepareSession) throw new Error('Session preparation is not ready');
    const { sessionId, workspaceRoot, teamSelection, leaderAgentId } = input;
    if (!sessionId || !workspaceRoot || !teamSelection || leaderAgentId !== sessionId)
      throw new Error('Explicit Session Leader identity is required');
    const snapshot = runtime.snapshot(sessionId);
    const team = runtime
      .teamCatalog()
      .find((entry) => entry.selection === teamSelection || entry.teamId === teamSelection);
    const leader = snapshot.members.find(
      (item) => item.member.key === snapshot.definition.leaderKey,
    );
    if (
      !team ||
      snapshot.session.teamId !== team.teamId ||
      canonicalWorkspace(workspaceRoot) !== snapshot.session.workspaceRoot ||
      !leader ||
      leader.binding?.nativeAgentId !== leaderAgentId
    )
      throw new Error('Session preparation identity does not match its binding');
    const savedModel = Object.hasOwn(input, 'savedModel')
      ? ResolvedModelSchema.parse(input.savedModel)
      : undefined;
    const prepared = await prepareSession(
      {
        member: leader.member,
        sessionId: snapshot.session.id,
        teamInstanceId: snapshot.session.teamInstanceId,
        teamId: snapshot.session.teamId,
        workspaceRoot: snapshot.session.workspaceRoot,
      },
      leaderAgentId,
      savedModel,
    );
    response.writeHead(200).end(JSON.stringify(prepared));
  },
  '/v1/team/catalog'(_input, response, actor, { runtime }) {
    if (actor.kind !== 'user') {
      response.writeHead(403).end('{"error":"user authentication required"}');
      return;
    }
    response.writeHead(200).end(JSON.stringify({ teams: runtime.teamCatalog() }));
  },
  '/v1/session/list'(input, response, actor, { runtime }) {
    if (actor.kind !== 'user') {
      response.writeHead(403).end('{"error":"user authentication required"}');
      return;
    }
    if (!input.workspaceRoot) throw new Error('workspaceRoot is required');
    const catalog = runtime.teamCatalog();
    const sessions = runtime
      .listSessions(input.workspaceRoot, input.teamSelection)
      .map((session) => {
        const selected = catalog.find((team) => team.teamId === session.teamId);
        if (selected?.status !== 'installed')
          return {
            sessionId: session.id,
            teamId: session.teamId,
            workspaceRoot: session.workspaceRoot,
            createdAt: session.createdAt,
            leaderAgentId: null,
            blocker: `Saved Team ${session.teamId} is unavailable or invalid; rebuild or reinstall its local package before resuming this Session.`,
          };
        const snapshot = runtime.snapshot(session.id);
        const leader = snapshot.members.find(
          (item) => item.member.key === snapshot.definition.leaderKey,
        )?.binding;
        return {
          sessionId: session.id,
          teamId: session.teamId,
          workspaceRoot: session.workspaceRoot,
          createdAt: session.createdAt,
          leaderAgentId: leader?.nativeAgentId ?? null,
          ...(leader?.state !== 'bound' || !leader.nativeAgentId
            ? {
                blocker:
                  leader?.blocker ??
                  'Leader binding is unavailable; inspect this Session before starting a replacement.',
              }
            : {}),
        };
      });
    response.writeHead(200).end(JSON.stringify({ sessions }));
  },
  '/v1/snapshot'(input, response, actor, services) {
    const { sessionId } = input;
    if (actor.kind === 'user') {
      if (!sessionId) {
        response
          .writeHead(404)
          .end('{"error":"No session found for workspace","code":"SESSION_NOT_FOUND"}');
        return;
      }
      const snapshot = authenticatedSnapshot(sessionId, input, services);
      response.writeHead(200).end(JSON.stringify(snapshot));
      return;
    }
    if (!sessionId) throw new Error('Agent snapshot requires a bound session');
    const snapshot = services.runtime.snapshot(sessionId);
    if (!services.runtime.isAgentBound(sessionId, actor.nativeAgentId))
      throw new Error('Native agent is not bound to this session');
    response.writeHead(200).end(JSON.stringify(snapshot));
  },
  '/v1/session/workflow-document'(input, response, actor, services) {
    if (actor.kind !== 'user') {
      response.writeHead(403).end('{"error":"Workflow documents require an authenticated user"}');
      return;
    }
    const { sessionId, planId, passId, document, leaderAgentId, tasksScopeId } = input;
    if (
      typeof sessionId !== 'string' ||
      !sessionId ||
      typeof planId !== 'string' ||
      !planId ||
      (passId !== undefined && (typeof passId !== 'string' || !passId)) ||
      (document !== 'goal' &&
        document !== 'design' &&
        document !== 'plan' &&
        document !== 'tasks') ||
      (tasksScopeId !== undefined &&
        (document !== 'tasks' ||
          typeof tasksScopeId !== 'string' ||
          !/^[a-f0-9]{64}$/.test(tasksScopeId)))
    )
      throw new Error('A Session and a valid workflow document selection are required');
    const snapshot = authenticatedSnapshot(sessionId, input, services);
    if (leaderAgentId !== undefined) {
      const leader = snapshot.members.find(
        (member) => member.member.key === snapshot.definition.leaderKey,
      );
      if (leader?.binding?.state !== 'bound' || leader.binding.nativeAgentId !== leaderAgentId)
        throw new Error('Session identity does not match its native Leader');
    }
    const result = services.runtime.workflowDocument(sessionId, {
      planId,
      passId,
      document,
      tasksScopeId,
    });
    response.writeHead(200).end(JSON.stringify(result));
  },
  async '/v1/command'(input, response, actor, { runtime, activation }) {
    if (!input.sessionId || !isRuntimeCommand(input.command))
      throw new Error('sessionId and a valid runtime command are required');
    const metadataRecovery =
      actor.kind === 'user' &&
      ['mode.show', 'goal.show', 'planning.show', 'planning.questions', 'decision.answer'].includes(
        input.command.type,
      );
    const snapshot = runtime.snapshot(input.sessionId);
    if (metadataRecovery && activation.registeredWorkspace(input.sessionId) === undefined)
      activation.register(snapshot.session.workspaceRoot, input.sessionId);
    if (actor.kind === 'agent') {
      if (!runtime.isAgentBound(input.sessionId, actor.nativeAgentId)) {
        response.writeHead(403).end('{"error":"native agent is not bound to this session"}');
        return;
      }
    } else if (
      activation.registeredWorkspace(input.sessionId) !==
      canonicalWorkspace(snapshot.session.workspaceRoot)
    ) {
      response.writeHead(403).end('{"error":"session is not active in this runtime"}');
      return;
    }
    const value = await runtime.execute(input.sessionId, actor, input.command);
    response.writeHead(200).end(JSON.stringify({ value }));
  },
} satisfies Record<string, SessionHandler>;

type SessionRoute = keyof typeof sessionRoutes;

export function isSessionRoute(path: string | undefined): path is SessionRoute {
  return path !== undefined && Object.hasOwn(sessionRoutes, path);
}

export function handleSessionRoute(
  route: SessionRoute,
  parsed: object,
  response: ServerResponse,
  actor: RuntimeActor,
  services: Omit<SessionRouteServices, 'runtime'> & { runtime: SessionRuntime | undefined },
): void | Promise<void> {
  const { runtime, activation } = services;
  if (route === SESSION_OPEN_PATH && (!runtime || !activation.ready)) {
    response.writeHead(503).end('{"error":"Runtime session activation is not ready"}');
    return;
  }
  if (!runtime) {
    response.writeHead(503).end('{"error":"LTCook runtime is not ready"}');
    return;
  }
  return sessionRoutes[route](parsed as SessionRouteBody, response, actor, {
    ...services,
    runtime,
  });
}
