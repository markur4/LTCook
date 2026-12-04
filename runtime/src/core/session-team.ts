import { createHash } from 'node:crypto';
import type { TeamDefinition, TeamMember, TeamPackage } from '../team-api/index.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  AgentBackend,
  NativeBinding,
  Session,
  SessionTeamBinding,
  TeamChangeBlocker,
  TeamChangeReceipt,
  TeamChangeRequest,
  TeamSelection,
} from '../workflow-api/index.js';

export const sessionOwnerKey = 'session-owner';
export const stockCodexTeamSwitchReason =
  'Stock Codex retains Team instructions in the native thread. Choose a Team when creating a conversation.';

export type SessionWorkflow = Pick<
  TeamDefinition,
  'leaderKey' | 'members' | 'routing' | 'reviewPolicy'
> &
  Pick<TeamPackage, 'selectAssignee'>;

const sessionOwner: TeamMember = {
  key: sessionOwnerKey,
  name: 'Session owner',
  lifetime: 'persistent',
  modelAlias: 'smart',
  readOnly: false,
  roles: [],
  workTypes: ['design', 'plan.prefill', 'plan.finalize', 'task.execute'],
  rules: [],
  skills: [],
};

const standaloneWorkflow: SessionWorkflow = {
  leaderKey: sessionOwnerKey,
  members: [sessionOwner],
  routing: {
    design: sessionOwnerKey,
    'plan.prefill': sessionOwnerKey,
    'plan.finalize': sessionOwnerKey,
    'task.execute': sessionOwnerKey,
  },
  reviewPolicy: { mode: 'self', reviewerKeys: [], required: false },
};

export function sessionWorkflow(team: TeamPackage | undefined): SessionWorkflow {
  if (!team) return standaloneWorkflow;
  const { leaderKey, members, routing, reviewPolicy } = team.definition;
  return {
    leaderKey,
    members,
    routing,
    reviewPolicy,
    selectAssignee: team.selectAssignee?.bind(team),
  };
}

const changes = 'session-team-change';
const revisions = 'session-team-revision';
const formerMembers = 'former-team-member';

export type FormerTeamMember = {
  id: string;
  member: TeamMember;
  binding: NativeBinding;
};
type StoredChange = TeamChangeReceipt & {
  id: string;
  owner?: NativeBinding;
  providerSessionId?: string;
  reservedAgents?: string[];
  verified?: 'apply' | 'restore';
  releasePending?: true;
};

type TransitionDependencies = {
  owner(session: Session): NativeBinding | undefined;
  members(session: Session): NativeBinding[];
  selected(session: Session): TeamPackage | undefined;
  target(teamId: string): TeamPackage;
  blockers(session: Session, target: TeamPackage | undefined): TeamChangeBlocker[];
  retirementBlockers(session: Session, owner: NativeBinding): Promise<TeamChangeBlocker[]>;
  retire(
    session: Session,
    owner: NativeBinding,
    reservationId: string,
    onArchived: (binding: NativeBinding) => void,
  ): Promise<void>;
  changed(session: Session, reinitialize: boolean): void;
  released(session: Session): void;
};

function selection(teamId: string | null): TeamSelection {
  return teamId === null ? { kind: 'none' } : { kind: 'team', teamId };
}

function teamId(selection: TeamSelection): string | null {
  return selection.kind === 'team' ? selection.teamId : null;
}

function nativeReservationId(sessionId: string, requestId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([sessionId, requestId]))
    .digest('hex');
}

export class SessionTeamChanges {
  private readonly running = new Map<string, Promise<void>>();
  private readonly releaseRetries = new Map<
    string,
    { attempts: number; timer?: ReturnType<typeof setTimeout> }
  >();
  private stopped = false;

  constructor(
    private readonly store: CoordinationStore,
    private readonly backend: AgentBackend,
    private readonly deps: TransitionDependencies,
  ) {}

  stop(): void {
    this.stopped = true;
    for (const { timer } of this.releaseRetries.values()) clearTimeout(timer);
    this.releaseRetries.clear();
  }

  private retryRelease(sessionId: string): void {
    const retry = this.releaseRetries.get(sessionId) ?? { attempts: 0 };
    if (this.stopped || retry.timer || retry.attempts >= 3) return;
    retry.attempts++;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      this.wake(sessionId);
    }, 1000 * retry.attempts);
    this.releaseRetries.set(sessionId, retry);
  }

  revision(sessionId: string): number {
    return (
      this.store.record<{ id: string; revision: number }>(sessionId, revisions, 'applied')
        ?.revision ?? 0
    );
  }

  historical(sessionId: string): FormerTeamMember[] {
    return this.store.records(sessionId, formerMembers);
  }

  private latest(sessionId: string): StoredChange | undefined {
    const record = this.store.record<{ id: string; requestId: string }>(
      sessionId,
      revisions,
      'latest',
    );
    if (record) return this.store.record(sessionId, changes, record.requestId);
  }

  private save(sessionId: string, change: StoredChange): StoredChange {
    this.store.putRecord(sessionId, revisions, { id: 'latest', requestId: change.requestId });
    return this.store.putRecord(sessionId, changes, change);
  }

  private update(
    session: Session,
    change: StoredChange,
    patch: Partial<StoredChange>,
  ): StoredChange {
    const next = { ...change, ...patch };
    if (JSON.stringify(next) === JSON.stringify(change)) return change;
    this.save(session.id, next);
    this.deps.changed(session, false);
    return next;
  }

  isPreparing(sessionId: string): boolean {
    const state = this.latest(sessionId)?.state;
    return state === 'applying' || state === 'recovering';
  }

  dispatchHeld(sessionId: string): boolean {
    const change = this.latest(sessionId);
    return Boolean(
      change?.releasePending || change?.state === 'applying' || change?.state === 'recovering',
    );
  }

  private async native(session: Session) {
    const owner = this.deps.owner(session);
    const info =
      owner?.nativeAgentId &&
      (await this.backend.inspectTeamOwner?.(owner.nativeAgentId).catch(() => undefined));
    if (!info || !owner?.nativeAgentId || owner.state !== 'bound')
      return {
        supported: false,
        reason: 'The owning native conversation cannot be verified.',
      } as const;
    if (info.provider === 'codex')
      return {
        supported: false,
        reason: stockCodexTeamSwitchReason,
      } as const;
    if (info.provider !== 'pi' && info.provider !== 'ltcook')
      return {
        supported: false,
        reason: 'This provider has no verified Team resource replacement support.',
      } as const;
    if (!this.backend.teamTransitions)
      return {
        supported: false,
        reason: 'The connected Paseo host does not support a checked Team reload.',
      } as const;
    if (!info.providerSessionId)
      return {
        supported: false,
        reason: 'Open the owning Pi conversation before changing its Team.',
      } as const;
    return { supported: true, owner, providerSessionId: info.providerSessionId } as const;
  }

  async snapshot(session: Session): Promise<SessionTeamBinding> {
    const native = await this.native(session);
    session = this.store.getSession(session.id);
    const change = this.latest(session.id);
    return {
      applied: selection(session.teamId),
      revision: this.revision(session.id),
      provider: native.supported ? { supported: true } : native,
      ...(change && {
        change: {
          requestId: change.requestId,
          nativeAgentId: change.nativeAgentId,
          expectedRevision: change.expectedRevision,
          targetTeam: change.targetTeam,
          state: change.state,
          blockers: change.blockers,
          ...(change.releasePending && { awaitingRelease: true }),
        },
      }),
    };
  }

  async request(session: Session, input: TeamChangeRequest): Promise<SessionTeamBinding> {
    const previous = this.store.record<StoredChange>(session.id, changes, input.requestId);
    if (previous) {
      if (
        previous.nativeAgentId !== input.nativeAgentId ||
        previous.expectedRevision !== input.expectedRevision ||
        teamId(previous.targetTeam) !== teamId(input.targetTeam)
      )
        throw new Error('The Team change request ID already identifies a different operation');
      this.wake(session.id);
      return this.snapshot(this.store.getSession(session.id));
    }
    if (this.revision(session.id) !== input.expectedRevision)
      throw new Error('The applied Team revision changed. Refresh Activity and try again.');
    const pending = this.latest(session.id);
    if (pending?.state === 'queued' || this.dispatchHeld(session.id))
      throw new Error('A Team change is pending. Cancel it or wait for it to settle.');
    const id = teamId(input.targetTeam);
    if (id !== null) {
      const target = this.deps.target(id);
      if (target.definition.id !== id) throw new Error('Select the installed Team by its ID');
    }
    const change: StoredChange = {
      ...input,
      id: input.requestId,
      state: session.teamId === id ? 'applied' : 'queued',
      blockers: [],
    };
    this.save(session.id, change);
    this.deps.changed(session, false);
    this.wake(session.id);
    return this.snapshot(this.store.getSession(session.id));
  }

  async cancel(session: Session, requestId: string, revision: number): Promise<SessionTeamBinding> {
    const change = this.latest(session.id);
    if (!change || change.id !== requestId || this.revision(session.id) !== revision)
      throw new Error('The pending Team change changed. Refresh Activity and try again.');
    if (change.state === 'cancelled') return this.snapshot(session);
    if (change.state !== 'queued') throw new Error('Only a queued Team change can be cancelled');
    // The operation may be in the middle of the reservation request.
    const reserving = this.running.get(session.id);
    this.update(session, change, {
      state: 'cancelled',
      blockers: [],
      ...(reserving && this.backend.teamTransitions && { releasePending: true }),
    });
    await reserving;
    if (this.latest(session.id)?.releasePending) await this.advance(session.id);
    return this.snapshot(this.store.getSession(session.id));
  }

  wake(sessionId: string): void {
    void this.advance(sessionId).catch(() => undefined);
  }

  async beforeDispatch(sessionId: string): Promise<void> {
    if (this.latest(sessionId)?.state === 'queued') await this.advance(sessionId);
  }

  private advance(sessionId: string): Promise<void> {
    const running = this.running.get(sessionId);
    if (running) return running;
    if (this.stopped || !this.latest(sessionId)) return Promise.resolve();
    const operation = Promise.resolve()
      .then(() => this.apply(sessionId))
      .finally(() => this.running.delete(sessionId));
    this.running.set(sessionId, operation);
    return operation;
  }

  private target(change: StoredChange): TeamPackage | undefined {
    const id = teamId(change.targetTeam);
    return id === null ? undefined : this.deps.target(id);
  }

  preparation(session: Session, agentId: string, requestId: string) {
    const change = this.latest(session.id);
    if (
      !change ||
      nativeReservationId(session.id, change.id) !== requestId ||
      change.owner?.nativeAgentId !== agentId
    )
      return;
    if (change.state !== 'applying' && change.state !== 'recovering') return;
    const phase: 'apply' | 'restore' = change.state === 'applying' ? 'apply' : 'restore';
    const target = phase === 'apply' ? this.target(change) : this.deps.selected(session);
    const workflow = sessionWorkflow(target);
    const member = workflow.members.find(({ key }) => key === workflow.leaderKey);
    if (!member) throw new Error('The Team does not declare its owner');
    const id = target?.definition.id ?? null;
    return {
      phase,
      requestId,
      member,
      teamId: id,
      teamInstanceId: this.store.ensureTeamInstance(id, session.workspaceRoot),
      revision: phase === 'apply' ? change.expectedRevision + 1 : change.expectedRevision,
      providerSessionId: change.providerSessionId,
    };
  }

  confirmLoaded(
    session: Session,
    agentId: string,
    requestId: string,
    providerSessionId: string,
    team: string | null,
  ) {
    const prepared = this.preparation(session, agentId, requestId);
    const change = this.latest(session.id);
    if (
      !prepared ||
      !change ||
      prepared.providerSessionId !== providerSessionId ||
      prepared.teamId !== team
    )
      throw new Error('Native guidance receipt does not match the reserved Team transition');
    this.update(session, change, { verified: prepared.phase });
  }

  private async apply(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    let change = this.latest(session.id);
    const host = this.backend.teamTransitions;
    if (!change || this.stopped) return;
    const reservationId = nativeReservationId(session.id, change.id);
    if (change.releasePending) {
      if (!host) return;
      try {
        await host.release(reservationId);
        if (this.stopped) return;
        clearTimeout(this.releaseRetries.get(session.id)?.timer);
        this.releaseRetries.delete(session.id);
        this.update(session, change, {
          releasePending: undefined,
          blockers: change.blockers.filter(({ reason }) => reason !== releaseFailed),
        });
        if (change.state === 'applied' || change.state === 'failed') this.deps.released(session);
      } catch {
        if (this.stopped) return;
        this.update(session, change, {
          blockers: [
            { reason: releaseFailed },
            ...change.blockers.filter(({ reason }) => reason !== releaseFailed),
          ],
        });
        this.retryRelease(session.id);
      }
      return;
    }
    if (change.state === 'queued') {
      const target = this.target(change);
      const blocked = this.deps.blockers(session, target);
      if (blocked.length) {
        this.update(session, change, { blockers: blocked });
        return;
      }
      const native = await this.native(session);
      if (this.stopped || this.latest(session.id)?.state !== 'queued') return;
      if (!native.supported || !host) {
        this.update(session, change, {
          blockers: [
            { reason: native.supported ? 'The Paseo host is unavailable.' : native.reason },
          ],
        });
        return;
      }
      // Establish history access before holding admission. Check it again inside the reservation.
      const preflight = await this.deps
        .retirementBlockers(session, native.owner)
        .catch(() => [
          { reason: 'Paseo could not verify that the outgoing members can be archived.' },
        ]);
      if (this.stopped || this.latest(session.id)?.state !== 'queued') return;
      if (preflight.length) {
        this.update(session, change, { blockers: preflight });
        return;
      }
      const activeAgentIds = () =>
        [
          ...new Set([
            native.owner.nativeAgentId!,
            ...this.deps
              .members(session)
              .flatMap(({ nativeAgentId, state }) =>
                nativeAgentId && state !== 'closed' ? [nativeAgentId] : [],
              ),
          ]),
        ].sort();
      const reservedAgents = activeAgentIds();
      // Reconcile the host even if Core restarts or the reservation reply is lost.
      change = this.update(session, change, { releasePending: true });
      let result: Awaited<ReturnType<typeof host.reserve>>;
      try {
        result = await host.reserve(reservationId, reservedAgents);
        if (this.stopped) return;
      } catch {
        if (this.stopped) return;
        const current = this.latest(session.id) ?? change;
        if (current.state === 'cancelled') {
          this.update(session, current, { releasePending: true });
          return this.apply(sessionId);
        }
        this.update(session, current, {
          releasePending: true,
          blockers: [
            { reason: 'Paseo has not confirmed the native reservation. Retry the same request.' },
          ],
        });
        return this.apply(sessionId);
      }
      const retirementBlockers =
        result.status === 'reserved'
          ? await this.deps
              .retirementBlockers(session, native.owner)
              .catch(() => [
                { reason: 'Paseo could not verify that the outgoing members can be archived.' },
              ])
          : [];
      if (this.stopped) return;
      const current = this.latest(session.id);
      if (current?.state !== 'queued' || current.id !== change.id) {
        if (result.status === 'reserved' && current?.id === change.id) {
          this.update(session, current, { releasePending: true });
          return this.apply(sessionId);
        }
        return;
      }
      const afterReserve = [...this.deps.blockers(session, target), ...retirementBlockers];
      if (JSON.stringify(activeAgentIds()) !== JSON.stringify(reservedAgents))
        afterReserve.push({ reason: 'Wait for the current Session members to settle.' });
      if (result.status === 'busy' || afterReserve.length) {
        this.update(session, current, {
          blockers: result.status === 'busy' ? result.blockers : afterReserve,
          releasePending: result.status === 'reserved' ? true : undefined,
        });
        if (result.status === 'reserved') return this.apply(sessionId);
        return;
      }
      change = this.update(session, current, {
        state: 'applying',
        owner: native.owner,
        providerSessionId: native.providerSessionId,
        reservedAgents,
        releasePending: undefined,
        blockers: [],
      });
    }
    if (
      !host ||
      !change.owner?.nativeAgentId ||
      !change.providerSessionId ||
      !change.reservedAgents
    )
      return;
    if (change.state !== 'applying' && change.state !== 'recovering') return;
    try {
      const reserved = await host.reserve(reservationId, change.reservedAgents);
      if (this.stopped) return;
      if (reserved.status === 'busy') {
        this.update(session, change, { blockers: reserved.blockers });
        return;
      }
      const phase = change.state === 'applying' ? 'apply' : 'restore';
      const { owner, providerSessionId } = change;
      change = this.update(session, change, { verified: undefined });
      await host.reload(reservationId, owner.nativeAgentId!, providerSessionId);
      if (this.stopped) return;
      const loaded = this.latest(session.id);
      if (!loaded || loaded.verified !== phase)
        throw new Error('Paseo resumed the conversation without a verified guidance receipt');
      change = loaded;
      if (phase === 'restore') {
        change = this.update(session, change, { state: 'failed', releasePending: true });
        if (
          this.deps
            .members(session)
            .some(
              ({ state, nativeAgentId }) =>
                state === 'closed' &&
                nativeAgentId &&
                this.store.retiredSessionForAgent(nativeAgentId) === session.id,
            )
        )
          this.deps.changed(session, true);
      } else {
        const members = sessionWorkflow(this.deps.selected(session)).members;
        const preserve = (binding: NativeBinding) => {
          const member = members.find(({ key }) => key === binding.memberKey);
          const id = binding.nativeAgentId;
          if (member && id && id !== owner.nativeAgentId && !this.store.retiredSessionForAgent(id))
            this.store.putRecord(session.id, formerMembers, {
              id,
              member,
              binding: { ...binding, state: 'closed', blocker: undefined },
            });
        };
        await this.deps.retire(session, owner, reservationId, preserve);
        if (this.stopped) return;
        const stage = this.preparation(session, owner.nativeAgentId!, reservationId);
        if (!stage) throw new Error('The staged Team changed before publication');
        const next = { ...session, teamId: stage.teamId, teamInstanceId: stage.teamInstanceId };
        const current = change;
        change = { ...current, state: 'applied', blockers: [], releasePending: true };
        const applied = this.store.applySessionTeam(
          next,
          {
            ...current.owner!,
            teamId: next.teamId,
            memberKey: stage.member.key,
          },
          (bindings) => {
            for (const binding of bindings) preserve(binding);
            this.store.putRecord(session.id, revisions, {
              id: 'applied',
              revision: stage.revision,
            });
            this.save(session.id, change!);
          },
        );
        this.deps.changed(applied, true);
      }
      await this.apply(sessionId);
    } catch (error) {
      if (this.stopped) return;
      const current = this.latest(session.id) ?? change;
      if (current.releasePending) {
        this.update(this.store.getSession(session.id), current, {
          blockers: [{ reason: releaseFailed }, ...current.blockers],
        });
        this.retryRelease(session.id);
        return;
      }
      const reason = error instanceof Error ? error.message : 'The native Team operation failed.';
      if (current.state === 'applying') {
        this.update(session, current, {
          state: 'recovering',
          verified: undefined,
          blockers: [{ reason }],
        });
        return this.apply(sessionId);
      }
      this.update(session, current, { blockers: [{ reason }] });
    }
  }
}

const releaseFailed = 'Paseo has not confirmed release of waiting messages.';
