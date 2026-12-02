import { randomUUID } from 'node:crypto';
import { MODEL_ALIASES } from '@ltcook/model-contracts';
import type { DiagnosticEvent } from '../../diagnostics/telemetry.js';
import { sanitizeEvaluationText } from '../../evals/diagnostics.js';
import { reasoningOptions, resolveModel } from '../../models/aliases.js';
import type { CatalogScope } from '../../paseo-plugin/shared/catalog.js';
import {
  auditFindingSchema,
  auditReportSchema,
  type AuditCommand,
  type AuditFinding,
  type AuditMode,
  type AuditModel,
  type AuditReport,
  type AuditScope,
  type AuditSessionIdentity,
  type AuditStatus,
  type GlobalInstructionAuditResult,
} from '../../paseo-plugin/shared/instruction-audit.js';
import type { AuditCatalogCapture } from '../catalog/service.js';
import {
  analyzeInstructions,
  automaticPromptBytes,
  InstructionAnalysisDeferred,
  instructionAnalyzerVersion,
  type InstructionAnalysis,
  type InstructionAuditFacts,
  type InstructionFinding,
} from './analyzer.js';
import {
  auditProviderBoundary,
  prepareAuditModel,
  type AuditInferenceLimits,
  type PreparedAuditModel,
} from './authorization.js';
import {
  auditCatalogLinks,
  auditCatalogPolicy,
  auditSessionFacts,
  sessionSemanticSourceIds,
  type AuditCapabilityPolicy,
} from './catalog.js';
import { instructionResourceWarningWords, instructionWordCount } from './contracts.js';
import {
  collectInstructionInventory,
  instructionHash,
  scopeIdentity,
  verifyInstructionLocation,
  verifyInstructionFacts,
  type InstructionInventory,
  type InstructionCoverage,
  type InstructionObservation,
  type InstructionRoot,
  type InstructionSeed,
  type InstructionSource,
} from './inventory.js';
import { InstructionAuditMonitor } from './monitor.js';
import {
  automaticAuditAdmission,
  continuousAuditLimitsSchema,
  pruneAutomaticAuditDispatches,
  selectAutomaticAudit,
  type ContinuousAuditLimits,
} from './scheduler.js';
import {
  InstructionAuditState,
  type StoredAuditEvidence,
  type StoredAuditFinding,
  type StoredAuditReport,
  type StoredAuditWorkspace,
} from './state.js';

export type { AuditCapabilityPolicy } from './catalog.js';

export interface AuditWorkspace {
  id: string;
  identity: string;
  roots: InstructionRoot[];
  seeds?: InstructionSeed[];
  observations?: InstructionObservation[];
  unavailable?: InstructionCoverage[];
}

export interface AuditSessionWorkspace extends AuditWorkspace {
  session: AuditSessionIdentity;
  sourceWorkspaceIds?: ReadonlyMap<string, string>;
  role?: string;
  policy?: readonly AuditCapabilityPolicy[];
  capturedPolicy?(snapshot: AuditCatalogCapture['snapshot']): readonly AuditCapabilityPolicy[];
  policyRevision?: string;
}

type ResolvedAuditWorkspace = AuditWorkspace &
  Partial<Omit<AuditSessionWorkspace, keyof AuditWorkspace>> & {
    workspaceId?: string;
  };

interface AuditOptions {
  state: InstructionAuditState;
  workspace(id: string): Promise<AuditWorkspace | undefined>;
  globalSources?(): Promise<Pick<AuditWorkspace, 'roots' | 'seeds' | 'unavailable'>>;
  session?(workspaceId: string, agentId: string): Promise<AuditSessionWorkspace | undefined>;
  captureCatalog?(
    scope: CatalogScope,
    source: { roots: readonly InstructionRoot[]; inventory: InstructionInventory },
  ): Promise<AuditCatalogCapture>;
  environment: NodeJS.ProcessEnv;
  tools?: ReadonlySet<string>;
  model?: (config: AuditModel) => Promise<PreparedAuditModel>;
  inventory?: typeof collectInstructionInventory;
  analyze?: typeof analyzeInstructions;
  record?(event: DiagnosticEvent): Promise<void>;
  now?: () => number;
  continuous?: Partial<ContinuousAuditLimits>;
  foregroundAllowed?: () => Promise<boolean>;
  observeFiles?: boolean;
  debounceMs?: number;
}

type AuditApproval = NonNullable<AuditStatus['approval']>;
type RunStatus = AuditReport['status'];

interface PendingAuditApproval {
  identity: string;
  boundaryRevision: string;
  expiresAt: number;
  approval: AuditApproval;
}

export function auditScopeKey(workspaceId: string, agentId?: string): string {
  return agentId
    ? `session:${instructionHash(JSON.stringify([workspaceId, agentId]))}`
    : workspaceId;
}

function rootRevision(workspace: AuditWorkspace): string {
  return instructionHash(
    JSON.stringify(
      workspace.roots.map(({ id, workspace: root }) => [id, root.root, root.cacheIdentity]),
    ),
  );
}

interface ActiveAudit {
  workspaceId: string;
  identity: string;
  mode: AuditMode;
  controller: AbortController;
  done: Promise<void>;
}

const manualLimits: AuditInferenceLimits = { inputTokens: 16_384, outputTokens: 4_096 };
const manualMaxRequests = 32;
const reportLimit = 20;
const globalResultLimit = 100;
const approvalLifetimeMs = 10 * 60_000;

function errorDetail(error: unknown): string {
  return sanitizeEvaluationText(
    error instanceof Error ? error.message : 'Instruction Audit failed',
  );
}

function sourceScopeHash(source: InstructionSource): string {
  return instructionHash(JSON.stringify([source.applicability, scopeIdentity(source.scope)]));
}

function findingEvidence(
  source: InstructionSource,
  anchor: StoredAuditEvidence['anchor'],
  rootIdentity: string,
) {
  const id = instructionHash(
    JSON.stringify([
      source.id,
      anchor.fileHash,
      anchor.evidenceHash,
      anchor.startLine,
      anchor.endLine,
    ]),
  );
  return {
    id,
    sourceId: source.id,
    rootId: source.rootId,
    rootIdentity,
    scopeHash: sourceScopeHash(source),
    path: source.path,
    anchor,
  };
}

function auditCatalogReference(capture: AuditCatalogCapture | undefined): AuditFinding['catalog'] {
  if (!capture) return;
  const { id, capturedAt, scope, session } = capture.snapshot;
  return { id, capturedAt, scope, session };
}

function findingConfidence(finding: InstructionFinding): AuditFinding['confidence'] {
  const confirmedCategory =
    finding.category === 'contradiction' ||
    finding.category === 'outdated-guidance' ||
    finding.category === 'unavailable-tools' ||
    finding.category === 'unavailable-skills' ||
    finding.category === 'applicability-conflict';
  return confirmedCategory ? (finding.confirmed ? 'confirmed' : 'potential') : 'advisory';
}

function storedFinding(
  finding: InstructionFinding,
  inventory: InstructionInventory,
  workspace: AuditWorkspace,
  mode: AuditMode,
  model: PreparedAuditModel | undefined,
  links?: ReadonlyMap<string, string>,
  catalog?: AuditCatalogCapture,
): StoredAuditFinding | undefined {
  const sourcesById = new Map(inventory.sources.map((source) => [source.id, source]));
  const evidence: StoredAuditEvidence[] = [];
  for (const { sourceId, anchor } of finding.evidence) {
    const source = sourcesById.get(sourceId);
    const root = workspace.roots.find(({ id }) => id === source?.rootId);
    if (!source || !root) return;
    evidence.push(findingEvidence(source, anchor, root.workspace.cacheIdentity));
  }
  return {
    id: finding.id,
    category: finding.category,
    confidence: findingConfidence(finding),
    explanation: sanitizeEvaluationText(finding.explanation),
    status: 'active',
    evidence,
    catalog: auditCatalogReference(catalog),
    sources: [
      ...evidence.map(({ id, sourceId, path, anchor }) => ({
        id,
        label: `${path}:${anchor.startLine}–${anchor.endLine}`,
        catalogEntryId: links?.get(sourceId),
      })),
      ...(finding.catalogEntryIds ?? []).flatMap((entryId) => {
        const entry = catalog?.snapshot.entries.find(({ id }) => id === entryId);
        return entry
          ? [
              {
                id: entry.id,
                label: sanitizeEvaluationText(entry.name),
                catalogEntryId: entry.id,
                locationAvailable: false as const,
              },
            ]
          : [];
      }),
    ],
    lastMode: mode,
    lastModel: model?.label ?? null,
    modelIdentity: model?.identity,
  };
}

function staleEvidence(
  finding: StoredAuditFinding,
  workspace: AuditWorkspace,
  inventory: InstructionInventory,
): boolean {
  return finding.evidence.some((evidence) => {
    const source = inventory.sources.find(({ id }) => id === evidence.sourceId);
    return (
      !source ||
      !hasEvidenceRoot(workspace, evidence) ||
      source.hash !== evidence.anchor.fileHash ||
      sourceScopeHash(source) !== evidence.scopeHash
    );
  });
}

function hasEvidenceRoot(workspace: AuditWorkspace, evidence: StoredAuditEvidence): boolean {
  return workspace.roots.some(
    (root) => root.id === evidence.rootId && root.workspace.cacheIdentity === evidence.rootIdentity,
  );
}

function matchesSessionCapture(
  capture: AuditCatalogCapture | undefined,
  session: AuditSessionIdentity | undefined,
): boolean {
  const snapshot = capture?.snapshot;
  return Boolean(
    session &&
    snapshot?.scope.kind === 'agent' &&
    snapshot.scope.agentId === session.agentId &&
    snapshot.session?.agentId === session.agentId &&
    snapshot.session.nativeSessionId === session.nativeSessionId &&
    snapshot.session.checkoutId === session.checkoutId,
  );
}

function sourceFingerprints(inventory: InstructionInventory) {
  return inventory.sources.map((source) => ({
    id: source.id,
    hash: instructionHash(
      JSON.stringify([source.hash, sourceScopeHash(source), source.observations]),
    ),
  }));
}

class AutomaticAuditDeferred extends InstructionAnalysisDeferred {
  constructor(
    message: string,
    readonly retryAt?: number,
  ) {
    super(message);
  }
}

/** Owns audit admission, immutable snapshots and verified findings for this LTCook runtime. */
export class InstructionAuditService {
  private readonly active = new Map<string, ActiveAudit>();
  private readonly globalAbort = new AbortController();
  private globalCheck?: Promise<GlobalInstructionAuditResult>;
  private pendingManual?: string;
  private readonly limits: ContinuousAuditLimits;
  private readonly monitor: InstructionAuditMonitor;
  private readonly enrolled = new Map<string, string>();
  private readonly observationRevision = new Map<string, number>();
  private nextObservationRevision = 0;
  private readonly observations = new Map<string, Promise<void>>();
  private readonly observationRetries = new Set<string>();
  private readonly foregroundAllowed: () => Promise<boolean>;
  private foregroundBusy = false;
  private foregroundRevision = 0;
  private foregroundCheck?: Promise<boolean>;
  private admission?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt = 0;
  private afterWorkspaceId?: string;
  private closed = false;
  private readonly approvals = new Map<string, PendingAuditApproval>();
  private readonly listeners = new Set<(workspaceId?: string) => void>();
  private readonly load: typeof collectInstructionInventory;
  private readonly analyze: typeof analyzeInstructions;
  private readonly model: (config: AuditModel) => Promise<PreparedAuditModel>;
  private readonly now: () => number;
  private readonly choices: AuditStatus['modelChoices'];

  constructor(private readonly options: AuditOptions) {
    this.load = options.inventory ?? collectInstructionInventory;
    this.analyze = options.analyze ?? analyzeInstructions;
    this.model = options.model ?? ((config) => prepareAuditModel(config, options.environment));
    this.now = options.now ?? Date.now;
    this.limits = continuousAuditLimitsSchema.parse(options.continuous ?? {});
    this.foregroundAllowed = options.foregroundAllowed ?? (async () => true);
    this.afterWorkspaceId = options.state.dispatches().at(-1)?.workspaceId;
    this.monitor = new InstructionAuditMonitor(
      (id) => this.invalidate(id),
      (id) => this.observeRevision(id),
      (id) => {
        this.observationRetries.add(id);
        this.workspaceChanged(id);
      },
      options.debounceMs ?? 250,
    );
    this.choices = MODEL_ALIASES.flatMap((model) => {
      try {
        const selection = resolveModel(model, options.environment);
        const reasoning = [...reasoningOptions(selection)];
        const defaultReasoning =
          selection.reasoning ?? (reasoning.includes('high') ? 'high' : reasoning[0]);
        if (!defaultReasoning) return [];
        return [{ model, label: `@${model}`, reasoning, defaultReasoning }];
      } catch {
        return [];
      }
    });
  }

  async checkGlobal(): Promise<GlobalInstructionAuditResult> {
    if (this.closed) throw new Error('Instruction Audit is stopping.');
    this.globalCheck ??= this.runGlobal().finally(() => {
      this.globalCheck = undefined;
    });
    return this.globalCheck;
  }

  private async runGlobal(): Promise<GlobalInstructionAuditResult> {
    const sources = await this.options.globalSources?.();
    if (!sources) throw new Error('Global Instruction Audit is unavailable.');
    const signal = this.globalAbort.signal;
    signal.throwIfAborted();
    const roots = sources.roots.filter(
      ({ kind }) => kind === 'global' || kind === 'core' || kind === 'harness',
    );
    const allowed = new Set(roots.map(({ id }) => id));
    const excluded = new Set(
      sources.roots.filter(({ id }) => !allowed.has(id)).map(({ id }) => id),
    );
    const inventory = await this.load({
      roots,
      seeds: sources.seeds?.filter(({ rootId }) => allowed.has(rootId)),
      unavailable: sources.unavailable?.filter(({ rootId }) => !excluded.has(rootId)),
      managedGlobalRules: true,
      signal,
    });
    const facts = await verifyInstructionFacts(inventory, roots, this.options.tools, signal);
    const analysis = await this.analyze({ inventory, facts, signal });
    signal.throwIfAborted();
    const byId = new Map(inventory.sources.map((source) => [source.id, source]));
    const gaps = inventory.coverage.filter(({ state }) => state !== 'discovered');
    const truncated =
      analysis.findings.length > globalResultLimit || gaps.length > globalResultLimit;
    const complete = inventory.complete && !truncated;
    return {
      status: complete ? 'complete' : 'incomplete',
      findings: analysis.findings.slice(0, globalResultLimit).map((finding) => ({
        id: finding.id,
        category: finding.category,
        explanation: sanitizeEvaluationText(finding.explanation),
        confidence: findingConfidence(finding),
        sources: finding.evidence.flatMap(({ sourceId, anchor }) => {
          const source = byId.get(sourceId);
          if (!source) return [];
          const { startLine, endLine } = anchor;
          return [
            {
              id: `${sourceId}:${startLine}:${endLine}`,
              label: sanitizeEvaluationText(
                `${source.rootId}/${source.path}:${startLine}–${endLine}`,
              ),
            },
          ];
        }),
      })),
      coverage: [
        {
          category: 'Sources',
          status: complete ? 'assessed' : 'partial',
          detail: `Scanned ${inventory.sources.length} authorized files.${truncated ? ' Some findings or coverage details were omitted.' : ''}`,
        },
        ...analysis.coverage.map(({ category, state, reason }) => ({
          category,
          status: state,
          detail: reason ?? 'Verified within the declared audit scope.',
        })),
        ...gaps.slice(0, globalResultLimit).map(({ rootId, path, reason }) => ({
          category: sanitizeEvaluationText(`${rootId}/${path}`),
          status: 'not-assessed' as const,
          detail: reason ?? 'This source was unavailable for static analysis.',
        })),
      ],
    };
  }

  async command(command: AuditCommand): Promise<AuditStatus> {
    const workspace = await this.requireTarget(command);
    if (
      workspace.session &&
      (command.action === 'continuous' || ('mode' in command && command.mode === 'continuous'))
    )
      throw new Error('Continuous Instruction Audit is available only for a workspace.');
    switch (command.action) {
      case 'configure': {
        const selected = this.choices.find(({ model }) => model === command.model.model);
        if (!selected?.reasoning.includes(command.model.reasoning))
          throw new Error('The selected audit model or reasoning is unavailable.');
        this.options.state.update(workspace.id, workspace.identity, (state) => {
          state.settings[command.mode] = command.model;
          state.generation[command.mode]++;
          if (command.mode === 'continuous') {
            state.automatic = { dirty: state.settings.enabled };
            if (state.settings.enabled) {
              state.baseline = false;
              state.partial = true;
            }
          }
        });
        if (this.approvals.get(workspace.id)?.approval.mode === command.mode)
          this.approvals.delete(workspace.id);
        this.abort(workspace, command.mode);
        if (command.mode === 'continuous') this.workspaceChanged(workspace.id);
        this.emit(workspace.id);
        break;
      }
      case 'run':
        await this.startManual(workspace, command.consent, command.boundaryRevision);
        break;
      case 'revoke':
        this.options.state.update(workspace.id, workspace.identity, (state) => {
          delete state.grants[command.mode];
          state.authorizationRevision[command.mode]++;
          if (command.mode === 'continuous') {
            state.settings.enabled = false;
            state.generation.continuous++;
            state.automatic = { dirty: false };
          }
        });
        if (this.approvals.get(workspace.id)?.approval.mode === command.mode)
          this.approvals.delete(workspace.id);
        this.abort(workspace, command.mode);
        if (command.mode === 'continuous') this.unenroll(workspace.id);
        this.emit(workspace.id);
        break;
      case 'continuous':
        await this.setContinuous(workspace, command.enabled, command.boundaryRevision);
        break;
    }
    return this.snapshot(workspace);
  }

  observe(listener: (workspaceId?: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async report(id: string, runId: string, agentId?: string): Promise<AuditReport | null> {
    const workspace = await this.requireTarget({ workspaceId: id, agentId });
    const stored = this.state(workspace).reports.find((report) => report.id === runId);
    return stored ? auditReportSchema.parse(stored) : null;
  }

  async source(id: string, evidenceId: string, agentId?: string) {
    const scope = { workspaceId: id, agentId };
    const workspace = await this.requireTarget(scope);
    const state = this.state(workspace);
    const item = [...state.findings, ...state.reports]
      .flatMap(({ evidence }) => evidence)
      .find(({ id }) => id === evidenceId);
    const root = workspace.roots.find(({ id }) => id === item?.rootId);
    if (!root || !item || item.rootIdentity !== root.workspace.cacheIdentity) return null;
    const target = await verifyInstructionLocation(root.workspace, item.path, item.anchor);
    if (!target) return null;
    const latest = await this.requireTarget(scope);
    const currentRoot = latest.roots.find(({ id }) => id === item.rootId);
    if (
      latest.identity !== workspace.identity ||
      !currentRoot ||
      currentRoot.workspace.root !== root.workspace.root ||
      currentRoot.workspace.cacheIdentity !== item.rootIdentity
    )
      return null;
    const destination = workspace.session ? workspace.sourceWorkspaceIds?.get(item.rootId) : id;
    if (
      !destination ||
      (workspace.session && latest.sourceWorkspaceIds?.get(item.rootId) !== destination)
    )
      return null;
    return { workspaceId: destination, ...target };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.globalAbort.abort();
    this.monitor.close();
    clearTimeout(this.timer);
    for (const run of this.active.values()) run.controller.abort();
    await Promise.all([...this.active.values()].map(({ done }) => done));
    await this.globalCheck?.catch(() => undefined);
    await this.admission;
    await Promise.all(this.observations.values());
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }

  private async requireWorkspace(id: string): Promise<AuditWorkspace> {
    const workspace = await this.options.workspace(id);
    if (!workspace || !workspace.roots.some(({ kind }) => kind === 'workspace'))
      throw new Error('The selected Paseo workspace is unavailable.');
    return workspace;
  }

  private async requireTarget({
    workspaceId,
    agentId,
  }: AuditScope): Promise<ResolvedAuditWorkspace> {
    if (!agentId) return this.requireWorkspace(workspaceId);
    const parent = await this.requireWorkspace(workspaceId);
    const selected = await this.options.session?.(workspaceId, agentId);
    if (
      !selected ||
      selected.session.agentId !== agentId ||
      !selected.session.nativeSessionId ||
      !selected.session.checkoutId ||
      !selected.roots.some(
        ({ kind, workspace }) =>
          kind === 'workspace' && workspace.cacheIdentity === selected.session.checkoutId,
      )
    )
      throw new Error('An exact native session and checkout could not be verified.');
    return {
      ...selected,
      id: auditScopeKey(workspaceId, agentId),
      workspaceId,
      identity: instructionHash(
        JSON.stringify([
          parent.identity,
          selected.identity,
          selected.session,
          selected.role,
          selected.policy,
          selected.policyRevision,
        ]),
      ),
    };
  }

  private reloadTarget(workspace: ResolvedAuditWorkspace) {
    return this.requireTarget({
      workspaceId: workspace.workspaceId ?? workspace.id,
      agentId: workspace.session?.agentId,
    });
  }

  private state(workspace: AuditWorkspace) {
    return this.options.state.workspace(workspace.id, workspace.identity);
  }

  private snapshot(workspace: ResolvedAuditWorkspace): AuditStatus {
    const state = this.state(workspace);
    const active = this.active.get(workspace.id);
    const running = active?.identity === workspace.identity;
    const manualRunning =
      (running && active.mode === 'manual') || this.pendingManual === workspace.id;
    const approval = this.pendingApproval(workspace);
    const latest = state.reports.find(({ mode }) => mode === 'manual');
    const full = state.reports.find(
      ({ mode, status }) => mode === 'manual' && status === 'complete',
    );
    const info = (report: StoredAuditReport | undefined) =>
      report ? { id: report.id, finishedAt: report.finishedAt, catalog: report.catalog } : null;
    const conflicts = state.findings
      .filter(({ category, status }) => category === 'contradiction' && status !== 'resolved')
      .map((finding) => auditFindingSchema.parse(finding));
    const periodic = running
      ? { phase: 'auditing' as const }
      : workspace.session
        ? undefined
        : this.automaticStatus(workspace, state);
    const phase =
      periodic?.phase ??
      (latest?.status === 'failed' ? 'error' : state.partial ? 'incomplete' : 'idle');
    return {
      workspaceId: workspace.workspaceId ?? workspace.id,
      agentId: workspace.session?.agentId,
      settings: state.settings,
      continuousAvailable: !workspace.session,
      phase,
      manualRunning,
      conflictCount: conflicts.length || state.baseline ? conflicts.length : null,
      partial: state.partial,
      conflicts,
      detail: periodic?.detail ?? (state.settings.enabled ? undefined : latest?.detail),
      grant: { manual: Boolean(state.grants.manual), continuous: Boolean(state.grants.continuous) },
      approval: approval?.approval ?? null,
      modelChoices: this.choices,
      lastAudit: info(full),
      latestReport: info(latest),
    };
  }

  private pendingApproval(workspace: AuditWorkspace): PendingAuditApproval | undefined {
    const pending = this.approvals.get(workspace.id);
    if (pending?.identity === workspace.identity && pending.expiresAt > this.now()) return pending;
    if (pending) this.approvals.delete(workspace.id);
  }

  private emit(id: string): void {
    for (const listener of this.listeners) listener(id);
  }

  private hasManual(): boolean {
    return [...this.active.values()].some(({ mode }) => mode === 'manual');
  }

  private abort(workspace: AuditWorkspace, mode: AuditMode) {
    const active = this.active.get(workspace.id);
    if (active?.identity === workspace.identity && active.mode === mode) active.controller.abort();
  }

  private begin(
    workspace: ResolvedAuditWorkspace,
    mode: AuditMode,
    generation: StoredAuditWorkspace,
    model?: PreparedAuditModel,
    modelError?: string,
  ): void {
    const controller = new AbortController();
    const run: ActiveAudit = {
      workspaceId: workspace.id,
      identity: workspace.identity,
      mode,
      controller,
      done: Promise.resolve(),
    };
    this.active.set(workspace.id, run);
    run.done = this.runAudit(workspace, generation, mode, controller.signal, model, modelError)
      .catch((error: unknown) => this.backgroundError(workspace.id, error))
      .finally(() => {
        this.active.delete(workspace.id);
        this.emit(workspace.id);
        this.schedule();
      });
    this.emit(workspace.id);
  }

  private async startManual(
    workspace: ResolvedAuditWorkspace,
    consent: 'static' | 'once' | 'remember' | undefined,
    approvedRevision: string | undefined,
  ) {
    if (this.closed) throw new Error('Instruction Audit is stopping.');
    if (this.active.get(workspace.id)?.mode === 'manual' || this.pendingManual === workspace.id)
      return;
    if (this.hasManual() || this.pendingManual) throw new Error('Another Manual Audit is active.');
    const original = this.state(workspace);
    let model: PreparedAuditModel | undefined;
    let modelError: string | undefined;
    if (consent !== 'static') {
      try {
        model = await this.model(original.settings.manual);
      } catch (error) {
        modelError = errorDetail(error);
      }
    }
    // > An awaited catalog lookup must not admit a second request or apply a stale click.
    if (this.active.get(workspace.id)?.mode === 'manual' || this.pendingManual === workspace.id)
      return;
    if (this.hasManual() || this.pendingManual || this.closed)
      throw new Error('Manual Audit is unavailable.');
    const current = this.state(workspace);
    if (
      current.generation.manual !== original.generation.manual ||
      current.authorizationRevision.manual !== original.authorizationRevision.manual
    )
      throw new Error('Instruction Audit settings changed. Run the audit again.');
    if (model && !model.local) {
      const boundary = this.manualBoundary(model, workspace);
      if (current.grants.manual !== boundary.revision) {
        const pending = this.pendingApproval(workspace);
        const matching =
          pending?.approval.mode === 'manual' && pending.boundaryRevision === boundary.revision;
        if (
          (consent !== 'once' && consent !== 'remember') ||
          !matching ||
          approvedRevision !== pending?.approval.boundary.revision
        ) {
          if (!matching) {
            this.approvals.set(workspace.id, {
              identity: workspace.identity,
              boundaryRevision: boundary.revision,
              expiresAt: this.now() + approvalLifetimeMs,
              approval: { mode: 'manual', boundary: { ...boundary, revision: randomUUID() } },
            });
            this.emit(workspace.id);
          }
          return;
        }
        if (consent === 'remember') {
          this.options.state.update(workspace.id, workspace.identity, (state) => {
            state.authorizationRevision.manual++;
            state.grants.manual = boundary.revision;
          });
        }
      }
    }
    const accepted = this.state(workspace);
    this.approvals.delete(workspace.id);
    this.pendingManual = workspace.id;
    this.emit(workspace.id);
    try {
      const busy =
        this.active.get(workspace.id) ??
        (this.active.size >= this.limits.concurrentRequests
          ? this.active.values().next().value
          : undefined);
      if (busy?.mode === 'continuous') {
        busy.controller.abort(new AutomaticAuditDeferred('Manual Audit is queued.'));
        await busy.done;
      }
      const latest = await this.reloadTarget(workspace);
      const state = this.state(workspace);
      if (
        this.closed ||
        this.active.has(workspace.id) ||
        latest.identity !== workspace.identity ||
        rootRevision(latest) !== rootRevision(workspace) ||
        state.generation.manual !== accepted.generation.manual ||
        state.authorizationRevision.manual !== accepted.authorizationRevision.manual
      )
        throw new Error('Audit scope, authorization or settings changed. Run the audit again.');
      const generation = this.options.state.update(workspace.id, workspace.identity, (next) => {
        next.generation.manual++;
      });
      this.begin(workspace, 'manual', generation, model, modelError);
    } finally {
      this.pendingManual = undefined;
      this.emit(workspace.id);
      this.schedule();
    }
  }

  private manualBoundary(model: PreparedAuditModel, workspace: ResolvedAuditWorkspace) {
    const labels = workspace.roots.map(({ kind, id }) => `${kind} (${id})`);
    return auditProviderBoundary(
      model,
      workspace.id,
      workspace.session
        ? instructionHash(JSON.stringify([workspace.identity, rootRevision(workspace)]))
        : rootRevision(workspace),
      'manual',
      workspace.session
        ? [
            'Selected session: matching file-backed guidance only. No raw conversations, composed prompts, capability metadata, or unverified references.',
            ...labels,
          ]
        : labels,
      workspace.session,
    );
  }

  /** Reconcile approved workspaces at runtime start, before admitting buffered work. */
  start(): void {
    for (const { id, identity } of this.options.state.identities()) {
      if (!this.options.state.workspace(id, identity).settings.enabled) continue;
      this.enrolled.set(id, identity);
      this.workspaceChanged(id);
    }
  }

  workspaceChanged(id?: string): void {
    if (this.closed) return;
    if (id === undefined) {
      for (const enrolled of this.enrolled.keys()) this.monitor.notify(enrolled);
    } else if (this.enrolled.has(id)) this.monitor.notify(id);
  }

  foregroundChanged(): void {
    if (this.closed || !this.enrolled.size) return;
    this.foregroundRevision++;
    void this.checkForeground().then(() => {
      for (const id of this.enrolled.keys()) this.emit(id);
      this.schedule();
    });
  }

  private continuousBoundary(model: PreparedAuditModel, workspace: AuditWorkspace) {
    return auditProviderBoundary(
      model,
      workspace.id,
      rootRevision(workspace),
      'continuous',
      workspace.roots.map(({ kind, id }) => `${kind} (${id})`),
    );
  }

  private unenroll(id: string): void {
    this.monitor.forget(id);
    this.enrolled.delete(id);
    this.observationRevision.delete(id);
    this.observationRetries.delete(id);
    this.schedule();
  }

  private async setContinuous(
    workspace: AuditWorkspace,
    enabled: boolean,
    approvedRevision: string | undefined,
  ): Promise<void> {
    if (this.closed) throw new Error('Instruction Audit is stopping.');
    const original = this.state(workspace);
    if (!enabled) {
      this.options.state.update(workspace.id, workspace.identity, (state) => {
        state.settings.enabled = false;
        state.generation.continuous++;
        state.automatic = { dirty: false };
      });
      if (this.approvals.get(workspace.id)?.approval.mode === 'continuous')
        this.approvals.delete(workspace.id);
      this.abort(workspace, 'continuous');
      this.unenroll(workspace.id);
      this.emit(workspace.id);
      return;
    }
    if (original.settings.enabled) return;
    const model = await this.model(original.settings.continuous);
    const actual = await this.requireWorkspace(workspace.id);
    const current = this.state(workspace);
    if (
      this.closed ||
      actual.identity !== workspace.identity ||
      rootRevision(actual) !== rootRevision(workspace) ||
      current.generation.continuous !== original.generation.continuous ||
      current.authorizationRevision.continuous !== original.authorizationRevision.continuous
    )
      throw new Error('Audit scope, authorization or settings changed. Try again.');
    const boundary = this.continuousBoundary(model, workspace);
    if (!model.local && current.grants.continuous !== boundary.revision) {
      const pending = this.pendingApproval(workspace);
      const matching =
        pending?.approval.mode === 'continuous' && pending.boundaryRevision === boundary.revision;
      if (!matching || approvedRevision !== pending?.approval.boundary.revision) {
        if (!matching) {
          this.approvals.set(workspace.id, {
            identity: workspace.identity,
            boundaryRevision: boundary.revision,
            expiresAt: this.now() + approvalLifetimeMs,
            approval: { mode: 'continuous', boundary: { ...boundary, revision: randomUUID() } },
          });
          this.emit(workspace.id);
        }
        return;
      }
    }
    this.options.state.update(workspace.id, workspace.identity, (state) => {
      if (!model.local && state.grants.continuous !== boundary.revision) {
        state.grants.continuous = boundary.revision;
        state.authorizationRevision.continuous++;
      }
      state.settings.enabled = true;
      state.generation.continuous++;
      state.automatic = { dirty: true };
      state.partial = true;
    });
    this.approvals.delete(workspace.id);
    this.enrolled.set(workspace.id, workspace.identity);
    this.workspaceChanged(workspace.id);
    this.emit(workspace.id);
  }

  private invalidate(id: string): void {
    const identity = this.enrolled.get(id);
    if (!identity || this.closed) return;
    this.observationRevision.set(id, ++this.nextObservationRevision);
    try {
      const state = this.options.state.workspace(id, identity);
      if (!state.automatic.dirty) {
        this.options.state.update(id, identity, (next) => {
          next.automatic.dirty = true;
        });
        this.emit(id);
      }
    } catch (error) {
      this.backgroundError(id, error);
    }
  }

  private observeRevision(id: string): void {
    const identity = this.enrolled.get(id);
    if (this.closed || !identity || this.observations.has(id)) return;
    const revision = this.observationRevision.get(id);
    const work = this.reconcileRevision(id, revision)
      .catch((error: unknown) => {
        if (
          this.closed ||
          this.enrolled.get(id) !== identity ||
          this.observationRevision.get(id) !== revision
        )
          return;
        this.observationRetries.add(id);
        this.backgroundError(id, error);
      })
      .finally(() => {
        this.observations.delete(id);
        if (this.observationRevision.get(id) !== revision && this.enrolled.has(id))
          this.monitor.queue(id);
        this.schedule();
      });
    this.observations.set(id, work);
  }

  private async reconcileRevision(id: string, stamp: number | undefined): Promise<void> {
    const expected = this.enrolled.get(id);
    const workspace = await this.options.workspace(id);
    if (
      this.closed ||
      !expected ||
      this.enrolled.get(id) !== expected ||
      this.observationRevision.get(id) !== stamp
    )
      return;
    if (!workspace) {
      this.monitor.forget(id);
      throw new Error('The selected Paseo workspace is unavailable.');
    }
    if (workspace.identity !== expected) {
      this.unenroll(id);
      return;
    }
    const directories = workspace.roots.map(({ workspace: root }) => root.root);
    const watching = this.options.observeFiles === false || this.monitor.follow(id, directories);
    const inventory = await this.load(workspace);
    const config = this.state(workspace);
    const model = await this.model(config.settings.continuous);
    if (
      this.closed ||
      this.enrolled.get(id) !== expected ||
      this.observationRevision.get(id) !== stamp ||
      this.state(workspace).authorizationRevision.continuous !==
        config.authorizationRevision.continuous ||
      this.state(workspace).generation.continuous !== config.generation.continuous
    )
      return;
    if (
      !model.local &&
      config.grants.continuous !== this.continuousBoundary(model, workspace).revision
    ) {
      this.requireNewContinuousGrant(workspace);
      return;
    }
    const recovered = watching && this.observationRetries.delete(id);
    if (!watching) this.observationRetries.add(id);
    this.options.state.update(id, workspace.identity, (state) => {
      if (!state.settings.enabled) return;
      for (const finding of state.findings)
        if (finding.status !== 'resolved' && staleEvidence(finding, workspace, inventory))
          finding.status = 'stale';
      if (state.snapshotRevision !== inventory.revision) state.partial = true;
      state.automatic.dirty =
        state.automatic.checked?.revision !== inventory.revision ||
        state.automatic.checked?.modelKey !== this.automaticModelKey(workspace, model);
      if (recovered) {
        state.automatic.pause = undefined;
        state.automatic.retryAt = undefined;
      }
      if (!watching) {
        state.automatic.pause = 'Source monitoring is unavailable.';
        state.automatic.retryAt = this.now() + 60_000;
      }
    });
    this.emit(id);
  }

  private schedulingContext() {
    return {
      now: this.now(),
      dispatches: this.options.state.dispatches(),
      limits: this.limits,
      foregroundActive: this.foregroundBusy,
      manualPending: Boolean(this.pendingManual),
    };
  }

  private automaticStatus(
    workspace: AuditWorkspace,
    state: StoredAuditWorkspace,
  ): { phase: AuditStatus['phase']; detail?: string } | undefined {
    if (!state.settings.enabled)
      return state.automatic.pause ? { phase: 'paused', detail: state.automatic.pause } : undefined;
    if (state.automatic.pause && (state.automatic.retryAt ?? Infinity) > this.now())
      return { phase: 'paused', detail: state.automatic.pause };
    if (!state.automatic.dirty)
      return state.automatic.checked?.complete && !state.partial
        ? { phase: 'monitoring' }
        : { phase: 'incomplete', detail: 'Some instruction comparisons were not assessed.' };
    const admission = automaticAuditAdmission({
      ...this.schedulingContext(),
      workspaceId: workspace.id,
    });
    if (admission.kind === 'paused')
      return {
        phase: 'paused',
        detail:
          admission.reason === 'foreground'
            ? 'Foreground work is active.'
            : 'Manual Audit is queued.',
      };
    if (admission.kind === 'deferred' && admission.reason === 'budget')
      return {
        phase: 'budget-limited',
        detail: 'Pending changes will resume when the inference budget renews.',
      };
    return { phase: 'queued' };
  }

  private checkForeground(): Promise<boolean> {
    if (this.foregroundCheck) return this.foregroundCheck;
    this.foregroundCheck = this.readForegroundAdmission()
      .then((allowed) => {
        this.foregroundBusy = !allowed;
        if (!allowed)
          for (const run of this.active.values())
            if (run.mode === 'continuous')
              run.controller.abort(new AutomaticAuditDeferred('Foreground work is active.'));
        return this.foregroundBusy;
      })
      .finally(() => {
        this.foregroundCheck = undefined;
      });
    return this.foregroundCheck;
  }

  private async readForegroundAdmission(): Promise<boolean> {
    while (!this.closed) {
      const revision = this.foregroundRevision;
      const allowed = await this.foregroundAllowed().catch(() => false);
      if (!allowed || revision === this.foregroundRevision) return allowed;
    }
    return false;
  }

  private schedule(at = this.now()): void {
    if (this.closed || (!this.enrolled.size && !this.timer)) return;
    if (!this.enrolled.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.timer && this.timerAt <= at && this.timerAt > this.now()) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        if (this.closed || this.admission) return;
        this.admission = this.admitAutomatic()
          .catch((error: unknown) => {
            this.backgroundError(undefined, error);
            this.schedule(this.now() + 60_000);
          })
          .finally(() => {
            this.admission = undefined;
          });
      },
      Math.min(2_147_483_647, Math.max(0, at - this.now())),
    );
  }

  private async admitAutomatic(): Promise<void> {
    if (this.active.size >= this.limits.concurrentRequests || this.pendingManual) return;
    const parked: number[] = [];
    const ready: string[] = [];
    for (const [id, identity] of this.enrolled) {
      if (this.active.has(id) || this.observations.has(id) || this.monitor.queued(id)) continue;
      const automatic = this.options.state.workspace(id, identity).automatic;
      if (this.observationRetries.has(id)) {
        if ((automatic.retryAt ?? 0) <= this.now()) this.observeRevision(id);
        else parked.push(automatic.retryAt!);
        continue;
      }
      if (!automatic.dirty) continue;
      if (automatic.retryAt && automatic.retryAt > this.now()) parked.push(automatic.retryAt);
      else ready.push(id);
    }
    if (parked.length) this.schedule(Math.min(...parked));
    if (!ready.length || this.closed) return;
    if (await this.checkForeground()) {
      this.schedule(this.now() + 5_000);
      return;
    }
    const selected = selectAutomaticAudit({
      ...this.schedulingContext(),
      workspaceIds: ready,
      afterWorkspaceId: this.afterWorkspaceId,
    });
    if (selected.kind === 'deferred') this.schedule(selected.retryAt);
    if (selected.kind !== 'ready') return;
    const id = selected.workspaceId;
    this.afterWorkspaceId = id;
    const identity = this.enrolled.get(id);
    const workspace = await this.options.workspace(id);
    if (!workspace) {
      this.observeRevision(id);
      return;
    }
    if (workspace.identity !== identity) {
      if (this.enrolled.get(id) === identity) this.unenroll(id);
      return;
    }
    const original = this.state(workspace);
    try {
      if (!original.settings.enabled || !original.automatic.dirty) return;
      const model = await this.model(original.settings.continuous);
      const current = this.state(workspace);
      if (
        this.closed ||
        this.pendingManual ||
        this.active.has(id) ||
        this.observations.has(id) ||
        this.monitor.queued(id) ||
        this.observationRetries.has(id) ||
        this.active.size >= this.limits.concurrentRequests ||
        this.enrolled.get(id) !== identity ||
        !current.settings.enabled ||
        !current.automatic.dirty ||
        current.generation.continuous !== original.generation.continuous ||
        current.authorizationRevision.continuous !== original.authorizationRevision.continuous
      )
        return;
      if (
        !model.local &&
        current.grants.continuous !== this.continuousBoundary(model, workspace).revision
      ) {
        this.requireNewContinuousGrant(workspace);
        return;
      }
      const generation = this.options.state.update(id, workspace.identity, (state) => {
        state.generation.continuous++;
        state.automatic.retryAt = undefined;
        state.automatic.pause = undefined;
      });
      this.begin(workspace, 'continuous', generation, model);
    } catch (error) {
      this.backgroundError(id, error);
    } finally {
      this.schedule();
    }
  }

  private requireNewContinuousGrant(workspace: AuditWorkspace): void {
    this.options.state.update(workspace.id, workspace.identity, (state) => {
      state.settings.enabled = false;
      state.generation.continuous++;
      state.automatic = {
        dirty: true,
        pause: 'The hosted boundary changed. Approve it before enabling Continuous Audit.',
      };
    });
    this.abort(workspace, 'continuous');
    this.unenroll(workspace.id);
    this.emit(workspace.id);
  }

  private backgroundError(id: string | undefined, error: unknown): void {
    const detail = errorDetail(error);
    const identity = id && this.enrolled.get(id);
    if (id && identity && !this.closed) {
      try {
        this.options.state.update(id, identity, (state) => {
          state.automatic.dirty = true;
          state.automatic.pause = detail;
          state.automatic.retryAt = this.now() + 60_000;
        });
      } catch {
        // > A durable state error must not fall through to inference.
        this.unenroll(id);
      }
      this.emit(id);
    }
    void this.options
      .record?.({
        code: 'instruction-audit.background.error',
        component: 'instruction-audit',
        severity: 'warn',
        outcome: 'failure',
        context: { message: detail },
      })
      .catch(() => undefined);
  }

  private async runAudit(
    workspace: ResolvedAuditWorkspace,
    generation: StoredAuditWorkspace,
    mode: AuditMode,
    outerSignal: AbortSignal,
    model?: PreparedAuditModel,
    modelError?: string,
  ) {
    const signal = AbortSignal.any([outerSignal, AbortSignal.timeout(20 * 60_000)]);
    const automatic = mode === 'continuous';
    const limits = automatic
      ? { inputTokens: this.limits.maxInputTokens, outputTokens: this.limits.maxOutputTokens }
      : manualLimits;
    const startedAt = this.now();
    const id = randomUUID();
    let status: RunStatus = 'incomplete';
    let detail =
      modelError ?? (!model ? 'Static checks only. Semantic coverage is incomplete.' : undefined);
    let actual: ResolvedAuditWorkspace | undefined;
    let capture: AuditCatalogCapture | undefined;
    let catalogGap: string | undefined;
    let links: ReadonlyMap<string, string> | undefined;
    let policy: AuditFinding[] = [];
    let inventory: InstructionInventory | undefined;
    let analysis: InstructionAnalysis | undefined;
    let requests = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let verifiedObservation: number | undefined;
    const current = () => {
      const state = this.state(workspace);
      return (
        state.generation[mode] === generation.generation[mode] &&
        state.authorizationRevision[mode] === generation.authorizationRevision[mode] &&
        (!automatic || state.settings.enabled)
      );
    };
    const automaticModelKey = model && this.automaticModelKey(workspace, model);
    try {
      inventory = await this.load({ ...workspace, signal });
      const snapshot = inventory;
      if (this.options.captureCatalog) {
        const scope: CatalogScope = workspace.session
          ? { kind: 'agent', agentId: workspace.session.agentId }
          : { kind: 'workspace', workspaceId: workspace.id };
        try {
          capture = await this.options.captureCatalog(scope, { roots: workspace.roots, inventory });
        } catch {
          catalogGap = 'Catalog capture is currently unavailable for this source scope.';
        }
        signal.throwIfAborted();
      }
      if (workspace.session && !matchesSessionCapture(capture, workspace.session)) {
        capture = undefined;
        throw new Error('The exact session Catalog snapshot is unavailable or has changed.');
      }
      if (
        !workspace.session &&
        capture &&
        (capture.snapshot.scope.kind !== 'workspace' ||
          capture.snapshot.scope.workspaceId !== workspace.id)
      ) {
        capture = undefined;
        catalogGap = 'Catalog capture did not match this workspace.';
      }
      links = auditCatalogLinks(capture, inventory, workspace.roots);
      if (capture && workspace.session)
        policy = auditCatalogPolicy(capture, workspace.session, [
          ...(workspace.policy ?? []),
          ...(workspace.capturedPolicy?.(capture.snapshot) ?? []),
        ]);
      const scopedSources = workspace.session
        ? inventory.sources
            .filter(({ id }) => links?.has(id))
            .map((source): InstructionSource => {
              const harness = capture?.snapshot.session?.harness;
              const role = workspace.role;
              const excluded =
                (harness &&
                  source.scope.harnesses?.length &&
                  !source.scope.harnesses.includes(harness)) ||
                (role && source.scope.actors?.length && !source.scope.actors.includes(role));
              return excluded ? { ...source, applicability: 'excluded' } : source;
            })
        : inventory.sources;
      const analysisInventory = workspace.session
        ? {
            ...inventory,
            complete: inventory.complete && scopedSources.length === inventory.sources.length,
            sources: scopedSources,
          }
        : inventory;
      const checked = generation.automatic.checked;
      const previous = generation.findings
        .filter(
          ({ status, category, evidence }) =>
            status !== 'resolved' &&
            (!automatic || category === 'contradiction') &&
            evidence.every((entry) => hasEvidenceRoot(workspace, entry)),
        )
        .map(({ id, category, explanation, evidence }) => ({
          id,
          category,
          explanation,
          evidence,
        }));
      const sourceHashes = sourceFingerprints(inventory);
      const changedSourceIds =
        automatic && checked?.complete && checked.modelKey === automaticModelKey
          ? new Set([
              ...sourceHashes
                .filter(
                  ({ id, hash }) => checked.sources.find((item) => item.id === id)?.hash !== hash,
                )
                .map(({ id }) => id),
              ...checked.sources
                .filter(({ id }) => !sourceHashes.some((source) => source.id === id))
                .map(({ id }) => id),
            ])
          : undefined;
      const checkpointKey =
        automatic &&
        instructionHash(
          JSON.stringify([
            automaticModelKey,
            workspace.identity,
            snapshot.revision,
            generation.authorizationRevision.continuous,
            limits,
            checked,
            previous,
          ]),
        );
      const cache =
        checkpointKey && generation.automatic.checkpoint?.key === checkpointKey
          ? generation.automatic.checkpoint.batches
          : {};
      let facts: InstructionAuditFacts | undefined;
      if (!automatic) {
        const fileFacts = await verifyInstructionFacts(
          analysisInventory,
          workspace.roots,
          workspace.session ? undefined : this.options.tools,
          signal,
        );
        if (capture && workspace.session) {
          const sessionFacts = auditSessionFacts(
            capture,
            analysisInventory,
            links,
            workspace.session,
            workspace.role,
          );
          facts = {
            assessments: {
              ...fileFacts.assessments,
              ...sessionFacts.assessments,
              ...(workspace.policy?.some(({ expectation }) => expectation === 'required') && {
                'missing-capability': 'partial' as const,
              }),
              ...(workspace.policy?.some(({ expectation }) => expectation === 'forbidden') && {
                'unexpected-exposure': 'partial' as const,
              }),
            },
            findings: [...fileFacts.findings, ...sessionFacts.findings],
          };
        } else facts = fileFacts;
      }
      const analysisOptions: Parameters<typeof analyzeInstructions>[0] = {
        inventory: analysisInventory,
        facts,
        ...(workspace.session && {
          semanticSourceIds: sessionSemanticSourceIds(analysisInventory, links),
        }),
        previous,
        changedSourceIds,
        conflictOnly: automatic,
        ...(automatic && {
          maxPromptBytes: automaticPromptBytes(
            Math.min(limits.inputTokens, model?.inputCeiling ?? Infinity),
          ),
        }),
        ...(checkpointKey && {
          checkpoint: {
            read: (key) => cache[key],
            write: (key, value) => {
              if (cache[key]) return;
              signal.throwIfAborted();
              if (!current()) throw new Error('Audit authorization or settings changed.');
              cache[key] = value;
              this.options.state.update(workspace.id, workspace.identity, (state) => {
                state.automatic.checkpoint = { key: checkpointKey, batches: cache };
              });
            },
          },
        }),
        ...(model && {
          complete: async (request, callSignal) => {
            signal.throwIfAborted();
            if (!current()) throw new Error('Audit authorization or settings changed.');
            const prepared = await this.model(generation.settings[mode]);
            const foregroundRevision = this.foregroundRevision;
            if (automatic) await this.checkForeground();
            const latest = await this.reloadTarget(workspace);
            if (
              latest.identity !== workspace.identity ||
              rootRevision(latest) !== rootRevision(workspace)
            )
              throw new Error('The authorized source scope changed during Instruction Audit.');
            signal.throwIfAborted();
            if (automatic && this.foregroundRevision !== foregroundRevision)
              throw new AutomaticAuditDeferred('Foreground admission changed.');
            if (!current() || prepared.identity !== model.identity)
              throw new Error('Audit authorization or provider changed.');
            if (
              workspace.session &&
              (!matchesSessionCapture(capture, latest.session) ||
                this.manualBoundary(prepared, latest).revision !==
                  this.manualBoundary(model, workspace).revision)
            )
              throw new Error('The selected session or authorized provider boundary changed.');
            if (
              automatic &&
              !prepared.local &&
              this.state(workspace).grants.continuous !==
                this.continuousBoundary(prepared, latest).revision
            )
              throw new Error('Recurring authorization is no longer valid.');
            const dispatchId = automatic ? this.chargeAutomatic(workspace.id) : undefined;
            requests++;
            const result = await prepared.complete(request, callSignal, limits);
            const usage = result.usage;
            if (usage) {
              inputTokens += usage.inputTokens;
              outputTokens += usage.outputTokens;
              if (dispatchId)
                this.options.state.updateDispatches((entries) =>
                  entries.map((entry) =>
                    entry.id === dispatchId
                      ? {
                          ...entry,
                          usage: { input: usage.inputTokens, output: usage.outputTokens },
                        }
                      : entry,
                  ),
                );
            }
            return result.output;
          },
        }),
        maxRequests: manualMaxRequests,
        signal,
      };
      analysis = await this.analyze(analysisOptions);
      signal.throwIfAborted();
      status = analysis.complete && inventory.complete && model ? 'complete' : 'incomplete';
      if (status === 'incomplete' && !detail)
        detail = 'Some instruction comparisons were not assessed.';
      if (model && (await this.model(generation.settings[mode])).identity !== model.identity)
        status = 'outdated';
      actual = await this.reloadTarget(workspace);
      verifiedObservation = this.observationRevision.get(workspace.id);
      const verified = await this.load({ ...actual, signal });
      if (
        !current() ||
        actual.identity !== workspace.identity ||
        (workspace.session && !matchesSessionCapture(capture, actual.session)) ||
        rootRevision(actual) !== rootRevision(workspace) ||
        verified.revision !== inventory.revision ||
        this.observationRevision.get(workspace.id) !== verifiedObservation
      )
        status = 'outdated';
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error;
      if (automatic && reason instanceof AutomaticAuditDeferred && current()) {
        this.options.state.update(workspace.id, workspace.identity, (state) => {
          state.automatic.retryAt = reason.retryAt;
        });
        void this.options
          .record?.({
            code: 'instruction-audit.run.deferred',
            component: 'instruction-audit',
            severity: 'info',
            outcome: 'incomplete',
            operation: mode,
            operationId: id,
            durationMs: this.now() - startedAt,
            context: {
              requestCount: requests,
              usage: { input: inputTokens, output: outputTokens },
            },
          })
          .catch(() => undefined);
        return;
      }
      detail = errorDetail(error);
      status = signal.aborted ? 'cancelled' : 'failed';
    }
    const evidence =
      inventory && analysis
        ? analysis.findings.flatMap((finding) => {
            const result = storedFinding(
              finding,
              inventory!,
              workspace,
              mode,
              model,
              links,
              capture,
            );
            return result ? [result] : [];
          })
        : [];
    if (!actual) {
      try {
        actual = await this.reloadTarget(workspace);
      } catch {
        /* > An inaccessible workspace has no publishable current result. */
      }
    }
    if (actual?.identity === workspace.identity) {
      if (signal.aborted) status = 'cancelled';
      // > No awaited operation separates this fence from the synchronous publication transaction.
      if (
        (!current() ||
          rootRevision(actual) !== rootRevision(workspace) ||
          ((status === 'complete' || status === 'incomplete') &&
            this.observationRevision.get(workspace.id) !== verifiedObservation)) &&
        status !== 'cancelled'
      )
        status = 'outdated';
      const authoritative = status === 'complete' || status === 'incomplete';
      const catalog = auditCatalogReference(capture);
      const report: StoredAuditReport = {
        id,
        startedAt,
        finishedAt: this.now(),
        mode,
        status,
        model: model?.label ?? null,
        detail,
        catalog,
        coverage: [
          ...(catalogGap
            ? [{ category: 'Catalog', status: 'not-assessed' as const, detail: catalogGap }]
            : []),
          ...(workspace.session ? (capture?.snapshot.coverage ?? []) : [])
            .filter(
              ({ claim }) =>
                claim === 'discovered' ||
                claim === 'active' ||
                claim === 'exposed' ||
                claim === 'executable' ||
                claim === 'registered' ||
                claim === 'loaded',
            )
            .slice(0, 80)
            .map(({ category, claim, domain, state, reason }) => ({
              category: `Catalog ${category} · ${claim}`,
              status:
                state === 'complete'
                  ? ('assessed' as const)
                  : state === 'partial'
                    ? ('partial' as const)
                    : ('not-assessed' as const),
              detail: sanitizeEvaluationText(
                `${domain}. ${reason ?? 'Verified in the declared discovery domain.'}`,
              ),
            })),
          ...(analysis?.coverage ?? []).map(({ category, state, reason }) => ({
            category,
            status: state,
            detail: reason ?? 'Verified within the declared audit scope.',
          })),
          ...(automatic ? [] : (inventory?.sources ?? []))
            .filter(({ text }) => instructionWordCount(text) > instructionResourceWarningWords)
            .map(({ rootId, path }) => ({
              category: `${rootId}/${path}`,
              status: 'assessed' as const,
              detail: `Static size warning. This instruction file exceeds ${instructionResourceWarningWords} words.`,
            })),
          ...(inventory?.coverage ?? []).map((source) => ({
            category: `${source.rootId}/${source.path}`,
            status:
              source.state === 'discovered' && source.applicability !== 'unknown'
                ? ('assessed' as const)
                : ('not-assessed' as const),
            detail:
              source.reason ??
              `${source.state}; applicability ${source.applicability}; observed loading ${source.observedLoaded ? 'yes' : 'unknown'}.`,
          })),
        ],
        findings: [
          ...evidence.map((finding) => auditFindingSchema.parse(finding)),
          ...(authoritative ? policy.map((finding) => ({ ...finding, catalog })) : []),
        ],
        evidence: evidence.flatMap(({ evidence }) => evidence),
      };
      try {
        this.options.state.update(workspace.id, workspace.identity, (state) => {
          state.reports = this.keepRecentReports([report, ...state.reports]);
          if (automatic && current()) {
            if (authoritative && inventory && automaticModelKey) {
              state.automatic = {
                dirty: false,
                checked: {
                  revision: inventory.revision,
                  modelKey: automaticModelKey,
                  complete: status === 'complete',
                  sources: sourceFingerprints(inventory),
                },
              };
            } else if (status === 'failed' || (!this.closed && status === 'cancelled')) {
              state.automatic.retryAt = this.now() + 60_000;
              state.automatic.pause =
                detail ?? 'Automatic analysis did not finish. Retrying later.';
            }
          }
          if (!authoritative || !inventory || !analysis) return;
          this.publish(state, workspace, inventory, analysis, evidence, model, mode);
          state.baseline =
            status === 'complete' ||
            (state.baseline && state.snapshotRevision === inventory.revision);
          state.snapshotRevision = inventory.revision;
          state.partial = !state.baseline;
        });
      } catch {
        status = 'failed';
        throw new Error('Could not commit the audit result.');
      }
    }
    const outcome =
      status === 'complete'
        ? 'success'
        : status === 'cancelled'
          ? 'cancelled'
          : status === 'failed'
            ? 'failure'
            : 'incomplete';
    await this.options
      .record?.({
        code: `instruction-audit.run.${status}`,
        component: 'instruction-audit',
        severity: outcome === 'failure' ? 'warn' : 'info',
        outcome,
        operation: mode,
        operationId: id,
        durationMs: this.now() - startedAt,
        context: { requestCount: requests, usage: { input: inputTokens, output: outputTokens } },
      })
      .catch(() => undefined);
  }

  private automaticModelKey(workspace: AuditWorkspace, model: PreparedAuditModel): string {
    return instructionHash(
      JSON.stringify([instructionAnalyzerVersion, rootRevision(workspace), model.identity]),
    );
  }

  private chargeAutomatic(workspaceId: string): string {
    const context = this.schedulingContext();
    const admission = automaticAuditAdmission({ ...context, workspaceId });
    if (admission.kind === 'deferred')
      throw new AutomaticAuditDeferred(
        'Automatic inference is waiting for its next dispatch window.',
        admission.retryAt,
      );
    if (admission.kind === 'paused')
      throw new AutomaticAuditDeferred('Automatic inference is paused.');
    const id = randomUUID();
    this.options.state.updateDispatches((entries) => [
      ...pruneAutomaticAuditDispatches(entries, context.now, this.limits),
      { id, workspaceId, dispatchedAt: context.now },
    ]);
    return id;
  }

  private keepRecentReports(reports: StoredAuditReport[]): StoredAuditReport[] {
    const pinned = (['manual', 'continuous'] as const).flatMap((mode) => {
      const last = reports.find((report) => report.mode === mode);
      const full = reports.find((report) => report.mode === mode && report.status === 'complete');
      return [last, full].filter((report): report is StoredAuditReport => Boolean(report));
    });
    const kept = new Set(pinned);
    for (const item of reports) {
      if (kept.size >= reportLimit) break;
      kept.add(item);
    }
    return reports.filter((report) => kept.has(report));
  }

  private publish(
    state: StoredAuditWorkspace,
    workspace: AuditWorkspace,
    inventory: InstructionInventory,
    analysis: InstructionAnalysis,
    evidence: StoredAuditFinding[],
    model: PreparedAuditModel | undefined,
    mode: AuditMode,
  ) {
    const old = new Map(state.findings.map((finding) => [finding.id, finding]));
    for (const finding of evidence) {
      const previous = old.get(finding.id);
      if (previous?.status === 'disputed' && !staleEvidence(previous, workspace, inventory))
        finding.status = 'disputed';
    }
    const currentIds = new Set(evidence.map(({ id }) => id));
    const resolved = new Set(analysis.resolutions);
    const prior = state.findings.filter(({ id }) => !currentIds.has(id));
    for (const finding of prior) {
      if (
        finding.status === 'resolved' ||
        (mode === 'continuous' && finding.category !== 'contradiction')
      )
        continue;
      const removed =
        inventory.complete &&
        finding.evidence.some(
          (entry) =>
            hasEvidenceRoot(workspace, entry) &&
            !inventory.sources.some(({ id }) => id === entry.sourceId),
        );
      if (analysis.complete && (removed || resolved.has(finding.id))) {
        finding.status =
          !removed &&
          (finding.modelIdentity ?? finding.lastModel) !== (model?.identity ?? model?.label) &&
          !staleEvidence(finding, workspace, inventory)
            ? 'disputed'
            : 'resolved';
      } else if (staleEvidence(finding, workspace, inventory)) finding.status = 'stale';
    }
    state.findings = [...evidence, ...prior];
  }
}
