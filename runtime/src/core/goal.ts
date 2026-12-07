import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  DocumentReference,
  GoalEvidence,
  GoalStrategy,
  PlanPassSpec,
  PlanPresentation,
  PlanningRecord,
  SessionMode,
} from '../workflow-api/index.js';
import {
  planPresentation,
  readDocumentBytes,
  writeDocumentMarkdown,
} from './planning-documents.js';

export type GoalStatus =
  'preparing' | 'pursuing' | 'pausing' | 'paused' | 'blocked' | 'completed' | 'abandoned';
export const goalRecordKind = 'goal';
const revisionKind = 'goal-revision';
const terminal = new Set<GoalStatus>(['completed', 'abandoned']);
const transitions: Record<GoalStatus, readonly GoalStatus[]> = {
  preparing: ['abandoned'],
  pursuing: ['pausing', 'blocked', 'completed', 'abandoned'],
  pausing: ['paused', 'blocked', 'completed', 'abandoned'],
  paused: ['pursuing', 'abandoned'],
  blocked: ['pursuing', 'pausing', 'paused', 'completed', 'abandoned'],
  completed: [],
  abandoned: [],
};

interface GoalPlanLink {
  id: string;
  revision: string;
  presentationId: string;
}

export interface GoalRecord {
  id: string;
  sessionId: string;
  title: string;
  document: DocumentReference;
  strategy: GoalStrategy;
  requiredEvidence: GoalEvidence[];
  planId?: string;
  status: GoalStatus;
  version: number;
  approvedLink?: GoalPlanLink;
  approvedRevision?: string;
  skippedPassIds: string[];
  blocker?: string;
  requestedMode?: SessionMode;
}

export interface GoalRevision {
  id: string;
  revision: string;
  goalId: string;
  sessionId: string;
  title: string;
  markdown: string;
  strategy: GoalStrategy;
  requiredEvidence: GoalEvidence[];
}

interface RegisterGoal {
  title: string;
  strategy?: GoalStrategy;
  requiredEvidence?: GoalEvidence[];
  markdown?: string;
  planId?: string;
}

interface StartGoal {
  goalId: string;
  expectedVersion: number;
  goalRevision: string;
  plan: PlanningRecord;
}

interface GoalTransition {
  status: GoalStatus;
  blocker?: string;
  skippedPassIds?: string[];
  requestedMode?: GoalRecord['requestedMode'];
}

type ReviewedGoal = NonNullable<PlanPresentation['goal']>;

function identifier(value: string, label: string): void {
  if (!value || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value))
    throw new Error(`${label} requires an exact nonempty identifier`);
}

function evidenceSpec({ passKey, verification, result }: GoalEvidence): GoalEvidence {
  identifier(passKey, 'Goal evidence Pass');
  identifier(verification, 'Goal verification evidence');
  if (!['passed', 'failed', 'inconclusive'].includes(result))
    throw new Error('Goal evidence requires a recognized verification result');
  return { passKey, verification, result };
}

function unique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`${label} must be unique`);
}

function strategySpec(strategy: GoalStrategy): GoalStrategy {
  switch (strategy.kind) {
    case 'sequential':
      return { kind: 'sequential' };
    case 'conditional': {
      const branches = strategy.branches.map(({ passKey, when }) => {
        identifier(passKey, 'Conditional Pass');
        return { passKey, when: evidenceSpec(when) };
      });
      if (!branches.length) throw new Error('A conditional Goal requires at least one branch');
      unique(
        branches.map(({ passKey }) => passKey),
        'Conditional Passes',
      );
      return { kind: 'conditional', branches };
    }
    case 'bounded': {
      const { slots, until } = strategy;
      if (!slots.length) throw new Error('A bounded Goal requires at least one approved slot');
      slots.forEach((slot) => identifier(slot, 'Bounded Goal slot'));
      unique(slots, 'Bounded Goal slots');
      return { kind: 'bounded', slots: [...slots], until: evidenceSpec(until) };
    }
  }
}

function validatePassScope(
  goal: Pick<GoalRecord, 'strategy' | 'requiredEvidence'>,
  passSpecs: PlanPassSpec[],
): void {
  const positions = new Map(passSpecs.map(({ key }, index) => [key, index]));
  const position = (key: string) => {
    const index = positions.get(key);
    if (index === undefined) throw new Error(`Goal references a Pass outside the Plan: ${key}`);
    return index;
  };
  for (const { passKey } of goal.requiredEvidence) position(passKey);
  if (goal.strategy.kind === 'conditional') {
    for (const { passKey, when } of goal.strategy.branches) {
      if (position(when.passKey) >= position(passKey))
        throw new Error('A conditional Pass requires verification from an earlier approved Pass');
    }
  } else if (goal.strategy.kind === 'bounded') {
    const slots = goal.strategy.slots.map(position);
    if (slots.some((index, slot) => slot > 0 && index <= slots[slot - 1]!))
      throw new Error('Goal iteration slots must follow the approved Plan order');
    if (goal.strategy.until.passKey !== goal.strategy.slots[0])
      throw new Error('Goal iteration evidence must name its first approved slot');
  }
}

function hash(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function contentRevision(
  content: Pick<GoalRevision, 'title' | 'markdown' | 'strategy' | 'requiredEvidence'>,
): string {
  return hash(
    JSON.stringify([
      content.title,
      content.markdown,
      strategySpec(content.strategy),
      content.requiredEvidence.map(evidenceSpec),
    ]),
  );
}

function sameApproval(left: GoalRecord, right: GoalRecord): boolean {
  const leftLink = left.approvedLink;
  const rightLink = right.approvedLink;
  return Boolean(
    leftLink &&
    rightLink &&
    left.approvedRevision &&
    left.approvedRevision === right.approvedRevision &&
    leftLink.id === rightLink.id &&
    leftLink.revision === rightLink.revision &&
    leftLink.presentationId === rightLink.presentationId,
  );
}

/** Owns registered Goal documents, immutable content and pursuit controls for one Session. */
export class GoalWorkflow {
  private readonly documentsDirectory: string;

  constructor(
    private readonly store: CoordinationStore,
    documentsDirectory: string,
    private readonly documentTemplate: () => Buffer | undefined,
  ) {
    this.documentsDirectory = path.resolve(documentsDirectory);
  }

  latest(sessionId: string): GoalRecord | undefined {
    return this.store.records<GoalRecord>(sessionId, goalRecordKind).at(-1);
  }

  active(sessionId: string): GoalRecord | undefined {
    const goal = this.latest(sessionId);
    return goal && !terminal.has(goal.status) ? goal : undefined;
  }

  forPlan(sessionId: string, planId: string): GoalRecord | undefined {
    identifier(planId, 'Plan');
    return this.store
      .records<GoalRecord>(sessionId, goalRecordKind)
      .find((goal) => goal.planId === planId);
  }

  project(
    sessionId: string,
    goalId?: string,
  ): (GoalRecord & { presented?: GoalRevision }) | undefined {
    const goal = goalId === undefined ? this.latest(sessionId) : this.get(sessionId, goalId);
    if (!goal) return;
    if (goal.approvedRevision)
      return { ...goal, presented: this.revision(sessionId, goal.id, goal.approvedRevision) };
    if (goal.status !== 'preparing' || !goal.planId) return goal;
    const plan = this.store.record<PlanningRecord>(sessionId, 'planning', goal.planId);
    if (!plan || (plan.stage !== 'awaiting-approval' && plan.stage !== 'approved')) return goal;
    return { ...goal, presented: this.present(sessionId, goal.id, plan) };
  }

  get(sessionId: string, goalId: string): GoalRecord {
    identifier(goalId, 'Goal');
    const goal = this.store.record<GoalRecord>(sessionId, goalRecordKind, goalId);
    if (!goal || goal.id !== goalId || goal.sessionId !== sessionId)
      throw new Error('Goal is not registered in this Session');
    return goal;
  }

  private plan(sessionId: string, planId: string): PlanningRecord {
    identifier(planId, 'Plan');
    const plan = this.store.record<PlanningRecord>(sessionId, 'planning', planId);
    if (!plan || plan.id !== planId || plan.sessionId !== sessionId || plan.stage === 'abandoned')
      throw new Error('Plan is not available in this Session');
    return plan;
  }

  private save(goal: GoalRecord): GoalRecord {
    return this.store.putRecord(goal.sessionId, goalRecordKind, goal);
  }

  private checkVersion(goal: GoalRecord, expectedVersion: number): void {
    if (goal.version !== expectedVersion)
      throw new Error('Goal changed. Refresh the Session before retrying.');
  }

  register(sessionId: string, input: RegisterGoal): GoalRecord {
    this.store.getSession(sessionId);
    if (this.active(sessionId)) throw new Error('This Session already has an active Goal');
    const title = input.title.trim();
    identifier(title, 'Goal title');
    const strategy = strategySpec(input.strategy ?? { kind: 'sequential' });
    const requiredEvidence = (input.requiredEvidence ?? []).map(evidenceSpec);
    unique(
      requiredEvidence.map(({ passKey, verification }) => JSON.stringify([passKey, verification])),
      'Required Goal evidence references',
    );
    const linked = input.planId === undefined ? undefined : this.plan(sessionId, input.planId);
    if (linked && this.forPlan(sessionId, linked.id))
      throw new Error('This Plan is already linked to a Goal in this Session');
    if (linked?.passSpecs) validatePassScope({ strategy, requiredEvidence }, linked.passSpecs);
    const markdown =
      input.markdown ??
      this.documentTemplate()
        ?.toString('utf8')
        .replace('<Title>', () => title) ??
      `# ${title}\n`;
    if (!markdown.trim()) throw new Error('Goal Markdown must be nonempty');
    const id = randomUUID();
    const documentId = randomUUID();
    const parent = path.join(this.documentsDirectory, 'goals');
    if (realpathSync(this.documentsDirectory) !== this.documentsDirectory)
      throw new Error('The Goal document storage root is not canonical');
    if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { mode: 0o700 });
    if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== parent)
      throw new Error('The Goal document directory is not canonical');
    const directory = path.join(parent, documentId);
    mkdirSync(directory, { mode: 0o700 });
    const document: DocumentReference = {
      id: documentId,
      kind: 'goal',
      path: path.join(directory, 'GOAL.md'),
      createdAt: new Date().toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    writeDocumentMarkdown(document.path, markdown);
    return this.save({
      id,
      sessionId,
      title,
      document,
      strategy,
      requiredEvidence,
      ...(linked ? { planId: linked.id } : {}),
      status: 'preparing',
      version: 1,
      skippedPassIds: [],
    });
  }

  link(sessionId: string, goalId: string, expectedVersion: number, planId: string): GoalRecord {
    const goal = this.get(sessionId, goalId);
    this.checkVersion(goal, expectedVersion);
    if (goal.status !== 'preparing')
      throw new Error('Only a preparing Goal can change its Plan link');
    const plan = this.plan(sessionId, planId);
    if (plan.id === goal.planId) return goal;
    if (goal.planId || this.forPlan(sessionId, plan.id))
      throw new Error('A Goal and its Plan can have only one durable association');
    if (plan.passSpecs) validatePassScope(goal, plan.passSpecs);
    return this.save({ ...goal, planId: plan.id, version: goal.version + 1 });
  }

  read(sessionId: string, goalId: string): { markdown: string; digest: string } | undefined {
    const { document } = this.get(sessionId, goalId);
    const bytes = readDocumentBytes(document.path);
    if (!bytes) return;
    const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!markdown.trim() || markdown.includes('\0'))
      throw new Error('Goal must contain UTF-8 Markdown');
    return { markdown, digest: hash(bytes) };
  }

  revision(sessionId: string, goalId: string, digest: string): GoalRevision {
    const goal = this.get(sessionId, goalId);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('An exact Goal revision is required');
    const id = `${goal.id}:${digest}`;
    const snapshot = this.store.record<GoalRevision>(sessionId, revisionKind, id);
    if (
      !snapshot ||
      snapshot.id !== id ||
      snapshot.goalId !== goal.id ||
      snapshot.sessionId !== sessionId ||
      snapshot.revision !== digest ||
      contentRevision(snapshot) !== digest
    )
      throw new Error('The exact immutable Goal revision is unavailable');
    return snapshot;
  }

  present(
    sessionId: string,
    goalId: string,
    plan: Pick<PlanningRecord, 'id' | 'passSpecs'>,
  ): GoalRevision {
    const goal = this.get(sessionId, goalId);
    if (goal.status !== 'preparing' || goal.planId !== plan.id)
      throw new Error('Goal must be preparing against this Plan before presentation');
    this.plan(sessionId, plan.id);
    if (!plan.passSpecs?.length)
      throw new Error('Goal presentation requires the complete Plan scope');
    validatePassScope(goal, plan.passSpecs);
    const working = this.read(sessionId, goalId);
    if (!working) throw new Error('The registered Goal document is unavailable');
    const content = {
      title: goal.title,
      markdown: working.markdown,
      strategy: goal.strategy,
      requiredEvidence: goal.requiredEvidence,
    };
    const revision = contentRevision(content);
    const id = `${goal.id}:${revision}`;
    if (this.store.record<GoalRevision>(sessionId, revisionKind, id))
      return this.revision(sessionId, goalId, revision);
    return this.store.putRecord(sessionId, revisionKind, {
      ...content,
      id,
      revision,
      goalId,
      sessionId,
    });
  }

  private immutablePlan(link: GoalPlanLink, sessionId: string): PlanPresentation {
    const presentation = this.store.record<PlanPresentation>(
      sessionId,
      'plan-revision',
      link.presentationId,
    );
    if (
      !presentation ||
      presentation.revision !== link.revision ||
      planPresentation(
        presentation.markdown,
        presentation.passSpecs,
        presentation.goal,
        presentation.scope,
      ).revision !== link.revision
    )
      throw new Error('The exact immutable Plan presentation is unavailable');
    return presentation;
  }

  prepareStart(sessionId: string, input: StartGoal, reviewedGoal?: ReviewedGoal): GoalRecord {
    const goal = this.get(sessionId, input.goalId);
    const plan = this.plan(sessionId, input.plan.id);
    if (
      input.plan.sessionId !== sessionId ||
      goal.planId !== plan.id ||
      !plan.revision ||
      input.plan.revision !== plan.revision ||
      input.plan.presentationId !== plan.presentationId
    )
      throw new Error('Goal start requires the current linked Plan presentation');
    const approvedLink = {
      id: plan.id,
      revision: plan.revision,
      presentationId: plan.presentationId ?? `${plan.id}:${plan.revision}`,
    };
    const presentation = this.immutablePlan(approvedLink, sessionId);
    const scope = { ...goal, approvedLink, approvedRevision: input.goalRevision };
    if (sameApproval(goal, scope)) return goal;
    this.checkVersion(goal, input.expectedVersion);
    if (goal.status !== 'preparing') throw new Error('Goal has already left preparation');
    const boundGoal = presentation.goal;
    if (boundGoal && (boundGoal.id !== goal.id || boundGoal.revision !== input.goalRevision))
      throw new Error('The Plan presentation binds a different Goal revision');
    if (plan.stage === 'awaiting-approval') {
      if (
        !boundGoal ||
        !reviewedGoal ||
        reviewedGoal.id !== boundGoal.id ||
        reviewedGoal.revision !== boundGoal.revision
      )
        throw new Error(
          'The exact Goal revision must be included in the reviewed Plan presentation',
        );
    } else if (plan.stage !== 'approved' || !this.hasPlanApproval(sessionId, approvedLink)) {
      throw new Error('Goal start requires an exact Plan approval');
    }
    const revision = this.revision(sessionId, goal.id, input.goalRevision);
    const working = this.read(sessionId, goal.id);
    if (!working || contentRevision({ ...goal, markdown: working.markdown }) !== revision.revision)
      throw new Error('The working Goal changed after presentation. Present the new revision.');
    validatePassScope(goal, presentation.passSpecs);
    return { ...scope, status: 'pursuing', version: goal.version + 1 };
  }

  /** Commit with the Plan approval already recorded, including inside its transaction. */
  commitStart(next: GoalRecord): GoalRecord {
    const goal = this.get(next.sessionId, next.id);
    if (sameApproval(goal, next)) return goal;
    if (!next.approvedLink || !next.approvedRevision || next.status !== 'pursuing')
      throw new Error('Goal start must be prepared against an exact revision');
    const plan = this.plan(next.sessionId, next.approvedLink.id);
    if (plan.stage !== 'approved') throw new Error('Goal start requires a recorded Plan approval');
    const prepared = this.prepareStart(next.sessionId, {
      goalId: next.id,
      expectedVersion: next.version - 1,
      goalRevision: next.approvedRevision,
      plan,
    });
    if (!sameApproval(prepared, next)) throw new Error('Plan approval changed before Goal start');
    return this.save(prepared);
  }

  private hasPlanApproval(sessionId: string, link: GoalPlanLink): boolean {
    return (
      this.store
        .listApprovals(sessionId)
        .findLast(
          ({ scope }) =>
            scope.action === 'plan.execute' &&
            scope.resourceId === link.id &&
            scope.revision === link.revision,
        )?.decision === 'approved'
    );
  }

  approved(sessionId: string, goalId: string): GoalRevision | undefined {
    const goal = this.get(sessionId, goalId);
    const link = goal.approvedLink;
    if (!link || !goal.approvedRevision) return;
    const plan = this.plan(sessionId, link.id);
    if (
      plan.stage !== 'approved' ||
      plan.revision !== link.revision ||
      (plan.presentationId ?? `${plan.id}:${plan.revision}`) !== link.presentationId ||
      !this.hasPlanApproval(sessionId, link)
    )
      throw new Error('The approved Goal Plan scope is unavailable');
    this.immutablePlan(link, sessionId);
    return this.revision(sessionId, goalId, goal.approvedRevision);
  }

  relocate(sessionId: string, goalId: string, nextDocument: DocumentReference): GoalRecord {
    const goal = this.get(sessionId, goalId);
    const current = goal.document;
    if (
      nextDocument.kind !== 'goal' ||
      nextDocument.id !== current.id ||
      nextDocument.createdAt !== current.createdAt ||
      nextDocument.timezone !== current.timezone ||
      !path.isAbsolute(nextDocument.path) ||
      path.normalize(nextDocument.path) !== nextDocument.path ||
      path.basename(nextDocument.path) !== 'GOAL.md'
    )
      throw new Error('Goal relocation must preserve the registered document identity');
    if (nextDocument.path === current.path) return goal;
    const bytes = readDocumentBytes(current.path);
    const copied = readDocumentBytes(nextDocument.path);
    if (!bytes || !copied || !bytes.equals(copied))
      throw new Error('Goal relocation requires the verified copy of the registered document');
    return this.save({ ...goal, document: nextDocument });
  }

  /** Accepted reports are attempt-bound. Missing evidence does not mean a condition failed. */
  verificationResult(
    goal: GoalRecord,
    plan: PlanningRecord,
    evidence: GoalEvidence,
  ): GoalEvidence['result'] | undefined {
    const index = plan.passSpecs?.findIndex(({ key }) => key === evidence.passKey) ?? -1;
    const passId = plan.passIds?.[index];
    if (!passId) return;
    const tasks = new Map(
      this.store
        .listTasks(goal.sessionId)
        .filter((task) => task.passId === passId && ['completed', 'failed'].includes(task.status))
        .map((task) => [task.id, task]),
    );
    const assignments = new Map(
      this.store
        .listAssignments(goal.sessionId)
        .filter((assignment) => assignment.status === 'reported')
        .map((assignment) => [assignment.id, assignment]),
    );
    for (const report of this.store.listReports(goal.sessionId).toReversed()) {
      const task = tasks.get(report.taskId);
      const assignment = assignments.get(report.assignmentId);
      if (!task || !assignment || (assignment.attempt ?? 1) !== (task.attempt ?? 1)) continue;
      const entry = report.verification?.find(
        ({ requirement }) => requirement === evidence.verification,
      );
      if (entry?.goalObservation && task.status === 'completed' && report.outcome === 'success')
        return entry.result;
      const result = entry?.result;
      if (result === 'passed' && task.status === 'completed' && report.outcome === 'success')
        return result;
      if ((result === 'failed' || result === 'inconclusive') && task.status === 'failed')
        return result;
    }
  }

  /** Called after the approved Plan has settled its required Passes. */
  completionBlocker(goal: GoalRecord, plan: PlanningRecord): string | undefined {
    const unmet = goal.requiredEvidence.find(
      (evidence) => this.verificationResult(goal, plan, evidence) !== evidence.result,
    );
    if (unmet)
      return `Goal evidence is missing or differs for ${unmet.passKey}: ${unmet.verification}`;

    const strategy = goal.strategy;
    if (
      strategy.kind === 'bounded' &&
      !strategy.slots.some(
        (passKey) =>
          this.verificationResult(goal, plan, { ...strategy.until, passKey }) ===
          strategy.until.result,
      )
    )
      return 'The approved iteration slots are exhausted';
  }

  passDecision(
    goal: GoalRecord,
    plan: PlanningRecord,
    passId: string,
    passAccepted: (passId: string) => boolean,
  ): 'ready' | 'skip' | 'hold' {
    if (goal.skippedPassIds.includes(passId)) return 'skip';
    const passKey = plan.passSpecs?.[plan.passIds?.indexOf(passId) ?? -1]?.key;
    const strategy = goal.strategy;
    if (!passKey || strategy.kind === 'sequential') return 'ready';
    if (strategy.kind === 'conditional') {
      const condition = strategy.branches.find((branch) => branch.passKey === passKey)?.when;
      if (!condition) return 'ready';
      const source =
        plan.passIds?.[plan.passSpecs?.findIndex((spec) => spec.key === condition.passKey) ?? -1];
      if (!source || !passAccepted(source)) return 'hold';
      const evidence = this.verificationResult(goal, plan, condition);
      return evidence === undefined ? 'hold' : evidence === condition.result ? 'ready' : 'skip';
    }
    const slot = strategy.slots.indexOf(passKey);
    if (slot < 0) return 'ready';
    for (const key of strategy.slots.slice(0, slot)) {
      const prior = plan.passIds?.[plan.passSpecs?.findIndex((spec) => spec.key === key) ?? -1];
      if (!prior || !passAccepted(prior)) return 'hold';
      const result = this.verificationResult(goal, plan, { ...strategy.until, passKey: key });
      if (result === undefined) return 'hold';
      if (result === strategy.until.result) return 'skip';
    }
    return 'ready';
  }

  transition(
    sessionId: string,
    goalId: string,
    expectedVersion: number,
    next: GoalTransition,
  ): GoalRecord {
    const goal = this.get(sessionId, goalId);
    this.checkVersion(goal, expectedVersion);
    if (next.status !== goal.status && !transitions[goal.status].includes(next.status))
      throw new Error(`Invalid Goal transition from ${goal.status} to ${next.status}`);
    if (terminal.has(goal.status)) return goal;
    const blocker =
      next.blocker?.trim() || (next.status === goal.status ? goal.blocker : undefined);
    if (next.status === 'blocked' && !blocker)
      throw new Error('A blocked Goal requires a concrete reason');
    const skipped = this.skippedPasses(goal, next.skippedPassIds);
    const requestedMode =
      next.status === 'pausing' ? (next.requestedMode ?? goal.requestedMode) : undefined;
    if (
      next.status === goal.status &&
      blocker === goal.blocker &&
      skipped === goal.skippedPassIds &&
      requestedMode === goal.requestedMode
    )
      return goal;
    return this.save({
      ...goal,
      status: next.status,
      version: goal.version + 1,
      blocker: terminal.has(next.status) ? undefined : blocker,
      skippedPassIds: skipped,
      requestedMode,
    });
  }

  private skippedPasses(goal: GoalRecord, proposed?: string[]): string[] {
    if (!proposed) return goal.skippedPassIds;
    unique(proposed, 'Skipped Pass identifiers');
    const plan = goal.approvedLink && this.plan(goal.sessionId, goal.approvedLink.id);
    const passIds = plan?.passIds ?? [];
    if (
      proposed.some((id) => !passIds.includes(id)) ||
      goal.skippedPassIds.some((id) => !proposed.includes(id))
    )
      throw new Error(
        'Skipped Passes must preserve existing skips and stay within the approved Plan',
      );
    if (proposed.length === goal.skippedPassIds.length) return goal.skippedPassIds;
    return passIds.filter((id) => proposed.includes(id));
  }
}
