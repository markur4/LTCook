import { CommandRejectedError } from './command-outcome.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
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
import { bugHunterTeamId } from '../services/bughunter-team.js';
import { canonicalWorkspace } from './workspace.js';
import { taskGateBlockers } from './task-gates.js';
import { readSessionMode, sessionModeGuidance } from './workflow-mode.js';

interface NativeWorkflowDependencies {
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

const chatTurnRecords = 'native-chat-turn';
interface ChatTurn {
  id: string;
  workspaceRoot: string;
  turnId: string;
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

  private activeChatTurn(turn: ChatTurn): boolean {
    return turn.process !== undefined && processStart(turn.process.pid) === turn.process.started;
  }

  hasChatTurn(sessionId: string, nativeAgentId: string): boolean {
    const turn = this.store.record<ChatTurn>(sessionId, chatTurnRecords, nativeAgentId);
    return turn !== undefined && this.activeChatTurn(turn);
  }

  assertNoChatTurn(workspaceRoot: string): void {
    const conflict = this.store
      .listSessions()
      .some(({ id }) =>
        this.store
          .records<ChatTurn>(id, chatTurnRecords)
          .some(
            (turn) =>
              workspacesOverlap(turn.workspaceRoot, workspaceRoot) && this.activeChatTurn(turn),
          ),
      );
    if (conflict)
      throw new CommandRejectedError(
        'state-conflict',
        'Wait for the managed Codex Chat turn in this checkout to finish',
      );
  }

  policy(input: NativeWorkflowPolicyRequest): NativeWorkflowPolicy {
    const launch = this.launches.get(input.nativeAgentId);
    const sessionId = this.managedSessionForAgent(input.nativeAgentId) ?? launch?.sessionId;
    if (!sessionId) return { managed: false };
    const policy = this.policyForBinding(
      input,
      sessionId,
      this.boundAgent(sessionId, input.nativeAgentId),
    );
    const request = input.chatTurn;
    if (!request || !policy.managed) return policy;
    const existing = this.store.record<ChatTurn>(sessionId, chatTurnRecords, input.nativeAgentId);
    if (request.action === 'settle') {
      if (existing?.turnId === request.id)
        this.store.putRecord(sessionId, chatTurnRecords, { ...existing, process: undefined });
      return policy;
    }
    if (request.revision !== policy.revision)
      throw new CommandRejectedError('state-conflict', 'The active LTCook Mode changed');
    if (!policy.chatWrite) return policy;
    if (existing && this.activeChatTurn(existing)) {
      if (existing.turnId === request.id && existing.process?.pid === request.pid) return policy;
      throw new CommandRejectedError(
        'state-conflict',
        'A previous managed Codex Chat turn has yet to finish',
      );
    }
    const started = processStart(request.pid);
    if (!started)
      throw new CommandRejectedError('unavailable', 'The Codex app server is unavailable');
    // > The positive decision and admission are synchronous with Core checkout claims.
    this.store.putRecord(sessionId, chatTurnRecords, {
      id: input.nativeAgentId,
      workspaceRoot: policy.workspaceRoot,
      turnId: request.id,
      process: { pid: request.pid, started },
    } satisfies ChatTurn);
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
    const sessionMode = readSessionMode(this.store, sessionId);
    if (!binding) {
      if (input.operation !== 'create' || launch?.workspaceRoot !== workspaceRoot)
        throw new CommandRejectedError(
          'forbidden',
          'The managed native agent has no verified Session binding',
        );
      return {
        managed: true,
        sessionId,
        ...sessionMode,
        workspaceRoot,
        execution: false,
        guidance: sessionModeGuidance(sessionMode.mode, false),
      };
    }
    if (binding.workspaceRoot !== workspaceRoot)
      throw new CommandRejectedError(
        'state-conflict',
        'The native workspace changed after binding',
      );
    const scoped = 'passId' in binding ? binding : undefined;
    let execution = false;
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
      execution =
        this.dependencies.isInitialized(sessionId) &&
        !this.dependencies.isReadOnly(session, binding.memberKey) &&
        this.dependencies.isPassActive(sessionId, scoped.passId) &&
        this.store.listAssignments(sessionId).some((assignment) => {
          if (
            assignment.nativeAgentId !== input.nativeAgentId ||
            (assignment.status !== 'sending' && assignment.status !== 'sent')
          )
            return false;
          const task = this.store.getTask(sessionId, assignment.taskId);
          return (
            task.passId === scoped.passId &&
            task.workType === 'task.execute' &&
            task.status === 'running' &&
            (task.repositoryRoot === undefined || task.repositoryRoot === scoped.repositoryRoot) &&
            (task.attempt ?? 1) === (assignment.attempt ?? 1) &&
            taskGateBlockers(this.store, sessionId, task).length === 0
          );
        });
    }
    const chatWrite =
      sessionMode.mode === 'chat' &&
      !scoped &&
      binding.memberKey === this.dependencies.leaderKey(session) &&
      !this.dependencies.isReadOnly(session, binding.memberKey) &&
      this.managedCodexAgent(input.nativeAgentId, workspaceRoot) &&
      !this.dependencies.checkoutClaimed(workspaceRoot);
    return {
      managed: true,
      sessionId,
      ...sessionMode,
      workspaceRoot,
      execution,
      ...(chatWrite && { chatWrite }),
      guidance: sessionModeGuidance(sessionMode.mode, execution, chatWrite),
    };
  }
}
