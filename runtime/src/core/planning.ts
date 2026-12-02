import { allowsRestrictedTool } from '../tools/capabilities.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  Assignment,
  Decision,
  DecisionPresentation,
  DocumentReference,
  PlanCoverage,
  PlanPassSpec,
  PlanPresentation,
  PlanningRecord,
  RuntimeActor,
  RuntimeCommand,
  Session,
  ToolAuthorization,
} from '../workflow-api/index.js';
import type { GuidanceInspection } from '../guidance-api/index.js';
import { CoordinationStore } from '../storage/coordination.js';
import {
  isValidationPath,
  planPresentation,
  preparedDocument,
  readPlanMarkdown,
  safeDocument,
  sameCheckout,
} from './planning-documents.js';

const topics = ['intent', 'design', 'scope', 'implementation', 'verification', 'delivery'] as const;
const mandatory = ['intent', 'breaking-changes', 'verification'] as const;
const mandatoryPrompts = {
  intent: 'What user intent and outcome must this Plan preserve?',
  'breaking-changes': 'What breaking changes, compatibility, and migration decisions apply?',
  verification: 'What validation and potentially lengthy verification is authorized?',
} as const;
export interface PlanningDependencies {
  executionAllowed?(sessionId: string, passId: string): boolean;
  stateDirectory: string;
  scheduleExecution(session: Session, record: PlanningRecord): Promise<void>;
  prepareCheckout?(session: Session, record: PlanningRecord): Promise<void>;
  preparationLeader?(session: Session): string;
  dispatch(
    session: Session,
    record: PlanningRecord,
    stage: 'prefill' | 'finalize',
  ): Promise<Assignment>;
}
/** Owns planning registration, document references, and presented revisions. */
export class PlanningWorkflow {
  readonly documentsDirectory: string;
  constructor(
    private readonly store: CoordinationStore,
    private readonly dependencies: PlanningDependencies,
  ) {
    this.documentsDirectory = path.resolve(dependencies.stateDirectory, 'documents');
    fs.mkdirSync(path.join(this.documentsDirectory, 'designs'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.documentsDirectory, 'plans'), { recursive: true, mode: 0o700 });
  }
  list(sessionId: string): PlanningRecord[] {
    return this.store.records(sessionId, 'planning');
  }
  decisions(sessionId: string): Decision[] {
    return this.store.records(sessionId, 'decision');
  }
  get(sessionId: string, planId: string): PlanningRecord {
    const record = this.list(sessionId).find((item) => item.id === planId);
    if (!record) throw new Error('Plan is not registered in this Session');
    return record;
  }
  private save(record: PlanningRecord): PlanningRecord {
    return this.store.putRecord(record.sessionId, 'planning', record);
  }
  private user(actor: RuntimeActor): void {
    if (actor.kind !== 'user')
      throw new Error('Only authenticated user responses may answer decisions or approve planning');
  }
  private reference(filePath: string, kind: 'design' | 'plan'): DocumentReference {
    const parent = path.join(this.documentsDirectory, kind === 'design' ? 'designs' : 'plans');
    const candidate = path.resolve(filePath);
    if (
      path.dirname(candidate) !== parent ||
      !new RegExp(
        `^${kind === 'design' ? 'Design' : 'Plan'}-\\d{4}_\\d{2}_\\d{2}-\\d{2}_\\d{2}-[a-z0-9][a-z0-9-]*\\.md$`,
      ).test(path.basename(candidate))
    )
      throw new Error(`Document must use the timestamp naming convention in ${parent}`);
    safeDocument(parent, candidate);
    const now = new Date();
    return {
      id: path.basename(candidate, '.md'),
      kind,
      path: candidate,
      createdAt: now.toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }
  private planPath(title: string): string {
    const now = new Date();
    const pad = (v: number) => String(v).padStart(2, '0');
    const stamp = `${now.getFullYear()}_${pad(now.getMonth() + 1)}_${pad(now.getDate())}-${pad(now.getHours())}_${pad(now.getMinutes())}`;
    const slug = title
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 70)
      .replace(/-$/, '');
    if (!slug) throw new Error('Plan title must contain an ASCII letter or number');
    const candidate = path.join(this.documentsDirectory, 'plans', `Plan-${stamp}-${slug}.md`);
    if (
      fs.existsSync(candidate) ||
      this.store
        .listSessions()
        .some((s) => this.list(s.id).some((p) => p.id === path.basename(candidate, '.md')))
    )
      throw new Error('Plan timestamp/title collision; choose a different concise title');
    return candidate;
  }
  presented(sessionId: string, planId: string): PlanPresentation | undefined {
    const record = this.get(sessionId, planId);
    if (!record.revision) return;
    return this.store.record<PlanPresentation>(
      sessionId,
      'plan-revision',
      `${planId}:${record.revision}`,
    );
  }
  private projected(record: PlanningRecord): PlanningRecord {
    const presented = this.presented(record.sessionId, record.id);
    return presented ? { ...record, presented } : record;
  }
  updateDocumentLocation(
    sessionId: string,
    planId: string,
    kind: 'design' | 'plan',
    reference: DocumentReference,
  ): void {
    this.save({ ...this.get(sessionId, planId), [kind]: reference });
  }
  adoptCheckout(sessionId: string, planId: string, checkoutPath: string): void {
    const record = this.get(sessionId, planId);
    if (record.documentCheckout === checkoutPath) return;
    if (record.stage !== 'preparing' || record.preparationCheckout?.path !== checkoutPath)
      throw new Error('Document adoption requires the authorized preparation checkout');
    if (
      this.store
        .listSessions()
        .some(({ id }) =>
          this.list(id).some(
            (other) =>
              (other.id !== planId || id !== sessionId) &&
              (other.design.path === record.design.path || other.documentCheckout === checkoutPath),
          ),
        )
    ) {
      throw new Error('Preparation documents are already registered to another Plan');
    }
    const agents = path.join(checkoutPath, 'agents');
    const directory = path.join(agents, 'draft-pr');
    for (const candidate of [checkoutPath, agents, directory]) {
      if (!fs.existsSync(candidate)) fs.mkdirSync(candidate, { mode: 0o700 });
      if (!fs.lstatSync(candidate).isDirectory() || fs.realpathSync(candidate) !== candidate)
        throw new Error('Preparation document directory must not use a symbolic link');
    }
    const design = preparedDocument(record.design, directory, 'DESIGN.md');
    const plan = preparedDocument(record.plan, directory, 'PLAN.md');
    this.save({ ...record, design, plan, documentCheckout: checkoutPath });
    for (const file of [record.design.path, record.plan.path]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  }
  private async prepare(session: Session, record: PlanningRecord): Promise<PlanningRecord> {
    if (record.preparationCheckout && !record.documentCheckout) {
      if (!this.dependencies.prepareCheckout)
        throw new Error('The active runtime cannot prepare a Plan checkout');
      try {
        await this.dependencies.prepareCheckout(session, record);
      } catch (error) {
        this.save({
          ...this.get(session.id, record.id),
          preparationBlocker:
            error instanceof Error ? error.message : 'Preparation checkout failed',
        });
        throw error;
      }
      record = this.get(session.id, record.id);
      if (!record.documentCheckout)
        throw new Error('The preparation checkout did not adopt the registered documents');
      if (record.preparationBlocker) {
        delete record.preparationBlocker;
        this.save(record);
      }
    }
    return record;
  }
  private approvedSpecs(
    session: Session,
    record: PlanningRecord,
    command: Extract<RuntimeCommand, { type: 'planning.submit' }>,
  ): PlanPassSpec[] {
    const checkout = record.preparationCheckout ?? command.checkout;
    const passSpecs = command.passSpecs ?? [
      {
        key: 'first',
        title: record.title,
        repositories: checkout ? [{ root: session.workspaceRoot, checkout }] : [],
      },
    ];
    const earlier = new Map<string, PlanPassSpec>();
    const checkoutPaths = new Set<string>();
    for (const spec of passSpecs) {
      const dependsOn = spec.dependsOn ?? [];
      if (earlier.has(spec.key) || !spec.key.trim() || !spec.title.trim())
        throw new Error('Plan Pass keys must be unique and each Pass needs a title');
      if (
        new Set(dependsOn).size !== dependsOn.length ||
        dependsOn.some((key) => !earlier.has(key))
      )
        throw new Error('Pass dependencies must reference unique earlier Passes');
      const roots = new Set<string>();
      for (const repository of spec.repositories) {
        if (roots.has(repository.root) || checkoutPaths.has(repository.checkout.path))
          throw new Error('Plan must register distinct repositories and checkout paths');
        if (
          !path.isAbsolute(repository.root) ||
          fs.realpathSync(repository.root) !== repository.root ||
          !path.isAbsolute(repository.checkout.path) ||
          path.normalize(repository.checkout.path) !== repository.checkout.path
        )
          throw new Error('Plan repository and checkout paths must be canonical');
        if (
          repository.baseFromPass &&
          (!dependsOn.includes(repository.baseFromPass) ||
            repository.checkout.kind !== 'create' ||
            !earlier
              .get(repository.baseFromPass)
              ?.repositories.some(({ root }) => root === repository.root))
        )
          throw new Error(
            'A derived checkout base requires an earlier dependency in that repository',
          );
        roots.add(repository.root);
        checkoutPaths.add(repository.checkout.path);
      }
      earlier.set(spec.key, spec);
    }
    if (record.preparationCheckout) {
      const prepared = passSpecs[0]?.repositories.find(
        ({ root }) => root === session.workspaceRoot,
      );
      if (!prepared || !sameCheckout(prepared.checkout, record.preparationCheckout))
        throw new Error('The first Pass must reuse the authorized preparation checkout');
    }
    if (command.checkout) {
      const first = passSpecs[0]?.repositories.find(({ root }) => root === session.workspaceRoot);
      if (!first || !sameCheckout(first.checkout, command.checkout))
        throw new Error('Final Plan checkout conflicts with its first Pass scope');
    }
    return passSpecs;
  }
  async execute(session: Session, actor: RuntimeActor, command: RuntimeCommand): Promise<unknown> {
    const sessionId = session.id;
    if (command.type === 'planning.start') {
      this.user(actor);
      const design = this.reference(command.designPath, 'design');
      if (!fs.existsSync(design.path)) throw new Error('Design document does not exist');
      const plan = this.reference(this.planPath(command.title), 'plan');
      if (command.validationPaths?.length && !command.checkout)
        throw new Error('Preparation validation paths require an authorized checkout');
      if (
        command.validationPaths?.some((file) => !isValidationPath(file)) ||
        new Set(command.validationPaths ?? []).size !== (command.validationPaths?.length ?? 0)
      )
        throw new Error('Preparation validation paths must be distinct repository-relative files');
      let record = this.save({
        id: plan.id,
        sessionId,
        title: command.title,
        design,
        plan,
        stage: command.checkout || command.prepareOnly ? 'preparing' : 'prefill',
        coverage: [],
        ...(command.checkout ? { preparationCheckout: command.checkout } : {}),
        ...(command.prepareOnly ? { preparationOnly: true } : {}),
        ...(command.validationPaths?.length ? { validationPaths: command.validationPaths } : {}),
      });
      // > Persist registration before the first externally visible dispatch.
      for (const category of mandatory) {
        const prior = this.decisions(sessionId).find(
          (decision) =>
            decision.category === category &&
            decision.answer !== undefined &&
            this.get(sessionId, decision.planId).design.path === design.path,
        );
        this.store.putRecord(sessionId, 'decision', {
          id: randomUUID(),
          sessionId,
          planId: record.id,
          category,
          prompt: mandatoryPrompts[category],
          blocking: true,
          ...(prior?.answer !== undefined
            ? { answer: prior.answer, answeredAt: prior.answeredAt }
            : {}),
        });
      }
      if (record.stage === 'preparing') {
        record = await this.prepare(session, record);
        if (!command.prepareOnly) record = this.save({ ...record, stage: 'prefill' });
      }
      await this.advance(session, record);
      return this.get(sessionId, record.id);
    }
    if (command.type === 'guidance.loaded') {
      if (actor.kind !== 'agent') throw new Error('Guidance results require a bound native agent');
      return this.store.putRecord(sessionId, 'guidance', {
        id: actor.nativeAgentId,
        inspection: command.inspection,
      });
    }
    if (command.type === 'guidance.inspect') {
      const reports = this.store.records<{ id: string; inspection: GuidanceInspection }>(
        sessionId,
        'guidance',
      );
      const bindings = this.store
        .listBindings(sessionId)
        .filter(
          (item) =>
            command.nativeAgentId === undefined || item.nativeAgentId === command.nativeAgentId,
        );
      if (command.nativeAgentId !== undefined && bindings.length === 0)
        throw new Error('Native agent is not registered in this Session');
      return bindings.map((binding) => {
        const report = reports.find((item) => item.id === binding.nativeAgentId);
        if (report) return report;
        return {
          id: binding.nativeAgentId ?? binding.memberKey,
          inspection: {
            resources: [],
            diagnostics: [
              {
                source: binding.memberKey,
                reason:
                  binding.blocker ??
                  `Native loading result unavailable (binding ${binding.state}); inspect the native activation error or retry after initialization.`,
              },
            ],
          } satisfies GuidanceInspection,
        };
      });
    }
    if (!('planId' in command)) throw new Error('Unsupported planning command');
    const record = this.get(sessionId, command.planId);
    switch (command.type) {
      case 'planning.show':
        return this.projected(record);
      case 'planning.continue': {
        this.user(actor);
        if (record.stage !== 'preparing' && (command.checkout || command.validationPaths))
          throw new Error('Checkout authorization belongs to preparation');
        if (record.stage === 'rejected' || record.stage === 'awaiting-approval') {
          const next = this.save({
            ...record,
            stage: 'finalize',
            planningAttempt: (record.planningAttempt ?? 1) + 1,
          });
          await this.advance(session, next);
          return this.get(sessionId, next.id);
        }
        if (record.stage !== 'preparing') throw new Error('Plan is not in preparation');
        if (
          command.checkout &&
          record.preparationCheckout &&
          !sameCheckout(command.checkout, record.preparationCheckout)
        )
          throw new Error('Continue with the registered preparation checkout');
        const checkout = record.preparationCheckout ?? command.checkout;
        const validationPaths = [
          ...new Set([...(record.validationPaths ?? []), ...(command.validationPaths ?? [])]),
        ];
        if (
          validationPaths.length &&
          (!checkout || validationPaths.some((file) => !isValidationPath(file)))
        )
          throw new Error('Preparation validations require authorized repository-relative files');
        const authorized = this.save({ ...record, preparationCheckout: checkout, validationPaths });
        const prepared = await this.prepare(session, authorized);
        const next = this.save({ ...prepared, stage: 'prefill', preparationOnly: false });
        await this.advance(session, next);
        return this.get(sessionId, next.id);
      }
      case 'planning.abandon': {
        this.user(actor);
        if (record.stage === 'approved')
          throw new Error('Use Pass abandonment for approved implementation');
        return this.projected(this.save({ ...record, stage: 'abandoned' }));
      }
      case 'planning.questions':
        return this.decisions(sessionId).filter((item) => item.planId === record.id);
      case 'decision.create': {
        const duplicate = this.decisions(sessionId).find(
          (item) =>
            item.planId === record.id &&
            item.category === command.category &&
            item.prompt === command.prompt,
        );
        if (duplicate) return duplicate;
        const placeholder = this.decisions(sessionId).find(
          (item) =>
            item.planId === record.id &&
            item.category === command.category &&
            item.answer === undefined &&
            item.category !== 'other' &&
            item.prompt === mandatoryPrompts[item.category] &&
            !this.store
              .records<DecisionPresentation & { id: string }>(sessionId, 'presentation')
              .some((presentation) => presentation.decisionId === item.id),
        );
        const decision: Decision = {
          id: placeholder?.id ?? randomUUID(),
          sessionId,
          planId: record.id,
          category: command.category,
          prompt: command.prompt,
          blocking: command.blocking,
        };
        return this.store.putRecord(sessionId, 'decision', decision);
      }
      case 'decision.answer': {
        this.user(actor);
        return this.answer(sessionId, record.id, command.decisionId, command.answer);
      }
      case 'planning.submit': {
        if (actor.kind !== 'agent')
          throw new Error('Planning results require the assigned native agent');
        const assignment = this.store.getAssignment(sessionId, command.assignmentId);
        if (assignment.nativeAgentId !== actor.nativeAgentId)
          throw new Error('Planning result is not from the assigned native agent');
        if (
          assignment.status === 'reported' &&
          this.store.getTask(sessionId, assignment.taskId).requestId?.startsWith(`${record.id}:`)
        )
          return this.projected(record);
        if (assignment.id !== record.assignmentId)
          throw new Error('Planning result does not match the current stage assignment');
        if (!['prefill', 'finalize'].includes(record.stage))
          throw new Error('Plan has no active stage');
        const markdown = readPlanMarkdown(record);
        if (record.stage === 'finalize') {
          const coverage = command.coverage ?? [];
          if (
            coverage.length !== topics.length ||
            topics.some((topic) => coverage.filter((item) => item.topic === topic).length !== 1)
          )
            throw new Error('Final Plan must register all six coverage topics exactly once');
          record.coverage = coverage as PlanCoverage[];
          record.passSpecs = this.approvedSpecs(session, record, command);
          const presentation = planPresentation(markdown, record.passSpecs);
          this.store.putRecord(sessionId, 'plan-revision', {
            id: `${record.id}:${presentation.revision}`,
            ...presentation,
          });
          record.revision = presentation.revision;
          record.checkout = record.passSpecs[0]?.repositories[0]?.checkout;
        }
        this.save(record);
        this.store.createReport(sessionId, {
          assignmentId: assignment.id,
          nativeAgentId: actor.nativeAgentId,
          summary: command.summary,
          evidence: command.evidence,
        });
        this.store.updateTask(sessionId, { taskId: assignment.taskId, status: 'completed' });
        record.stage = record.stage === 'prefill' ? 'finalize' : 'awaiting-approval';
        delete record.taskId;
        delete record.assignmentId;
        this.save(record);
        if (record.stage === 'finalize') await this.advance(session, record);
        return this.projected(this.get(sessionId, record.id));
      }
      case 'planning.approve':
      case 'planning.reject': {
        this.user(actor);
        if (
          command.type === 'planning.approve' &&
          !['awaiting-approval', 'approved'].includes(record.stage)
        )
          throw new Error('Plan finalization must finish before approval');
        if (
          (command.type === 'planning.approve' || command.revision !== undefined) &&
          command.revision !== record.revision
        )
          throw new Error('Plan approval response is stale');
        if (command.type === 'planning.reject') {
          if (record.stage !== 'awaiting-approval' && record.stage !== 'rejected')
            throw new Error('Only a Plan awaiting approval can be rejected');
          return this.projected(this.save({ ...record, stage: 'rejected' }));
        }
        if (!record.revision || !this.presented(sessionId, record.id))
          throw new Error('An exact registered Plan revision is required');
        if (record.stage === 'approved') {
          await this.dependencies.scheduleExecution(session, record);
          return this.projected(record);
        }
        if (
          record.coverage.length !== 6 ||
          record.coverage.some((item) => item.disposition === 'Unresolved')
        )
          throw new Error('Unresolved Plan coverage blocks approval');
        const decisions = this.decisions(sessionId).filter((item) => item.planId === record.id);
        if (
          mandatory.some(
            (category) =>
              !decisions.some((item) => item.category === category && item.answer !== undefined),
          )
        )
          throw new Error('All mandatory question categories require recorded user answers');
        if (decisions.some((item) => item.blocking && item.answer === undefined))
          throw new Error('Blocking decisions remain unanswered');
        if (
          !record.passSpecs ||
          planPresentation(readPlanMarkdown(record), record.passSpecs).revision !== record.revision
        )
          throw new Error(
            'The working Plan changed after presentation; register its new revision before approval',
          );
        const approved = this.store.approvePlan(record);
        await this.dependencies.scheduleExecution(session, approved);
        return this.projected(approved);
      }
      default:
        throw new Error('Unsupported planning command');
    }
  }
  private answer(sessionId: string, planId: string, decisionId: string, answer: string): Decision {
    const decision = this.decisions(sessionId).find(
      (item) => item.id === decisionId && item.planId === planId,
    );
    if (!decision) throw new Error('Decision is not registered to this Plan and Session');
    if (!answer.trim()) throw new Error('An explicit nonempty answer is required');
    if (decision.answer !== undefined) {
      if (decision.answer !== answer) throw new Error('Decision already has a different answer');
      return decision;
    }
    return this.store.putRecord(sessionId, 'decision', {
      ...decision,
      answer,
      answeredAt: new Date().toISOString(),
    });
  }
  async advance(session: Session, record: PlanningRecord): Promise<void> {
    if (record.stage !== 'prefill' && record.stage !== 'finalize') return;
    if (record.assignmentId) return;
    const assignment = await this.dependencies.dispatch(session, record, record.stage);
    const current = this.get(session.id, record.id);
    if (
      current.stage === record.stage &&
      current.planningAttempt === record.planningAttempt &&
      !current.assignmentId
    )
      this.save({ ...current, taskId: assignment.taskId, assignmentId: assignment.id });
  }
  async recover(session: Session): Promise<void> {
    for (let record of this.list(session.id)) {
      if (record.assignmentId && ['prefill', 'finalize'].includes(record.stage)) {
        const assignment = this.store.getAssignment(session.id, record.assignmentId);
        if (assignment.status === 'reported') {
          this.store.updateTask(session.id, { taskId: assignment.taskId, status: 'completed' });
          record.stage = record.stage === 'prefill' ? 'finalize' : 'awaiting-approval';
          delete record.assignmentId;
          delete record.taskId;
          this.save(record);
        }
      }
      if (record.stage === 'preparing') {
        try {
          record = await this.prepare(session, record);
        } catch {
          continue;
        }
        if (!record.preparationOnly) record = this.save({ ...record, stage: 'prefill' });
      }
      await this.advance(session, record);
      if (record.stage === 'approved') await this.dependencies.scheduleExecution(session, record);
    }
  }
  bind(input: DecisionPresentation): void {
    const record = this.get(input.sessionId, input.planId);
    if (input.kind === 'approval') {
      if (
        record.stage !== 'awaiting-approval' ||
        !input.revision ||
        input.revision !== record.revision
      )
        throw new Error('Plan is not ready for approval at this revision');
    } else if (
      !this.decisions(input.sessionId).some(
        (item) => item.id === input.decisionId && item.planId === input.planId,
      )
    )
      throw new Error('Decision must be persisted before presentation');
    const bindings = this.store.listBindings(input.sessionId);
    if (
      !bindings.some((item) => item.state === 'bound' && item.nativeAgentId === input.nativeAgentId)
    )
      throw new Error('Decision presentation has no bound native identity');
    const existing = this.store
      .records<DecisionPresentation & { id: string }>(input.sessionId, 'presentation')
      .find((item) => item.id === input.requestId);
    if (existing && JSON.stringify({ ...input, id: input.requestId }) !== JSON.stringify(existing))
      throw new Error('Native request is already correlated to another decision');
    this.store.putRecord(input.sessionId, 'presentation', { ...input, id: input.requestId });
  }
  async resolve(
    session: Session,
    input: { nativeAgentId: string; requestId: string; answer?: string; cancelled?: boolean },
  ): Promise<void> {
    const presentation = this.store
      .records<DecisionPresentation & { id: string }>(session.id, 'presentation')
      .find((item) => item.id === input.requestId && item.nativeAgentId === input.nativeAgentId);
    if (!presentation) throw new Error('Native response does not match a registered presentation');
    if (input.cancelled || input.answer === undefined) return;
    if (presentation.kind === 'approval') {
      if (input.answer !== 'yes' && input.answer !== 'no')
        throw new Error('Approval requires an explicit yes or no');
      if (!presentation.revision) throw new Error('Plan response has no registered revision');
      const scope = { planId: presentation.planId, revision: presentation.revision };
      await this.execute(
        session,
        { kind: 'user' },
        input.answer === 'yes'
          ? { type: 'planning.approve', ...scope }
          : { type: 'planning.reject', ...scope },
      );
    } else this.answer(session.id, presentation.planId, presentation.decisionId, input.answer);
  }
  approvedPass(sessionId: string, passId: string): boolean {
    const record = this.list(sessionId).find(
      (item) =>
        (item.passIds?.includes(passId) ?? item.passId === passId) && item.stage === 'approved',
    );
    if (!record) return false;
    const passIds = record.passIds ?? [];
    const index = passIds.indexOf(passId);
    const specs = record.passSpecs ?? [];
    const dependencies = specs[index]?.dependsOn;
    const requiredPasses =
      dependencies === undefined
        ? passIds.slice(0, Math.max(0, index))
        : dependencies.map((key) => passIds[specs.findIndex((spec) => spec.key === key)]);
    return (
      requiredPasses.every(
        (id) => id !== undefined && this.store.getPass(sessionId, id).status === 'completed',
      ) &&
      (record.revision === undefined ||
        this.store
          .listApprovals(sessionId)
          .findLast(
            ({ scope }) =>
              scope.action === 'plan.execute' &&
              scope.resourceId === record.id &&
              scope.revision === record.revision,
          )?.decision === 'approved') &&
      !this.decisions(sessionId).some(
        (item) => item.planId === record.id && item.blocking && item.answer === undefined,
      )
    );
  }
  authorizeBoundTool(
    session: Session,
    nativeAgentId: string,
    toolName: string,
    input: Record<string, unknown>,
    allowExecution = true,
  ): ToolAuthorization {
    const sessionId = session.id;
    if (allowsRestrictedTool(toolName))
      return { allowed: true, reason: 'Read-only investigation or guarded coordination' };
    if (['write', 'edit'].includes(toolName)) {
      const filePath = input.path;
      if (typeof filePath === 'string') {
        const candidate = path.resolve(session.workspaceRoot, filePath);
        const parent = path.dirname(candidate);
        const assignmentIds = new Set(
          this.store
            .listAssignments(sessionId)
            .filter(
              (assignment) =>
                assignment.nativeAgentId === nativeAgentId && assignment.status !== 'reported',
            )
            .map(({ id }) => id),
        );
        const leaderKey = this.store
          .listBindings(sessionId)
          .find(
            (entry) => entry.nativeAgentId === nativeAgentId && entry.state === 'bound',
          )?.memberKey;
        for (const record of this.list(sessionId)) {
          if (!['preparing', 'prefill', 'finalize'].includes(record.stage)) continue;
          const ownsPreparation =
            (record.stage === 'preparing' &&
              leaderKey !== undefined &&
              leaderKey === this.dependencies.preparationLeader?.(session)) ||
            (record.assignmentId !== undefined && assignmentIds.has(record.assignmentId));
          if (
            !ownsPreparation ||
            (record.documentCheckout && record.documentCheckout !== session.workspaceRoot)
          )
            continue;
          if ([record.plan.path, record.design.path].includes(candidate)) {
            try {
              safeDocument(parent, candidate);
              return { allowed: true, reason: 'Assigned Plan preparation document' };
            } catch {
              return { allowed: false, reason: 'Document path is unsafe' };
            }
          }
          if (record.documentCheckout) {
            const relative = path
              .relative(record.documentCheckout, candidate)
              .split(path.sep)
              .join('/');
            if (isValidationPath(relative) && record.validationPaths?.includes(relative)) {
              try {
                safeDocument(parent, candidate);
                return { allowed: true, reason: 'Explicit preparation validation path' };
              } catch {
                return { allowed: false, reason: 'Validation path is unsafe' };
              }
            }
          }
        }
        if (
          parent === path.join(this.documentsDirectory, 'designs') &&
          !this.store
            .listSessions()
            .some(({ id }) => this.list(id).some((record) => record.design.path === candidate))
        ) {
          try {
            this.reference(candidate, parent.endsWith(`${path.sep}plans`) ? 'plan' : 'design');
            return { allowed: true, reason: 'Team document directory' };
          } catch {
            return { allowed: false, reason: 'Document path is unsafe' };
          }
        }
      }
    }
    if (!allowExecution)
      return {
        allowed: false,
        reason: 'Use a checkout-bound Pass execution assignment to edit source',
      };
    const passes = this.store
      .listPasses(sessionId)
      .filter(
        (pass) =>
          pass.status === 'running' &&
          (this.dependencies.executionAllowed?.(sessionId, pass.id) ??
            this.approvedPass(sessionId, pass.id)),
      );
    const allowed = passes.some((pass) =>
      this.store
        .listAssignments(sessionId)
        .some(
          (assignment) =>
            assignment.nativeAgentId === nativeAgentId &&
            assignment.status !== 'reported' &&
            this.store.getTask(sessionId, assignment.taskId).passId === pass.id,
        ),
    );
    return {
      allowed,
      reason: allowed
        ? 'Active approved Pass assignment'
        : 'Execution requires an active approved Pass without blocking decisions',
    };
  }
}
