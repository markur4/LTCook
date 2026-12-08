import { once } from 'node:events';
import { stockModes } from '../mode-api/index.js';
import { z } from 'zod';
import {
  WorkflowControlCommandSchema,
  WorkflowControlStateSchema,
} from '../paseo-plugin/shared/workflow.js';
import type { SessionWorktrees } from './session-worktrees.js';
import type { ServerResponse } from 'node:http';
import { canonicalWorkspace } from '../core/workspace.js';
import { ResolvedModelSchema, type ResolvedModel } from '../models/aliases.js';
import { isRuntimeCommand } from '../workflow-api/commands.js';
import type { CreateAgentOptions, RuntimeActor, RuntimeController } from '../workflow-api/index.js';
import { selectedTeamId, type SessionActivation } from './session-activation.js';
import {
  TeamSelectionRequestSchema,
  TeamSelectionSchema,
} from '../paseo-plugin/shared/team-catalog.js';
import type { TeamSelection } from '../workflow-api/index.js';

export class SessionRouteError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 503,
    message: string,
    readonly code?: 'SESSION_IDENTITY_REQUIRED' | 'SESSION_NOT_FOUND',
  ) {
    super(message);
  }
}

export const SESSION_OPEN_PATH = '/v1/session/open';

export type PrepareSession = (
  options: CreateAgentOptions,
  leaderAgentId: string,
  savedModel?: ResolvedModel,
  useNativeModel?: boolean,
) => Promise<{ env: Record<string, string>; mcpServers?: Record<string, unknown> }>;

type SessionRuntime = Pick<
  RuntimeController,
  | 'snapshot'
  | 'workflowDocument'
  | 'workingWorkflowDocument'
  | 'userWorkflowFile'
  | 'teamCatalog'
  | 'listSessions'
  | 'execute'
  | 'isAgentBound'
  | 'managedCodexAgent'
  | 'managedSessionForAgent'
  | 'sessionForConversation'
  | 'historicalTeamMembers'
  | 'scopedTeamMembers'
  | 'teamBinding'
  | 'teamBindingRevision'
  | 'teamPreparing'
  | 'teamPreparation'
  | 'teamLoaded'
  | 'changeTeam'
  | 'cancelTeamChange'
>;

interface SessionRouteBody {
  sessionId?: string;
  nativeAgentId?: string;
  workspaceRoot?: string;
  teamSelection?: string | TeamSelection;
  useNativeModel?: unknown;
  leaderAgentId?: string;
  shellEnvironment?: unknown;
  savedModel?: unknown;
  teamRequestId?: unknown;
  command?: unknown;
  planId?: unknown;
  passId?: unknown;
  document?: unknown;
  tasksScopeId?: unknown;
  goalId?: unknown;
  working?: unknown;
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
    const snapshot = runtime.snapshot(sessionId);
    if (!requestedWorkspace || typeof input.leaderAgentId !== 'string' || !input.leaderAgentId)
      throw new SessionRouteError(
        409,
        'Session is not active in this runtime',
        'SESSION_IDENTITY_REQUIRED',
      );
    const selected = selectedTeamId(runtime, input.teamSelection);
    const leader = snapshot.members.find((member) => member.member.key === snapshot.ownerKey);
    if (
      (input.teamSelection !== undefined && selected !== snapshot.session.teamId) ||
      requestedWorkspace !== canonicalWorkspace(snapshot.session.workspaceRoot) ||
      leader?.binding?.state !== 'bound' ||
      leader.binding.nativeAgentId !== input.leaderAgentId
    )
      throw new SessionRouteError(403, 'Saved Session identity does not match its native Leader');
    // > History reads retain metadata without activating or reconciling native agents.
    return snapshot;
  }
  if (requestedWorkspace && registeredWorkspace !== requestedWorkspace)
    throw new SessionRouteError(403, 'Session does not belong to the requested workspace');
  const snapshot = runtime.snapshot(sessionId);
  if (canonicalWorkspace(snapshot.session.workspaceRoot) !== registeredWorkspace)
    throw new SessionRouteError(403, 'Session does not belong to its registered workspace');
  return snapshot;
}

function sessionPost(handler: SessionHandler, forbiddenMessage?: string) {
  return {
    method: 'POST' as const,
    authority: forbiddenMessage ? ('user' as const) : ('authenticated' as const),
    forbiddenMessage,
    handler,
  };
}

const sessionRoutes = {
  [SESSION_OPEN_PATH]: sessionPost(async (input, response, actor, { runtime, activation }) => {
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
      throw new SessionRouteError(400, 'Invalid managed Codex Session configuration');
    }
    if (
      typeof workspaceRoot !== 'string' ||
      !workspaceRoot ||
      typeof sessionId !== 'string' ||
      !sessionId ||
      (!TeamSelectionRequestSchema.safeParse(teamSelection).success &&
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
          snapshot.members.find((item) => item.member.key === snapshot.ownerKey)?.binding
            ?.nativeAgentId ?? null,
      }),
    );
  }, 'user authentication required'),
  '/v1/session/prepare': sessionPost(
    async (input, response, _actor, { runtime, prepareSession }) => {
      if (!prepareSession) throw new SessionRouteError(503, 'Session preparation is not ready');
      const { sessionId, workspaceRoot, teamSelection, leaderAgentId } = input;
      if (!sessionId || !workspaceRoot || leaderAgentId !== sessionId)
        throw new SessionRouteError(400, 'Explicit Session Leader identity is required');
      const snapshot = runtime.snapshot(sessionId);
      const selected = selectedTeamId(runtime, teamSelection);
      const leader = snapshot.members.find((item) => item.member.key === snapshot.ownerKey);
      if (
        (teamSelection !== undefined && selected !== snapshot.session.teamId) ||
        canonicalWorkspace(workspaceRoot) !== snapshot.session.workspaceRoot ||
        !leader ||
        leader.binding?.nativeAgentId !== leaderAgentId
      )
        throw new SessionRouteError(403, 'Session preparation identity does not match its binding');
      const requestId = typeof input.teamRequestId === 'string' ? input.teamRequestId : undefined;
      const staged = requestId && runtime.teamPreparation(sessionId, leaderAgentId, requestId);
      if ((requestId && !staged) || (!requestId && runtime.teamPreparing?.(sessionId)))
        throw new SessionRouteError(409, 'Paseo has not reserved this native Team preparation');
      const savedModel = Object.hasOwn(input, 'savedModel')
        ? ResolvedModelSchema.parse(input.savedModel)
        : undefined;
      const teamBindingRevision = staged
        ? staged.revision
        : runtime.teamBindingRevision?.(leaderAgentId);
      const prepared = await prepareSession(
        {
          member: staged ? staged.member : leader.member,
          sessionId: snapshot.session.id,
          teamInstanceId: staged ? staged.teamInstanceId : snapshot.session.teamInstanceId,
          teamId: staged ? staged.teamId : snapshot.session.teamId,
          ...(teamBindingRevision && { teamBindingRevision }),
          workspaceRoot: snapshot.session.workspaceRoot,
        },
        leaderAgentId,
        savedModel,
        input.useNativeModel === true,
      );
      if (staged) prepared.env.LTCOOK_TEAM_REQUEST_ID = staged.requestId;
      const { LTCOOK_RESOLVED_MODEL: _model, ...nativeEnv } = prepared.env;
      response
        .writeHead(200)
        .end(
          JSON.stringify(
            input.useNativeModel === true ? { ...prepared, env: nativeEnv } : prepared,
          ),
        );
    },
    'user authentication required',
  ),
  '/v1/session/change-team': sessionPost(async (input, response, _actor, { runtime }) => {
    const request = z
      .strictObject({
        nativeAgentId: z.string().min(1),
        requestId: z.string().min(1).max(128),
        expectedRevision: z.number().int().nonnegative(),
        targetTeam: TeamSelectionSchema,
      })
      .parse(input);
    response.writeHead(200).end(JSON.stringify(await runtime.changeTeam(request)));
  }, 'user authentication required'),
  '/v1/session/cancel-team-change': sessionPost(async (input, response, _actor, { runtime }) => {
    const { nativeAgentId, requestId, expectedRevision } = z
      .strictObject({
        nativeAgentId: z.string().min(1),
        requestId: z.string().min(1).max(128),
        expectedRevision: z.number().int().nonnegative(),
      })
      .parse(input);
    response
      .writeHead(200)
      .end(
        JSON.stringify(await runtime.cancelTeamChange(nativeAgentId, requestId, expectedRevision)),
      );
  }, 'user authentication required'),
  '/v1/session/team-loaded': sessionPost((input, response, actor, { runtime }) => {
    const { sessionId, nativeAgentId, requestId, providerSessionId, teamId } = z
      .strictObject({
        sessionId: z.string().min(1),
        nativeAgentId: z.string().min(1),
        requestId: z.string().min(1).max(128),
        providerSessionId: z.string().min(1),
        teamId: z.string().min(1).nullable(),
      })
      .parse(input);
    if (actor.kind !== 'agent' || actor.nativeAgentId !== nativeAgentId)
      throw new SessionRouteError(403, 'A verified native guidance receipt is required');
    runtime.teamLoaded(sessionId, nativeAgentId, requestId, providerSessionId, teamId);
    response.writeHead(200).end('{}');
  }),
  '/v1/session/team-context': sessionPost(async (input, response, _actor, { runtime }) => {
    if (typeof input.nativeAgentId !== 'string' || !input.nativeAgentId)
      throw new SessionRouteError(400, 'A native conversation identity is required');
    const sessionId = runtime.sessionForConversation(input.nativeAgentId);
    if (!sessionId) {
      response.writeHead(200).end('null');
      return;
    }
    const teamBinding = await runtime.teamBinding(sessionId);
    const { session, members, ownerKey, definition, assignments, tasks, blockers } =
      runtime.snapshot(sessionId);
    const appliedTeamId = teamBinding.applied.kind === 'team' ? teamBinding.applied.teamId : null;
    if (session.teamId !== appliedTeamId)
      throw new SessionRouteError(
        409,
        'The Team changed while Activity was loading. Refresh Activity.',
      );
    const retired = runtime.historicalTeamMembers(sessionId);
    const retiredIds = new Set(retired.map(({ id }) => id));
    if (
      !runtime.isAgentBound(sessionId, input.nativeAgentId) &&
      !members.some(({ binding }) => binding?.nativeAgentId === input.nativeAgentId) &&
      !retiredIds.has(input.nativeAgentId)
    ) {
      response.writeHead(200).end('null');
      return;
    }
    const owner = members.find(({ member }) => member.key === ownerKey)?.binding;
    if (!owner?.nativeAgentId || owner.state !== 'bound')
      throw new SessionRouteError(409, 'The owning native conversation binding is unavailable');
    const titles = new Map(tasks.map((task) => [task.id, task.title]));
    const work = new Map<string, string>();
    for (const assignment of assignments) {
      const title = titles.get(assignment.taskId);
      if (title && assignment.status !== 'reported') work.set(assignment.nativeAgentId, title);
    }
    response.writeHead(200).end(
      JSON.stringify({
        sessionId,
        workspaceRoot: session.workspaceRoot,
        ownerAgentId: owner.nativeAgentId,
        teamId: session.teamId,
        teamName: definition?.name ?? null,
        teamBinding,
        work: [...work].map(([agentId, title]) => ({ agentId, title })),
        members: [
          ...members.filter(({ binding }) => !retiredIds.has(binding?.nativeAgentId ?? '')),
          ...runtime.scopedTeamMembers(sessionId),
          ...retired,
        ].map(({ member, binding }) => ({
          key: member.key,
          name: member.name,
          agentId: binding?.nativeAgentId ?? null,
          roles: member.roles,
          lifetime: member.lifetime,
          readOnly: member.readOnly,
          binding: binding && { state: binding.state, blocker: binding.blocker },
        })),
        ...(definition && {
          review: {
            mode: definition.reviewPolicy.mode,
            required: definition.reviewPolicy.required,
          },
          routing: definition.routing,
        }),
        blockers,
        rules:
          definition?.resources.filter(({ kind }) => kind === 'rule').map(({ path }) => path) ?? [],
      }),
    );
  }, 'user authentication required'),
  '/v1/team/catalog': sessionPost((_input, response, _actor, { runtime }) => {
    response.writeHead(200).end(JSON.stringify({ teams: runtime.teamCatalog() }));
  }, 'user authentication required'),
  '/v1/session/list': sessionPost((input, response, _actor, { runtime }) => {
    if (!input.workspaceRoot) throw new SessionRouteError(400, 'workspaceRoot is required');
    const catalog = runtime.teamCatalog();
    const sessions = runtime
      .listSessions(
        input.workspaceRoot,
        typeof input.teamSelection === 'string' ? input.teamSelection : undefined,
      )
      .map((session) => {
        const selected = catalog.find((team) => team.teamId === session.teamId);
        if (session.teamId !== null && selected?.status !== 'installed')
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
          (item) => item.member.key === snapshot.ownerKey,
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
  }, 'user authentication required'),
  '/v1/snapshot': sessionPost((input, response, actor, services) => {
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
    if (!sessionId) throw new SessionRouteError(403, 'Agent snapshot requires a bound session');
    if (!services.runtime.isAgentBound(sessionId, actor.nativeAgentId))
      throw new SessionRouteError(403, 'Native agent is not bound to this session');
    response.writeHead(200).end(JSON.stringify(services.runtime.snapshot(sessionId)));
  }),
  '/v1/session/workflow-document': sessionPost((input, response, _actor, services) => {
    const { sessionId, planId, goalId, passId, document, leaderAgentId, tasksScopeId } = input;
    if (
      typeof sessionId !== 'string' ||
      !sessionId ||
      (planId === undefined
        ? !(input.working === true && document === 'goal' && typeof goalId === 'string' && goalId)
        : typeof planId !== 'string' || !planId) ||
      (goalId !== undefined && (typeof goalId !== 'string' || !goalId)) ||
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
      throw new SessionRouteError(
        400,
        'A Session and a valid workflow document selection are required',
      );
    const snapshot = authenticatedSnapshot(sessionId, input, services);
    if (leaderAgentId !== undefined) {
      const leader = snapshot.members.find((member) => member.member.key === snapshot.ownerKey);
      if (leader?.binding?.state !== 'bound' || leader.binding.nativeAgentId !== leaderAgentId)
        throw new SessionRouteError(403, 'Session identity does not match its native Leader');
    }
    const selection = { passId, document, tasksScopeId } as const;
    if (input.working === true) {
      if (!leaderAgentId) throw new SessionRouteError(403, 'A verified native Leader is required');
      const working = services.runtime.workingWorkflowDocument?.(sessionId, {
        ...selection,
        planId: typeof planId === 'string' ? planId : undefined,
        goalId,
      });
      response.writeHead(200).end(JSON.stringify(working ?? null));
      return;
    }
    if (typeof planId !== 'string') throw new SessionRouteError(400, 'A Plan is required');
    const result = services.runtime.workflowDocument(sessionId, { ...selection, planId });
    response.writeHead(200).end(JSON.stringify(result));
  }, 'Workflow documents require an authenticated user'),
  '/v1/command': sessionPost(async (input, response, actor, { runtime, activation }) => {
    if (!input.sessionId || !isRuntimeCommand(input.command))
      throw new SessionRouteError(400, 'sessionId and a valid runtime command are required');
    if (actor.kind === 'agent') {
      if (!runtime.isAgentBound(input.sessionId, actor.nativeAgentId)) {
        response.writeHead(403).end('{"error":"native agent is not bound to this session"}');
        return;
      }
    } else {
      const snapshot = runtime.snapshot(input.sessionId);
      const registeredWorkspace = activation.registeredWorkspace(input.sessionId);
      const metadataRecovery = [
        'mode.show',
        'goal.show',
        'planning.show',
        'planning.questions',
        'decision.answer',
      ].includes(input.command.type);
      if (metadataRecovery && registeredWorkspace === undefined) {
        activation.register(snapshot.session.workspaceRoot, input.sessionId);
      } else if (registeredWorkspace !== canonicalWorkspace(snapshot.session.workspaceRoot)) {
        response.writeHead(403).end('{"error":"session is not active in this runtime"}');
        return;
      }
    }
    const value = await runtime.execute(input.sessionId, actor, input.command);
    response.writeHead(200).end(JSON.stringify({ value }));
  }),
};

type SessionRoute = keyof typeof sessionRoutes;

export function isSessionRoute(path: string | undefined): path is SessionRoute {
  return path !== undefined && Object.hasOwn(sessionRoutes, path);
}

export function sessionRoutePolicy(route: SessionRoute) {
  const { method, authority, forbiddenMessage } = sessionRoutes[route];
  return { method, authority, forbiddenMessage };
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
  return sessionRoutes[route].handler(parsed as SessionRouteBody, response, actor, {
    ...services,
    runtime,
  });
}

interface WorkflowRouteServices {
  runtime(): RuntimeController | undefined;
  activation: SessionActivation;
  shutdown: AbortSignal;
  worktrees?: SessionWorktrees;
}

const worktreeRequest = z.object({
  nativeAgentId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  observe: z.boolean().optional(),
});

async function streamSessionState(
  worktrees: SessionWorktrees,
  watchKey: string,
  response: ServerResponse,
  shutdown: AbortSignal,
  read: (signal: AbortSignal) => Promise<unknown> | unknown,
  fallback: object,
  refreshInterval?: number,
): Promise<void> {
  const connection = new AbortController();
  const closed = () => connection.abort();
  response.once('close', closed);
  if (response.destroyed) closed();
  const signal = AbortSignal.any([connection.signal, shutdown]);
  let changed = true;
  let resume: (() => void) | undefined;
  const stop = worktrees.observe(watchKey, () => {
    changed = true;
    resume?.();
  });
  try {
    if (signal.aborted) return;
    response.writeHead(200, {
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-store',
    });
    let lastFrame: string | undefined;
    while (!signal.aborted) {
      changed = false;
      const snapshot = await Promise.resolve()
        .then(() => read(AbortSignal.any([signal, AbortSignal.timeout(3500)])))
        .catch(() => undefined);
      if (signal.aborted) break;
      const frame = JSON.stringify(snapshot ?? fallback);
      if (frame !== lastFrame) {
        lastFrame = frame;
        if (!response.write(`${frame}\n`)) await once(response, 'drain', { signal });
      }
      if (changed) continue;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resume = undefined;
          resolve();
        };
        const timer =
          refreshInterval === undefined ? undefined : setTimeout(finish, refreshInterval);
        signal.addEventListener('abort', finish, { once: true });
        resume = finish;
        if (signal.aborted || changed) finish();
      });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    stop();
    response.off('close', closed);
    if (!response.destroyed) response.end();
  }
}

function readWorkflowState(
  runtime: RuntimeController | undefined,
  input: { nativeAgentId: string; workspaceRoot: string; sessionId?: string },
) {
  const sessionId = runtime?.managedSessionForAgent(input.nativeAgentId);
  if (!runtime || !sessionId || (input.sessionId !== undefined && input.sessionId !== sessionId))
    return;
  const snapshot = runtime.snapshot(sessionId);
  const leader = snapshot.members.find(({ member }) => member.key === snapshot.ownerKey)?.binding;
  if (
    !snapshot.sessionMode ||
    !snapshot.modeCatalog ||
    leader?.state !== 'bound' ||
    leader.nativeAgentId !== input.nativeAgentId ||
    leader.workspaceRoot !== canonicalWorkspace(input.workspaceRoot)
  )
    return;
  const plan = snapshot.planning.find(({ id }) => id === snapshot.workflow?.planId);
  const approval = snapshot.approvals.findLast(
    ({ scope }) =>
      scope.action === 'plan.execute' &&
      scope.resourceId === plan?.id &&
      scope.revision === plan?.revision,
  );
  const access = runtime.nativeWorkflowPolicy?.({
    nativeAgentId: input.nativeAgentId,
    workspaceRoot: leader.workspaceRoot,
    operation: 'turn',
  });
  return WorkflowControlStateSchema.parse({
    sessionId,
    leaderAgentId: input.nativeAgentId,
    sessionMode: snapshot.sessionMode,
    modeCatalog: snapshot.modeCatalog,
    ...(access?.managed && {
      nativeAccess: { kind: access.access.kind, reason: access.reason },
    }),
    blockingDecisions: snapshot.decisions.filter(
      ({ planId, blocking, answer }) => planId === plan?.id && blocking && answer === undefined,
    ),
    pendingDecisions: snapshot.decisions.filter(
      ({ planId, answer }) => planId === plan?.id && answer === undefined,
    ),
    questions: snapshot.questions,
    workflowFollowUps: snapshot.workflowFollowUps,
    canRevise: plan?.stage === 'awaiting-approval' || plan?.stage === 'rejected',
    presentationId: plan?.presentationId,
    canContinue: plan?.stage === 'preparing' && plan.preparationOnly === true,
    goal: snapshot.goal,
    workflow: snapshot.workflow,
    approval:
      plan?.stage === 'approved'
        ? approval?.decision === 'approved'
          ? 'approved'
          : 'revoked'
        : plan?.stage === 'awaiting-approval'
          ? 'pending'
          : plan?.stage === 'rejected'
            ? 'rejected'
            : 'none',
    activePasses: snapshot.passes.filter(
      ({ id, status }) => status === 'running' && plan?.passIds?.includes(id),
    ),
  });
}

export async function handleSessionWorktrees(
  parsed: object,
  response: ServerResponse,
  services: WorkflowRouteServices,
) {
  const { nativeAgentId, observe, ...requestScope } = worktreeRequest.parse(parsed);
  const service = services.worktrees;
  if (!service) {
    response.writeHead(503).end('{"error":"Session worktrees are unavailable."}');
    return;
  }
  const scope = { ...requestScope, agentId: nativeAgentId };
  if (observe) {
    const key =
      services.runtime()?.managedSessionForAgent?.(nativeAgentId) ??
      scope.sessionId ??
      nativeAgentId;
    await streamSessionState(
      service,
      key,
      response,
      services.shutdown,
      (signal) => service.read(scope, signal),
      {
        agentId: scope.agentId,
        sessionId: key,
        original: scope.workspaceRoot,
        resolution: { kind: 'unavailable', reason: 'Worktree resolution did not respond.' },
        available: [],
      },
      1200,
    );
    return;
  }
  const snapshot = await service.read(scope, AbortSignal.timeout(3500));
  response.writeHead(200).end(JSON.stringify(snapshot));
  return;
}

const startingPreparation = new Set<string>();

export async function handleWorkflowState(
  parsed: object,
  response: ServerResponse,
  services: WorkflowRouteServices,
) {
  const scope = worktreeRequest
    .extend({ command: WorkflowControlCommandSchema.optional() })
    .parse(parsed);
  const runtime = services.runtime();
  const read = () => readWorkflowState(services.runtime(), scope);
  let snapshot = read();
  if (!snapshot) {
    response.writeHead(404).end('{}');
    return;
  }
  const { command } = scope;
  if (command && runtime) {
    if (scope.observe)
      throw new SessionRouteError(400, 'Workflow observation cannot carry a command.');
    const { session } = runtime.snapshot(snapshot.sessionId);
    services.activation.register(session.workspaceRoot, session.id);
    await runtime.openSession({
      id: session.id,
      teamSelection: session.teamId ?? { kind: 'none' },
      workspaceRoot: session.workspaceRoot,
    });
    snapshot = read();
    if (runtime !== services.runtime() || snapshot?.sessionId !== session.id)
      throw new SessionRouteError(409, 'The active LTCook Session binding changed.');
    if ('planId' in command && command.planId && command.planId !== snapshot.workflow?.planId)
      throw new SessionRouteError(
        409,
        'The active Plan changed. Refresh the workflow before retrying.',
      );
    const selectedGoal =
      'goalId' in command
        ? command.goalId
        : command.type === 'planning.approve'
          ? command.goal?.goalId
          : undefined;
    if (selectedGoal && selectedGoal !== snapshot.goal?.id)
      throw new SessionRouteError(
        409,
        'The active Goal changed. Refresh the workflow before retrying.',
      );
    const actor = { kind: 'user' } as const;
    const sessionId = snapshot.sessionId;
    if (command.type === 'mode.set' && startingPreparation.has(sessionId))
      throw new SessionRouteError(409, 'Wait for the current preparation to open.');
    if (
      command.type === 'mode.set' &&
      command.expectedRevision === snapshot.sessionMode.revision &&
      (command.mode === stockModes.design || command.mode === stockModes.plan) &&
      (!snapshot.workflow || snapshot.workflow.mode === 'complete') &&
      (!snapshot.goal ||
        snapshot.goal.status === 'preparing' ||
        snapshot.goal.status === 'completed' ||
        snapshot.goal.status === 'abandoned')
    ) {
      startingPreparation.add(sessionId);
      try {
        // An explicit switch also opens the working document when a Goal is preparing.
        await runtime.execute(sessionId, actor, command);
        const selected = read();
        if (
          selected?.sessionId !== sessionId ||
          selected.sessionMode.mode !== command.mode ||
          (selected.workflow && selected.workflow.mode !== 'complete')
        )
          throw new SessionRouteError(
            409,
            'The active preparation changed. Open the current document.',
          );
        await runtime.execute(sessionId, actor, {
          type: command.mode === stockModes.design ? 'planning.design.start' : 'planning.start',
          title: command.mode === stockModes.design ? 'Design' : 'Plan',
          ...(selected.goal?.status === 'preparing' &&
            !selected.goal.planId && { goalId: selected.goal.id }),
        });
      } finally {
        startingPreparation.delete(sessionId);
      }
    } else await runtime.execute(sessionId, actor, command);
    response.writeHead(200).end(JSON.stringify(read() ?? { kind: 'unavailable' }));
    return;
  }
  const service = services.worktrees;
  if (scope.observe && service) {
    await streamSessionState(
      service,
      snapshot.sessionId,
      response,
      services.shutdown,
      () => {
        const current = read();
        return current && { kind: 'snapshot', snapshot: current };
      },
      { kind: 'unavailable' },
    );
    return;
  }
  if (scope.observe) {
    response.writeHead(503).end('{}');
    return;
  }
  response.writeHead(200).end(JSON.stringify(snapshot));
  return;
}
