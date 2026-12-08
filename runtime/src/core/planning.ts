import {
  CommandRejectedError,
  recordStoredCommand,
  runCommittedFollowUp,
  type CommandReceipt,
} from './command-outcome.js';
import { allowsRestrictedTool } from '../tools/capabilities.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  Assignment,
  Decision,
  DecisionPresentation,
  DocumentReference,
  PlanCoverage,
  PassReviewRequirement,
  PlanPassSpec,
  PlanPresentation,
  PreparationScope,
  QuestionAnswer,
  PlanningRecord,
  RuntimeActor,
  RuntimeCommand,
  Session,
  ToolAuthorization,
} from '../workflow-api/index.js';
import type { GuidanceInspection } from '../guidance-api/index.js';
import { CoordinationStore } from '../storage/coordination.js';
import { legacyPlanDecisions } from './questions.js';
import type { ConfirmedWorkflowEvent } from './workflow-follow-ups.js';
import { focusPreparation, readSessionMode, selectedPreparation } from './workflow-mode.js';
import { stockModes } from '../mode-api/index.js';
import { worktreeIncarnation } from '../integrations/pass-worktree-preparation.js';
import {
  beginDocumentMove,
  ensurePreparationDocuments,
  isValidationPath,
  planPresentation,
  publishDocumentMove,
  readDocumentBytes,
  readPlanMarkdown,
  retireDocumentMove,
  safeDocument,
  sameCheckout,
  type DocumentMove,
} from './planning-documents.js';

const topics = ['intent', 'design', 'scope', 'implementation', 'verification', 'delivery'] as const;
const legacyPrompts = {
  intent: 'What user intent and outcome must this Plan preserve?',
  'breaking-changes': 'What breaking changes, compatibility, and migration decisions apply?',
  verification: 'What validation and potentially lengthy verification is authorized?',
} as const;
interface DocumentRelocation {
  id: string;
  planId: string;
  checkout: string;
  incarnation: string;
  purpose: 'adopt' | 'retire';
  preserveSource: boolean;
  moves: DocumentMove[];
  state: 'pending' | 'complete';
}

type StoredDecisionPresentation = DecisionPresentation & { id: string; presentationId?: string };

export function planPassIds(plan: PlanningRecord): readonly string[] {
  return plan.passIds ?? (plan.passId ? [plan.passId] : []);
}

export function approvedPlanComplete(
  plan: PlanningRecord,
  passSatisfied: (passId: string) => boolean,
): boolean {
  const passIds = planPassIds(plan);
  return plan.stage === 'approved' && passIds.length > 0 && passIds.every(passSatisfied);
}

export interface PlanningDependencies {
  executionAllowed?(sessionId: string, passId: string): boolean;
  stateDirectory: string;
  documentTemplate(kind: 'design' | 'plan'): Buffer | undefined;
  finishStandaloneApproval?(session: Session): void;
  planPresented(sessionId: string, planId: string, presentation: PlanPresentation): void;
  confirmWorkflowEvent?(sessionId: string, event: ConfirmedWorkflowEvent): void;
  recordPlanChoice(sessionId: string, plan: PlanningRecord, answer: QuestionAnswer): void;
  pendingQuestion(sessionId: string, planId: string, kind?: 'design' | 'plan'): boolean;
  hasAnsweredQuestion(sessionId: string, planId: string, questionId: string): boolean;
  acceptedScope(sessionId: string, planId: string): PreparationScope | undefined;
  scheduleExecution(session: Session, record: PlanningRecord): Promise<void>;
  prepareCheckout?(session: Session, record: PlanningRecord): Promise<void>;
  preparationLeader?(session: Session): string;
  reviewRequirement(session: Session, requested?: PassReviewRequirement): PassReviewRequirement;
  assertGoalAvailable?(session: Session, goalId: string, planId?: string): void;
  linkGoal?(session: Session, goalId: string, planId: string): void;
  goalDocument?(sessionId: string, planId: string): DocumentReference | undefined;
  relocateGoal?(sessionId: string, planId: string, document: DocumentReference): void;
  presentGoal?(
    sessionId: string,
    plan: Pick<PlanningRecord, 'id' | 'passSpecs'>,
  ): PlanPresentation['goal'];
  startApprovedGoal?(
    session: Session,
    plan: PlanningRecord,
    goal: NonNullable<Extract<RuntimeCommand, { type: 'planning.approve' }>['goal']>,
    presentedGoal: PlanPresentation['goal'],
  ): () => void;
  verifyApprovedGoal?(
    session: Session,
    plan: PlanningRecord,
    goal: NonNullable<Extract<RuntimeCommand, { type: 'planning.approve' }>['goal']>,
  ): void;
  satisfiedPass?(sessionId: string, passId: string): boolean | undefined;
  selectPreparationMode?(
    session: Session,
    mode: 'design' | 'plan',
    verify?: () => void,
    commitPreparation?: () => void,
    forceRevision?: boolean,
  ): Promise<unknown>;
  dispatch(
    session: Session,
    record: PlanningRecord,
    stage: 'prefill' | 'finalize',
  ): Promise<Assignment>;
}

interface ModePreparationChange {
  verify(): void;
  commit(planId: string): void;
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
    return legacyPlanDecisions(this.store, sessionId).filter(
      (item) =>
        item.answer !== undefined ||
        item.category === 'other' ||
        item.prompt !== legacyPrompts[item.category],
    );
  }
  get(sessionId: string, planId: string): PlanningRecord {
    const record = this.list(sessionId).find((item) => item.id === planId);
    if (!record)
      throw new CommandRejectedError('state-conflict', 'Plan is not registered in this Session');
    return record;
  }
  private save(record: PlanningRecord): PlanningRecord {
    return this.store.putRecord(record.sessionId, 'planning', record);
  }
  private user(actor: RuntimeActor): void {
    if (actor.kind !== 'user')
      throw new CommandRejectedError(
        'forbidden',
        'Only authenticated user responses may answer decisions or approve planning',
      );
  }
  private registerDocument(kind: 'design' | 'plan', bytes?: Buffer): DocumentReference {
    const id = randomUUID();
    const parent = path.join(this.documentsDirectory, kind === 'design' ? 'designs' : 'plans');
    const directory = path.join(parent, id);
    if (fs.realpathSync(parent) !== parent)
      throw new Error('Registered document storage must not use a symbolic link');
    fs.mkdirSync(directory, { mode: 0o700 });
    const candidate = path.join(directory, `${kind.toUpperCase()}.md`);
    if (bytes) fs.writeFileSync(candidate, bytes, { flag: 'wx', mode: 0o600 });
    return {
      id,
      kind,
      path: candidate,
      createdAt: new Date().toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }
  private priorDesign(sessionId: string, filePath: string): PlanningRecord | undefined {
    const candidate = path.resolve(filePath);
    for (const { id } of this.store.listSessions()) {
      const record = this.list(id).find(({ design }) => design.path === candidate);
      if (!record) continue;
      if (id !== sessionId)
        throw new CommandRejectedError('forbidden', 'Design is registered to another Session');
      const adoption = this.relocation(sessionId, `adopt:${record.id}`);
      if (adoption && candidate.startsWith(`${adoption.checkout}${path.sep}`))
        this.checkRelocationCheckout(adoption.checkout, adoption.incarnation);
      return record;
    }
    if (
      path.dirname(candidate) !== path.join(this.documentsDirectory, 'designs') ||
      !/^Design-\d{4}_\d{2}_\d{2}-\d{2}_\d{2}-[a-z0-9][a-z0-9-]*\.md$/.test(
        path.basename(candidate),
      )
    )
      throw new Error(
        'Design must be a registered Session document or a saved Design in runtime storage',
      );
    return undefined;
  }
  presented(sessionId: string, planId: string): PlanPresentation | undefined {
    const record = this.get(sessionId, planId);
    if (!record.revision) return;
    const stored = this.store.record<PlanPresentation & { id: string }>(
      sessionId,
      'plan-revision',
      record.presentationId ?? `${planId}:${record.revision}`,
    );
    if (!stored || stored.revision !== record.revision) return;
    if (record.presentationId) return stored;
    const { id: _legacyKey, ...presentation } = stored;
    return presentation;
  }
  private projected(record: PlanningRecord): PlanningRecord {
    const presented = this.presented(record.sessionId, record.id);
    return presented ? { ...record, presented } : record;
  }
  private relocation(sessionId: string, id: string): DocumentRelocation | undefined {
    return this.store.record<DocumentRelocation>(sessionId, 'document-relocation', id);
  }
  private saveRelocation(sessionId: string, relocation: DocumentRelocation): void {
    this.store.putRecord(sessionId, 'document-relocation', relocation);
  }
  private checkRelocationCheckout(checkout: string, incarnation: string): void {
    if (!incarnation || worktreeIncarnation(checkout) !== incarnation)
      throw new CommandRejectedError(
        'state-conflict',
        'The registered document checkout changed identity',
      );
  }
  private finishRelocation(sessionId: string, relocation: DocumentRelocation): void {
    if (relocation.state === 'complete') return;
    this.checkRelocationCheckout(relocation.checkout, relocation.incarnation);
    const record = this.get(sessionId, relocation.planId);
    for (const move of relocation.moves) {
      const { kind } = move.source;
      const current =
        kind === 'goal' ? this.dependencies.goalDocument?.(sessionId, record.id) : record[kind];
      if (
        !current ||
        current.id !== move.source.id ||
        ![move.source.path, move.target].includes(current.path)
      )
        throw new Error('Document relocation no longer owns its registered source');
      publishDocumentMove(move, current.path === move.target, () =>
        this.saveRelocation(sessionId, relocation),
      );
      this.checkRelocationCheckout(relocation.checkout, relocation.incarnation);
      const moved = { ...current, path: move.target };
      if (kind === 'goal') this.dependencies.relocateGoal?.(sessionId, record.id, moved);
      else record[kind] = moved;
    }
    if (relocation.purpose === 'adopt') record.documentCheckout = relocation.checkout;
    this.save(record);
    for (const move of relocation.moves) {
      this.checkRelocationCheckout(relocation.checkout, relocation.incarnation);
      retireDocumentMove(move, relocation.preserveSource);
    }
    this.saveRelocation(sessionId, { ...relocation, state: 'complete' });
  }
  adoptCheckout(
    sessionId: string,
    planId: string,
    checkoutPath: string,
    incarnation: string,
  ): void {
    const record = this.get(sessionId, planId);
    const id = `adopt:${planId}`;
    const existing = this.relocation(sessionId, id);
    if (existing) {
      if (existing.checkout !== checkoutPath || existing.incarnation !== incarnation)
        throw new Error('The preparation checkout changed during document adoption');
      this.finishRelocation(sessionId, existing);
      return;
    }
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
    )
      throw new Error('Preparation documents are already registered to another Plan');
    this.checkRelocationCheckout(checkoutPath, incarnation);
    const directory = ensurePreparationDocuments(checkoutPath, incarnation);
    const goal = this.dependencies.goalDocument?.(sessionId, planId);
    const relocation: DocumentRelocation = {
      id,
      planId,
      checkout: checkoutPath,
      incarnation,
      purpose: 'adopt',
      preserveSource: false,
      moves: [record.design, record.plan, ...(goal ? [goal] : [])].map((document) =>
        beginDocumentMove(document, path.join(directory, `${document.kind.toUpperCase()}.md`)),
      ),
      state: 'pending',
    };
    this.saveRelocation(sessionId, relocation);
    this.finishRelocation(sessionId, relocation);
  }
  ownsRetirementSource(
    sessionId: string,
    planId: string,
    kind: DocumentReference['kind'],
    source: string,
  ): boolean {
    const record = this.get(sessionId, planId);
    const reference =
      kind === 'goal' ? this.dependencies.goalDocument?.(sessionId, planId) : record[kind];
    const relocation = this.relocation(sessionId, `retire:${planId}:${kind}`);
    return (
      reference?.path === source ||
      (relocation?.moves.some((move) => move.source.path === source) ?? false)
    );
  }
  retireDocument(
    sessionId: string,
    planId: string,
    kind: DocumentReference['kind'],
    directory: string,
    preserveSource: boolean,
    incarnation: string,
  ): void {
    const id = `retire:${planId}:${kind}`;
    const existing = this.relocation(sessionId, id);
    if (existing) {
      if (existing.incarnation !== incarnation || existing.preserveSource !== preserveSource)
        throw new Error('Document retirement no longer matches its checkpoint');
      this.finishRelocation(sessionId, existing);
      return;
    }
    const record = this.get(sessionId, planId);
    const source =
      kind === 'goal' ? this.dependencies.goalDocument?.(sessionId, planId) : record[kind];
    if (!source) throw new Error('Document retirement requires a registered document');
    const checkout = path.dirname(path.dirname(path.dirname(source.path)));
    const name = `${kind.toUpperCase()}.md`;
    if (source.path !== path.join(checkout, 'agents', 'draft-pr', name))
      throw new Error('Document retirement requires its registered Pass checkout location');
    this.checkRelocationCheckout(checkout, incarnation);
    const relocation: DocumentRelocation = {
      id,
      planId,
      checkout,
      incarnation,
      purpose: 'retire',
      preserveSource,
      moves: [beginDocumentMove(source, path.join(directory, name))],
      state: 'pending',
    };
    this.saveRelocation(sessionId, relocation);
    this.finishRelocation(sessionId, relocation);
  }
  private async prepare(session: Session, record: PlanningRecord): Promise<PlanningRecord> {
    const relocation = this.relocation(session.id, `adopt:${record.id}`);
    if (
      record.preparationCheckout &&
      (!record.documentCheckout || relocation?.state === 'pending')
    ) {
      if (!this.dependencies.prepareCheckout)
        throw new CommandRejectedError(
          'unavailable',
          'The active runtime cannot prepare a Plan checkout',
        );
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
    command: Pick<Extract<RuntimeCommand, { type: 'planning.submit' }>, 'checkout' | 'passSpecs'>,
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
        throw new CommandRejectedError(
          'invalid-request',
          'Plan Pass keys must be unique and each Pass needs a title',
        );
      if (
        new Set(dependsOn).size !== dependsOn.length ||
        dependsOn.some((key) => !earlier.has(key))
      )
        throw new CommandRejectedError(
          'invalid-request',
          'Pass dependencies must reference unique earlier Passes',
        );
      const roots = new Set<string>();
      for (const repository of spec.repositories) {
        if (roots.has(repository.root) || checkoutPaths.has(repository.checkout.path))
          throw new CommandRejectedError(
            'invalid-request',
            'Plan must register distinct repositories and checkout paths',
          );
        if (
          !path.isAbsolute(repository.root) ||
          fs.realpathSync(repository.root) !== repository.root ||
          !path.isAbsolute(repository.checkout.path) ||
          path.normalize(repository.checkout.path) !== repository.checkout.path
        )
          throw new CommandRejectedError(
            'invalid-request',
            'Plan repository and checkout paths must be canonical',
          );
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
        throw new CommandRejectedError(
          'state-conflict',
          'The first Pass must reuse the authorized preparation checkout',
        );
    }
    if (command.checkout) {
      const first = passSpecs[0]?.repositories.find(({ root }) => root === session.workspaceRoot);
      if (!first || !sameCheckout(first.checkout, command.checkout))
        throw new CommandRejectedError(
          'state-conflict',
          'Final Plan checkout conflicts with its first Pass scope',
        );
    }
    const agreed = this.dependencies.acceptedScope(session.id, record.id);
    if (
      agreed &&
      passSpecs.some(({ repositories }) =>
        repositories.some(
          ({ root }) => !agreed.repositories.some((repository) => repository.root === root),
        ),
      )
    )
      throw new CommandRejectedError(
        'state-conflict',
        'Confirm the expanded repository scope before presenting the Plan',
      );
    return passSpecs.map((spec) => ({
      ...spec,
      reviewRequirement: this.dependencies.reviewRequirement(session, spec.reviewRequirement),
    }));
  }
  async execute(
    session: Session,
    actor: RuntimeActor,
    command: RuntimeCommand,
    recordCommit?: (receipt: CommandReceipt) => void,
    continuationId?: string,
    selection?: ModePreparationChange,
  ): Promise<unknown> {
    const sessionId = session.id;
    if (command.type === 'planning.start' || command.type === 'planning.design.start') {
      this.user(actor);
      if (!command.title.trim())
        throw new CommandRejectedError('invalid-request', 'Preparation requires a title');
      const designPath = command.type === 'planning.start' ? command.designPath : undefined;
      const prepareOnly = command.type === 'planning.design.start' || command.prepareOnly === true;
      const prior = designPath ? this.priorDesign(sessionId, designPath) : undefined;
      if (command.goalId)
        this.dependencies.assertGoalAvailable?.(session, command.goalId, prior?.id);
      if (prior?.stage === 'preparing') {
        if (prepareOnly)
          throw new CommandRejectedError(
            'state-conflict',
            'This Design is already registered for preparation',
          );
        if (command.goalId && !this.dependencies.goalDocument?.(sessionId, prior.id))
          throw new CommandRejectedError(
            'state-conflict',
            'Link the Goal to the registered preparation before continuing',
          );
        return this.execute(
          session,
          actor,
          {
            type: 'planning.continue',
            planId: prior.id,
            checkout: command.checkout,
            validationPaths: command.validationPaths,
          },
          recordCommit,
        );
      }
      if (command.validationPaths?.length && !command.checkout)
        throw new Error('Preparation validation paths require an authorized checkout');
      if (
        command.validationPaths?.some((file) => !isValidationPath(file)) ||
        new Set(command.validationPaths ?? []).size !== (command.validationPaths?.length ?? 0)
      )
        throw new CommandRejectedError(
          'invalid-request',
          'Preparation validation paths must be distinct repository-relative files',
        );
      const designBytes = designPath ? readDocumentBytes(path.resolve(designPath)) : undefined;
      if (designPath && !designBytes)
        throw new CommandRejectedError('invalid-request', 'Design document does not exist');
      let recorded: PlanningRecord | undefined;
      const register = () => {
        const design = this.registerDocument(
          'design',
          designBytes ??
            this.dependencies.documentTemplate('design') ??
            (prepareOnly ? Buffer.alloc(0) : undefined),
        );
        const plan = this.registerDocument('plan', this.dependencies.documentTemplate('plan'));
        recorded = this.save({
          id: plan.id,
          sessionId,
          title: command.title,
          design,
          plan,
          stage: command.checkout || prepareOnly ? 'preparing' : 'prefill',
          coverage: [],
          scopeRequired: true,
          ...(command.checkout ? { preparationCheckout: command.checkout } : {}),
          ...(prepareOnly ? { preparationOnly: true } : {}),
          ...(command.validationPaths?.length ? { validationPaths: command.validationPaths } : {}),
        });
        if (command.goalId) this.dependencies.linkGoal?.(session, command.goalId, recorded.id);
        focusPreparation(
          this.store,
          sessionId,
          prepareOnly ? stockModes.design : stockModes.plan,
          recorded.id,
        );
        selection?.commit(recorded.id);
      };
      if (this.dependencies.selectPreparationMode)
        await this.dependencies.selectPreparationMode(
          session,
          prepareOnly ? 'design' : 'plan',
          selection?.verify,
          register,
          true,
        );
      else register();
      if (!recorded)
        throw new CommandRejectedError('state-conflict', 'Wait for the Mode transition to settle');
      let record: PlanningRecord = recorded;
      recordStoredCommand(recordCommit, command.type, record);
      if (record.stage === 'preparing') {
        record = await this.prepare(session, record);
        if (!prepareOnly) record = this.save({ ...record, stage: 'prefill' });
      }
      await this.advance(session, record);
      return this.get(sessionId, record.id);
    }
    if (command.type === 'guidance.loaded') {
      if (actor.kind !== 'agent')
        throw new CommandRejectedError(
          'forbidden',
          'Guidance results require a bound native agent',
        );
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
        throw new CommandRejectedError(
          'forbidden',
          'Native agent is not registered in this Session',
        );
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
    if (!('planId' in command) || !command.planId)
      throw new CommandRejectedError('invalid-request', 'Unsupported planning command');
    const record = this.get(sessionId, command.planId);
    switch (command.type) {
      case 'planning.show': {
        const projected = this.projected(record);
        if (!command.workingDocument) return projected;
        if (!['preparing', 'prefill', 'finalize'].includes(record.stage))
          throw new CommandRejectedError(
            'state-conflict',
            'Read the immutable presentation for a Plan outside preparation',
          );
        const relocation = this.relocation(sessionId, `adopt:${record.id}`);
        if (relocation?.state === 'pending')
          throw new CommandRejectedError(
            'state-conflict',
            'The preparation document location is being recovered',
          );
        const reference = record[command.workingDocument];
        if (relocation && record.documentCheckout)
          this.checkRelocationCheckout(relocation.checkout, relocation.incarnation);
        if (
          actor.kind === 'agent' &&
          !this.authorizeBoundTool(
            { ...session, workspaceRoot: record.documentCheckout ?? session.workspaceRoot },
            actor.nativeAgentId,
            'edit',
            { path: reference.path },
            false,
            true,
          ).allowed
        )
          throw new CommandRejectedError(
            'forbidden',
            'The working document requires a current preparation assignment',
          );
        const bytes = readDocumentBytes(reference.path);
        return {
          ...projected,
          working: {
            reference,
            ...(bytes && {
              markdown: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
              digest: createHash('sha256').update(bytes).digest('hex'),
            }),
          },
        };
      }
      case 'planning.continue': {
        this.user(actor);
        const feedback = command.reviewFeedback?.trim();
        if (
          command.reviewFeedback !== undefined &&
          (!feedback ||
            record.stage !== 'awaiting-approval' ||
            !command.expectedPresentationId ||
            command.expectedPresentationId !== record.presentationId)
        )
          throw new CommandRejectedError(
            'state-conflict',
            'Feedback must target the open Plan presentation',
          );
        if (this.dependencies.pendingQuestion(sessionId, record.id, 'design'))
          throw new CommandRejectedError(
            'state-conflict',
            'Answer the blocking Design Questions before continuing',
          );
        if (
          command.expectedPresentationId !== undefined &&
          command.expectedPresentationId !== record.presentationId
        )
          throw new CommandRejectedError(
            'state-conflict',
            'The Plan presentation changed. Refresh the workflow before revising.',
          );
        const verify = () => {
          if (JSON.stringify(this.get(sessionId, record.id)) !== JSON.stringify(record))
            throw new CommandRejectedError(
              'state-conflict',
              'Plan preparation changed while checking the native Session',
            );
        };
        const selected = readSessionMode(this.store, sessionId);
        const focus = selectedPreparation(this.store, sessionId);
        const documentMode =
          focus?.modeRevision === selected.revision ? focus.documentMode : selected.mode;
        const focusChanges = focus?.planId !== record.id || documentMode !== stockModes.plan;
        if (record.stage !== 'preparing' && (command.checkout || command.validationPaths))
          throw new CommandRejectedError(
            'state-conflict',
            'Checkout authorization belongs to preparation',
          );
        if (record.stage === 'rejected' || record.stage === 'awaiting-approval') {
          const next: PlanningRecord = {
            ...record,
            stage: 'finalize',
            planningAttempt: (record.planningAttempt ?? 1) + 1,
            reviewFeedback: feedback,
          };
          const answer: QuestionAnswer = feedback
            ? { kind: 'text', text: feedback }
            : { kind: 'option', optionId: 'revise-plan' };
          const recordAnswer = () => this.dependencies.recordPlanChoice(sessionId, record, answer);
          if (this.dependencies.selectPreparationMode)
            await this.dependencies.selectPreparationMode(
              session,
              'plan',
              verify,
              () => {
                this.save(next);
                recordAnswer();
                focusPreparation(this.store, sessionId, stockModes.plan, next.id);
              },
              focusChanges,
            );
          else this.store.commitPlanDecision(next, recordAnswer);
          recordStoredCommand(recordCommit, command.type, next);
          await this.advance(session, next);
          return this.get(sessionId, next.id);
        }
        if (record.stage !== 'preparing')
          throw new CommandRejectedError('state-conflict', 'Plan is not in preparation');
        if (
          command.checkout &&
          record.preparationCheckout &&
          !sameCheckout(command.checkout, record.preparationCheckout)
        )
          throw new CommandRejectedError(
            'state-conflict',
            'Continue with the registered preparation checkout',
          );
        const checkout = record.preparationCheckout ?? command.checkout;
        const validationPaths = [
          ...new Set([...(record.validationPaths ?? []), ...(command.validationPaths ?? [])]),
        ];
        if (
          validationPaths.length &&
          (!checkout || validationPaths.some((file) => !isValidationPath(file)))
        )
          throw new CommandRejectedError(
            'invalid-request',
            'Preparation validations require authorized repository-relative files',
          );
        const authorized = {
          ...record,
          preparationCheckout: checkout,
          validationPaths,
          ...(continuationId && { preparationOnly: false }),
        };
        const commit = () => {
          this.save(authorized);
          focusPreparation(this.store, sessionId, stockModes.plan, record.id);
          if (continuationId)
            this.store.putRecord(sessionId, 'mode-action', {
              id: continuationId,
              planId: record.id,
            });
          selection?.commit(record.id);
        };
        const verifySelection = () => {
          verify();
          selection?.verify();
        };
        if (this.dependencies.selectPreparationMode)
          await this.dependencies.selectPreparationMode(
            session,
            'plan',
            verifySelection,
            commit,
            selection !== undefined || focusChanges,
          );
        else commit();
        recordStoredCommand(recordCommit, command.type, authorized);
        return this.resumeContinuation(session, record.id);
      }
      case 'planning.abandon': {
        this.user(actor);
        if (record.stage === 'approved')
          throw new CommandRejectedError(
            'state-conflict',
            'Use Pass abandonment for approved implementation',
          );
        return this.projected(
          recordStoredCommand(
            recordCommit,
            command.type,
            this.save({ ...record, stage: 'abandoned' }),
          ),
        );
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
        if (duplicate) return recordStoredCommand(recordCommit, command.type, duplicate);
        const decision: Decision = {
          id: randomUUID(),
          sessionId,
          planId: record.id,
          category: command.category,
          prompt: command.prompt,
          blocking: command.blocking,
        };
        return recordStoredCommand(
          recordCommit,
          command.type,
          this.store.putRecord(sessionId, 'decision', decision),
        );
      }
      case 'decision.answer': {
        this.user(actor);
        return recordStoredCommand(
          recordCommit,
          command.type,
          this.answer(
            sessionId,
            record.id,
            command.decisionId,
            command.answer,
            command.expectedPrompt,
          ),
        );
      }
      case 'planning.submit': {
        if (actor.kind !== 'agent')
          throw new CommandRejectedError(
            'forbidden',
            'Planning results require the assigned native agent',
          );
        const assignment = this.store.getAssignment(sessionId, command.assignmentId);
        if (assignment.nativeAgentId !== actor.nativeAgentId)
          throw new CommandRejectedError(
            'forbidden',
            'Planning result is not from the assigned native agent',
          );
        if (
          assignment.status === 'reported' &&
          this.store.getTask(sessionId, assignment.taskId).requestId?.startsWith(`${record.id}:`)
        )
          return this.projected(recordStoredCommand(recordCommit, command.type, record));
        if (assignment.id !== record.assignmentId)
          throw new CommandRejectedError(
            'state-conflict',
            'Planning result does not match the current stage assignment',
          );
        if (!['prefill', 'finalize'].includes(record.stage))
          throw new CommandRejectedError('state-conflict', 'Plan has no active stage');
        if (!this.authoredDesign(record))
          throw new CommandRejectedError(
            'state-conflict',
            'Assigned Team must write a nonempty Design before submitting the Plan',
          );
        const scope = this.approvedPreparationScope(record);
        const markdown = readPlanMarkdown(record);
        if (markdown === this.dependencies.documentTemplate('plan')?.toString('utf8'))
          throw new CommandRejectedError(
            'state-conflict',
            'Write the Plan before submitting its template',
          );
        let finishedPresentation: PlanPresentation | undefined;
        if (record.stage === 'finalize') {
          const coverage = command.coverage ?? [];
          if (
            coverage.length !== topics.length ||
            topics.some((topic) => coverage.filter((item) => item.topic === topic).length !== 1) ||
            coverage.some(({ detail }) => !detail.trim())
          )
            throw new CommandRejectedError(
              'invalid-request',
              'Final Plan must register all six coverage topics exactly once',
            );
          record.coverage = coverage as PlanCoverage[];
          if (record.scopeRequired) this.validateCoverageEvidence(record);
          record.passSpecs = this.approvedSpecs(session, record, command);
          const presentation = {
            ...planPresentation(
              markdown,
              record.passSpecs,
              this.dependencies.presentGoal?.(sessionId, record),
              scope,
            ),
            id: randomUUID(),
            proposerNativeId: actor.nativeAgentId,
          };
          this.store.putRecord(sessionId, 'plan-revision', presentation);
          finishedPresentation = presentation;
          record.revision = presentation.revision;
          record.presentationId = presentation.id;
          record.checkout = record.passSpecs[0]?.repositories[0]?.checkout;
        }
        this.save(record);
        this.store.createReport(sessionId, {
          assignmentId: assignment.id,
          nativeAgentId: actor.nativeAgentId,
          summary: command.summary,
          evidence: command.evidence,
        });
        recordStoredCommand(recordCommit, command.type, record);
        this.store.updateTask(sessionId, { taskId: assignment.taskId, status: 'completed' });
        record.stage = record.stage === 'prefill' ? 'finalize' : 'awaiting-approval';
        delete record.taskId;
        delete record.assignmentId;
        this.store.commitWorkflowPresentation(() => {
          this.save(record);
          if (finishedPresentation)
            this.dependencies.confirmWorkflowEvent?.(sessionId, {
              id: finishedPresentation.id!,
              type: 'plan.presented',
              planId: record.id,
              revision: finishedPresentation.revision,
            });
        });
        if (finishedPresentation)
          this.dependencies.planPresented(sessionId, record.id, finishedPresentation);
        else await this.advance(session, record);
        return this.projected(this.get(sessionId, record.id));
      }
      case 'planning.approve':
      case 'planning.reject': {
        this.user(actor);
        if (
          command.type === 'planning.approve' &&
          !['awaiting-approval', 'approved'].includes(record.stage)
        )
          throw new CommandRejectedError(
            'state-conflict',
            'Plan finalization must finish before approval',
          );
        const presentation = this.presented(sessionId, record.id);
        if (
          (record.presentationId !== undefined &&
            command.presentationId !== record.presentationId) ||
          (command.presentationId !== undefined && command.presentationId !== presentation?.id) ||
          ((command.type === 'planning.approve' ||
            record.presentationId !== undefined ||
            command.revision !== undefined) &&
            command.revision !== record.revision)
        )
          throw new CommandRejectedError(
            'state-conflict',
            'Plan approval response is stale or does not identify the stored presentation',
          );
        if (command.type === 'planning.reject') {
          if (record.stage !== 'awaiting-approval' && record.stage !== 'rejected')
            throw new CommandRejectedError(
              'state-conflict',
              'Only a Plan awaiting approval can be rejected',
            );
          const rejected = this.store.commitPlanDecision({ ...record, stage: 'rejected' }, () =>
            this.dependencies.recordPlanChoice(sessionId, record, {
              kind: 'option',
              optionId: 'reject-plan',
            }),
          );
          return this.projected(recordStoredCommand(recordCommit, command.type, rejected));
        }
        if (!record.revision || !presentation)
          throw new CommandRejectedError(
            'state-conflict',
            'An exact registered Plan revision is required',
          );
        if (record.stage === 'approved') {
          if (command.goal) this.dependencies.verifyApprovedGoal?.(session, record, command.goal);
          const receipt = {
            command: 'planning.approve',
            planId: record.id,
            revision: record.revision,
          } as const;
          recordCommit?.(receipt);
          await runCommittedFollowUp(receipt, () =>
            this.dependencies.scheduleExecution(session, record),
          );
          return this.projected(record);
        }
        if (
          record.coverage.length !== 6 ||
          record.coverage.some((item) => item.disposition === 'Unresolved')
        )
          throw new CommandRejectedError(
            'state-conflict',
            'Unresolved Plan coverage blocks approval',
          );
        const decisions = this.decisions(sessionId).filter((item) => item.planId === record.id);
        if (record.scopeRequired) this.validateCoverageEvidence(record);
        if (decisions.some((item) => item.blocking && item.answer === undefined))
          throw new CommandRejectedError('state-conflict', 'Blocking decisions remain unanswered');
        if (this.dependencies.pendingQuestion(sessionId, record.id))
          throw new CommandRejectedError('state-conflict', 'Blocking Questions remain unanswered');
        const adoption = this.relocation(sessionId, `adopt:${record.id}`);
        if (adoption && record.documentCheckout)
          this.checkRelocationCheckout(adoption.checkout, adoption.incarnation);
        const specs =
          record.passSpecs && this.approvedSpecs(session, record, { passSpecs: record.passSpecs });
        const goal = this.dependencies.presentGoal?.(sessionId, record);
        const scope = this.approvedPreparationScope(record);
        if (
          !specs ||
          planPresentation(readPlanMarkdown(record), specs, goal, scope).revision !==
            presentation.revision ||
          planPresentation(
            presentation.markdown,
            presentation.passSpecs,
            presentation.goal,
            presentation.scope,
          ).revision !== presentation.revision
        )
          throw new CommandRejectedError(
            'state-conflict',
            'The working Plan changed after presentation; register its new revision before approval',
          );
        const startGoal = command.goal
          ? this.dependencies.startApprovedGoal?.(session, record, command.goal, presentation.goal)
          : undefined;
        if (command.goal && !startGoal)
          throw new CommandRejectedError(
            'state-conflict',
            'This Plan has no verified Goal to start',
          );
        const approved = this.store.approvePlan(record, () => {
          if (startGoal) startGoal();
          else this.dependencies.finishStandaloneApproval?.(session);
          this.dependencies.recordPlanChoice(sessionId, record, {
            kind: 'option',
            optionId: command.goal ? 'approve-goal' : 'approve-plan',
          });
        });
        const receipt = {
          command: 'planning.approve',
          planId: approved.id,
          revision: record.revision,
        } as const;
        recordCommit?.(receipt);
        await runCommittedFollowUp(receipt, () =>
          this.dependencies.scheduleExecution(session, approved),
        );
        return this.projected(approved);
      }
      default:
        throw new CommandRejectedError('invalid-request', 'Unsupported planning command');
    }
  }
  private approvedPreparationScope(record: PlanningRecord): PlanPresentation['scope'] {
    const scope = this.dependencies.acceptedScope(record.sessionId, record.id);
    if (scope) {
      const { revision, questionId, tree } = scope;
      return { revision, questionId, tree };
    }
    if (record.scopeRequired)
      throw new CommandRejectedError(
        'state-conflict',
        'Agree on the expected file changes before drafting the Plan',
      );
  }

  private validateCoverageEvidence(record: PlanningRecord): void {
    for (const { topic, disposition, evidence } of record.coverage) {
      if (disposition === 'Unresolved' || disposition === 'Not applicable') continue;
      const verified =
        evidence?.kind === 'user-answer'
          ? this.dependencies.hasAnsweredQuestion(
              record.sessionId,
              record.id,
              evidence.questionId,
            ) ||
            this.decisions(record.sessionId).some(
              ({ id, planId, answer }) =>
                id === evidence.questionId && planId === record.id && answer !== undefined,
            )
          : Boolean(evidence?.reference.trim());
      if (!verified)
        throw new CommandRejectedError(
          'state-conflict',
          `Record applicable evidence for the Plan's ${topic} coverage`,
        );
    }
  }

  async resumeContinuation(session: Session, planId: string): Promise<PlanningRecord> {
    let record = this.get(session.id, planId);
    if (record.stage === 'preparing') {
      const prepared = await this.prepare(session, record);
      record = this.save({ ...prepared, stage: 'prefill', preparationOnly: false });
    }
    if (record.stage === 'prefill') await this.advance(session, record);
    return this.get(session.id, planId);
  }

  private authoredDesign(record: PlanningRecord): Buffer | undefined {
    const bytes = readDocumentBytes(record.design.path);
    const template = this.dependencies.documentTemplate('design');
    if (!bytes?.toString('utf8').trim() || (template && bytes.equals(template))) return;
    return bytes;
  }

  workingDesignDigest(record: PlanningRecord): string | undefined {
    if (record.stage !== 'preparing' || !record.preparationOnly) return;
    try {
      const bytes = this.authoredDesign(record);
      return bytes && createHash('sha256').update(bytes).digest('hex');
    } catch {
      // An unavailable working file must not disable the Session's other controls.
      return;
    }
  }

  finishedDesign(sessionId: string, planId: string, revision: string) {
    const { design } = this.get(sessionId, planId);
    const id = `${design.id}:${revision}`;
    if (this.store.record(sessionId, 'design-revision', id)) return { id, planId, revision };
  }

  finishDesign(sessionId: string, planId: string, expectedDigest: string) {
    const record = this.get(sessionId, planId);
    if (record.stage !== 'preparing' || !record.preparationOnly)
      throw new CommandRejectedError('state-conflict', 'The Design is not in preparation');
    const bytes = this.authoredDesign(record);
    if (!bytes)
      throw new CommandRejectedError(
        'state-conflict',
        'Finish writing the Design before settling it',
      );
    const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (markdown.includes('\0')) throw new Error('Assigned Design must contain UTF-8 Markdown');
    const revision = createHash('sha256').update(bytes).digest('hex');
    if (revision !== expectedDigest)
      throw new CommandRejectedError(
        'state-conflict',
        'The working Design changed. Refresh its digest before settling it.',
      );
    const id = `${record.design.id}:${revision}`;
    const presentation = { id, planId, revision };
    this.store.commitWorkflowPresentation(() => {
      this.store.putRecord(sessionId, 'design-revision', { ...presentation, markdown });
      this.dependencies.confirmWorkflowEvent?.(sessionId, {
        ...presentation,
        type: 'design.finished',
      });
    });
    return presentation;
  }

  private answer(
    sessionId: string,
    planId: string,
    decisionId: string,
    answer: string,
    expectedPrompt?: string,
  ): Decision {
    const decision = this.decisions(sessionId).find(
      (item) => item.id === decisionId && item.planId === planId,
    );
    if (!decision)
      throw new CommandRejectedError(
        'state-conflict',
        'Decision is not registered to this Plan and Session',
      );
    if (expectedPrompt !== undefined && expectedPrompt !== decision.prompt)
      throw new CommandRejectedError(
        'state-conflict',
        'The decision changed. Refresh the workflow before answering.',
      );
    if (!answer.trim())
      throw new CommandRejectedError('invalid-request', 'An explicit nonempty answer is required');
    if (decision.answer !== undefined) {
      if (decision.answer !== answer)
        throw new CommandRejectedError('state-conflict', 'Decision already has a different answer');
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
      for (const kind of ['goal', 'design', 'plan'] as const) {
        const retirement = this.relocation(session.id, `retire:${record.id}:${kind}`);
        if (retirement?.state !== 'pending') continue;
        try {
          this.finishRelocation(session.id, retirement);
        } catch (error) {
          this.save({
            ...this.get(session.id, record.id),
            preparationBlocker:
              error instanceof Error ? error.message : 'Document retirement failed',
          });
        }
        record = this.get(session.id, record.id);
      }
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
    }
  }
  bind(input: DecisionPresentation): void {
    const record = this.get(input.sessionId, input.planId);
    if (input.kind === 'approval') {
      if (
        record.stage !== 'awaiting-approval' ||
        !input.revision ||
        input.revision !== record.revision ||
        input.presentationId !== record.presentationId ||
        !this.presented(input.sessionId, record.id)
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
    const presentation: StoredDecisionPresentation = {
      ...input,
      id: input.requestId,
    };
    const existing = this.store.record<StoredDecisionPresentation>(
      input.sessionId,
      'presentation',
      input.requestId,
    );
    if (existing && JSON.stringify(presentation) !== JSON.stringify(existing))
      throw new Error('Native request is already correlated to another decision');
    this.store.putRecord(input.sessionId, 'presentation', presentation);
  }
  async resolve(
    session: Session,
    input: { nativeAgentId: string; requestId: string; answer?: string; cancelled?: boolean },
    apply: (command: RuntimeCommand) => Promise<unknown>,
  ): Promise<void> {
    const presentation = this.store
      .records<StoredDecisionPresentation>(session.id, 'presentation')
      .find((item) => item.id === input.requestId && item.nativeAgentId === input.nativeAgentId);
    if (!presentation) throw new Error('Native response does not match a registered presentation');
    if (input.cancelled || input.answer === undefined) return;
    if (presentation.kind === 'approval') {
      if (
        !this.store
          .listBindings(session.id)
          .some((entry) => entry.state === 'bound' && entry.nativeAgentId === input.nativeAgentId)
      )
        throw new Error('Plan approval response has no current bound native identity');
      if (input.answer !== 'yes' && input.answer !== 'no')
        throw new Error('Approval requires an explicit yes or no');
      if (!presentation.revision) throw new Error('Plan response has no registered revision');
      const scope = {
        planId: presentation.planId,
        revision: presentation.revision,
        presentationId: presentation.presentationId,
      };
      await apply(
        input.answer === 'yes'
          ? { type: 'planning.approve', ...scope }
          : { type: 'planning.reject', ...scope },
      );
    } else
      await apply({
        type: 'decision.answer',
        planId: presentation.planId,
        decisionId: presentation.decisionId,
        answer: input.answer,
      });
  }
  approvedPass(sessionId: string, passId: string): boolean {
    const record = this.list(sessionId).find(
      (item) =>
        (item.passIds?.includes(passId) ?? item.passId === passId) && item.stage === 'approved',
    );
    if (!record) return false;
    const passIds = record.passIds ?? [];
    const index = passIds.indexOf(passId);
    const specs = this.presented(sessionId, record.id)?.passSpecs ?? record.passSpecs ?? [];
    const dependencies = specs[index]?.dependsOn;
    const requiredPasses =
      dependencies === undefined
        ? passIds.slice(0, Math.max(0, index))
        : dependencies.map((key) => passIds[specs.findIndex((spec) => spec.key === key)]);
    return (
      requiredPasses.every(
        (id) =>
          id !== undefined &&
          (this.dependencies.satisfiedPass?.(sessionId, id) ??
            this.store.getPass(sessionId, id).status === 'completed'),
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
    documentRead = false,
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
            .filter((assignment) => {
              if (
                assignment.nativeAgentId !== nativeAgentId ||
                (assignment.status !== 'sending' && assignment.status !== 'sent')
              )
                return false;
              const task = this.store.getTask(sessionId, assignment.taskId);
              return (
                (task.status === 'pending' || task.status === 'running') &&
                (task.attempt ?? 1) === (assignment.attempt ?? 1)
              );
            })
            .map(({ id }) => id),
        );
        const leaderKey = this.store
          .sessionBindingsForAgent(sessionId, nativeAgentId)
          .find((entry) => entry.state === 'bound')?.memberKey;
        for (const record of this.list(sessionId)) {
          if (
            !['preparing', 'prefill', 'finalize'].includes(record.stage) ||
            this.relocation(sessionId, `adopt:${record.id}`)?.state === 'pending'
          )
            continue;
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
          if (
            (record.stage !== 'preparing' && record.plan.path === candidate) ||
            record.design.path === candidate
          ) {
            if (
              !documentRead &&
              record.plan.path === candidate &&
              record.scopeRequired &&
              !this.dependencies.acceptedScope(sessionId, record.id)
            )
              return {
                allowed: false,
                reason: 'Confirm the proposed scope before drafting the Plan',
              };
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
