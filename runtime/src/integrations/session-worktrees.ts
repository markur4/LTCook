import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { listGitWorktrees } from '../repository/providers/git.js';
import { openRepositoryWorkspace, type RepositoryWorkspace } from '../repository/workspace.js';
import type { PassWorktreeResolution, RuntimeController } from '../workflow-api/index.js';
import { hasGitCheckout } from './pass-worktree-preparation.js';

export interface WorktreeRequest {
  agentId: string;
  workspaceRoot: string;
  sessionId?: string;
}

export interface ReviewWorktree {
  path: string;
  identity: string;
}

interface AvailableWorktree extends ReviewWorktree {
  branch?: string;
}
type ReviewResolution =
  | (PassWorktreeResolution & { identity?: string; branch?: string })
  | ({ kind: 'assigned'; passId?: string; branch?: string } & ReviewWorktree);

type ManagedWorktrees = Pick<
  RuntimeController,
  'managedSessionForAgent' | 'resolvePassWorktree' | 'snapshot'
>;

export function reviewWorktreeIdentity(workspace: RepositoryWorkspace): string {
  return JSON.stringify([workspace.identity, workspace.cacheIdentity]);
}

/** Project Core's managed checkout and verify the agent-scoped unmanaged fallback. */
export class SessionWorktrees {
  private readonly reports = new Map<string, ReviewWorktree & { root: string }>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(
    private readonly gitPath: string,
    private readonly runtime: () => ManagedWorktrees | undefined = () => undefined,
  ) {}

  observe(key: string, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(key);
    };
  }

  changed(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  private requireUnmanaged(request: WorktreeRequest): void {
    if (request.sessionId || this.runtime()?.managedSessionForAgent?.(request.agentId))
      throw new Error('Managed Pass worktrees are recorded by LTCook Core.');
  }

  async register(request: WorktreeRequest, checkout: string, signal?: AbortSignal): Promise<void> {
    this.requireUnmanaged(request);
    if (!path.isAbsolute(checkout) || checkout.includes('\0'))
      throw new Error('Report an absolute Git worktree path.');
    const source = await openRepositoryWorkspace(request.workspaceRoot);
    const candidate = await openRepositoryWorkspace(checkout);
    const entries = await this.inventory(source, signal);
    const identity = reviewWorktreeIdentity(candidate);
    if (!entries.some((entry) => entry.path === candidate.root && entry.identity === identity))
      throw new Error('The path is not an available worktree of the session repository.');
    await candidate.assertUnchanged();
    signal?.throwIfAborted();
    this.requireUnmanaged(request);
    this.reports.set(request.agentId, { path: candidate.root, identity, root: source.root });
    this.changed(request.agentId);
  }

  async clear(request: WorktreeRequest, checkout: string): Promise<void> {
    this.requireUnmanaged(request);
    const report = this.reports.get(request.agentId);
    if (!report || !path.isAbsolute(checkout)) return;
    const [root, canonical] = await Promise.all([
      realpath(request.workspaceRoot),
      realpath(checkout).catch(() => path.normalize(checkout)),
    ]);
    if (
      report.root !== root ||
      report.path !== canonical ||
      this.reports.get(request.agentId) !== report
    )
      return;
    this.reports.delete(request.agentId);
    this.changed(request.agentId);
  }

  async read(request: WorktreeRequest, signal?: AbortSignal) {
    const runtime = this.runtime();
    const managedId = runtime?.managedSessionForAgent?.(request.agentId);
    const sessionId = managedId ?? request.sessionId ?? request.agentId;
    const original =
      managedId && runtime && (!request.sessionId || request.sessionId === managedId)
        ? runtime.snapshot(managedId).session.workspaceRoot
        : request.workspaceRoot;
    const snapshot = { agentId: request.agentId, sessionId, original };
    const unresolved = (reason: string) => ({
      ...snapshot,
      resolution: { kind: 'unavailable' as const, reason },
      available: [],
    });
    if (request.sessionId && request.sessionId !== managedId)
      return unresolved('The managed agent binding is unavailable.');
    try {
      const resolution =
        managedId && runtime
          ? await runtime.resolvePassWorktree(managedId, request.agentId, signal)
          : undefined;
      const repositoryRoot =
        resolution?.kind === 'assigned' ? (resolution.repositoryRoot ?? original) : original;
      const source = await openRepositoryWorkspace(repositoryRoot);
      const available = await this.inventory(source, signal);
      let target: ReviewResolution;
      if (resolution?.kind === 'assigned' || resolution?.kind === 'original') {
        const checkout = available.find((entry) => entry.path === resolution.path);
        const verified =
          checkout && (await openRepositoryWorkspace(checkout.path).catch(() => undefined));
        if (
          resolution.kind === 'assigned' &&
          (!verified ||
            verified.identity !== resolution.identity ||
            checkout?.identity !== reviewWorktreeIdentity(verified))
        )
          target = { kind: 'invalid', reason: 'The assigned worktree is no longer available.' };
        else
          target = {
            ...resolution,
            identity: checkout?.identity ?? reviewWorktreeIdentity(source),
          };
      } else if (resolution) {
        target = resolution;
      } else {
        const report = this.reports.get(request.agentId);
        if (report && report.root === source.root) {
          const checkout = available.find(
            (entry) => entry.path === report.path && entry.identity === report.identity,
          );
          target = checkout
            ? { kind: 'assigned', ...checkout }
            : { kind: 'invalid', reason: 'The reported worktree is no longer available.' };
        } else {
          target = {
            kind: 'original',
            path: source.root,
            identity: reviewWorktreeIdentity(source),
          };
        }
      }
      return { ...snapshot, original: source.root, resolution: target, available };
    } catch (error) {
      signal?.throwIfAborted();
      return unresolved(error instanceof Error ? error.message : 'Worktree resolution failed.');
    }
  }

  async repositoryWorkspace(
    request: WorktreeRequest,
    pin?: ReviewWorktree,
    signal?: AbortSignal,
  ): Promise<RepositoryWorkspace | undefined> {
    const snapshot = await this.read(request, signal);
    if (snapshot.resolution.kind === 'unavailable') return;
    const verified = snapshot.resolution;
    const selection = pin
      ? (snapshot.available.find(
          (entry) => entry.path === pin.path && entry.identity === pin.identity,
        ) ??
        (verified.kind === 'original' &&
        verified.path === pin.path &&
        verified.identity === pin.identity
          ? verified
          : undefined))
      : verified;
    if (!selection || !('path' in selection)) return;
    const workspace = await openRepositoryWorkspace(selection.path).catch(() => undefined);
    if (!workspace || workspace.root !== selection.path) return;
    if (selection.identity && reviewWorktreeIdentity(workspace) !== selection.identity) return;
    return workspace;
  }

  async assignedRepositories(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<RepositoryWorkspace[]> {
    const runtime = this.runtime();
    if (!runtime) return [];
    const snapshot = runtime.snapshot(sessionId);
    const nativeIds = new Set(snapshot.assignments.map((assignment) => assignment.nativeAgentId));
    const workspaces = new Map<string, RepositoryWorkspace>();
    for (const nativeId of nativeIds) {
      const target = await runtime.resolvePassWorktree(sessionId, nativeId, signal);
      if (target.kind !== 'assigned' || workspaces.has(target.path)) continue;
      const workspace = await openRepositoryWorkspace(target.path).catch(() => undefined);
      if (workspace?.root === target.path && workspace.identity === target.identity)
        workspaces.set(workspace.root, workspace);
    }
    return [...workspaces.values()];
  }

  private async inventory(
    source: RepositoryWorkspace,
    signal?: AbortSignal,
  ): Promise<AvailableWorktree[]> {
    if (!hasGitCheckout(source.root)) return [];
    const entries = await listGitWorktrees(source, this.gitPath, signal);
    const available: AvailableWorktree[] = [];
    for (const entry of entries) {
      if (entry.bare || entry.prunable) continue;
      signal?.throwIfAborted();
      const checkout = await openRepositoryWorkspace(entry.path).catch(() => undefined);
      if (!checkout || checkout.root !== path.normalize(entry.path)) continue;
      available.push({
        path: checkout.root,
        identity: reviewWorktreeIdentity(checkout),
        ...(entry.branch ? { branch: entry.branch } : {}),
      });
    }
    return available;
  }
}
