import type { CoordinationStore } from '../storage/coordination.js';
import type {
  AgentBackend,
  Assignment,
  NativeBinding,
  NativeLifecycleObservation,
  Session,
  SubagentHandoff,
  SubagentLifecycleStatus,
  TeamMember,
} from '../workflow-api/index.js';

type Lifetime = SubagentLifecycleStatus['lifetime'];
type Cleanup = Pick<SubagentLifecycleStatus, 'state' | 'blocker'> & {
  id: string;
  released?: true;
  dispatchUnavailable?: true;
  archivedAt?: string;
  checkpoint?: { epoch: string; position: number };
};
type MemberBinding = NativeBinding & { nativeAgentId: string };
type CheckedArchive = () => Promise<{ archivedAt: string }>;
type Dependencies = {
  member(session: Session, memberKey: string): TeamMember;
  owner(session: Session): string | undefined;
  binding(session: Session, agentId: string): NativeBinding | undefined;
  putBinding(binding: NativeBinding): NativeBinding;
  checkpoint(agentId: string): Promise<{ epoch: string; position: number }>;
};

const cleanupRecords = 'subagent-cleanup';
const handoffRecords = 'subagent-handoff';

function lifetime(member: TeamMember): Lifetime {
  return member.lifetime === 'persistent' ? 'persistent' : (member.temporaryMode ?? 'reusable');
}

function unresolvedArchive(record: Cleanup | undefined): boolean {
  return record?.state === 'archiving' || record?.state === 'uncertain';
}

export class SubagentLifecycle {
  private readonly inProgress = new Map<string, { explicit: boolean; operation: Promise<void> }>();
  private readonly guarded = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly scheduled = new Set<string>();
  private readonly messages = new Map<string, number>();
  private readonly unsubscribe: (() => void) | undefined;
  private stopped = false;

  constructor(
    private readonly store: CoordinationStore,
    private readonly agents: AgentBackend,
    private readonly dependencies: Dependencies,
    onNativeChange: Parameters<NonNullable<AgentBackend['subscribeLifecycle']>>[0],
  ) {
    this.unsubscribe = this.agents.subscribeLifecycle?.(onNativeChange);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
  }

  handoffs(sessionId: string): SubagentHandoff[] {
    return this.store.records<SubagentHandoff>(sessionId, handoffRecords);
  }

  recordHandoff(session: Session, agentId: string, assignmentId: string, summary: string) {
    const assignment = this.store.getAssignment(session.id, assignmentId);
    if (assignment.nativeAgentId !== agentId || assignment.status !== 'reported')
      throw new Error('Only the assigned agent can record a handoff after reporting');
    const cleaned = summary.trim();
    if (!cleaned) throw new Error('A handoff needs a summary');
    const previous = this.handoffs(session.id).find(({ id }) => id === assignmentId);
    if (previous) {
      if (previous.agentId !== agentId || previous.summary !== cleaned)
        throw new Error('A different handoff is already recorded for this assignment');
      return previous;
    }
    return this.store.putRecord(session.id, handoffRecords, {
      id: assignmentId,
      agentId,
      summary: cleaned,
    } satisfies SubagentHandoff);
  }

  private cleanup(session: Session, agentId: string): Cleanup | undefined {
    return this.store.record<Cleanup>(session.id, cleanupRecords, agentId);
  }

  private save(session: Session, agentId: string, update: Omit<Cleanup, 'id'>): Cleanup {
    return this.store.putRecord(session.id, cleanupRecords, {
      ...this.cleanup(session, agentId),
      ...update,
      id: agentId,
    });
  }

  private assignments(session: Session, id: string): Assignment[] {
    return this.store
      .listAssignments(session.id)
      .filter(({ nativeAgentId }) => nativeAgentId === id);
  }

  canAssign(session: Session, binding: NativeBinding, assignment?: Assignment): boolean {
    const agentId = binding.nativeAgentId;
    if (!agentId || binding.state !== 'bound' || this.guarded.has(agentId)) return false;
    const cleanup = this.cleanup(session, agentId);
    if (
      cleanup?.dispatchUnavailable ||
      cleanup?.state === 'archiving' ||
      cleanup?.state === 'uncertain' ||
      cleanup?.state === 'external' ||
      cleanup?.state === 'archived'
    )
      return false;
    if (assignment) return assignment.nativeAgentId === agentId;
    if (cleanup?.released) return false;
    return (
      lifetime(this.dependencies.member(session, binding.memberKey)) !== 'one-shot' ||
      !this.assignments(session, agentId).length
    );
  }

  async sendMessage(session: Session, agentId: string, send: () => Promise<void>): Promise<void> {
    const cleanup = this.cleanup(session, agentId);
    if (
      this.guarded.has(agentId) ||
      cleanup?.state === 'archiving' ||
      cleanup?.state === 'uncertain'
    )
      throw new Error('The agent has a pending archive operation');
    const count = (this.messages.get(agentId) ?? 0) + 1;
    this.messages.set(agentId, count);
    try {
      await send();
    } finally {
      const remaining = (this.messages.get(agentId) ?? 1) - 1;
      if (remaining) this.messages.set(agentId, remaining);
      else this.messages.delete(agentId);
    }
  }

  release(session: Session, binding: MemberBinding): SubagentLifecycleStatus {
    if (lifetime(this.dependencies.member(session, binding.memberKey)) !== 'reusable')
      throw new Error('Only a reusable temporary member can be released');
    if (binding.state !== 'bound' || !this.dependencies.owner(session))
      throw new Error('The temporary binding or its coordinator is unavailable');
    const previous = this.cleanup(session, binding.nativeAgentId);
    this.save(session, binding.nativeAgentId, {
      state: previous?.state ?? 'available',
      released: true,
    });
    this.wake(session, binding);
    return this.status(session, binding);
  }

  private localBlocker(
    session: Session,
    binding: MemberBinding,
    replacingTeam = false,
  ): string | undefined {
    if (binding.state !== 'bound') return binding.blocker ?? 'The native binding is unavailable';
    if (!this.dependencies.owner(session)) return 'The bound coordinator is unavailable';
    if (!this.agents.inspectLifecycle) return 'Paseo lifecycle evidence is unavailable';
    if (this.messages.has(binding.nativeAgentId)) return 'Wait for the in-flight message';
    const assignments = this.assignments(session, binding.nativeAgentId);
    const handoffs = this.handoffs(session.id);
    for (const assignment of assignments) {
      if (assignment.status !== 'reported')
        return 'Resolve the outstanding assignment and preserve its outcome first';
      if (
        !replacingTeam &&
        !handoffs.some(
          ({ id, agentId }) => id === assignment.id && agentId === binding.nativeAgentId,
        )
      )
        return 'Record an assignment handoff for the coordinator';
      const task = this.store.getTask(session.id, assignment.taskId);
      if (!['completed', 'failed', 'cancelled'].includes(task.status))
        return 'Record the Task outcome and satisfy its acceptance requirements';
    }
  }

  status(session: Session, binding: MemberBinding): SubagentLifecycleStatus {
    const member = this.dependencies.member(session, binding.memberKey);
    const kind = lifetime(member);
    const record = this.cleanup(session, binding.nativeAgentId);
    const blocker =
      record?.blocker ??
      (kind === 'persistent' ? binding.blocker : this.localBlocker(session, binding));
    const state = record?.state ?? (blocker ? 'blocked' : 'available');
    const canArchive =
      kind !== 'persistent' &&
      !this.inProgress.has(binding.nativeAgentId) &&
      binding.state === 'bound' &&
      (state === 'uncertain' || (state !== 'external' && !this.localBlocker(session, binding)));
    return {
      agentId: binding.nativeAgentId,
      name: member.name,
      lifetime: kind,
      state,
      canArchive,
      canArchiveInBulk:
        canArchive &&
        state === 'available' &&
        ((kind === 'one-shot' && this.assignments(session, binding.nativeAgentId).length > 0) ||
          (kind === 'reusable' && record?.released === true)),
      ...(blocker ? { blocker } : {}),
    };
  }

  bulkEligible(session: Session, binding: MemberBinding): boolean {
    return this.status(session, binding).canArchiveInBulk;
  }

  private reportBlocked(
    session: Session,
    binding: MemberBinding,
    blocker: string,
    dispatchUnavailable?: true,
  ): void {
    const id = binding.nativeAgentId;
    const state = unresolvedArchive(this.cleanup(session, id)) ? 'uncertain' : 'blocked';
    this.save(session, id, {
      state,
      blocker,
      ...(dispatchUnavailable ? { dispatchUnavailable } : {}),
    });
  }

  private confirmArchive(session: Session, binding: MemberBinding, archivedAt: string): void {
    this.save(session, binding.nativeAgentId, {
      state: 'archived',
      blocker: undefined,
      archivedAt,
    });
    this.dependencies.putBinding({ ...binding, state: 'closed', blocker: undefined });
  }

  private currentBinding(session: Session, binding: MemberBinding): MemberBinding | undefined {
    const current = this.dependencies.binding(session, binding.nativeAgentId);
    return current?.memberKey === binding.memberKey
      ? { ...current, nativeAgentId: binding.nativeAgentId }
      : undefined;
  }

  private async inspect(id: string): Promise<NativeLifecycleObservation> {
    try {
      const observed = await this.agents.inspectLifecycle?.(id);
      if (observed?.id === id) return observed;
    } catch {
      // > Transport or provider faults do not prove the agent is missing or archived.
    }
    return { state: 'unreachable', id };
  }

  private nativeBlocker(
    session: Session,
    observation: NativeLifecycleObservation,
    workspaceRoot: string,
  ): string | undefined {
    if (observation.state !== 'present' && observation.state !== 'closed')
      return 'Wait for a verified native agent observation';
    if (!this.matchesOwner(session, observation, workspaceRoot))
      return 'The native agent no longer matches the bound coordinator and workspace';
    if (observation.pendingWork) return 'Wait for native work or pending permission to finish';
    if (observation.descendants !== 'clear')
      return observation.descendants === 'active'
        ? 'Preserve or resolve the active child agents first'
        : 'Native descendant status is unavailable';
  }

  private matchesOwner(
    session: Session,
    observed: { parentAgentId: string | null; workspaceRoot: string },
    workspaceRoot: string,
  ): boolean {
    return (
      observed.parentAgentId === this.dependencies.owner(session) &&
      observed.workspaceRoot === workspaceRoot
    );
  }

  wake(session: Session, binding: MemberBinding): void {
    const id = binding.nativeAgentId;
    if (this.stopped || this.scheduled.has(id)) return;
    if (this.inProgress.has(id)) {
      this.dirty.add(id);
      return;
    }
    this.scheduled.add(id);
    queueMicrotask(() => {
      this.scheduled.delete(id);
      if (!this.stopped) {
        void this.reconcileBinding(session, binding).catch(() => {
          if (!this.stopped)
            this.reportBlocked(
              session,
              binding,
              'Cleanup could not be reconciled. Review the native binding and retry',
            );
        });
      }
    });
  }

  reconcileBinding(
    session: Session,
    binding: MemberBinding,
    explicit = false,
    replacement?: CheckedArchive,
  ): Promise<void> {
    const id = binding.nativeAgentId;
    const active = this.inProgress.get(id);
    if (active) {
      if (replacement)
        return active.operation.then(() =>
          this.reconcileBinding(session, binding, true, replacement),
        );
      if (!explicit || active.explicit) return active.operation;
      const wasUncertain = this.cleanup(session, id)?.state === 'uncertain';
      return active.operation.then(() => {
        if (!wasUncertain && this.cleanup(session, id)?.state === 'uncertain') return;
        return this.reconcileBinding(session, binding, true);
      });
    }
    const operation = Promise.resolve()
      .then(() => this.reconcile(session, binding, explicit, replacement))
      .finally(() => {
        this.guarded.delete(id);
        this.inProgress.delete(id);
        if (this.dirty.delete(id)) this.wake(session, binding);
      });
    this.inProgress.set(id, { explicit, operation });
    return operation;
  }

  async archive(session: Session, binding: MemberBinding, explicit: boolean) {
    if (lifetime(this.dependencies.member(session, binding.memberKey)) === 'persistent')
      throw new Error('Only temporary members may be archived through Team cleanup');
    await this.reconcileBinding(session, binding, explicit);
    return this.status(session, this.currentBinding(session, binding) ?? binding);
  }

  async retireForTeamChange(session: Session, binding: MemberBinding, archive: CheckedArchive) {
    await this.reconcileBinding(session, binding, true, archive);
    return this.status(session, this.currentBinding(session, binding) ?? binding);
  }

  async checkTeamRetirement(session: Session, binding: MemberBinding): Promise<string | undefined> {
    const id = binding.nativeAgentId;
    if (this.inProgress.has(id)) return 'Wait for the current member lifecycle check to settle';
    const current = this.currentBinding(session, binding);
    if (!current) return 'The member no longer has the expected Team binding';
    const local = this.localBlocker(session, current, true);
    if (local) return local;
    const observation = await this.inspect(id);
    if (observation.state === 'archived') return;
    const native = this.nativeBlocker(session, observation, current.workspaceRoot);
    if (native) return native;
    try {
      await this.dependencies.checkpoint(id);
    } catch {
      return 'Session Memory could not verify the conversation. Restore history and retry';
    }
  }

  private async reconcile(
    session: Session,
    binding: MemberBinding,
    explicit: boolean,
    replacement?: CheckedArchive,
  ): Promise<void> {
    const id = binding.nativeAgentId;
    if (!this.agents.inspectLifecycle || this.stopped) return;
    const previous = this.cleanup(session, id);
    if (previous?.state === 'archived') {
      const current = this.currentBinding(session, binding);
      if (current && current.state !== 'closed' && previous.archivedAt)
        this.confirmArchive(session, current, previous.archivedAt);
      return;
    }
    const observed = await this.inspect(id);
    const current = this.stopped ? undefined : this.currentBinding(session, binding);
    if (!current) return;
    const uncertain = unresolvedArchive(previous);
    if (observed.state === 'archived') {
      if (uncertain || (replacement && !this.localBlocker(session, current, true)))
        this.confirmArchive(session, current, observed.archivedAt);
      else {
        const blocker =
          'Paseo archived this agent outside Team cleanup. Review its outstanding work';
        this.save(session, id, { state: 'external', blocker, archivedAt: observed.archivedAt });
        this.dependencies.putBinding({ ...current, state: 'missing', blocker });
      }
      return;
    }
    if (observed.state === 'missing') {
      const blocker =
        'The native agent is missing or hidden. Reopen it or resolve its outstanding work';
      this.save(session, id, { state: uncertain ? 'uncertain' : 'external', blocker });
      if (!uncertain) this.dependencies.putBinding({ ...current, state: 'missing', blocker });
      return;
    }
    if (observed.state === 'unreachable' || (uncertain && !explicit)) {
      this.save(session, id, {
        state: uncertain ? 'uncertain' : 'blocked',
        blocker: uncertain
          ? 'Paseo has not confirmed the previous archive. Verify the agent and retry explicitly'
          : 'Paseo is unreachable. Check the host connection and retry',
        ...(observed.state === 'unreachable' ? { dispatchUnavailable: true } : {}),
      });
      return;
    }
    if (observed.state !== 'present' && observed.state !== 'closed') return;
    if (!this.matchesOwner(session, observed, current.workspaceRoot)) {
      const blocker = 'Paseo detached or moved this agent outside its bound Team';
      this.save(session, id, { state: 'external', blocker });
      this.dependencies.putBinding({ ...current, state: 'missing', blocker });
      return;
    }
    const kind = lifetime(this.dependencies.member(session, current.memberKey));
    if (
      observed.state === 'closed' &&
      this.assignments(session, id).some(({ status }) => status !== 'reported')
    ) {
      this.reportBlocked(
        session,
        current,
        'Paseo closed the native runtime. Resume it to resolve the outstanding assignment',
        true,
      );
      return;
    }
    const wasMissing = current.state === 'missing';
    if (wasMissing) {
      this.dependencies.putBinding({ ...current, state: 'bound', blocker: undefined });
      current.state = 'bound';
    }
    if (wasMissing || previous?.dispatchUnavailable)
      this.save(session, id, {
        state: uncertain ? 'uncertain' : 'available',
        ...(uncertain ? {} : { blocker: undefined, archivedAt: undefined }),
        dispatchUnavailable: undefined,
      });
    if (kind === 'persistent' && !replacement) return;
    const eligible =
      explicit ||
      (kind === 'one-shot' && this.assignments(session, id).length > 0) ||
      previous?.released;
    if (!eligible) return;
    const blocker =
      this.localBlocker(session, current, Boolean(replacement)) ??
      this.nativeBlocker(session, observed, current.workspaceRoot);
    if (blocker) {
      this.reportBlocked(session, current, blocker);
      return;
    }
    this.guarded.add(id);
    if (explicit && kind === 'reusable')
      this.save(session, id, { state: uncertain ? 'uncertain' : 'available', released: true });
    let checkpoint: Awaited<ReturnType<Dependencies['checkpoint']>>;
    try {
      checkpoint = await this.dependencies.checkpoint(id);
    } catch {
      if (!this.stopped)
        this.reportBlocked(
          session,
          current,
          'Session Memory could not verify the conversation. Restore history and retry',
        );
      return;
    }
    const latest = await this.inspect(id);
    const afterCheckpoint = this.stopped ? undefined : this.currentBinding(session, current);
    if (!afterCheckpoint) return;
    if (latest.state === 'archived') {
      if (uncertain) this.confirmArchive(session, afterCheckpoint, latest.archivedAt);
      else {
        const blocker = 'Paseo archived this agent before Team cleanup could archive it';
        this.save(session, id, { state: 'external', blocker, archivedAt: latest.archivedAt });
        this.dependencies.putBinding({ ...afterCheckpoint, state: 'missing', blocker });
      }
      return;
    }
    const finalBlocker =
      this.localBlocker(session, afterCheckpoint, Boolean(replacement)) ??
      this.nativeBlocker(session, latest, afterCheckpoint.workspaceRoot);
    if (finalBlocker) {
      this.reportBlocked(session, afterCheckpoint, finalBlocker);
      return;
    }
    this.save(session, id, { state: 'archiving', blocker: undefined, checkpoint });
    try {
      const receipt = await (replacement ? replacement() : this.agents.close(id));
      if (this.stopped) return;
      if (receipt?.archivedAt) this.confirmArchive(session, afterCheckpoint, receipt.archivedAt);
      else {
        const confirmed = await this.inspect(id);
        if (this.stopped) return;
        if (confirmed.state !== 'archived') throw new Error('Archive has no native confirmation');
        this.confirmArchive(session, afterCheckpoint, confirmed.archivedAt);
      }
    } catch {
      if (!this.stopped)
        this.save(session, id, {
          state: 'uncertain',
          blocker:
            'Archive outcome is uncertain. Verify Paseo status and retry explicitly if needed',
        });
    }
  }
}
