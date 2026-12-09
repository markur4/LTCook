import { CommandRejectedError } from './command-outcome.js';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
  NativeAccess,
  NativeBinding,
  NativeWorkflowPolicy,
  NativeWorkflowPolicyRequest,
  Session,
} from '../workflow-api/index.js';
import type { CoordinationStore, PassAgentBinding } from '../storage/coordination.js';
import {
  worktreeIncarnation,
  type PassWorktreeRecord,
} from '../integrations/pass-worktree-preparation.js';
import { isWithin } from '../path-containment.js';
import { repositoryWorkspaceIdentity } from '../repository/workspace.js';
import { bugHunterTeamId } from '../services/bughunter-team.js';
import { canonicalWorkspace } from './workspace.js';
import { taskGateBlockers } from './task-gates.js';
import { noMode } from '../mode-api/index.js';
import type { ModeRegistry } from '../integrations/mode-loader.js';
import type { UserWorkflowGuidance } from '../integrations/user-workflow-profile.js';
import { readSessionMode, sessionModeGuidance } from './workflow-mode.js';

interface NativeWorkflowDependencies {
  modes: ModeRegistry;
  preparationMode(sessionId: string, selected: string): string | undefined;
  userGuidance?(sessionId: string, mode: string): UserWorkflowGuidance[];
  stateDirectory?: string;
  evaluationSessionId?: string;
  session(sessionId: string): Session;
  leaderKey(session: Session): string;
  isReadOnly(session: Session, memberKey: string): boolean;
  checkout(
    sessionId: string,
    passId: string,
    repositoryRoot?: string,
  ): PassWorktreeRecord | undefined;
  isInitialized(sessionId: string): boolean;
  isPassActive(sessionId: string, passId: string): boolean;
  checkoutClaimed(workspaceRoot: string): boolean;
}

const nativeWorkRecords = 'native-chat-turn';
interface NativeWork {
  id: string;
  workspaceRoot: string;
  turnId: string;
  purpose?: 'prompt';
  writable?: boolean;
  process?: { pid: number; started: string };
}

function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(')') + 1)
      .trim()
      .split(/\s+/);
    if (fields[0] !== 'Z' && fields[0] !== 'X') return fields[19];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function workspacesOverlap(first: string, second: string): boolean {
  return isWithin(first, second, true) || isWithin(second, first, true);
}

/** Owns native launch reservations and the policy derived from current Session bindings. */
export class NativeWorkflowAuthority {
  private readonly launches = new Map<string, { sessionId: string; workspaceRoot: string }>();

  constructor(
    private readonly store: CoordinationStore,
    private readonly dependencies: NativeWorkflowDependencies,
  ) {}

  confirmLaunch(nativeAgentId: string): void {
    this.launches.delete(nativeAgentId);
  }

  boundAgent(
    sessionId: string,
    nativeAgentId: string,
  ): NativeBinding | PassAgentBinding | undefined {
    const bindings: (NativeBinding | PassAgentBinding)[] = [
      ...this.store.sessionBindingsForAgent(sessionId, nativeAgentId),
      ...this.store.passBindingsForAgent(sessionId, nativeAgentId),
    ];
    const [binding] = bindings;
    if (bindings.length !== 1 || binding?.state !== 'bound') return;
    const [managedSessionId, otherSession] = this.store.sessionsForNativeAgent(nativeAgentId);
    if (managedSessionId === sessionId && otherSession === undefined) return binding;
  }

  managedSessionForAgent(nativeAgentId: string): string | undefined {
    const sessions = this.store.sessionsForNativeAgent(nativeAgentId);
    if (sessions.length > 1)
      throw new CommandRejectedError(
        'state-conflict',
        'The native agent has ambiguous Session bindings',
      );
    return sessions[0];
  }

  reserveWorkflowAgent(nativeAgentId: string, sessionId: string, workspaceRoot: string): void {
    this.dependencies.session(sessionId);
    this.assertWorkspace(workspaceRoot);
    this.launches.set(nativeAgentId, { sessionId, workspaceRoot });
  }

  managedCodexAgent(nativeAgentId: string, workspaceRoot: string): boolean {
    const launch = this.launches.get(nativeAgentId);
    if (launch) return launch.workspaceRoot === canonicalWorkspace(workspaceRoot);
    const sessionId = this.managedSessionForAgent(nativeAgentId);
    if (!sessionId || !this.store.record(sessionId, 'native-provider', 'codex')) return false;
    const binding = this.boundAgent(sessionId, nativeAgentId);
    return Boolean(
      binding?.memberKey === this.dependencies.leaderKey(this.dependencies.session(sessionId)) &&
      binding.workspaceRoot === canonicalWorkspace(workspaceRoot),
    );
  }

  assertWorkspace(workspaceRoot: string) {
    if (canonicalWorkspace(workspaceRoot) !== workspaceRoot)
      throw new CommandRejectedError(
        'invalid-request',
        'A managed native workspace requires its canonical path',
      );
    const configHome = process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config');
    const protectedRoots = [
      this.dependencies.stateDirectory,
      process.env.LTCOOK_RUNTIME_STATE_DIR,
      process.env.LTCOOK_DEPLOYMENT_DIR,
      process.env.LTCOOK_CONFIG_DIR,
      process.env.LTCOOK_PI_AUTH_DIR,
      process.env.PI_CODING_AGENT_DIR,
      process.env.LTCOOK_SERVICE_CONFIG_DIR,
      path.join(configHome, 'ltcook'),
      process.env.CODEX_HOME ?? path.join(homedir(), '.codex'),
      process.env.PASEO_HOME ?? path.join(homedir(), '.paseo'),
    ].filter((value): value is string => Boolean(value));
    if (
      protectedRoots.some((root) => {
        const absolute = path.resolve(root);
        return isWithin(workspaceRoot, absolute, true) || isWithin(absolute, workspaceRoot, true);
      })
    )
      throw new CommandRejectedError(
        'forbidden',
        'The native workspace overlaps a protected control directory',
      );
  }

  private activeNativeWork(turn: NativeWork): boolean {
    return turn.process !== undefined && processStart(turn.process.pid) === turn.process.started;
  }

  hasNativeWork(sessionId: string, nativeAgentId: string): boolean {
    const turn = this.store.record<NativeWork>(sessionId, nativeWorkRecords, nativeAgentId);
    return turn !== undefined && this.activeNativeWork(turn);
  }

  isCurrentPrompt(sessionId: string, nativeAgentId: string, id: string): boolean {
    const work = this.store.record<NativeWork>(sessionId, nativeWorkRecords, nativeAgentId);
    return work?.purpose === 'prompt' && work.turnId === id && this.activeNativeWork(work);
  }

  assertNoNativeWork(workspaceRoot: string, includeReaders = false): void {
    const conflict = this.store
      .listSessions()
      .some(({ id }) =>
        this.store
          .records<NativeWork>(id, nativeWorkRecords)
          .some(
            (turn) =>
              (includeReaders || turn.writable !== false) &&
              workspacesOverlap(turn.workspaceRoot, workspaceRoot) &&
              this.activeNativeWork(turn),
          ),
      );
    if (conflict)
      throw new CommandRejectedError(
        'state-conflict',
        'Wait for the managed native work in this checkout to finish',
      );
  }

  policy(input: NativeWorkflowPolicyRequest): NativeWorkflowPolicy {
    const launch = this.launches.get(input.nativeAgentId);
    const sessionId = this.managedSessionForAgent(input.nativeAgentId) ?? launch?.sessionId;
    if (!sessionId) return { managed: false };
    const request = input.admission;
    const existing = request
      ? this.store.record<NativeWork>(sessionId, nativeWorkRecords, input.nativeAgentId)
      : undefined;
    if (request?.action === 'settle' && existing?.turnId === request.id)
      this.store.putRecord(sessionId, nativeWorkRecords, { ...existing, process: undefined });
    const policy = this.policyForBinding(
      input,
      sessionId,
      this.boundAgent(sessionId, input.nativeAgentId),
    );
    if (request?.action !== 'admit' || !policy.managed) return policy;
    if (request.revision !== policy.revision)
      throw new CommandRejectedError('state-conflict', 'The active LTCook Mode changed');
    if (request.workspaceIdentity !== policy.workspaceIdentity)
      throw new CommandRejectedError(
        'state-conflict',
        'The authorized checkout changed before execution',
      );
    if (
      (policy.access.kind === 'read-only' && request.purpose !== 'prompt') ||
      request.accessKey !== policy.accessKey
    )
      throw new CommandRejectedError('state-conflict', policy.reason);
    if (existing && this.activeNativeWork(existing)) {
      if (existing.turnId === request.id && existing.process?.pid === request.pid) return policy;
      throw new CommandRejectedError(
        'state-conflict',
        'Previous managed native work is still running',
      );
    }
    const started = processStart(request.pid);
    if (!started)
      throw new CommandRejectedError('unavailable', 'The managed native process is unavailable');
    // > The positive decision and admission are synchronous with Core checkout claims.
    this.store.putRecord(sessionId, nativeWorkRecords, {
      id: input.nativeAgentId,
      workspaceRoot: policy.workspaceRoot,
      turnId: request.id,
      purpose: request.purpose,
      writable: policy.access.kind !== 'read-only',
      process: { pid: request.pid, started },
    } satisfies NativeWork);
    return policy;
  }

  policyForBinding(
    input: NativeWorkflowPolicyRequest,
    sessionId: string,
    binding: NativeBinding | PassAgentBinding | undefined,
  ): NativeWorkflowPolicy {
    const launch = this.launches.get(input.nativeAgentId);
    const session = this.dependencies.session(sessionId);
    if (session.teamId === bugHunterTeamId || sessionId === this.dependencies.evaluationSessionId)
      return { managed: false };
    const workspaceRoot = canonicalWorkspace(input.workspaceRoot);
    this.assertWorkspace(workspaceRoot);
    let workspaceIdentity: string;
    try {
      const info = statSync(workspaceRoot, { bigint: true });
      if (!info.isDirectory()) throw new Error('Expected a directory');
      workspaceIdentity = repositoryWorkspaceIdentity(info);
    } catch {
      throw new CommandRejectedError('state-conflict', 'The native checkout is unavailable');
    }
    const sessionMode = readSessionMode(this.store, sessionId);
    const codex = this.managedCodexAgent(input.nativeAgentId, workspaceRoot);
    const grant = (access: NativeAccess, reason: string): NativeWorkflowPolicy => {
      // > Codex can retain setup developer instructions in its thread. Supply
      // > the Mode and access guidance with the turn that uses the grant.
      const { guidance, modeGuidance } =
        input.operation === 'turn'
          ? sessionModeGuidance(
              this.dependencies.modes,
              sessionMode.mode,
              access.kind,
              codex ? 'codex' : 'pi',
              this.dependencies.preparationMode(sessionId, sessionMode.mode),
            )
          : { guidance: '', modeGuidance: [] };
      const user =
        input.operation === 'turn'
          ? (this.dependencies.userGuidance?.(sessionId, sessionMode.mode) ?? [])
          : [];
      return {
        managed: true,
        sessionId,
        ...sessionMode,
        workspaceRoot,
        workspaceIdentity,
        access,
        accessKey:
          access.kind === 'checkout-write'
            ? JSON.stringify([access.kind, access.assignmentId, access.attempt])
            : access.kind,
        reason,
        guidance: [
          ...(codex && input.operation === 'turn'
            ? [
                'Use the LTCook Mode and access guidance below for this turn. It supersedes any LTCook Mode and access guidance from setup or earlier turns.',
              ]
            : []),
          guidance,
          ...user.map(
            ({ stage, markdown }) => `## User workflow guidance · ${stage}\n\n${markdown}`,
          ),
        ].join('\n\n'),
        modeGuidance,
        ...(user.length && {
          userWorkflowGuidance: user.map(({ stage, path }) => ({
            stage,
            path,
            scope: 'user',
            kind: 'rule',
          })),
        }),
      };
    };
    if (!binding) {
      if (input.operation !== 'create' || launch?.workspaceRoot !== workspaceRoot)
        throw new CommandRejectedError(
          'forbidden',
          'The managed native agent has no verified Session binding',
        );
      return grant({ kind: 'read-only' }, 'Waiting for the managed Session binding');
    }
    if (binding.workspaceRoot !== workspaceRoot)
      throw new CommandRejectedError(
        'state-conflict',
        'The native workspace changed after binding',
      );

    const scoped = 'passId' in binding ? binding : undefined;
    if (scoped) {
      const checkout = this.dependencies.checkout(sessionId, scoped.passId, scoped.repositoryRoot);
      if (
        checkout?.state !== 'ready' ||
        checkout.intent.path !== workspaceRoot ||
        !checkout.incarnation ||
        worktreeIncarnation(workspaceRoot) !== checkout.incarnation
      )
        throw new CommandRejectedError(
          'state-conflict',
          'The authenticated Pass checkout is unavailable',
        );
    }
    if (input.operation !== 'turn')
      return grant({ kind: 'read-only' }, 'Waiting for the managed Session binding');
    if (this.dependencies.isReadOnly(session, binding.memberKey))
      return grant({ kind: 'read-only' }, 'This Team member is read-only');

    if (scoped) {
      if (
        this.dependencies.isInitialized(sessionId) &&
        this.dependencies.isPassActive(sessionId, scoped.passId)
      ) {
        for (const assignment of this.store.listAssignments(sessionId)) {
          if (
            assignment.nativeAgentId !== input.nativeAgentId ||
            (assignment.status !== 'sending' && assignment.status !== 'sent')
          )
            continue;
          const task = this.store.getTask(sessionId, assignment.taskId);
          const attempt = task.attempt ?? 1;
          if (
            task.passId === scoped.passId &&
            task.workType === 'task.execute' &&
            task.status === 'running' &&
            (task.repositoryRoot === undefined || task.repositoryRoot === scoped.repositoryRoot) &&
            attempt === (assignment.attempt ?? 1) &&
            taskGateBlockers(this.store, sessionId, task).length === 0
          )
            return grant(
              { kind: 'checkout-write', assignmentId: assignment.id, taskId: task.id, attempt },
              'Current approved checkout-bound Task',
            );
        }
      }
      return grant({ kind: 'read-only' }, 'A current approved checkout-bound Task is required');
    }
    if (binding.memberKey !== this.dependencies.leaderKey(session))
      return grant({ kind: 'read-only' }, 'Full Access requires the Session Leader role');
    if (sessionMode.mode !== noMode)
      return grant(
        { kind: 'read-only' },
        'The active LTCook Mode limits this turn to read-only access',
      );
    if (this.dependencies.checkoutClaimed(workspaceRoot))
      return grant({ kind: 'read-only' }, 'A managed workflow has claimed this checkout');
    return grant({ kind: 'full-access' }, 'Verified writable Session Leader');
  }
}
