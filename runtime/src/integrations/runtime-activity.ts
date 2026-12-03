import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { activityToggleRpc, bugScanRunRpc } from '../paseo-plugin/shared/activity.js';
import { ReviewWorktreeSchema } from '../paseo-plugin/shared/session-worktrees.js';
import {
  repositoryAgentQueryInput,
  repositoryQueryWorkspaceSubscription,
  repositoryWorkspaceQueryInput,
} from '../paseo-plugin/shared/repository-query.js';
import type { createColgrepProvider } from '../repository/providers/colgrep.js';
import type { BugScanFinding, BugScanHunt, BugScanService } from '../services/bugscan.js';
import type { BugFixBatch, BugFixService } from '../services/bugfix.js';
import {
  githubIssueUrlSchema,
  type BugHunterConversation,
} from '../paseo-plugin/shared/bughunter.js';
import type { BugHunterIssueEntry } from '../services/bughunter-issues.js';
import { openRepositoryWorkspace, type RepositoryWorkspace } from '../repository/workspace.js';
import type { ConversationRecords } from '../session-memory/conversation.js';
import type { ToolCatalog } from '../tools/catalog.js';
import { RepositoryFilterError } from '../repository/filter.js';
import { repositoryEvidenceText } from '../tools/repository-evidence-text.js';
import {
  REPO_LOCATE_TOOL_NAME,
  REPO_SEARCH_TIMEOUT_MS,
  REPO_SEARCH_TOOL_NAME,
} from '../tools/workspace-tools.js';
import type { SessionSnapshot } from '../workflow-api/index.js';
import type { ActivityPreferences } from './activity-preferences.js';
import type { WorkspaceMcp } from './mcp.js';
import type { PaseoHost } from './paseo.js';
import type { PaseoWorkspaceServices } from './paseo-workspace-services.js';
import {
  reviewWorktreeIdentity,
  type ReviewWorktree,
  type SessionWorktrees,
} from './session-worktrees.js';
import {
  workspaceActivityRpc,
  workspaceServicesRpc,
} from '../paseo-plugin/shared/workspace-services.js';

import {
  subagentLifecycleArchiveRequest,
  subagentLifecycleListRequest,
  subagentLifecycleResponse,
} from '../paseo-plugin/shared/activity.js';
import type { BugFixAuthorization } from '../core/bugfix-authorization.js';
import type { createBugHunterIssueReporter } from '../services/bughunter-issues.js';
import type { RuntimeActor, RuntimeController } from '../workflow-api/index.js';

export interface ActivityServices {
  preferences: ActivityPreferences;
  colgrep: ReturnType<typeof createColgrepProvider>;
}

export interface BugScanActivity {
  service: BugScanService;
  scope: string;
  hasEditableCheckout: boolean;
  mode?: 'user' | 'dev';
  fixSetupBlocker?: string;
  readIssuePublications?(): readonly BugHunterIssueEntry[] | undefined;
  conversations?(
    scope: string,
    hunts: readonly { id: string; fixId?: string }[],
  ): Map<string, BugHunterConversation[]>;
}

interface ActivityDependencies {
  shutdownSignal: AbortSignal;
  activity?: ActivityServices;
  bugScan?: BugScanActivity;
  bugFix?: BugFixService;
  hasBugFixGrant?(): boolean;
  catalog?: ToolCatalog;
  workspaceServices?: PaseoWorkspaceServices;
  worktrees?: SessionWorktrees;
  lastDelivered: ConversationRecords['lastDelivered'];
  readSession(sessionId: string): SessionSnapshot | undefined;
  registeredWorkspace(sessionId: string): string | undefined;
  managedSessionForAgent(agentId: string): string | undefined;
  isAgentBound(sessionId: string, agentId: string): boolean;
  readGrantedWorkspace(
    agentId: string,
  ): ReturnType<WorkspaceMcp['repositorySearchWorkspace']> | undefined;
  listProviderSubagents(
    agentId: string,
  ): ReturnType<PaseoHost['listProviderSubagents']> | undefined;
}

type ActivityHandler = (
  parsed: object,
  response: ServerResponse,
  dependencies: ActivityDependencies,
) => void | Promise<void>;

const paseoWorkspaceRoot = z.string().refine(path.isAbsolute);
const repositoryWorkspaceRequest = repositoryQueryWorkspaceSubscription.input.extend({
  workspaceRoot: paseoWorkspaceRoot,
});
const repositoryQueryRequest = z.union([
  repositoryAgentQueryInput.extend({
    sessionId: z.string().min(1).max(1024).optional(),
    workspaceRoot: paseoWorkspaceRoot.optional(),
  }),
  repositoryWorkspaceQueryInput.extend({ workspaceRoot: paseoWorkspaceRoot }),
]);

async function openPaseoRepositoryWorkspace(root: string) {
  const workspace = await openRepositoryWorkspace(root).catch(() => undefined);
  return workspace && path.relative(workspace.root, root) === '' ? workspace : undefined;
}

function boundActivitySession(
  agentId: string,
  sessionId: string,
  dependencies: ActivityDependencies,
): SessionSnapshot | undefined {
  return dependencies.isAgentBound(sessionId, agentId)
    ? dependencies.readSession(sessionId)
    : undefined;
}

async function activityRepositoryScope(
  agentId: string,
  sessionId: string | undefined,
  dependencies: ActivityDependencies,
  reviewWorktree?: ReviewWorktree,
  signal?: AbortSignal,
) {
  const managedId = dependencies.managedSessionForAgent(agentId);
  if (managedId && sessionId && managedId !== sessionId) return;
  const boundId = managedId ?? sessionId;
  const session = boundId && boundActivitySession(agentId, boundId, dependencies);
  if (boundId && !session) return;
  const grant = session ? undefined : await dependencies.readGrantedWorkspace(agentId);
  const original = session ? session.session.workspaceRoot : grant?.root;
  let workspace: RepositoryWorkspace | undefined;
  if (original && dependencies.worktrees) {
    workspace = await dependencies.worktrees.repositoryWorkspace(
      { agentId, workspaceRoot: original, sessionId: boundId },
      reviewWorktree,
      signal,
    );
    if (workspace && grant) {
      const selected = workspace;
      workspace = {
        ...selected,
        async assertUnchanged() {
          await grant.assertUnchanged();
          await selected.assertUnchanged();
        },
      };
    }
  } else if (!reviewWorktree) {
    if (!session) workspace = grant;
    else if (dependencies.registeredWorkspace(session.session.id) === original && original)
      workspace = await openPaseoRepositoryWorkspace(original);
  }
  return { session: session || undefined, workspace };
}

function describeFinding({ confidence, cause, remedy, technicalDebt }: BugScanFinding) {
  return { confidence, cause, remedy: remedy?.description, technicalDebt };
}

function describeBugFix(fix?: BugFixBatch) {
  if (!fix) return;
  const ready = fix.remedies.filter(({ status }) => status === 'ready');
  return {
    id: fix.id,
    status: fix.status,
    failure: fix.failure,
    implemented: fix.operations.some(
      ({ stage, result }) =>
        ['implement', 'correct'].includes(stage.kind) && result?.status === 'completed',
    ),
    verified: Boolean(fix.verifiedTree),
    integrated: Boolean(fix.integratedRevision),
    installed: Boolean(fix.installedBuild),
    recovered: ready.length > 0 && ready.every(({ id }) => fix.recoveredRemedies.includes(id)),
  };
}

function scanSummary(hunts: readonly BugScanHunt[], enabled: boolean) {
  const hunt =
    hunts.findLast(({ status }) => status === 'running') ??
    hunts.find(({ status }) => status === 'queued') ??
    hunts.findLast(({ status }) => status === 'paused') ??
    hunts.at(-1);
  return {
    status: hunt?.status ?? 'idle',
    id: hunt?.id,
    enabled,
    failure: hunt?.failure,
    findings: hunt?.findings.map(describeFinding) ?? [],
  };
}

function scanDiagnostics(scan: BugScanActivity, dependencies: ActivityDependencies) {
  const repairBlocker =
    scan.mode === 'user'
      ? 'Source repair is disabled in User mode.'
      : !scan.hasEditableCheckout
        ? 'Source repair requires a registered editable LTCook checkout.'
        : !dependencies.bugFix
          ? (scan.fixSetupBlocker ?? 'BugFix setup is unavailable.')
          : dependencies.hasBugFixGrant?.() === false
            ? 'A standing BugFix grant is required.'
            : undefined;
  return { ...scan.service.diagnostics(scan.scope), repairBlocker };
}

const activityRoutes = {
  async '/v1/activity/bugscan'(parsed, response, dependencies) {
    const input = bugScanRunRpc.input.parse(parsed);
    const scan = dependencies.bugScan;
    if (
      !scan ||
      dependencies.activity?.preferences.enabled('bughunter') === false ||
      (scan.hasEditableCheckout && !(await openPaseoRepositoryWorkspace(scan.scope)))
    ) {
      response.writeHead(403).end('{"error":"BugScan is unavailable for this scope"}');
      return;
    }
    const fixes = scan.hasEditableCheckout ? dependencies.bugFix : undefined;
    switch (input.action) {
      case 'run':
        await scan.service.trigger(scan.scope);
        break;
      case 'pause':
        scan.service.pause(scan.scope);
        break;
      case 'resume':
        if (
          input.id &&
          scan.service.list().some(({ id, scope }) => id === input.id && scope === scan.scope)
        )
          scan.service.resume(input.id);
        break;
      case 'pause-fix':
      case 'resume-fix':
        if (!fixes) {
          response.writeHead(403).end('{"error":"BugFix is unavailable for this scope"}');
          return;
        }
        if (
          input.id &&
          fixes.list().some(({ id, scope }) => id === input.id && scope === scan.scope)
        ) {
          if (input.action === 'pause-fix') fixes.pause(input.id);
          else fixes.resume(input.id);
        }
        break;
    }
    response.writeHead(200).end('{"accepted":true}');
  },
  async '/v1/activity/workspace-touch'(parsed, response, dependencies) {
    const { workspaceId } = workspaceActivityRpc.input.parse(parsed);
    const service = dependencies.workspaceServices;
    if (!service) {
      response.writeHead(503).end('{"error":"Workspace Services are unavailable."}');
      return;
    }
    await service.recordActivity(workspaceId);
    response.writeHead(200).end(JSON.stringify({ recorded: true }));
  },
  '/v1/activity/workspace-services'(parsed, response, dependencies) {
    const { archiveAfterDays } = workspaceServicesRpc.input.parse(parsed);
    const service = dependencies.workspaceServices;
    if (!service) {
      response.writeHead(503).end('{"error":"Workspace Services are unavailable."}');
      return;
    }
    if (archiveAfterDays !== undefined) service.setArchiveAfterDays(archiveAfterDays);
    response
      .writeHead(200)
      .end(JSON.stringify(workspaceServicesRpc.output.parse(service.status())));
  },
  '/v1/activity/toggle'(parsed, response, dependencies) {
    const { feature, enabled } = activityToggleRpc.input.parse(parsed);
    const activity = dependencies.activity;
    if (!activity) {
      response.writeHead(503).end('{"error":"This Activity control is unavailable."}');
      return;
    }
    activity.preferences.set(feature, enabled);
    if (feature === 'rag-index') activity.colgrep.setIndexingEnabled(enabled);
    else if (!enabled) {
      if (dependencies.bugScan) dependencies.bugScan.service.pause(dependencies.bugScan.scope);
      for (const bugFix of dependencies.bugFix?.list() ?? []) dependencies.bugFix?.pause(bugFix.id);
    }
    response.writeHead(200).end(JSON.stringify({ enabled }));
  },
  async '/v1/activity/repository-query-workspace'(parsed, response, { activity, shutdownSignal }) {
    const input = repositoryWorkspaceRequest.safeParse(parsed);
    if (!input.success) {
      response.writeHead(400).end('{"error":"Invalid repository workspace request."}');
      return;
    }
    const workspace = await openPaseoRepositoryWorkspace(input.data.workspaceRoot);
    if (response.destroyed) return;
    if (shutdownSignal.aborted) {
      response.writeHead(503).end('{"error":"LTCook runtime is stopping."}');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    if (!workspace) {
      response.end('null\n');
      return;
    }

    // > Keep the existing scheduler authorization only while the Query Repo tab is open.
    const release = activity?.colgrep.indexService.activate(workspace);
    const cleanup = () => {
      response.off('close', cleanup);
      shutdownSignal.removeEventListener('abort', close);
      release?.();
    };
    const close = () => {
      cleanup();
      response.end();
    };
    response.once('close', cleanup);
    shutdownSignal.addEventListener('abort', close, { once: true });
    response.write(
      JSON.stringify({ identity: reviewWorktreeIdentity(workspace), path: workspace.root }) + '\n',
    );
  },
  async '/v1/activity/repository-query'(parsed, response, dependencies) {
    const input = repositoryQueryRequest.safeParse(parsed);
    if (!input.success) {
      response.writeHead(400).end('{"error":"Invalid repository query request."}');
      return;
    }
    const { catalog } = dependencies;
    if (!catalog) {
      response.writeHead(503).end('{"error":"LTCook repository tools are unavailable."}');
      return;
    }
    const query = input.data;
    const { workspaceIdentity, request } = query;
    const readWorkspace = (signal: AbortSignal) =>
      'agentId' in query
        ? activityRepositoryScope(
            query.agentId,
            query.sessionId,
            dependencies,
            query.reviewWorktree,
            signal,
          ).then((scope) => scope?.workspace)
        : openPaseoRepositoryWorkspace(query.workspaceRoot);
    const connection = new AbortController();
    const cancel = () => connection.abort();
    response.once('close', cancel);
    if (response.destroyed) cancel();
    const deadline = AbortSignal.timeout(REPO_SEARCH_TIMEOUT_MS);
    const signal = AbortSignal.any([connection.signal, deadline, dependencies.shutdownSignal]);
    let release: (() => void) | undefined;
    try {
      const workspace = await readWorkspace(signal);
      signal.throwIfAborted();
      if (!workspace) {
        response.writeHead(403).end('{"error":"The repository search scope is unavailable."}');
        return;
      }
      if (reviewWorktreeIdentity(workspace) !== workspaceIdentity) {
        response
          .writeHead(409)
          .end('{"error":"The worktree changed. Reopen Query Repo for the current worktree."}');
        return;
      }
      release = dependencies.activity?.colgrep.indexService.activate(workspace);
      const name = request.tool === 'search' ? REPO_SEARCH_TOOL_NAME : REPO_LOCATE_TOOL_NAME;
      const result = await catalog.invoke(name, request.input, {
        agentId: 'agentId' in query ? query.agentId : query.workspaceId,
        sessionId: 'agentId' in query ? query.sessionId : undefined,
        workspaceRoot: workspace.root,
        workspaceFileAccess: false,
        repositorySearchAccess: true,
        repositoryWorkspace: workspace,
        signal,
      });
      await workspace.assertUnchanged();
      const current = await readWorkspace(signal);
      signal.throwIfAborted();
      if (
        !current ||
        current.root !== workspace.root ||
        reviewWorktreeIdentity(current) !== workspaceIdentity
      ) {
        response.writeHead(403).end('{"error":"The repository search scope is unavailable."}');
        return;
      }
      response.writeHead(200).end(JSON.stringify({ text: repositoryEvidenceText(name, result) }));
    } catch (error) {
      if (connection.signal.aborted) return;
      if (dependencies.shutdownSignal.aborted) {
        response.writeHead(503).end('{"error":"LTCook runtime is stopping."}');
        return;
      }
      if (deadline.aborted) {
        response.writeHead(504).end('{"error":"The repository tool timed out."}');
        return;
      }
      const message =
        error instanceof RepositoryFilterError ||
        (error instanceof Error && error.message === 'Invalid tool arguments.')
          ? error.message
          : 'The repository tool could not run. Check its arguments and workspace access.';
      response.writeHead(400).end(JSON.stringify({ error: message }));
    } finally {
      release?.();
      response.off('close', cancel);
    }
  },
  async '/v1/activity/bughunter'(parsed, response, dependencies) {
    z.strictObject({}).parse(parsed);
    const scan = dependencies.bugScan;
    const enabled = dependencies.activity?.preferences.enabled('bughunter') ?? true;
    if (!scan) {
      response.writeHead(200).end(JSON.stringify({ available: false, hunts: [] }));
      return;
    }
    if (scan.hasEditableCheckout && !(await openPaseoRepositoryWorkspace(scan.scope))) {
      const diagnostics = scan.service.diagnostics(scan.scope, { hostOnly: true });
      if (!diagnostics.findings.length) {
        response.writeHead(200).end(JSON.stringify({ available: false, hunts: [] }));
        return;
      }
      response
        .writeHead(200)
        .end(JSON.stringify({ available: true, enabled, diagnostics, hunts: [] }));
      return;
    }
    const hunts = scan.service.list().filter(({ scope }) => scope === scan.scope);
    const recentHunts = hunts.slice(-30).reverse();
    const issueLinks = new Map<string, string>();
    if (scan.hasEditableCheckout) {
      for (const publication of scan.readIssuePublications?.() ?? []) {
        if (publication.status !== 'published') continue;
        const url = githubIssueUrlSchema.safeParse(publication.url);
        if (url.success) issueLinks.set(publication.draft.id, new URL(url.data).href);
      }
    }
    const fixes = scan.hasEditableCheckout
      ? dependencies.bugFix?.list().filter(({ scope }) => scope === scan.scope)
      : undefined;
    const repairs = new Map(fixes?.map((fix) => [fix.huntId, fix]));
    const activeFix =
      fixes?.findLast(({ status }) => status === 'queued' || status === 'running') ??
      fixes?.findLast(({ status }) => status === 'paused' || status === 'blocked') ??
      fixes?.at(-1);
    const conversations = scan.conversations?.(
      scan.scope,
      recentHunts.map(({ id }) => ({ id, fixId: repairs.get(id)?.id })),
    );
    response.writeHead(200).end(
      JSON.stringify({
        available: true,
        enabled,
        installationScan: { ...scanSummary(hunts, enabled), fix: describeBugFix(activeFix) },
        diagnostics: scanDiagnostics(scan, dependencies),
        hunts: recentHunts.map((hunt) => ({
          id: hunt.id,
          createdAt: hunt.createdAt,
          automatic: hunt.automatic,
          status: hunt.status,
          components: [...new Set(hunt.groups.map(({ component }) => component))],
          failure: hunt.failure,
          findings: hunt.findings.map((finding, index) => ({
            ...describeFinding(finding),
            issueUrl: issueLinks.get(`${hunt.id}:${index + 1}`),
            expectedBehavior: finding.violatedExpectation,
            mechanism: finding.mechanism,
            acceptanceCriteria: finding.remedy?.acceptanceCriteria ?? [],
          })),
          fix: describeBugFix(repairs.get(hunt.id)),
          conversations: conversations?.get(hunt.id) ?? [],
        })),
      }),
    );
  },
  async '/v1/activity/services'(parsed, response, dependencies) {
    const input = z
      .object({
        nativeAgentId: z.string().min(1),
        sessionId: z.string().min(1).optional(),
        reviewWorktree: ReviewWorktreeSchema.optional(),
      })
      .safeParse(parsed);
    if (!input.success) {
      response.writeHead(400).end('{}');
      return;
    }
    const { nativeAgentId: agentId, sessionId, reviewWorktree } = input.data;
    const scope = await activityRepositoryScope(
      agentId,
      sessionId,
      dependencies,
      reviewWorktree,
      AbortSignal.any([dependencies.shutdownSignal, AbortSignal.timeout(3500)]),
    );
    if (!scope) {
      response.writeHead(403).end('{}');
      return;
    }
    const { session, workspace } = scope;
    const colgrep = dependencies.activity?.colgrep;
    const [rag, subagents] = await Promise.all([
      workspace && colgrep
        ? colgrep.readStatus(workspace)
        : {
            availability: 'unavailable',
            activity: 'unknown',
            diagnostic: 'Repository search scope is unavailable.',
          },
      dependencies.listProviderSubagents(agentId)?.catch(() => undefined),
    ]);
    const assignment = session?.assignments.find(
      (value) =>
        value.nativeAgentId === agentId && (value.status === 'sending' || value.status === 'sent'),
    );
    const task = session?.tasks.find((value) => value.id === assignment?.taskId);
    response.writeHead(200).end(
      JSON.stringify({
        rag: {
          ...rag,
          indexingEnabled: dependencies.activity?.preferences.enabled('rag-index') ?? null,
        },
        task: task?.title,
        subagents,
        workspace: workspace && {
          root: workspace.root,
          identity: reviewWorktreeIdentity(workspace),
        },
        lastDelivered: session && dependencies.lastDelivered(session.session.id, agentId),
      }),
    );
  },
} satisfies Record<string, ActivityHandler>;

type ActivityRoute = keyof typeof activityRoutes;

export function isActivityRoute(path: string | undefined): path is ActivityRoute {
  return path !== undefined && Object.hasOwn(activityRoutes, path);
}

export function handleActivityRoute(
  route: ActivityRoute,
  parsed: object,
  response: ServerResponse,
  dependencies: ActivityDependencies,
): void | Promise<void> {
  return activityRoutes[route](parsed, response, dependencies);
}

export interface BugFixRoutes {
  service: BugFixService;
  authorization: BugFixAuthorization;
  issueReporter: ReturnType<typeof createBugHunterIssueReporter>;
}

export async function handleBugFixAuthorization(
  parsed: object,
  response: ServerResponse,
  actor: RuntimeActor,
  {
    bugFix,
    bugScan,
    shutdown,
  }: { bugFix?: BugFixRoutes; bugScan?: BugScanService; shutdown: AbortSignal },
) {
  if (!bugFix) {
    response.writeHead(403).end('{"error":"BugFix requires Dev mode and a verified repository."}');
    return;
  }
  const operation = z
    .discriminatedUnion('operation', [
      z.strictObject({ operation: z.literal('status') }),
      z.strictObject({ operation: z.literal('grant'), grant: z.unknown() }),
      z.strictObject({ operation: z.literal('revoke') }),
      z.strictObject({ operation: z.literal('prohibit'), prohibition: z.unknown() }),
      z.strictObject({ operation: z.literal('clear-prohibition'), id: z.string().min(1) }),
      z.strictObject({
        operation: z.literal('publish-issue'),
        issue: z.strictObject({
          id: z.string().min(1).max(128),
          title: z.string().min(1).max(256),
          body: z.string().min(1).max(16_384),
        }),
      }),
    ])
    .parse(parsed);
  const authorization = bugFix.authorization;
  switch (operation.operation) {
    case 'grant':
      authorization.grant(actor, operation.grant);
      break;
    case 'revoke':
      authorization.revoke(actor);
      break;
    case 'prohibit':
      authorization.prohibit(actor, operation.prohibition);
      break;
    case 'clear-prohibition':
      authorization.clearProhibition(actor, operation.id);
      break;
    case 'publish-issue':
      await bugFix.issueReporter.publish(operation.issue, {
        signal: AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]),
      });
      break;
  }
  response.writeHead(200).end(
    JSON.stringify({
      grant: authorization.current() ?? null,
      prohibitions: authorization.listProhibitions(),
      batches: bugFix.service.list(),
      issues: bugFix.issueReporter.list(),
      findings:
        bugScan?.list().flatMap((hunt) =>
          hunt.findings.map((finding, index) => ({
            id: `${hunt.id}:${index + 1}`,
            confidence: finding.confidence,
            cause: finding.cause,
            technicalDebt: finding.technicalDebt,
          })),
        ) ?? [],
    }),
  );
}

export async function handleSubagentLifecycle(
  parsed: object,
  response: ServerResponse,
  archive: boolean,
  runtime: Pick<RuntimeController, 'activitySubagents'>,
  subagentWorkspace?: (parentAgentId: string) => Promise<string | null>,
) {
  const input = archive
    ? subagentLifecycleArchiveRequest.parse(parsed)
    : { ...subagentLifecycleListRequest.parse(parsed), agentIds: undefined };
  if (archive && (await subagentWorkspace?.(input.parentAgentId)) !== input.workspaceId) {
    response.writeHead(403).end('{"error":"The coordinator workspace could not be verified"}');
    return;
  }
  const members = await runtime.activitySubagents(
    input.parentAgentId,
    archive ? { agents: input.agentIds } : undefined,
  );
  response.writeHead(200).end(JSON.stringify(subagentLifecycleResponse.parse({ members })));
}
