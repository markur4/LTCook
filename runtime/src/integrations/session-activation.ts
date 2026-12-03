import { statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { canonicalWorkspace } from '../core/workspace.js';
import type { Telemetry } from '../diagnostics/telemetry.js';
import {
  openRepositoryWorkspace,
  repositoryWorkspaceIdentity,
  type RepositoryWorkspace,
} from '../repository/workspace.js';
import type { RepositoryIndexService } from '../services/repository-index.js';
import type {
  ManagedCodexLaunch,
  RuntimeController,
  SessionSnapshot,
  TeamSelection,
} from '../workflow-api/index.js';
import { captureShellEnvironment } from './shell-environment.js';

interface WorkspaceSessionRequest {
  workspaceRoot: string;
  sessionId: string;
  teamSelection?: string | TeamSelection;
  leaderAgentId?: string;
  codex?: ManagedCodexLaunch;
}

type ActivateWorkspace = (
  request: WorkspaceSessionRequest & { shellEnvironment: Record<string, string> },
) => Promise<SessionSnapshot>;

type ActivationResult = { snapshot: SessionSnapshot } | { conflict: string };
type IndexAuthorization = { identity: string; stopIndexing?: () => void };

export function selectedTeamId(
  runtime: Pick<RuntimeController, 'teamCatalog'>,
  selection?: string | TeamSelection,
): string | null | undefined {
  if (selection === undefined) return;
  if (typeof selection !== 'string' && selection.kind === 'none') return null;
  const key = typeof selection === 'string' ? selection : selection.teamId;
  return runtime.teamCatalog().find((entry) => entry.selection === key || entry.teamId === key)
    ?.teamId;
}

export class SessionActivation {
  private readonly registered = new Map<string, string>();
  private readonly indexAuthorizations = new Map<string, IndexAuthorization>();
  private readonly passIndexes = new Map<string, Map<string, () => void>>();
  private readonly passIndexRefresh = new Map<string, AbortController>();
  private readonly revokedPassIndexes = new Set<string>();
  private readonly pending = new Map<
    string,
    { workspaceRoot: string; snapshot: Promise<SessionSnapshot> }
  >();
  private readonly startupShellEnvironment: Record<string, string>;
  private activateWorkspace?: ActivateWorkspace;

  constructor(
    startupEnvironment: NodeJS.ProcessEnv = process.env,
    private readonly repositoryIndex?: Pick<RepositoryIndexService, 'activate'>,
    private readonly telemetry?: Pick<Telemetry, 'record'>,
  ) {
    this.startupShellEnvironment = captureShellEnvironment(startupEnvironment);
  }

  setWorkspaceActivator(activate: ActivateWorkspace): void {
    this.activateWorkspace = activate;
  }

  get ready(): boolean {
    return this.activateWorkspace !== undefined;
  }

  registeredWorkspace(sessionId: string): string | undefined {
    return this.registered.get(sessionId);
  }

  register(
    workspaceRoot: string,
    sessionId: string,
    { authorizeRepositoryIndex = false }: { authorizeRepositoryIndex?: boolean } = {},
  ): void {
    const canonicalRoot = canonicalWorkspace(workspaceRoot);
    const existingRoot = this.registeredWorkspace(sessionId);
    if (existingRoot && existingRoot !== canonicalRoot)
      throw new Error('Session is already bound to a different workspace');
    this.registered.set(sessionId, canonicalRoot);
    if (authorizeRepositoryIndex) this.registerIndexScope(sessionId, canonicalRoot);
  }

  revokeRepositoryIndex(sessionId: string): void {
    if (
      this.registered.has(sessionId) ||
      this.passIndexRefresh.has(sessionId) ||
      this.passIndexes.has(sessionId)
    )
      this.revokedPassIndexes.add(sessionId);
    this.passIndexRefresh.get(sessionId)?.abort();
    this.passIndexRefresh.delete(sessionId);
    const leases = this.passIndexes.get(sessionId);
    this.passIndexes.delete(sessionId);
    for (const release of leases?.values() ?? []) release();
    this.revokeOriginalIndex(sessionId);
  }

  private revokeOriginalIndex(sessionId: string): void {
    const authorization = this.indexAuthorizations.get(sessionId);
    this.indexAuthorizations.delete(sessionId);
    authorization?.stopIndexing?.();
  }

  async refreshPassIndexes(
    sessionId: string,
    read: (signal: AbortSignal) => Promise<RepositoryWorkspace[]>,
    shutdown: AbortSignal,
  ): Promise<void> {
    const service = this.repositoryIndex;
    if (!service || shutdown.aborted || this.revokedPassIndexes.has(sessionId)) return;
    this.passIndexRefresh.get(sessionId)?.abort();
    const refresh = new AbortController();
    this.passIndexRefresh.set(sessionId, refresh);
    const signal = AbortSignal.any([refresh.signal, shutdown, AbortSignal.timeout(5000)]);
    try {
      const workspaces = await read(signal);
      if (signal.aborted) return;
      const leases = this.passIndexes.get(sessionId) ?? new Map<string, () => void>();
      const active = new Set<string>();
      for (const workspace of workspaces) {
        const key = JSON.stringify([workspace.root, workspace.identity, workspace.cacheIdentity]);
        active.add(key);
        if (!leases.has(key)) {
          const release = service.activate({
            ...workspace,
            assertUnchanged: async () => {
              await workspace.assertUnchanged();
              if (this.passIndexes.get(sessionId)?.get(key) !== release)
                throw new Error('The Pass worktree is no longer authorized for indexing.');
            },
          });
          leases.set(key, release);
        }
      }
      for (const [key, release] of leases) {
        if (active.has(key)) continue;
        release();
        leases.delete(key);
      }
      if (leases.size) this.passIndexes.set(sessionId, leases);
      else this.passIndexes.delete(sessionId);
    } finally {
      if (this.passIndexRefresh.get(sessionId) === refresh) this.passIndexRefresh.delete(sessionId);
    }
  }

  private registerIndexScope(sessionId: string, root: string): void {
    const indexService = this.repositoryIndex;
    if (!indexService) return;
    const operationId = randomUUID();
    const report = (message: string, cause?: unknown) => {
      void this.telemetry
        ?.record({
          component: 'repository-index',
          code: 'repository-index.activation-blocked',
          severity: 'warn',
          outcome: 'blocked',
          operationId,
          correlationId: operationId,
          message,
          cause,
          context: { sessionId },
        })
        .catch(() => {
          // > Optional repository indexing must never disrupt Session activation.
        });
    };
    let identity: string;
    try {
      const info = statSync(root, { bigint: true });
      if (!info.isDirectory()) throw new Error('The authorized worktree is not a directory.');
      identity = repositoryWorkspaceIdentity(info);
    } catch (error) {
      this.revokeOriginalIndex(sessionId);
      report('The authorized worktree could not be inspected for indexing.', error);
      return;
    }
    this.revokedPassIndexes.delete(sessionId);
    const previous = this.indexAuthorizations.get(sessionId);
    if (previous?.identity === identity) return;
    this.revokeOriginalIndex(sessionId);

    const authorization: IndexAuthorization = { identity };
    this.indexAuthorizations.set(sessionId, authorization);
    void openRepositoryWorkspace(root)
      .then((workspace) => {
        if (this.indexAuthorizations.get(sessionId) !== authorization) return;
        if (workspace.root !== root || workspace.identity !== identity) {
          this.indexAuthorizations.delete(sessionId);
          report('The authorized worktree changed before indexing could start.');
          return;
        }
        authorization.stopIndexing = indexService.activate({
          ...workspace,
          assertUnchanged: async () => {
            await workspace.assertUnchanged();
            if (this.indexAuthorizations.get(sessionId) !== authorization)
              throw new Error('The Session worktree is no longer authorized for indexing.');
          },
        });
      })
      .catch((error: unknown) => {
        if (this.indexAuthorizations.get(sessionId) === authorization) {
          this.indexAuthorizations.delete(sessionId);
          report('The authorized worktree could not be opened for indexing.', error);
        }
      });
  }

  async open(
    runtime: Pick<RuntimeController, 'snapshot' | 'teamCatalog'>,
    request: WorkspaceSessionRequest & { shellEnvironment?: Record<string, string> },
  ): Promise<ActivationResult> {
    const activateWorkspace = this.activateWorkspace;
    if (!activateWorkspace) throw new Error('Runtime session activation is not ready');

    const { sessionId, teamSelection, leaderAgentId, shellEnvironment, codex } = request;
    const workspaceRoot = canonicalWorkspace(request.workspaceRoot);
    const registeredWorkspace = this.registeredWorkspace(sessionId);
    if (registeredWorkspace && registeredWorkspace !== workspaceRoot)
      return { conflict: 'Session is already bound to a different workspace' };
    const selected = selectedTeamId(runtime, teamSelection);
    if (registeredWorkspace) {
      const snapshot = runtime.snapshot(sessionId);
      if (teamSelection && snapshot.session.teamId !== selected)
        return { conflict: 'Session Team is immutable' };
      if (!leaderAgentId && !codex) {
        this.registerIndexScope(sessionId, workspaceRoot);
        return { snapshot };
      }
    }

    // > Explicit Leader adoption makes its own native request.
    let entry = leaderAgentId ? undefined : this.pending.get(sessionId);
    if (entry && entry.workspaceRoot !== workspaceRoot)
      return { conflict: 'Session initialization is already requested for a different workspace' };
    if (!entry) {
      entry = {
        workspaceRoot,
        snapshot: activateWorkspace({
          workspaceRoot,
          sessionId,
          teamSelection,
          ...(leaderAgentId ? { leaderAgentId } : {}),
          ...(codex ? { codex } : {}),
          shellEnvironment: captureShellEnvironment(
            shellEnvironment ?? this.startupShellEnvironment,
          ),
        }),
      };
      if (!leaderAgentId) this.pending.set(sessionId, entry);
    }
    let snapshot: SessionSnapshot;
    try {
      snapshot = await entry.snapshot;
    } finally {
      if (this.pending.get(sessionId) === entry) this.pending.delete(sessionId);
    }
    if (
      snapshot.session.id !== sessionId ||
      canonicalWorkspace(snapshot.session.workspaceRoot) !== workspaceRoot
    )
      return { conflict: 'Runtime opened a different workspace session' };
    if (teamSelection && snapshot.session.teamId !== selected)
      return { conflict: 'Session Team is immutable' };
    this.register(workspaceRoot, snapshot.session.id, { authorizeRepositoryIndex: true });
    return { snapshot };
  }
}
