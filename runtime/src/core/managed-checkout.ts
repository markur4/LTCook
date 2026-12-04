import {
  beginPassWorktree,
  confirmPassWorktreeReleased,
  hasGitCheckout,
  inspectPassWorktree,
  preparePassWorktree,
  type PassWorktreeRecord,
} from '../integrations/pass-worktree-preparation.js';
import { resolveDeliverRepository } from '../integrations/deliver-runtime.js';
import { bugHunterTeamId } from '../services/bughunter-team.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  PassCheckoutIntent,
  PassWorktreeResolution,
  PlanningRecord,
  PlanPassSpec,
  RuntimeEvent,
  Session,
} from '../workflow-api/index.js';
import { workspacesOverlap } from './native-workflow-authority.js';
import type { PlanningWorkflow } from './planning.js';
import { sameCheckout } from './planning-documents.js';
import { canonicalWorkspace } from './workspace.js';

const passWorktreeRecords = 'pass-worktree';

interface ManagedCheckoutDependencies {
  planning(): Pick<PlanningWorkflow, 'list'>;
  isEvaluationPass(passId: string): boolean;
  hasGoal(sessionId: string, passId: string): boolean;
  assertNoNativeWork(workspace: string): void;
  passCanRelease(sessionId: string, passId: string, worktree: string): Promise<boolean>;
  hasDeliverRemovalCheckpoint(sessionId: string, passId: string): boolean;
  emit(event: RuntimeEvent): void;
}

export class ManagedCheckout {
  private readonly preparingWorktrees = new Map<string, Promise<void>>();

  constructor(
    private readonly store: CoordinationStore,
    private readonly dependencies: ManagedCheckoutDependencies,
  ) {}

  executionPlan(sessionId: string, passId: string): PlanningRecord | undefined {
    return this.dependencies
      .planning()
      .list(sessionId)
      .find((record) => record.passId === passId || record.passIds?.includes(passId));
  }

  passSpec(sessionId: string, passId: string): PlanPassSpec | undefined {
    const plan = this.executionPlan(sessionId, passId);
    const index = plan?.passIds?.indexOf(passId) ?? -1;
    return index < 0 ? undefined : plan?.passSpecs?.[index];
  }

  preparationCheckoutId(planId: string): string {
    return `preparation:${planId}`;
  }

  checkoutId(sessionId: string, passId: string, repositoryRoot?: string): string {
    return (this.passSpec(sessionId, passId)?.repositories.length ?? 0) > 1 && repositoryRoot
      ? JSON.stringify([passId, repositoryRoot])
      : passId;
  }

  checkoutRecord(sessionId: string, passId: string, repositoryRoot?: string) {
    const id = this.checkoutId(sessionId, passId, repositoryRoot);
    return this.store.record<PassWorktreeRecord>(sessionId, passWorktreeRecords, id);
  }

  records(sessionId: string): PassWorktreeRecord[] {
    return this.store.records<PassWorktreeRecord>(sessionId, passWorktreeRecords);
  }

  recordReleased(
    sessionId: string,
    record: PassWorktreeRecord,
    integratedRevision = record.integratedRevision,
  ): PassWorktreeRecord {
    const current = this.store.record<PassWorktreeRecord>(
      sessionId,
      passWorktreeRecords,
      record.id,
    );
    if (
      !current ||
      current.identity !== record.identity ||
      current.incarnation !== record.incarnation
    )
      throw new Error('The approved Pass checkout has changed.');
    if (current.state === 'released') return current;
    return this.store.putRecord(sessionId, passWorktreeRecords, {
      ...current,
      integratedRevision,
      state: 'released',
    });
  }

  recordAbandoned(sessionId: string, record: PassWorktreeRecord): void {
    this.store.putRecord(sessionId, passWorktreeRecords, { ...record, abandoned: true });
  }

  recordReviewedHead(sessionId: string, record: PassWorktreeRecord, reviewedHead: string): void {
    const current = this.store.record<PassWorktreeRecord>(
      sessionId,
      passWorktreeRecords,
      record.id,
    );
    if (
      current?.state !== 'ready' ||
      current.identity !== record.identity ||
      current.incarnation !== record.incarnation
    )
      throw new Error('The approved Pass checkout has changed.');
    this.store.putRecord(sessionId, passWorktreeRecords, { ...current, reviewedHead });
  }

  confirmRelease(...args: Parameters<typeof confirmPassWorktreeReleased>) {
    return confirmPassWorktreeReleased(...args);
  }

  async recordObservedCompletion(session: Session, passId: string): Promise<void> {
    const record = this.checkoutRecord(session.id, passId);
    if (record?.state !== 'ready' || record.reviewedHead) return;
    const verified = await inspectPassWorktree(
      record.repositoryRoot ?? session.workspaceRoot,
      record,
    ).catch(() => undefined);
    const current = this.checkoutRecord(session.id, passId);
    if (
      verified?.identity === record.identity &&
      verified?.incarnation === record.incarnation &&
      verified?.entry?.head &&
      current?.state === 'ready' &&
      current.identity === record.identity &&
      current.incarnation === record.incarnation &&
      !current.reviewedHead
    )
      this.recordReviewedHead(session.id, current, verified.entry.head);
  }

  checkoutRequired(session: Session, passId: string) {
    const repositories = this.passSpec(session.id, passId)?.repositories;
    return (
      !this.dependencies.isEvaluationPass(passId) &&
      session.teamId !== bugHunterTeamId &&
      (this.checkoutRecord(session.id, passId) !== undefined ||
        !!repositories?.length ||
        (!this.dependencies.hasGoal(session.id, passId) && hasGitCheckout(session.workspaceRoot)))
    );
  }

  async prepareCheckout(
    session: Session,
    plan: PlanningRecord,
    passId: string,
    repositoryRoot?: string,
  ) {
    const spec = this.passSpec(session.id, passId);
    const repositories =
      spec?.repositories ??
      (plan.checkout
        ? [{ root: session.workspaceRoot, checkout: plan.checkout, baseFromPass: undefined }]
        : []);
    if (!repositories.length)
      throw new Error('Approve the exact Pass checkout before implementation dispatch');
    for (const { root, checkout, baseFromPass } of repositories) {
      if (repositoryRoot && repositoryRoot !== root) continue;
      let intent = checkout;
      if (baseFromPass) {
        const dependencyIndex = plan.passSpecs?.findIndex(({ key }) => key === baseFromPass) ?? -1;
        const dependency = plan.passIds?.[dependencyIndex];
        const integrated =
          dependency && this.checkoutRecord(session.id, dependency, root)?.integratedRevision;
        if (!integrated)
          throw new Error('The previous Pass has no confirmed integration for this repository');
        intent = { ...checkout, startRevision: integrated };
      }
      await this.prepareRepositoryCheckout(session, passId, root, intent, plan.id);
    }
  }

  checkoutClaimed(
    workspace: string,
    candidate?: { sessionId: string; id: string; record: PassWorktreeRecord },
  ): boolean {
    return this.store
      .listSessions()
      .some(({ id }) =>
        this.store
          .records<PassWorktreeRecord>(id, passWorktreeRecords)
          .some(
            (record) =>
              (candidate?.sessionId !== id || candidate.id !== record.id) &&
              record.state !== 'released' &&
              (workspacesOverlap(canonicalWorkspace(record.intent.path), workspace) ||
                (candidate?.record.repository === record.repository &&
                  candidate.record.intent.branch === record.intent.branch)),
          ),
      );
  }

  async prepareRepositoryCheckout(
    session: Session,
    passId: string,
    repositoryRoot: string,
    checkout: PassCheckoutIntent,
    planId?: string,
  ) {
    const id = this.checkoutId(session.id, passId, repositoryRoot);
    const existing = this.preparingWorktrees.get(id);
    if (existing) return existing;
    const operation = (async () => {
      let record = this.checkoutRecord(session.id, passId, repositoryRoot);
      if (record?.state === 'released') throw new Error('The approved checkout has been released');
      const earlyId = planId && this.preparationCheckoutId(planId);
      const early = earlyId && earlyId !== id && this.checkoutRecord(session.id, earlyId);
      if (early && early.state === 'ready' && early.intent.path === checkout.path) {
        const verified = await inspectPassWorktree(repositoryRoot, early);
        if (
          !sameCheckout(early.intent, checkout) ||
          !verified.entry ||
          verified.identity !== early.identity ||
          verified.incarnation !== early.incarnation
        )
          throw new Error('The prepared checkout does not match the approved Plan');
        if (record?.state === 'ready' && record.incarnation !== early.incarnation)
          throw new Error('The recorded Pass checkout and preparation checkout differ');
        if (record?.state !== 'ready')
          this.store.putRecord(session.id, passWorktreeRecords, {
            ...early,
            id,
            passId,
            repositoryRoot,
            deliveryScopeId: early.deliveryScopeId ?? early.id,
          });
        this.store.putRecord(session.id, passWorktreeRecords, { ...early, state: 'released' });
        this.dependencies.emit({ type: 'worktree.changed', sessionId: session.id });
        return;
      }
      if (record?.state === 'ready') return;
      if (!record) {
        record = {
          ...(await beginPassWorktree(repositoryRoot, id, checkout)),
          passId,
          repositoryRoot,
          remoteRepository: await resolveDeliverRepository(
            repositoryRoot,
            checkout.kind === 'adopt' ? checkout.path : undefined,
            AbortSignal.timeout(10_000),
          ),
        };
        const workspace = canonicalWorkspace(checkout.path);
        this.dependencies.assertNoNativeWork(workspace);
        if (this.checkoutClaimed(workspace, { sessionId: session.id, id, record }))
          throw new Error('The checkout or branch belongs to another Pass');
        this.store.putRecord(session.id, passWorktreeRecords, record);
        this.dependencies.emit({ type: 'worktree.changed', sessionId: session.id });
      }
      const ready = await preparePassWorktree(repositoryRoot, record);
      this.store.putRecord(session.id, passWorktreeRecords, ready);
      this.dependencies.emit({ type: 'worktree.changed', sessionId: session.id });
    })();
    this.preparingWorktrees.set(id, operation);
    try {
      await operation;
    } finally {
      this.preparingWorktrees.delete(id);
    }
  }

  async resolvePassCheckout(
    session: Session,
    passId: string,
    signal?: AbortSignal,
    repositoryRoot?: string,
  ): Promise<PassWorktreeResolution> {
    const repositories = this.passSpec(session.id, passId)?.repositories;
    if (!repositoryRoot && (repositories?.length ?? 0) > 1)
      return { kind: 'ambiguous', passId, reason: 'Select the repository assigned to this Task' };
    const root = repositoryRoot ?? repositories?.[0]?.root ?? session.workspaceRoot;
    const record = this.checkoutRecord(session.id, passId, root);
    if (record?.state === 'released' || !this.checkoutRequired(session, passId))
      return { kind: 'original', path: session.workspaceRoot };
    if (!record || record.state === 'preparing')
      return {
        kind: 'pending',
        passId,
        reason:
          this.store
            .listTasks(session.id)
            .find(
              (task) => task.passId === passId && task.requestId?.endsWith(':execution-handoff'),
            )?.blocker ?? 'The approved Pass checkout is awaiting preparation',
      };
    try {
      const { identity, incarnation, entry } = await inspectPassWorktree(root, record, signal);
      if (
        !entry &&
        record.reviewedHead &&
        this.store.getPass(session.id, passId).status === 'completed' &&
        !this.dependencies.hasDeliverRemovalCheckpoint(session.id, passId) &&
        (await this.dependencies.passCanRelease(session.id, passId, record.intent.path))
      ) {
        const releaseProof = await this.confirmRelease(root, record, undefined, signal).catch(
          () => undefined,
        );
        if (releaseProof) {
          this.recordReleased(session.id, record, releaseProof.integratedRevision);
          this.dependencies.emit({ type: 'worktree.changed', sessionId: session.id });
          return { kind: 'original', path: session.workspaceRoot };
        }
      }
      if (!identity || identity !== record.identity || incarnation !== record.incarnation)
        return {
          kind: 'invalid',
          passId,
          reason: 'The Pass checkout is missing or has changed identity',
        };
      return {
        kind: 'assigned',
        passId,
        path: record.intent.path,
        branch: record.intent.branch,
        repositoryRoot: root,
        identity,
      };
    } catch {
      return { kind: 'unavailable', passId, reason: 'The Pass checkout could not be verified' };
    }
  }
}
