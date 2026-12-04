import type { SessionWorkflow } from './session-team.js';
import type {
  AgentBackend,
  Assignment,
  CreateAgentOptions,
  NativeAgent,
  NativeBinding,
  PassWorktreeResolution,
  PlanningRecord,
  RuntimeCommand,
  RuntimeEvent,
  Session,
  SubagentLifecycleStatus,
  Task,
} from '../workflow-api/index.js';
import {
  passAgentRecords,
  type CoordinationStore,
  type PassAgentBinding,
} from '../storage/coordination.js';
import {
  inspectPassWorktree,
  type PassWorktreeRecord,
} from '../integrations/pass-worktree-preparation.js';
import { redactDiagnosticText } from '../diagnostics/telemetry.js';
import { bugHunterTeamId } from '../services/bughunter-team.js';
import type { ConversationRecords } from '../session-memory/conversation.js';
import { requireLeader, type CommandRoutes } from './command-dispatch.js';
import { recordStoredCommand, UncertainCommandError } from './command-outcome.js';
import type { ManagedCheckout } from './managed-checkout.js';
import { SubagentLifecycle } from './subagent-lifecycle.js';

type TeamCommandKind = Extract<RuntimeCommand['type'], `team.${string}`>;

interface NativeMemberLifecycleDependencies {
  memory?: ConversationRecords;
  onNativeChange: Parameters<NonNullable<AgentBackend['subscribeLifecycle']>>[0];
  assertOpen(): void;
  closed(): boolean;
  workflowFor(session: Session | string): SessionWorkflow;
  teamInstalled(teamId: string): boolean;
  confirmLaunch(nativeAgentId: string): void;
  checkoutRequired(session: Session, passId: string): boolean;
  prepareBugFixMember(session: Session, memberKey: string): Promise<NativeBinding | undefined>;
  executionPlan(sessionId: string, passId: string): PlanningRecord | undefined;
  checkoutRecord(
    sessionId: string,
    passId: string,
    repositoryRoot?: string,
  ): PassWorktreeRecord | undefined;
  prepareCheckout(
    session: Session,
    plan: PlanningRecord,
    passId: string,
    repositoryRoot?: string,
  ): Promise<void>;
  resolvePassCheckout(
    session: Session,
    passId: string,
    signal?: AbortSignal,
    repositoryRoot?: string,
  ): Promise<PassWorktreeResolution>;
  deliveryReviewTask(sessionId: string, passId: string, repositoryRoot?: string): Task | undefined;
  checkoutId(sessionId: string, passId: string, repositoryRoot?: string): string;
  recordReviewedHead: ManagedCheckout['recordReviewedHead'];
  emit(event: RuntimeEvent): void;
  deliverAssignment(assignment: Assignment): Promise<void>;
}

export class NativeMemberLifecycle {
  private readonly nativeById = new Map<string, NativeAgent>();
  private readonly preparingAgents = new Map<string, Promise<NativeBinding | undefined>>();
  readonly subagents: SubagentLifecycle;

  constructor(
    private readonly store: CoordinationStore,
    private readonly agents: AgentBackend,
    private readonly dependencies: NativeMemberLifecycleDependencies,
  ) {
    this.subagents = new SubagentLifecycle(
      this.store,
      this.agents,
      {
        member: (session, key) => this.member(session, key),
        owner: (session) => this.leaderBinding(session)?.nativeAgentId ?? undefined,
        binding: (session, agentId) =>
          [...this.store.listBindings(session.id), ...this.passAgents(session.id)].find(
            (binding) => binding.nativeAgentId === agentId,
          ),
        putBinding: (binding) => {
          const scoped = this.passAgents(binding.sessionId).find(
            (entry) => entry.nativeAgentId === binding.nativeAgentId,
          );
          return scoped
            ? this.store.putRecord(binding.sessionId, passAgentRecords, { ...scoped, ...binding })
            : this.store.putBinding(binding);
        },
        checkpoint: (agentId) => {
          if (!this.dependencies.memory) throw new Error('Session Memory is unavailable');
          return this.dependencies.memory.checkpoint(agentId);
        },
      },
      dependencies.onNativeChange,
    );
  }

  observedAgent(nativeAgentId: string): NativeAgent | undefined {
    return this.nativeById.get(nativeAgentId);
  }

  readonly commands: CommandRoutes<TeamCommandKind> = {
    'team.spawn': {
      run: async ({ session, actor, leader, recordCommit }, command) => {
        requireLeader(actor, leader);
        if (this.member(session, command.memberKey).lifetime !== 'temporary')
          throw new Error('Only explicitly temporary members may be spawned on demand');
        const binding = await this.ensureMember(session, command.memberKey);
        recordCommit({ command: command.type, recordId: binding.memberKey });
        return binding;
      },
    },
    'team.close': {
      run: async ({ session, actor, leader, recordCommit }, command) => {
        requireLeader(actor, leader);
        const binding = this.subagentBinding(session, command.memberKey, command.agentId);
        const result = await this.subagents.archive(session, binding, true);
        if (result.state === 'uncertain')
          throw new UncertainCommandError(
            'team.close',
            result.blocker ?? 'Paseo has not confirmed agent archival',
          );
        if (result.state !== 'archived')
          throw new Error(result.blocker ?? 'Paseo has not confirmed agent archival');
        recordCommit({ command: command.type, recordId: binding.nativeAgentId });
        return this.subagentBinding(session, command.memberKey, binding.nativeAgentId);
      },
    },
    'team.release': {
      run: ({ session, actor, leader, recordCommit }, command) => {
        requireLeader(actor, leader);
        const binding = this.subagentBinding(session, command.memberKey, command.agentId);
        const result = this.subagents.release(session, binding);
        recordCommit({ command: command.type, recordId: binding.nativeAgentId });
        return result;
      },
    },
    'team.handoff': {
      effects: ['schedule', 'reporting-subagent'],
      run: ({ session, actor, recordCommit }, command) => {
        if (actor.kind !== 'agent') throw new Error('A handoff requires the assigned native agent');
        return recordStoredCommand(
          recordCommit,
          command.type,
          this.subagents.recordHandoff(
            session,
            actor.nativeAgentId,
            command.assignmentId,
            command.summary,
          ),
        );
      },
    },
    'team.message': {
      run: async ({ session, actor, leader, identity }, command) => {
        const sessionId = session.id;
        const recipient = this.member(session, command.memberKey);
        if (
          actor.kind === 'agent' &&
          !leader &&
          recipient.key !== this.dependencies.workflowFor(sessionId).leaderKey
        ) {
          throw new Error('Bound non-leaders may send findings only to the leader');
        }
        const binding = this.store
          .listBindings(sessionId)
          .find((item) => item.memberKey === recipient.key);
        if (binding?.state !== 'bound' || binding.nativeAgentId === null) {
          throw new Error(
            `Member ${recipient.key} is unavailable: ${binding?.blocker ?? binding?.state ?? 'not bound'}`,
          );
        }
        const sender =
          actor.kind === 'user' ? 'user' : `${identity!.memberKey} (${actor.nativeAgentId})`;
        try {
          await this.subagents.sendMessage(session, binding.nativeAgentId, async () => {
            try {
              await this.agents.send(binding.nativeAgentId!, `From ${sender}: ${command.message}`);
            } catch (error) {
              throw new UncertainCommandError(
                'team.message',
                'Native message delivery outcome is uncertain; it was not retried.',
                error,
              );
            }
          });
        } finally {
          this.observeSessionSubagents(session, binding.nativeAgentId);
        }
        this.dependencies.emit({ type: 'team.message', sessionId, memberKey: recipient.key });
        return { submitted: true, recipientAgentId: binding.nativeAgentId };
      },
    },
  };

  passAgents(sessionId: string) {
    return this.store.records<PassAgentBinding>(sessionId, passAgentRecords);
  }

  codexForMember(session: Session, memberKey: string): CreateAgentOptions['codex'] {
    if (memberKey === this.dependencies.workflowFor(session).leaderKey)
      return this.store.record<CreateAgentOptions['codex']>(session.id, 'native-provider', 'codex');
  }

  async executionBinding(session: Session, task: Task, memberKey: string) {
    const original = this.store
      .listBindings(session.id)
      .find((binding) => binding.memberKey === memberKey);
    if (
      task.workType !== 'task.execute' ||
      task.phase === 'cleanup' ||
      !task.passId ||
      !this.dependencies.checkoutRequired(session, task.passId)
    ) {
      return original?.state === 'bound'
        ? original
        : this.dependencies.prepareBugFixMember(session, memberKey);
    }
    if (this.member(session, memberKey).lifetime === 'temporary' && original?.state !== 'bound')
      return;
    const approved = this.dependencies.executionPlan(session.id, task.passId);
    if (
      approved &&
      task.repositoryRoot &&
      this.dependencies.checkoutRecord(session.id, task.passId, task.repositoryRoot)?.state !==
        'ready'
    ) {
      try {
        await this.dependencies.prepareCheckout(
          session,
          approved,
          task.passId,
          task.repositoryRoot,
        );
      } catch (error) {
        this.store.updateTask(session.id, {
          taskId: task.id,
          status: 'blocked',
          blocker:
            error instanceof Error ? error.message : 'Repository checkout preparation failed',
        });
        return;
      }
    }
    const checkout = await this.dependencies.resolvePassCheckout(
      session,
      task.passId,
      undefined,
      task.repositoryRoot,
    );
    if (checkout.kind !== 'assigned') {
      this.store.updateTask(session.id, {
        taskId: task.id,
        status: 'blocked',
        blocker: 'reason' in checkout ? checkout.reason : 'The Pass checkout was released',
      });
      return;
    }
    const reviewRequirement =
      this.store.getPass(session.id, task.passId).reviewRequirement ??
      this.dependencies.workflowFor(session).reviewPolicy;
    if (task.phase === 'integration' && !reviewRequirement.required) {
      const record = this.dependencies.checkoutRecord(
        session.id,
        task.passId,
        checkout.repositoryRoot,
      );
      const declaredReview = this.dependencies.deliveryReviewTask(
        session.id,
        task.passId,
        checkout.repositoryRoot,
      );
      if (record && !declaredReview) {
        const observed = await inspectPassWorktree(
          checkout.repositoryRoot ?? session.workspaceRoot,
          record,
        );
        if (!observed.entry?.head || observed.incarnation !== record.incarnation)
          throw new Error('The integration candidate could not be verified');
        if (observed.entry.head !== record.reviewedHead)
          this.dependencies.recordReviewedHead(session.id, record, observed.entry.head);
      }
    }
    const id = `${this.dependencies.checkoutId(session.id, checkout.passId, checkout.repositoryRoot)}:${memberKey}`;
    const pending = this.preparingAgents.get(id);
    if (pending) return pending;
    const creating = this.openPassAgent(session, memberKey, checkout, id);
    this.preparingAgents.set(id, creating);
    try {
      const binding = await creating;
      if (!binding)
        this.store.updateTask(session.id, {
          taskId: task.id,
          status: 'blocked',
          blocker: 'A checkout-bound native agent could not be verified',
        });
      return binding;
    } finally {
      this.preparingAgents.delete(id);
    }
  }

  private async openPassAgent(
    session: Session,
    memberKey: string,
    checkout: Extract<PassWorktreeResolution, { kind: 'assigned' }>,
    id: string,
  ) {
    const existing = this.store.record<PassAgentBinding>(session.id, passAgentRecords, id);
    if (existing) {
      if (existing.state !== 'bound' || !existing.nativeAgentId) return;
      const observed = await this.agents.inspect(existing.nativeAgentId).catch(() => null);
      if (observed?.id === existing.nativeAgentId && observed.workspaceRoot === checkout.path)
        return existing;
      return;
    }
    const leaderAgentId = this.leaderBinding(session)?.nativeAgentId ?? undefined;
    const binding: PassAgentBinding = {
      id,
      passId: checkout.passId,
      repositoryRoot: checkout.repositoryRoot,
      sessionId: session.id,
      teamId: session.teamId,
      memberKey,
      workspaceRoot: checkout.path,
      nativeAgentId: null,
      state: 'creating',
    };
    this.store.putRecord(session.id, passAgentRecords, binding);
    try {
      const codex = this.codexForMember(session, memberKey);
      const native = await this.agents.create({
        member: this.member(session, memberKey),
        ...(codex ? { codex: { model: codex.model } } : {}),
        sessionId: session.id,
        teamId: session.teamId,
        teamInstanceId: session.teamInstanceId,
        workspaceRoot: checkout.path,
        leaderAgentId,
        parentAgentId: leaderAgentId,
        passId: checkout.passId,
      });
      this.nativeById.set(native.id, native);
      const updated = this.store.putRecord(session.id, passAgentRecords, {
        ...binding,
        nativeAgentId: native.id,
        state: native.workspaceRoot === checkout.path ? ('bound' as const) : ('uncertain' as const),
      });
      this.dependencies.confirmLaunch(native.id);
      this.dependencies.emit({ type: 'worktree.changed', sessionId: session.id });
      if (updated.state === 'bound') return updated;
    } catch {
      this.store.putRecord(session.id, passAgentRecords, { ...binding, state: 'uncertain' });
    }
  }

  member(session: Session, memberKey: string) {
    const member = this.dependencies
      .workflowFor(session)
      .members.find((item) => item.key === memberKey);
    if (member === undefined) throw new Error(`Undeclared team member: ${memberKey}`);
    return member;
  }

  leaderBinding(session: Session): NativeBinding | undefined {
    const leaderKey = this.dependencies.workflowFor(session).leaderKey;
    return this.store
      .listBindings(session.id)
      .find((binding) => binding.memberKey === leaderKey && binding.state === 'bound');
  }

  private subagentBinding(session: Session, memberKey: string, expectedAgentId?: string) {
    const binding = expectedAgentId
      ? [...this.store.listBindings(session.id), ...this.passAgents(session.id)].find(
          (item) => item.nativeAgentId === expectedAgentId,
        )
      : this.store.listBindings(session.id).find((item) => item.memberKey === memberKey);
    const nativeAgentId = binding?.nativeAgentId;
    if (binding?.memberKey !== memberKey)
      throw new Error('The temporary member binding changed or is unavailable');
    if (!binding || !nativeAgentId || (expectedAgentId && nativeAgentId !== expectedAgentId))
      throw new Error('The temporary member binding changed or is unavailable');
    return { ...binding, nativeAgentId };
  }

  private subagentBindings(session: Session, parentId: string) {
    return [...this.store.listBindings(session.id), ...this.passAgents(session.id)].flatMap(
      (binding) =>
        binding.nativeAgentId && binding.nativeAgentId !== parentId
          ? [{ ...binding, nativeAgentId: binding.nativeAgentId }]
          : [],
    );
  }

  observeSessionSubagents(session: Session, agentId?: string): void {
    if (this.dependencies.closed() || session.teamId === bugHunterTeamId) return;
    const parentId = this.leaderBinding(session)?.nativeAgentId;
    if (!parentId) return;
    for (const binding of this.subagentBindings(session, parentId)) {
      if (binding.state !== 'closed' && (!agentId || binding.nativeAgentId === agentId))
        this.subagents.wake(session, binding);
    }
  }

  recoverSubagentCleanup(): void {
    this.dependencies.assertOpen();
    for (const session of this.store.listSessions()) {
      if (
        session.teamId === null ||
        session.teamId === bugHunterTeamId ||
        !this.dependencies.teamInstalled(session.teamId)
      )
        continue;
      this.observeSessionSubagents(session);
    }
  }

  async activitySubagents(
    parentAgentId: string,
    action?: { agents?: readonly string[] },
  ): Promise<SubagentLifecycleStatus[]> {
    this.dependencies.assertOpen();
    const session = this.store
      .listSessions()
      .find(
        (candidate) =>
          candidate.teamId !== bugHunterTeamId &&
          this.store
            .listBindings(candidate.id)
            .some(
              ({ state, nativeAgentId }) => state === 'bound' && nativeAgentId === parentAgentId,
            ),
      );
    if (!session || this.leaderBinding(session)?.nativeAgentId !== parentAgentId) return [];
    const bindings = this.subagentBindings(session, parentAgentId);
    if (!action) return bindings.map((binding) => this.subagents.status(session, binding));
    if (action.agents?.some((id) => !bindings.some(({ nativeAgentId }) => nativeAgentId === id)))
      throw new Error('The selected agent is no longer bound to this coordinator');
    const requested = action.agents;
    const selected = bindings.filter((binding) =>
      requested
        ? requested.includes(binding.nativeAgentId)
        : this.subagents.bulkEligible(session, binding),
    );
    const results = [];
    for (const binding of selected)
      results.push(await this.subagents.archive(session, binding, Boolean(requested)));
    return results;
  }

  async reconcile(session: Session): Promise<void> {
    const native = await this.agents.list();
    for (const agent of native) this.nativeById.set(agent.id, agent);
    const bindings = this.store.listBindings(session.id);
    const bindingsByMember = new Map(bindings.map((binding) => [binding.memberKey, binding]));
    for (const binding of bindings) {
      if (
        this.agents.inspectLifecycle &&
        session.teamId !== bugHunterTeamId &&
        binding.memberKey !== this.dependencies.workflowFor(session).leaderKey &&
        binding.nativeAgentId &&
        binding.state !== 'creating' &&
        binding.state !== 'closed'
      ) {
        await this.subagents.reconcileBinding(session, {
          ...binding,
          nativeAgentId: binding.nativeAgentId,
        });
        continue;
      }
      if (
        binding.state === 'creating' ||
        binding.state === 'uncertain' ||
        binding.state === 'closed'
      )
        continue;
      if (binding.nativeAgentId === null) continue;
      const found = await this.agents.inspect(binding.nativeAgentId);
      if (found === null)
        this.store.putBinding({
          ...binding,
          state: 'missing',
          blocker: 'Previously bound native agent is absent; automatic replacement is disabled',
        });
      else {
        this.nativeById.set(found.id, found);
        this.store.putBinding({ ...binding, state: 'bound', blocker: undefined });
      }
    }
    for (const member of this.dependencies.workflowFor(session).members) {
      const current = bindingsByMember.get(member.key);
      if (current && !this.retiredTeamMember(session, current)) continue;
      if (member.lifetime === 'temporary' || session.teamId === bugHunterTeamId) {
        const binding = this.store.putBinding({
          sessionId: session.id,
          teamId: session.teamId,
          memberKey: member.key,
          nativeAgentId: null,
          workspaceRoot: session.workspaceRoot,
          state: 'closed',
        });
        bindingsByMember.set(member.key, binding);
        continue;
      }
      const binding = await this.ensureMember(session, member.key);
      bindingsByMember.set(member.key, binding);
    }
    for (const assignment of this.store.listAssignments(session.id)) {
      if (assignment.status === 'sending')
        this.store.updateAssignment(session.id, assignment.id, 'uncertain');
      else if (
        session.teamId !== bugHunterTeamId &&
        assignment.status === 'pending' &&
        !this.store.getTask(session.id, assignment.taskId).scheduled
      )
        await this.dependencies.deliverAssignment(assignment);
    }
    this.observeSessionSubagents(session);
  }

  private retiredTeamMember(session: Session, binding: NativeBinding): boolean {
    return (
      binding.state === 'closed' &&
      binding.teamId === session.teamId &&
      binding.nativeAgentId !== null &&
      this.store.retiredSessionForAgent(binding.nativeAgentId) === session.id
    );
  }

  async ensureMember(session: Session, memberKey: string): Promise<NativeBinding> {
    const member = this.member(session, memberKey);
    const binding = this.store
      .listBindings(session.id)
      .find((item) => item.memberKey === member.key);
    if (binding?.state === 'bound' && binding.nativeAgentId !== null) return binding;
    const replaceable =
      binding &&
      (((member.lifetime === 'temporary' || session.teamId === bugHunterTeamId) &&
        binding.state === 'closed') ||
        (session.teamId === bugHunterTeamId && binding.state === 'missing') ||
        this.retiredTeamMember(session, binding));
    if (binding !== undefined && !replaceable)
      throw new Error(
        `Member ${member.key} cannot be safely recreated: ${binding.blocker ?? binding.state}`,
      );
    this.store.putBinding({
      sessionId: session.id,
      teamId: session.teamId,
      memberKey,
      nativeAgentId: null,
      workspaceRoot: session.workspaceRoot,
      state: 'creating',
    });
    try {
      const codex = this.codexForMember(session, memberKey);
      const native = await this.agents.create({
        member,
        ...(codex ? { codex: { model: codex.model } } : {}),
        sessionId: session.id,
        teamInstanceId: session.teamInstanceId,
        teamId: session.teamId,
        workspaceRoot: session.workspaceRoot,
        leaderAgentId:
          this.store
            .listBindings(session.id)
            .find(
              (binding) => binding.memberKey === this.dependencies.workflowFor(session).leaderKey,
            )?.nativeAgentId ?? undefined,
        parentAgentId:
          this.store
            .listBindings(session.id)
            .find(
              (binding) => binding.memberKey === this.dependencies.workflowFor(session).leaderKey,
            )?.nativeAgentId ?? undefined,
      });
      this.nativeById.set(native.id, native);
      const created = this.store.putBinding({
        sessionId: session.id,
        teamId: session.teamId,
        memberKey,
        nativeAgentId: native.id,
        workspaceRoot: session.workspaceRoot,
        state: 'bound',
      });
      this.dependencies.confirmLaunch(native.id);
      return created;
    } catch (error) {
      const uncertain = this.store.putBinding({
        sessionId: session.id,
        teamId: session.teamId,
        memberKey,
        nativeAgentId: null,
        workspaceRoot: session.workspaceRoot,
        state: 'uncertain',
        blocker: `Native create may have succeeded: ${session.teamId === bugHunterTeamId ? redactDiagnosticText(String(error)) : String(error)}`,
      });
      return uncertain;
    }
  }
  async closeTemporaryMember(
    session: Session,
    memberKey: string,
    endingBugScan = false,
  ): Promise<NativeBinding> {
    const member = this.member(session, memberKey);
    if (member.lifetime !== 'temporary' && !endingBugScan)
      throw new Error('Only explicitly temporary members may be closed');
    const binding = this.store
      .listBindings(session.id)
      .find((item) => item.memberKey === member.key);
    if (binding === undefined)
      throw new Error(`Temporary member ${member.key} has not been spawned`);
    if (binding.state === 'closed') return binding;
    if (binding.state !== 'bound' || binding.nativeAgentId === null) {
      throw new Error(
        `Temporary member ${member.key} cannot be safely closed: ${binding.blocker ?? binding.state}`,
      );
    }
    const active = this.store
      .listAssignments(session.id)
      .some(
        (assignment) => assignment.memberKey === member.key && assignment.status !== 'reported',
      );
    if (active && !endingBugScan)
      throw new Error(`Temporary member ${member.key} has unreported assignments`);
    try {
      await this.agents.close(binding.nativeAgentId);
      this.nativeById.delete(binding.nativeAgentId);
    } catch (error) {
      this.store.putBinding({
        ...binding,
        state: 'uncertain',
        blocker: `Native close outcome is unknown: ${endingBugScan ? redactDiagnosticText(String(error)) : String(error)}`,
      });
      throw new Error(
        `Temporary member ${member.key} close outcome is uncertain; it was not retried`,
      );
    }
    return this.store.putBinding({ ...binding, state: 'closed' });
  }
}
