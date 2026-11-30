import { randomUUID } from 'node:crypto';
import { MODEL_ALIASES } from '@ltcook/model-contracts';
import type { DiagnosticEvent } from '../../diagnostics/telemetry.js';
import { sanitizeEvaluationText } from '../../evals/diagnostics.js';
import { reasoningOptions, resolveModel } from '../../models/aliases.js';
import {
  auditFindingSchema,
  auditReportSchema,
  type AuditCommand,
  type AuditMode,
  type AuditModel,
  type AuditReport,
  type AuditStatus,
} from '../../paseo-plugin/shared/instruction-audit.js';
import {
  analyzeInstructions,
  type InstructionAnalysis,
  type InstructionFinding,
} from './analyzer.js';
import {
  auditProviderBoundary,
  prepareAuditModel,
  type AuditInferenceLimits,
  type PreparedAuditModel,
} from './authorization.js';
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
import {
  InstructionAuditState,
  type StoredAuditEvidence,
  type StoredAuditFinding,
  type StoredAuditReport,
  type StoredAuditWorkspace,
} from './state.js';

export interface AuditWorkspace {
  id: string;
  identity: string;
  roots: InstructionRoot[];
  seeds?: InstructionSeed[];
  observations?: InstructionObservation[];
  unavailable?: InstructionCoverage[];
}

interface AuditOptions {
  state: InstructionAuditState;
  workspace(id: string): Promise<AuditWorkspace | undefined>;
  environment: NodeJS.ProcessEnv;
  tools?: ReadonlySet<string>;
  model?: (config: AuditModel) => Promise<PreparedAuditModel>;
  inventory?: typeof collectInstructionInventory;
  analyze?: typeof analyzeInstructions;
  record?(event: DiagnosticEvent): Promise<void>;
  now?: () => number;
}

type AuditApproval = NonNullable<AuditStatus['approval']>;
type RunStatus = AuditReport['status'];

interface PendingAuditApproval {
  identity: string;
  boundaryRevision: string;
  expiresAt: number;
  approval: AuditApproval;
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

function storedFinding(
  finding: InstructionFinding,
  inventory: InstructionInventory,
  workspace: AuditWorkspace,
  mode: AuditMode,
  model: string | null,
): StoredAuditFinding | undefined {
  const sourcesById = new Map(inventory.sources.map((source) => [source.id, source]));
  const evidence: StoredAuditEvidence[] = [];
  for (const { sourceId, anchor } of finding.evidence) {
    const source = sourcesById.get(sourceId);
    const root = workspace.roots.find(({ id }) => id === source?.rootId);
    if (!source || !root) return;
    evidence.push(findingEvidence(source, anchor, root.workspace.cacheIdentity));
  }
  const contradiction = finding.category === 'contradiction';
  return {
    id: finding.id,
    category: finding.category,
    confidence: contradiction ? (finding.confirmed ? 'confirmed' : 'potential') : 'advisory',
    explanation: sanitizeEvaluationText(finding.explanation),
    status: 'active',
    evidence,
    sources: evidence.map(({ id, path, anchor }) => ({
      id,
      label: `${path}:${anchor.startLine}–${anchor.endLine}`,
    })),
    lastMode: mode,
    lastModel: model,
  };
}

function staleEvidence(finding: StoredAuditFinding, inventory: InstructionInventory): boolean {
  return finding.evidence.some((evidence) => {
    const source = inventory.sources.find(({ id }) => id === evidence.sourceId);
    return (
      !source ||
      source.hash !== evidence.anchor.fileHash ||
      sourceScopeHash(source) !== evidence.scopeHash
    );
  });
}

/** Owns user-triggered runs, immutable snapshots and verified findings for the single LTCook runtime. */
export class InstructionAuditService {
  private active?: ActiveAudit;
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

  async command(command: AuditCommand): Promise<AuditStatus> {
    const workspace = await this.requireWorkspace(command.workspaceId);
    switch (command.action) {
      case 'configure': {
        const selected = this.choices.find(({ model }) => model === command.model.model);
        if (!selected?.reasoning.includes(command.model.reasoning))
          throw new Error('The selected audit model or reasoning is unavailable.');
        this.options.state.update(workspace.id, workspace.identity, (state) => {
          state.settings[command.mode] = command.model;
          state.generation[command.mode]++;
        });
        if (this.approvals.get(workspace.id)?.approval.mode === command.mode)
          this.approvals.delete(workspace.id);
        this.abort(workspace, command.mode);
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
          if (command.mode === 'continuous') state.settings.enabled = false;
        });
        if (this.approvals.get(workspace.id)?.approval.mode === command.mode)
          this.approvals.delete(workspace.id);
        this.abort(workspace, command.mode);
        this.emit(workspace.id);
        break;
      case 'continuous':
        if (command.enabled) throw new Error('Continuous Audit is unavailable in this build.');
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

  async report(id: string, runId: string): Promise<AuditReport | null> {
    const workspace = await this.requireWorkspace(id);
    const stored = this.state(workspace).reports.find((report) => report.id === runId);
    return stored ? auditReportSchema.parse(stored) : null;
  }

  async source(id: string, evidenceId: string) {
    const workspace = await this.requireWorkspace(id);
    const state = this.state(workspace);
    const item = [...state.findings, ...state.reports]
      .flatMap(({ evidence }) => evidence)
      .find(({ id }) => id === evidenceId);
    const root = workspace.roots.find(({ id }) => id === item?.rootId);
    if (!root || !item || item.rootIdentity !== root.workspace.cacheIdentity) return null;
    const target = await verifyInstructionLocation(root.workspace, item.path, item.anchor);
    if (!target) return null;
    const latest = await this.requireWorkspace(id);
    const currentRoot = latest.roots.find(({ id }) => id === item.rootId);
    if (
      latest.identity !== workspace.identity ||
      !currentRoot ||
      currentRoot.workspace.root !== root.workspace.root ||
      currentRoot.workspace.cacheIdentity !== item.rootIdentity
    )
      return null;
    return { workspaceId: id, ...target };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.active?.controller.abort();
    await this.active?.done;
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }

  private async requireWorkspace(id: string): Promise<AuditWorkspace> {
    const workspace = await this.options.workspace(id);
    if (!workspace || !workspace.roots.some(({ kind }) => kind === 'workspace'))
      throw new Error('The selected Paseo workspace is unavailable.');
    return workspace;
  }

  private state(workspace: AuditWorkspace) {
    return this.options.state.workspace(workspace.id, workspace.identity);
  }

  private snapshot(workspace: AuditWorkspace): AuditStatus {
    const state = this.state(workspace);
    const running =
      this.active?.workspaceId === workspace.id && this.active.identity === workspace.identity;
    const approval = this.pendingApproval(workspace);
    const latest = state.reports.find(({ mode }) => mode === 'manual');
    const full = state.reports.find(
      ({ mode, status }) => mode === 'manual' && status === 'complete',
    );
    const info = (report: StoredAuditReport | undefined) =>
      report ? { id: report.id, finishedAt: report.finishedAt } : null;
    const conflicts = state.findings
      .filter(({ category, status }) => category === 'contradiction' && status !== 'resolved')
      .map((finding) => auditFindingSchema.parse(finding));
    const phase = running
      ? 'auditing'
      : latest?.status === 'failed'
        ? 'error'
        : state.partial || latest?.status === 'incomplete'
          ? 'incomplete'
          : 'idle';
    return {
      workspaceId: workspace.id,
      settings: state.settings,
      continuousAvailable: false,
      phase,
      manualRunning: running,
      conflictCount: conflicts.length || state.baseline ? conflicts.length : null,
      partial: state.partial,
      conflicts,
      detail: latest?.detail,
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

  private activeIn(workspace: AuditWorkspace): boolean {
    const run = this.active;
    return run?.workspaceId === workspace.id && run.identity === workspace.identity;
  }

  private abort(workspace: AuditWorkspace, mode: AuditMode) {
    const active = this.active;
    if (
      active?.workspaceId === workspace.id &&
      active.identity === workspace.identity &&
      active.mode === mode
    )
      active.controller.abort();
  }

  private async startManual(
    workspace: AuditWorkspace,
    consent: 'static' | 'once' | 'remember' | undefined,
    approvedRevision: string | undefined,
  ) {
    if (this.closed) throw new Error('Instruction Audit is stopping.');
    if (this.activeIn(workspace)) return;
    if (this.active) throw new Error('Another Manual Audit is active.');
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
    if (this.activeIn(workspace)) return;
    if (this.active || this.closed) throw new Error('Manual Audit is unavailable.');
    const current = this.state(workspace);
    if (
      current.generation.manual !== original.generation.manual ||
      current.authorizationRevision.manual !== original.authorizationRevision.manual
    )
      throw new Error('Instruction Audit settings changed. Run the audit again.');
    if (model && !model.local) {
      const boundary = auditProviderBoundary(
        model,
        workspace.id,
        rootRevision(workspace),
        'manual',
        workspace.roots.map(({ kind, id }) => `${kind} (${id})`),
      );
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
    this.approvals.delete(workspace.id);
    const generation = this.options.state.update(workspace.id, workspace.identity, (state) => {
      state.generation.manual++;
    });
    const controller = new AbortController();
    const run: ActiveAudit = {
      workspaceId: workspace.id,
      identity: workspace.identity,
      mode: 'manual',
      controller,
      done: Promise.resolve(),
    };
    this.active = run;
    run.done = this.runManual(workspace, generation, controller.signal, model, modelError).finally(
      () => {
        if (this.active === run) this.active = undefined;
        this.emit(workspace.id);
      },
    );
    this.emit(workspace.id);
  }

  private async runManual(
    workspace: AuditWorkspace,
    generation: StoredAuditWorkspace,
    outerSignal: AbortSignal,
    model?: PreparedAuditModel,
    modelError?: string,
  ) {
    const signal = AbortSignal.any([outerSignal, AbortSignal.timeout(20 * 60_000)]);
    const startedAt = this.now();
    const id = randomUUID();
    let status: RunStatus = 'incomplete';
    let detail =
      modelError ?? (!model ? 'Static checks only. Semantic coverage is incomplete.' : undefined);
    let actual: AuditWorkspace | undefined;
    let inventory: InstructionInventory | undefined;
    let analysis: InstructionAnalysis | undefined;
    let requests = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    const current = () => {
      const state = this.state(workspace);
      return (
        state.generation.manual === generation.generation.manual &&
        state.authorizationRevision.manual === generation.authorizationRevision.manual
      );
    };
    try {
      inventory = await this.load({ ...workspace, signal });
      const previous = generation.findings
        .filter(({ status }) => status !== 'resolved')
        .map(({ id, category, explanation, evidence }) => ({
          id,
          category,
          explanation,
          evidence,
        }));
      analysis = await this.analyze({
        inventory,
        previous,
        facts: await verifyInstructionFacts(inventory, workspace.roots, this.options.tools, signal),
        ...(model && {
          complete: async (request, callSignal) => {
            signal.throwIfAborted();
            if (!current()) throw new Error('Audit authorization or settings changed.');
            const latest = await this.requireWorkspace(workspace.id);
            if (
              latest.identity !== workspace.identity ||
              rootRevision(latest) !== rootRevision(workspace)
            )
              throw new Error('The authorized source scope changed during Instruction Audit.');
            const prepared = await this.model(generation.settings.manual);
            signal.throwIfAborted();
            if (!current() || prepared.identity !== model.identity)
              throw new Error('Audit authorization or provider changed.');
            requests++;
            const result = await prepared.complete(request, callSignal, manualLimits);
            inputTokens += result.usage?.inputTokens ?? 0;
            outputTokens += result.usage?.outputTokens ?? 0;
            return result.output;
          },
        }),
        maxRequests: manualMaxRequests,
        signal,
      });
      signal.throwIfAborted();
      status = analysis.complete && inventory.complete && model ? 'complete' : 'incomplete';
      if (model && (await this.model(generation.settings.manual)).identity !== model.identity)
        status = 'outdated';
      actual = await this.requireWorkspace(workspace.id);
      const verified = await this.load({ ...actual, signal });
      if (
        !current() ||
        actual.identity !== workspace.identity ||
        rootRevision(actual) !== rootRevision(workspace) ||
        verified.revision !== inventory.revision
      )
        status = 'outdated';
    } catch (error) {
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
              'manual',
              model?.label ?? null,
            );
            return result ? [result] : [];
          })
        : [];
    if (!actual) {
      try {
        actual = await this.options.workspace(workspace.id);
      } catch {
        /* > An inaccessible workspace has no publishable current result. */
      }
    }
    if (actual?.identity === workspace.identity) {
      if (signal.aborted) status = 'cancelled';
      if (
        (!current() || rootRevision(actual) !== rootRevision(workspace)) &&
        status !== 'cancelled'
      )
        status = 'outdated';
      const authoritative = status === 'complete' || status === 'incomplete';
      const report: StoredAuditReport = {
        id,
        startedAt,
        finishedAt: this.now(),
        mode: 'manual',
        status,
        model: model?.label ?? null,
        detail,
        coverage: [
          ...(analysis?.coverage ?? []).map(({ category, state, reason }) => ({
            category,
            status: state,
            detail: reason ?? 'Verified within the declared audit scope.',
          })),
          ...(inventory?.sources ?? [])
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
        findings: evidence.map((finding) => auditFindingSchema.parse(finding)),
        evidence: evidence.flatMap(({ evidence }) => evidence),
      };
      try {
        this.options.state.update(workspace.id, workspace.identity, (state) => {
          const reports = [report, ...state.reports];
          const kept = reports.slice(0, reportLimit);
          const lastFull = reports.find(
            ({ mode, status }) => mode === 'manual' && status === 'complete',
          );
          if (lastFull && !kept.includes(lastFull)) kept[kept.length - 1] = lastFull;
          state.reports = kept;
          if (!authoritative || !inventory || !analysis) return;
          this.publish(state, inventory, analysis, evidence, model?.label ?? null);
          state.baseline =
            status === 'complete' ||
            (state.baseline && state.snapshotRevision === inventory.revision);
          state.snapshotRevision = inventory.revision;
          state.partial = status !== 'complete';
        });
      } catch {
        status = 'failed';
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
        operation: 'manual',
        operationId: id,
        durationMs: this.now() - startedAt,
        context: { requestCount: requests, inputTokens, outputTokens },
      })
      .catch(() => undefined);
  }

  private publish(
    state: StoredAuditWorkspace,
    inventory: InstructionInventory,
    analysis: InstructionAnalysis,
    evidence: StoredAuditFinding[],
    model: string | null,
  ) {
    const currentIds = new Set(evidence.map(({ id }) => id));
    const resolved = new Set(analysis.resolutions);
    const prior = state.findings.filter(({ id }) => !currentIds.has(id));
    for (const finding of prior) {
      if (finding.status === 'resolved') continue;
      if (resolved.has(finding.id) && analysis.complete) {
        finding.status =
          finding.lastMode === 'manual' &&
          finding.lastModel !== model &&
          !staleEvidence(finding, inventory)
            ? 'disputed'
            : 'resolved';
      } else if (staleEvidence(finding, inventory)) finding.status = 'stale';
    }
    state.findings = [...evidence, ...prior];
  }
}
