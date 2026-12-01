import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { sanitizeEvaluationText } from '../evals/diagnostics.js';
import {
  hasRecentTimelineWindow,
  recordFinding,
  recordTimelineWindow,
  recoverFinding,
  type DiagnosticFinding,
  type TimelineWindow,
} from './bugscan-findings.js';

const minute = 60_000;
const thresholdWindowMs = 30 * minute;
const failureThreshold = 3;
const dayMs = 24 * 60 * minute;
const maxLineBytes = 256 * 1024;
const maxRecentEvidence = 2_048;
const maxEpisodes = 128;
const recordText = z.string().min(1).max(4096);
const sourceRevision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const eventSchema = z.object({
  eventId: z.string().min(1).max(128),
  timestamp: z.string(),
  code: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
  component: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
  severity: z.enum(['info', 'warn', 'error', 'critical']),
  outcome: z
    .enum(['success', 'failure', 'cancelled', 'blocked', 'incomplete', 'degraded'])
    .optional(),
  operationId: z.string().min(1).max(128).optional(),
  operation: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/)
    .optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  source: z.enum(['ltcook', 'paseo']).optional(),
  buildIdentity: z
    .string()
    .regex(/^(?:source:[a-f0-9]{40}|[a-z0-9-]+:[a-f0-9]{64})$/)
    .optional(),
  sourceRevision: sourceRevision.optional(),
  message: z.string().optional(),
  cause: z.unknown().optional(),
  context: z
    .object({
      workspaceId: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      sessionId: z.string().min(1).max(128).optional(),
      progressDeadlineMs: z.number().int().positive().optional(),
      elapsedMs: z.number().int().nonnegative().optional(),
      generation: z
        .string()
        .regex(/^[a-z0-9_-]{1,128}$/i)
        .optional(),
      deliberateFailure: z.boolean().optional(),
      dependencyOutage: z.boolean().optional(),
      assetCheck: z.literal('current').optional(),
      reportedBytes: z.number().int().positive().max(100_000_000).optional(),
      limitBytes: z.number().int().nonnegative().max(100_000_000).optional(),
      paseoWorkspaceId: z.string().min(1).max(128).optional(),
      producerId: z.uuid().optional(),
      windowStartedAt: z.number().int().nonnegative().optional(),
      requestCount: z.number().int().nonnegative().max(1_000_000).optional(),
      slowCount: z.number().int().nonnegative().max(1_000_000).optional(),
      complete: z.boolean().optional(),
    })
    .optional(),
});

type DiagnosticInput = z.infer<typeof eventSchema>;

export type BugScanEvidence = Pick<
  DiagnosticInput,
  | 'eventId'
  | 'code'
  | 'component'
  | 'severity'
  | 'outcome'
  | 'buildIdentity'
  | 'sourceRevision'
  | 'source'
  | 'operation'
  | 'durationMs'
> & {
  receivedAt: number;
  operationId: string;
  workspaceId?: string;
  sourceUnavailable?: boolean;
  progressDeadlineMs?: number;
  generation?: string;
  message?: string;
  cause?: string;
};

const remedySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('proper-fix'),
    description: recordText,
    acceptanceCriteria: z.array(recordText).min(1).max(16),
  }),
  z.object({
    kind: z.literal('workaround'),
    description: recordText,
    acceptanceCriteria: z.array(recordText).min(1).max(16),
    limitations: recordText,
    removalConditions: recordText,
    longTermRemedy: recordText,
  }),
  z.object({
    kind: z.literal('operational'),
    description: recordText,
    acceptanceCriteria: z.array(recordText).min(1).max(16),
  }),
]);

const findingSchema = z.object({
  groupIds: z.array(z.string().min(1).max(128)).min(1).max(64),
  confidence: z.enum(['demonstrated', 'hypothesis']),
  violatedExpectation: recordText,
  mechanism: recordText,
  cause: recordText,
  contributingConditions: z.array(recordText).max(32),
  evidence: z.array(recordText).min(1).max(32),
  repairPaths: z
    .array(
      z
        .string()
        .min(1)
        .max(1024)
        .refine(
          (value) =>
            !/[\\:\u0000-\u001f\u007f]/u.test(value) &&
            value.split('/').every((part) => part && part !== '.' && part !== '..'),
        ),
    )
    .max(64)
    .optional(),
  remedy: remedySchema.optional(),
  technicalDebt: z
    .array(
      z.object({
        problem: recordText,
        decision: z.enum(['immediate', 'deferred']),
        rationale: recordText,
      }),
    )
    .max(32),
});

export const bugScanFindingsSchema = z.object({ findings: z.array(findingSchema).max(64) });
export type BugScanFinding = z.infer<typeof findingSchema>;

export interface BugScanGroup {
  id: string;
  component: string;
  buildIdentity?: string;
  sourceRevision?: string;
  sourceBlocker?: string;
  evidence: BugScanEvidence[];
}

export interface BugScanRequest {
  huntId: string;
  requestId: string;
  scope: string;
  phase: 'investigate' | 'consolidate' | 'failure-report';
  role: 'coordinator' | 'investigator';
  workerSlot?: 0 | 1 | 2;
  groups: BugScanGroup[];
  findings: BugScanFinding[];
  failure?: string;
}

export interface BugScanHunt {
  id: string;
  scope: string;
  createdAt: number;
  automatic: boolean;
  automaticKey?: string;
  startedAt?: number;
  automaticStartedAt?: number;
  status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'blocked'
    | 'failed'
    | 'paused'
    | 'budget-exhausted'
    | 'recovered-before-investigation';
  groups: BugScanGroup[];
  findings: BugScanFinding[];
  checkpoints: Record<string, BugScanFinding[]>;
  elapsedMs: number;
  retry?: number;
  failure?: string;
  failureReport?: string;
}

type ScopedEvidence = { scope: string; evidence: BugScanEvidence; episodeHuntId?: string };
type FailureEpisode = { huntId: string; lastAt: number; immediate: boolean };

export interface BugScanState {
  cursor: { fileIdentity: string; offset: number; discarding: boolean } | null;
  pending: ScopedEvidence[];
  hunts: BugScanHunt[];
  observations?: ScopedEvidence[];
  episodes?: Record<string, FailureEpisode>;
  lastSuccessfulIntake?: number;
  paseoLastObservedAt?: number;
  diagnosticFindings?: Record<string, DiagnosticFinding>;
  timelineWindows?: Record<string, TimelineWindow>;
}

interface BugScanOptions {
  logPath: string;
  load: () => BugScanState | undefined;
  save: (state: BugScanState) => void;
  scopeFor: (
    event: DiagnosticInput,
  ) => string | { scope: string; sourceUnavailable: true } | undefined;
  currentBuildIdentity?: string;
  resolveSource: (
    buildIdentity: string | undefined,
    scope: string,
    signal: AbortSignal,
    candidateRevision?: string,
  ) => Promise<string | undefined>;
  investigate: (request: BugScanRequest, signal: AbortSignal) => Promise<unknown>;
  canStartAutomatic?: () => boolean;
  canStartHunt?: () => boolean;
  requestAdmission?: () => void;
  admissionBlocker?: () => string | undefined;
  confirmIndexReady?: (scope: string, generation: string) => Promise<boolean>;
  now?: () => number;
  maxConcurrentAgents?: number;
  budgetMs?: number;
}

type ActiveHunt = {
  controller: AbortController;
  done: Promise<void>;
  initializedAt: number;
  initialElapsedMs: number;
  hunt: BugScanHunt;
};

function isFailure(
  event: Pick<
    DiagnosticInput,
    'component' | 'source' | 'severity' | 'code' | 'outcome' | 'context'
  >,
): boolean {
  if (event.context?.deliberateFailure || event.context?.dependencyOutage) return false;
  if (/^bug(?:scan|fix|hunter)(?:[._-]|$)/.test(event.component)) return false;
  if (['success', 'cancelled', 'blocked'].includes(event.outcome ?? '')) return false;
  if (event.component === 'paseo')
    return (
      event.source === 'paseo' &&
      event.code === 'paseo.timeline.timeout' &&
      event.outcome === 'failure'
    );
  return (
    event.severity === 'critical' ||
    event.code === 'repository-index.stalled' ||
    ((event.severity === 'warn' || event.severity === 'error') &&
      (event.outcome === 'failure' || event.outcome === 'degraded'))
  );
}

function sanitize(value: string): string {
  return sanitizeEvaluationText(value) || '<omitted>';
}

function diagnosticCause(value: unknown): string | undefined {
  if (typeof value === 'string') return sanitize(value);
  if (value && typeof value === 'object' && 'message' in value && typeof value.message === 'string')
    return sanitize(value.message);
  return undefined;
}

function groupKey(item: BugScanEvidence): string {
  return JSON.stringify(
    item.sourceUnavailable
      ? [item.component, item.buildIdentity, item.workspaceId, 'operational']
      : [item.component, item.buildIdentity],
  );
}

function automaticKey(scope: string, item: BugScanEvidence): string {
  return JSON.stringify(
    item.sourceUnavailable
      ? [scope, item.component, item.buildIdentity, item.workspaceId, item.operation, item.code]
      : item.component === 'paseo' || immediate(item)
        ? [scope, item.component, item.buildIdentity, item.operation, item.code]
        : [scope, item.component],
  );
}

function immediate(item: BugScanEvidence): boolean {
  return item.severity === 'critical' || item.code === 'repository-index.stalled';
}

function sameOperation(left: BugScanEvidence, right: BugScanEvidence): boolean {
  return (
    left.operationId === right.operationId &&
    left.component === right.component &&
    left.buildIdentity === right.buildIdentity &&
    (left.component !== 'paseo' || (left.operation === right.operation && left.code === right.code))
  );
}

function groupsFor(evidence: BugScanEvidence[]): BugScanGroup[] {
  const groups = new Map<string, BugScanGroup>();
  for (const item of evidence) {
    const key = groupKey(item);
    let group = groups.get(key);
    if (!group) {
      group = {
        id: createHash('sha256').update(key).digest('hex'),
        component: item.component,
        buildIdentity: item.buildIdentity,
        evidence: [],
      };
      groups.set(key, group);
    }
    group.evidence.push(item);
  }
  return [...groups.values()];
}

function queuedGroupsFor(evidence: BugScanEvidence[]): BugScanGroup[] {
  const groups = groupsFor(evidence);
  if (evidence.length <= maxRecentEvidence) return groups;

  // > Preserve qualifying samples across affected builds and retain the newest remaining failures.
  const initial = groups.flatMap((group) => group.evidence.slice(0, failureThreshold));
  const latest = groups
    .flatMap((group) => group.evidence.slice(failureThreshold))
    .sort((left, right) => left.receivedAt - right.receivedAt)
    .slice(initial.length - maxRecentEvidence);
  return groupsFor([...initial, ...latest]);
}

function cleanFindings(raw: unknown, groups: BugScanGroup[]): BugScanFinding[] {
  const parsed = bugScanFindingsSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = parsed.error.issues
      .slice(0, 8)
      .map(({ path, code }) => `${path.join('.') || 'report'} (${code})`);
    throw new Error(
      `The investigation report did not match the findings contract. Invalid fields: ${fields.join(', ')}.`,
    );
  }
  const known = new Map(groups.map((group) => [group.id, group]));
  const covered = new Set<string>();
  const result = parsed.data.findings.map((finding) => {
    const groupIds = [...new Set(finding.groupIds)];
    for (const id of groupIds) {
      if (!known.has(id))
        throw new Error('The investigation report referenced an unknown bug group.');
      covered.add(id);
    }
    const remedy = finding.remedy;
    const sourceMissing = groupIds.some((id) => !known.get(id)?.sourceRevision);
    const confidence =
      sourceMissing && remedy?.kind !== 'operational' ? 'hypothesis' : finding.confidence;
    const cleanRemedy =
      confidence === 'demonstrated' && remedy
        ? {
            ...remedy,
            description: sanitize(remedy.description),
            acceptanceCriteria: remedy.acceptanceCriteria.map(sanitize),
            ...(remedy.kind === 'workaround'
              ? {
                  limitations: sanitize(remedy.limitations),
                  removalConditions: sanitize(remedy.removalConditions),
                  longTermRemedy: sanitize(remedy.longTermRemedy),
                }
              : {}),
          }
        : undefined;
    return {
      groupIds,
      confidence,
      violatedExpectation: sanitize(finding.violatedExpectation),
      mechanism: sanitize(finding.mechanism),
      cause: sanitize(finding.cause),
      contributingConditions: finding.contributingConditions.map(sanitize),
      evidence: finding.evidence.map(sanitize),
      repairPaths: sourceMissing
        ? undefined
        : finding.repairPaths?.filter((entry) => sanitize(entry) === entry),
      remedy: cleanRemedy,
      technicalDebt: finding.technicalDebt.map((debt) => ({
        problem: sanitize(debt.problem),
        decision: debt.decision,
        rationale: sanitize(debt.rationale),
      })),
    } satisfies BugScanFinding;
  });
  if (covered.size !== known.size)
    throw new Error('The investigation report did not account for the assigned evidence.');
  return result;
}

/** Owns read-only diagnostic intake and investigations through the runtime's storage and Team. */
export class BugScanService {
  private state: BugScanState;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly workers: number;
  private readonly budgetMs: number;
  private readonly active = new Map<string, ActiveHunt>();
  private reading?: Promise<void>;
  private intake: 'waiting' | 'ready' | 'error' = 'waiting';
  private intakeError?: string;
  private closed = false;

  constructor(private readonly options: BugScanOptions) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    this.workers = Math.max(1, Math.min(3, options.maxConcurrentAgents ?? 3));
    this.budgetMs = Math.max(1, options.budgetMs ?? 45 * minute);
    this.state = options.load() ?? { cursor: null, pending: [], hunts: [] };
    for (const hunt of this.state.hunts) {
      if (hunt.status === 'running') hunt.status = 'queued';
    }
    this.persist();
  }

  list(): readonly BugScanHunt[] {
    return structuredClone(this.state.hunts);
  }

  hasActive(): boolean {
    return this.active.size > 0;
  }

  diagnostics(scope: string, { hostOnly = false }: { hostOnly?: boolean } = {}) {
    const now = this.now();
    const since = now - thresholdWindowMs;
    const hunts = this.state.hunts.filter((hunt) => hunt.scope === scope);
    const observations: ScopedEvidence[] = (this.state.observations ?? []).filter(
      (item) => item.scope === scope,
    );
    const all: ScopedEvidence[] = [
      ...this.state.pending.filter((item) => item.scope === scope),
      ...hunts.flatMap((hunt) =>
        hunt.groups.flatMap((group) =>
          group.evidence.map((evidence) => ({ scope, evidence, episodeHuntId: hunt.id })),
        ),
      ),
    ];
    const recent = new Map<
      string,
      { operations: Map<string, BugScanEvidence>; failure?: BugScanEvidence; huntId?: string }
    >();
    const observed = new Set(observations);
    for (const item of [...observations, ...all]) {
      const { evidence, episodeHuntId } = item;
      if (evidence.receivedAt < since) continue;
      const key = JSON.stringify([
        evidence.component,
        evidence.buildIdentity,
        evidence.operation,
        evidence.code,
      ]);
      let aggregate = recent.get(key);
      if (!aggregate) {
        aggregate = { operations: new Map() };
        recent.set(key, aggregate);
      }
      const previous = aggregate.operations.get(evidence.operationId);
      if (!previous || evidence.receivedAt >= previous.receivedAt)
        aggregate.operations.set(evidence.operationId, evidence);
      if (!observed.has(item) && (!aggregate.failure || immediate(evidence)))
        aggregate.failure = evidence;
      aggregate.huntId = episodeHuntId ?? aggregate.huntId;
    }
    const aggregates = [...recent].map(([key, { operations, failure, huntId }]) => {
      const entries = [...operations.values()];
      const first = entries[0]!;
      const times = entries.map(({ receivedAt }) => receivedAt);
      const durations = entries.flatMap(({ durationMs }) =>
        durationMs === undefined ? [] : [durationMs],
      );
      const hunt = hunts.find(({ id }) => id === huntId);
      const threshold = failure ? (immediate(failure) ? 1 : failureThreshold) : 0;
      const status =
        hunt?.status === 'queued' || hunt?.status === 'running'
          ? hunt.status
          : hunt
            ? ('investigated' as const)
            : threshold
              ? ('below-threshold' as const)
              : ('observed' as const);
      return {
        key,
        component: first.component,
        operation: first.operation ?? first.component,
        code: first.code,
        message: first.code === 'paseo.copilot.configuration' ? first.message : undefined,
        count: entries.length,
        threshold,
        firstAt: Math.min(...times),
        lastAt: Math.max(...times),
        minDurationMs: durations.length ? Math.min(...durations) : undefined,
        maxDurationMs: durations.length ? Math.max(...durations) : undefined,
        huntId,
        status,
      };
    });
    const queued = hunts.filter(({ status }) => status === 'queued');
    let blocker: string | undefined;
    if (queued.length) {
      if (this.active.size) blocker = 'Another BugScan investigation is running.';
      else if (queued.every((hunt) => hunt.automatic && !this.hasAutomaticCapacity(hunt)))
        blocker = 'The daily automatic BugScan limit has been reached.';
      else blocker = this.options.admissionBlocker?.();
    }
    return {
      intake: this.intake,
      lastSuccessfulIntake: this.state.lastSuccessfulIntake,
      intakeError: this.intakeError,
      paseoLastObservedAt: this.state.paseoLastObservedAt,
      blocker: hostOnly ? undefined : blocker,
      findings: Object.entries(this.state.diagnosticFindings ?? {})
        .filter(
          ([, finding]) =>
            finding.ownerScope === scope && (!hostOnly || finding.scope === 'installation'),
        )
        .sort(
          ([, left], [, right]) =>
            Number(right.status === 'open') - Number(left.status === 'open') ||
            right.lastAt - left.lastAt,
        )
        .map(
          ([
            key,
            {
              samples: _samples,
              recoveredAt: _recoveredAt,
              ownerScope: _ownerScope,
              affectedWorkspaceIds: _affectedWorkspaceIds,
              ...finding
            },
          ]) => ({
            ...finding,
            coverage:
              finding.status === 'open' &&
              finding.coverage === 'complete' &&
              !hasRecentTimelineWindow(key, this.state.timelineWindows, now)
                ? ('incomplete' as const)
                : finding.coverage,
          }),
        ),
      aggregates: hostOnly
        ? []
        : aggregates.sort((left, right) => right.lastAt - left.lastAt).slice(0, 20),
    };
  }

  async ingest(): Promise<void> {
    if (this.closed) return;
    this.checkpointActiveTime();
    await this.readPending();
    this.requestAdmission();
  }

  async trigger(scope: string): Promise<void> {
    if (this.closed) throw new Error('BugScan is closed.');
    await this.readPending();
    if (this.closed) throw new Error('BugScan is closed.');
    const existing = this.state.hunts.find(
      (hunt) => hunt.scope === scope && hunt.status === 'queued' && hunt.startedAt === undefined,
    );
    const checkpoint = this.checkpoint();
    const previous = existing?.groups.flatMap((group) => group.evidence) ?? [];
    const pending = this.takeEvidence(checkpoint, scope, previous);
    if (existing) {
      checkpoint.hunts[checkpoint.hunts.indexOf(existing)] = {
        ...existing,
        automatic: false,
        groups: groupsFor([...previous, ...pending]),
      };
    } else {
      this.enqueue(checkpoint, scope, false, pending);
    }
    this.commit(checkpoint);
    this.requestAdmission();
  }

  pause(scope: string): void {
    const hunt = this.state.hunts.find((item) => item.scope === scope && item.status === 'running');
    if (!hunt) return;
    hunt.status = 'paused';
    this.persist();
    this.active.get(scope)?.controller.abort();
  }

  resume(huntId: string): void {
    const hunt = this.state.hunts.find(
      (item) => item.id === huntId && (item.status === 'paused' || item.status === 'blocked'),
    );
    if (!hunt) return;
    if (hunt.status === 'blocked') {
      hunt.retry = (hunt.retry ?? 0) + 1;
      hunt.checkpoints = {};
      delete hunt.failure;
    }
    hunt.status = 'queued';
    this.persist();
    this.requestAdmission();
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const { controller } of this.active.values()) controller.abort();
    await this.reading?.catch(() => {});
    await Promise.all([...this.active.values()].map(({ done }) => done));
  }

  private persist(): void {
    this.options.save(structuredClone(this.state));
  }

  private checkpoint(): BugScanState {
    return {
      ...this.state,
      cursor: this.state.cursor && { ...this.state.cursor },
      pending: [...this.state.pending],
      hunts: [...this.state.hunts],
      observations: [...(this.state.observations ?? [])],
      episodes: { ...this.state.episodes },
      diagnosticFindings: { ...this.state.diagnosticFindings },
      timelineWindows: { ...this.state.timelineWindows },
    };
  }

  private commit(checkpoint: BugScanState): void {
    this.options.save(structuredClone(checkpoint));
    this.state = checkpoint;
  }

  private readPending(): Promise<void> {
    this.reading ??= this.readDiagnostics()
      .catch((error: unknown) => {
        this.intake = 'error';
        this.intakeError = 'BugScan could not read or save diagnostic evidence.';
        throw error;
      })
      .finally(() => {
        this.reading = undefined;
      });
    return this.reading;
  }

  private checkpointActiveTime(): void {
    if (!this.active.size) return;
    const now = this.now();
    for (const { hunt, initializedAt, initialElapsedMs } of this.active.values())
      hunt.elapsedMs = initialElapsedMs + Math.max(0, now - initializedAt);
    this.persist();
  }

  private async readDiagnostics(): Promise<void> {
    const file = await open(this.options.logPath, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!file) {
      this.intake = 'waiting';
      this.intakeError = undefined;
      return;
    }
    try {
      const info = await file.stat({ bigint: true });
      const fileIdentity = `${info.dev}:${info.ino}`;
      const size = Number(info.size);
      const saved = this.state.cursor;
      let cursor =
        saved?.fileIdentity === fileIdentity && saved.offset <= size
          ? { ...saved }
          : { fileIdentity, offset: 0, discarding: false };
      const buffer = Buffer.alloc(maxLineBytes);
      while (cursor.offset < size && !this.closed) {
        const { bytesRead } = await file.read(
          buffer,
          0,
          Math.min(size - cursor.offset, buffer.length),
          cursor.offset,
        );
        if (!bytesRead || this.closed) break;
        const checkpoint = this.checkpoint();
        const chunk = buffer.subarray(0, bytesRead);
        let start = 0;
        let discarding = cursor.discarding;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
          if (!discarding) this.acceptDiagnostic(checkpoint, chunk.toString('utf8', start, end));
          discarding = false;
          start = end + 1;
        }
        if (start === 0 && (discarding || bytesRead === buffer.length)) {
          discarding = true;
          start = bytesRead;
        }
        if (!start) break;
        cursor = { fileIdentity, offset: cursor.offset + start, discarding };
        checkpoint.cursor = cursor;
        this.finishIntake(checkpoint);
      }
      if (!this.closed) {
        await this.recoverQueuedIndexHunts();
        if (this.closed) return;
        const checkpoint = this.checkpoint();
        checkpoint.cursor = cursor;
        this.finishIntake(checkpoint);
        this.intake = 'ready';
        this.intakeError = undefined;
      }
    } finally {
      await file.close();
    }
  }

  private finishIntake(checkpoint: BugScanState): void {
    const now = this.now();
    checkpoint.pending = checkpoint.pending.filter(
      ({ evidence }) => evidence.receivedAt >= now - dayMs,
    );
    checkpoint.observations = checkpoint.observations
      ?.filter(({ evidence }) => evidence.receivedAt >= now - thresholdWindowMs)
      .slice(-maxRecentEvidence);
    checkpoint.episodes = Object.fromEntries(
      Object.entries(checkpoint.episodes ?? {})
        .filter(([, episode]) => episode.lastAt >= now - thresholdWindowMs)
        .sort(([, left], [, right]) => right.lastAt - left.lastAt)
        .slice(0, maxEpisodes),
    );
    if (this.options.canStartAutomatic?.()) this.queueAutomatic(checkpoint, now);
    checkpoint.pending = checkpoint.pending.slice(-maxRecentEvidence);
    checkpoint.lastSuccessfulIntake = now;
    this.commit(checkpoint);
  }

  private acceptDiagnostic(checkpoint: BugScanState, line: string): void {
    let input: unknown;
    try {
      input = JSON.parse(line);
    } catch {
      return;
    }
    const result = eventSchema.safeParse(input);
    if (!result.success) return;
    const event = result.data;
    const routed = this.options.scopeFor(event);
    const receivedAt = Date.parse(event.timestamp);
    if (
      !routed ||
      !Number.isFinite(receivedAt) ||
      receivedAt > this.now() ||
      event.context?.deliberateFailure
    )
      return;
    if (event.source === 'paseo')
      checkpoint.paseoLastObservedAt = Math.max(checkpoint.paseoLastObservedAt ?? 0, receivedAt);
    const scope = typeof routed === 'string' ? routed : routed.scope;
    if (this.recordOperationalDiagnostic(checkpoint, event, scope, receivedAt)) return;
    const failed = isFailure(event);
    if (!failed && event.source !== 'paseo' && event.code !== 'repository-index.completed') return;
    const sourceUnavailable = typeof routed !== 'string';
    const evidence: BugScanEvidence = {
      eventId: sanitize(event.eventId),
      code: event.code,
      component: event.component,
      severity: event.severity,
      outcome: event.outcome,
      buildIdentity: event.buildIdentity,
      source: event.source,
      sourceRevision:
        event.source === 'paseo' || sourceUnavailable ? undefined : event.sourceRevision,
      sourceUnavailable: sourceUnavailable || undefined,
      operation: event.operation,
      durationMs: event.durationMs ?? event.context?.elapsedMs,
      workspaceId: event.context?.workspaceId,
      progressDeadlineMs: event.context?.progressDeadlineMs,
      generation: event.context?.generation,
      operationId: sanitize(event.operationId ?? event.eventId),
      receivedAt,
      message:
        sourceUnavailable || event.message === undefined ? undefined : sanitize(event.message),
      cause: sourceUnavailable ? undefined : diagnosticCause(event.cause),
    };
    if (!failed) {
      const observations = (checkpoint.observations ??= []);
      if (
        !observations.some((item) => item.scope === scope && sameOperation(item.evidence, evidence))
      )
        observations.push({ scope, evidence });
      return;
    }
    const duplicate = checkpoint.pending.findIndex(
      (item) => item.scope === scope && sameOperation(item.evidence, evidence),
    );
    if (duplicate !== -1) {
      // > Escalations keep the same operation identity and can independently qualify.
      const previous = checkpoint.pending[duplicate]!;
      if (immediate(evidence) && !immediate(previous.evidence)) {
        checkpoint.pending[duplicate] = { scope, evidence };
        if (this.options.canStartAutomatic?.())
          this.queueAutomatic(checkpoint, receivedAt, automaticKey(scope, evidence));
      }
      return;
    }
    if (
      checkpoint.hunts.some(
        (hunt) =>
          hunt.scope === scope &&
          hunt.groups.some((group) =>
            group.evidence.some(
              (item) => sameOperation(item, evidence) && (immediate(item) || !immediate(evidence)),
            ),
          ),
      )
    )
      return;

    const key = automaticKey(scope, evidence);
    const finding = checkpoint.diagnosticFindings?.[key];
    if (finding?.status === 'open')
      this.recordQualifiedFinding(checkpoint, key, scope, evidence, finding.huntId);
    const episode = checkpoint.episodes?.[key];
    const queued = checkpoint.hunts.find(
      (hunt) =>
        hunt.automaticKey === key && hunt.status === 'queued' && hunt.startedAt === undefined,
    );
    const linked =
      queued?.id ??
      (episode &&
      receivedAt - episode.lastAt < thresholdWindowMs &&
      (!immediate(evidence) || episode.immediate)
        ? episode.huntId
        : undefined);
    if (linked && episode)
      (checkpoint.episodes ??= {})[key] = {
        ...episode,
        huntId: linked,
        lastAt: Math.max(episode.lastAt, receivedAt),
      };
    checkpoint.pending.push({ scope, evidence, episodeHuntId: linked });
    // > Replaying an uncommitted chunk uses occurrence time even after the live window has passed.
    if (this.options.canStartAutomatic?.()) this.queueAutomatic(checkpoint, receivedAt, key);
  }

  private recordOperationalDiagnostic(
    checkpoint: BugScanState,
    event: DiagnosticInput,
    ownerScope: string,
    at: number,
  ): boolean {
    const context = event.context;
    const operationId = event.operationId ?? event.eventId;
    const findings = (checkpoint.diagnosticFindings ??= {});
    const assetsKey = JSON.stringify(['repository-index.assets', ownerScope]);
    const currentBuild = this.options.currentBuildIdentity;
    if (
      event.component === 'repository-index' &&
      event.source !== 'paseo' &&
      ['repository-index.failed', 'repository-index.retrying'].includes(event.code) &&
      diagnosticCause(event.cause)?.startsWith('ColGREP assets are missing or invalid.')
    ) {
      // > The current asset probe determines whether the legacy symptom is still actionable.
      return true;
    }
    if (
      event.component === 'repository-index' &&
      event.source !== 'paseo' &&
      ['repository-index.assets-invalid', 'repository-index.assets-verified'].includes(event.code)
    ) {
      // > Old diagnostic log entries cannot attest to the current installation.
      if (
        (currentBuild && (currentBuild !== event.buildIdentity || at < this.startedAt)) ||
        context?.dependencyOutage
      )
        return true;
      if (
        event.code === 'repository-index.assets-verified' &&
        event.outcome === 'success' &&
        context?.assetCheck === 'current'
      ) {
        recoverFinding(
          findings,
          assetsKey,
          at,
          'Current ColGREP assets passed validation. Affected indexing operations are verified separately.',
        );
      } else if (event.code === 'repository-index.assets-invalid' && event.outcome === 'failure') {
        recordFinding(findings, assetsKey, at, operationId, {
          code: event.code,
          component: event.component,
          source: 'ltcook',
          scope: 'installation',
          ownerScope,
          message: 'ColGREP assets are missing or invalid in this LTCook installation.',
          nextAction: 'Repeat LTCook setup with the supported installer or editable registration.',
          recovery: 'Requires validation of the current installed assets.',
          affectedWorkspaceIds: context?.workspaceId ? [context.workspaceId] : undefined,
        });
      }
      return true;
    }
    if (event.component !== 'paseo' || event.source !== 'paseo') return false;
    const stale = at < this.now() - dayMs || (currentBuild && event.buildIdentity !== currentBuild);
    const scopeKey = context?.paseoWorkspaceId ?? 'installation';
    // > Native workspace IDs group observations. No LTCook checkout authority follows from them.
    const visibility = 'installation';
    const key = JSON.stringify([event.code, ownerScope, scopeKey]);
    if (event.code === 'paseo.codex.instruction-budget') {
      const { reportedBytes, limitBytes } = context ?? {};
      if (
        !stale &&
        reportedBytes !== undefined &&
        limitBytes !== undefined &&
        reportedBytes > limitBytes
      ) {
        recordFinding(findings, key, at, operationId, {
          code: event.code,
          component: event.component,
          source: 'paseo',
          scope: visibility,
          ownerScope,
          message: `Codex reports ${reportedBytes} combined instruction bytes against a ${limitBytes}-byte project-file limit.`,
          nextAction:
            'Check the applicable sources with static Instruction Audit in an authorized Paseo workspace.',
          recovery:
            'Required-guidance truncation and recovery are unverified without fresh effective-loading evidence.',
        });
      }
      return true;
    }
    if (event.code === 'paseo.copilot.launched') {
      if (!stale && event.outcome === 'success')
        recoverFinding(
          findings,
          JSON.stringify(['paseo.copilot.configuration', ownerScope, scopeKey]),
          at,
          'A new Copilot session initialized successfully in the same scope.',
        );
      return true;
    }
    if (event.code === 'paseo.copilot.configuration') {
      if (stale) return false;
      recordFinding(findings, key, at, operationId, {
        code: event.code,
        component: event.component,
        source: 'paseo',
        scope: visibility,
        ownerScope,
        message: 'GitHub Copilot was requested. Install its CLI or select another provider.',
        nextAction: 'Install the GitHub Copilot CLI or select another available provider.',
        recovery: 'Requires a successful launch with the intended provider selection.',
      });
      // > Keep the existing observation on the aggregate display.
      return false;
    }
    if (event.code !== 'paseo.activity.timeline-window') return false;
    const { producerId, windowStartedAt, requestCount, slowCount, complete } = context ?? {};
    if (
      producerId &&
      windowStartedAt !== undefined &&
      requestCount !== undefined &&
      slowCount !== undefined &&
      complete !== undefined &&
      windowStartedAt + 5 * minute <= at &&
      at - windowStartedAt < thresholdWindowMs &&
      (!currentBuild || event.buildIdentity === currentBuild)
    ) {
      recordTimelineWindow(
        findings,
        (checkpoint.timelineWindows ??= {}),
        scopeKey,
        ownerScope,
        JSON.stringify([event.buildIdentity, producerId, ownerScope, scopeKey]),
        { windowStartedAt, requestCount, slowCount, complete },
      );
    }
    return true;
  }

  private recordQualifiedFinding(
    checkpoint: BugScanState,
    key: string,
    ownerScope: string,
    evidence: BugScanEvidence,
    huntId: string | undefined,
  ): void {
    const findings = (checkpoint.diagnosticFindings ??= {});
    recordFinding(findings, key, evidence.receivedAt, evidence.operationId, {
      code: evidence.code,
      component: evidence.component,
      source: evidence.source,
      ownerScope,
      scope:
        evidence.sourceUnavailable || evidence.source === 'paseo' ? 'installation' : 'workspace',
      message:
        evidence.source === 'paseo' || evidence.sourceUnavailable
          ? 'An observed operation failed and qualifies for a read-only investigation.'
          : (evidence.message ?? 'Repeated diagnostic failures require investigation.'),
      nextAction: 'Review the affected operation and its BugScan evidence.',
      recovery: 'Requires a fresh successful check of the affected operation.',
      huntId,
    });
    const finding = findings[key];
    if (finding?.status === 'open' && huntId && finding.huntId !== huntId)
      findings[key] = { ...finding, huntId };
  }

  private takeEvidence(
    checkpoint: BugScanState,
    scope: string,
    previous: BugScanEvidence[] = [],
    select: (item: ScopedEvidence) => boolean = () => true,
  ): BugScanEvidence[] {
    const evidence: BugScanEvidence[] = [];
    const selectedGroups = new Set(previous.map(groupKey));
    checkpoint.pending = checkpoint.pending.filter((item) => {
      if (item.scope !== scope || !select(item)) return true;
      const key = groupKey(item.evidence);
      if (!selectedGroups.has(key) && selectedGroups.size >= 16) return true;
      selectedGroups.add(key);
      evidence.push(item.evidence);
      return false;
    });
    return evidence;
  }

  private enqueue(
    checkpoint: BugScanState,
    scope: string,
    automatic: boolean,
    evidence: BugScanEvidence[],
    key?: string,
  ): BugScanHunt {
    const hunt: BugScanHunt = {
      id: randomUUID(),
      scope,
      createdAt: this.now(),
      automatic,
      automaticKey: key,
      status: 'queued',
      groups: automatic ? queuedGroupsFor(evidence) : groupsFor(evidence),
      findings: [],
      checkpoints: {},
      elapsedMs: 0,
    };
    checkpoint.hunts.push(hunt);
    return hunt;
  }

  private requestAdmission(): void {
    if (this.closed || this.reading || !this.state.hunts.some(({ status }) => status === 'queued'))
      return;
    if (this.options.requestAdmission) this.options.requestAdmission();
    else this.admit();
  }

  /** Start one queued hunt after the runtime has freshly checked foreground eligibility. */
  admit(): boolean {
    if (this.closed || this.reading || this.active.size || this.options.canStartHunt?.() === false)
      return false;
    const allowAutomatic = this.options.canStartAutomatic?.() ?? false;
    const hunt =
      this.state.hunts.find((item) => item.status === 'queued' && !item.automatic) ??
      (allowAutomatic
        ? this.state.hunts.find(
            (item) => item.status === 'queued' && this.hasAutomaticCapacity(item),
          )
        : undefined);
    if (!hunt) return false;
    const controller = new AbortController();
    const initializedAt = this.now();
    const initialElapsedMs = hunt.elapsedMs;
    const started = {
      ...hunt,
      status: 'running' as const,
      startedAt: hunt.startedAt ?? initializedAt,
      automaticStartedAt: hunt.automatic
        ? (hunt.automaticStartedAt ?? initializedAt)
        : hunt.automaticStartedAt,
    };
    const checkpoint = this.checkpoint();
    checkpoint.hunts[checkpoint.hunts.indexOf(hunt)] = started;
    this.commit(checkpoint);
    const done = this.run(started, controller, initializedAt, initialElapsedMs).finally(() => {
      this.active.delete(started.scope);
      this.requestAdmission();
    });
    this.active.set(started.scope, {
      controller,
      done,
      initializedAt,
      initialElapsedMs,
      hunt: started,
    });
    // > Preserve unexpected persistence errors for the runtime to observe when it closes.
    void done.catch(() => {});
    return true;
  }

  private hasAutomaticCapacity(hunt: BugScanHunt): boolean {
    if (hunt.automaticStartedAt !== undefined) return true;
    const since = this.now() - dayMs;
    return (
      this.state.hunts.filter(
        (item) => item.automaticStartedAt !== undefined && item.automaticStartedAt >= since,
      ).length < 3
    );
  }

  private queueAutomatic(checkpoint: BugScanState, at: number, onlyKey?: string): void {
    const since = at - thresholdWindowMs;
    const buckets = new Map<string, ScopedEvidence[]>();
    for (const item of checkpoint.pending) {
      if (
        item.evidence.receivedAt > at ||
        (item.evidence.receivedAt < since && !immediate(item.evidence))
      )
        continue;
      const key = automaticKey(item.scope, item.evidence);
      if (onlyKey && key !== onlyKey) continue;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(item);
      else buckets.set(key, [item]);
    }
    for (const [key, bucket] of buckets) {
      const scope = bucket[0]!.scope;
      const queued = checkpoint.hunts.find(
        (hunt) =>
          hunt.automaticKey === key && hunt.status === 'queued' && hunt.startedAt === undefined,
      );
      const eligible = bucket.filter(
        (item) => !item.episodeHuntId || item.episodeHuntId === queued?.id,
      );
      if (
        !queued &&
        eligible.length < failureThreshold &&
        !eligible.some(({ evidence }) => immediate(evidence))
      )
        continue;
      const previous = queued?.groups.flatMap((group) => group.evidence) ?? [];
      const items = new Set(eligible);
      const evidence = this.takeEvidence(checkpoint, scope, previous, (item) => items.has(item));
      if (!evidence.length) continue;
      const hunt = queued
        ? { ...queued, groups: queuedGroupsFor([...previous, ...evidence]) }
        : this.enqueue(checkpoint, scope, true, evidence, key);
      if (queued) checkpoint.hunts[checkpoint.hunts.indexOf(queued)] = hunt;
      for (const item of evidence)
        this.recordQualifiedFinding(checkpoint, key, scope, item, hunt.id);
      (checkpoint.episodes ??= {})[key] = {
        huntId: hunt.id,
        immediate:
          evidence.some(immediate) || Boolean(queued && checkpoint.episodes?.[key]?.immediate),
        lastAt: Math.max(
          checkpoint.episodes?.[key]?.lastAt ?? 0,
          ...evidence.map(({ receivedAt }) => receivedAt),
        ),
      };
    }
  }

  private async recoverQueuedIndexHunts(): Promise<void> {
    const verify = this.options.confirmIndexReady;
    if (!verify) return;
    const observations = this.state.observations ?? [];
    for (const hunt of this.state.hunts) {
      const queued = hunt.automatic && hunt.status === 'queued' && hunt.startedAt === undefined;
      const findingKey = hunt.automaticKey;
      const openFinding =
        findingKey && this.state.diagnosticFindings?.[findingKey]?.status === 'open';
      if (!queued && !openFinding) continue;
      const evidence = hunt.groups.flatMap((group) => group.evidence);
      if (evidence.some((item) => item.sourceUnavailable)) continue;
      const proof = observations.findLast(({ scope, evidence: observation }) => {
        const elapsedMs = observation.durationMs;
        return (
          scope === hunt.scope &&
          observation.code === 'repository-index.completed' &&
          observation.outcome === 'success' &&
          observation.generation &&
          elapsedMs !== undefined &&
          evidence.length > 0 &&
          evidence.every(
            (failure) =>
              failure.code === 'repository-index.stalled' &&
              failure.buildIdentity !== undefined &&
              failure.buildIdentity === observation.buildIdentity &&
              failure.workspaceId !== undefined &&
              failure.workspaceId === observation.workspaceId &&
              failure.progressDeadlineMs !== undefined &&
              elapsedMs < failure.progressDeadlineMs &&
              failure.operationId !== observation.operationId &&
              failure.receivedAt < observation.receivedAt,
          )
        );
      });
      if (
        !proof?.evidence.generation ||
        !(await verify(hunt.scope, proof.evidence.generation).catch(() => false))
      )
        continue;
      if (
        this.closed ||
        !this.state.hunts.includes(hunt) ||
        (findingKey &&
          proof.evidence.receivedAt <= (this.state.diagnosticFindings?.[findingKey]?.lastAt ?? -1))
      )
        continue;
      const checkpoint = this.checkpoint();
      if (queued && hunt.status === 'queued' && hunt.startedAt === undefined) {
        checkpoint.hunts[checkpoint.hunts.indexOf(hunt)] = {
          ...hunt,
          status: 'recovered-before-investigation',
        };
      }
      if (findingKey && checkpoint.diagnosticFindings) {
        recoverFinding(
          checkpoint.diagnosticFindings,
          findingKey,
          proof.evidence.receivedAt,
          'A fresh usable index generation was verified within the original deadline.',
        );
      }
      if (
        findingKey &&
        checkpoint.diagnosticFindings?.[findingKey]?.status === 'recovered' &&
        checkpoint.episodes?.[findingKey]?.huntId === hunt.id
      )
        delete checkpoint.episodes[findingKey];
      this.commit(checkpoint);
    }
  }

  private async ask(
    hunt: BugScanHunt,
    requestId: string,
    signal: AbortSignal,
    input: Pick<BugScanRequest, 'groups' | 'phase' | 'role' | 'findings' | 'workerSlot'>,
    assigned = input.groups,
  ): Promise<BugScanFinding[]> {
    signal.throwIfAborted();
    const cached = hunt.checkpoints[requestId];
    if (cached) return cached;
    const assignedIds = new Set(assigned.map((group) => group.id));
    const response = await this.options.investigate(
      {
        ...structuredClone(input),
        groups: input.groups.map((group) => ({
          ...group,
          evidence: group.evidence.slice(-(assignedIds.has(group.id) ? 16 : 1)),
        })),
        requestId,
        huntId: hunt.id,
        scope: hunt.scope,
      },
      signal,
    );
    signal.throwIfAborted();
    const findings = cleanFindings(response, assigned);
    hunt.checkpoints[requestId] = findings;
    this.persist();
    return findings;
  }

  private async run(
    hunt: BugScanHunt,
    controller: AbortController,
    started: number,
    initialElapsedMs: number,
  ): Promise<void> {
    const timeLeft = Math.max(0, this.budgetMs - initialElapsedMs);
    const budget = AbortSignal.timeout(timeLeft);
    const signal = AbortSignal.any([controller.signal, budget]);
    const requestPrefix = hunt.retry ? `${hunt.id}:retry:${hunt.retry}` : hunt.id;
    try {
      signal.throwIfAborted();
      if (!timeLeft) throw new Error('The BugScan execution budget was exhausted.');
      if (!hunt.groups.length) {
        hunt.status = 'blocked';
        hunt.failure = 'No actionable diagnostic evidence is available for the selected scope.';
        return;
      }
      for (const group of hunt.groups) {
        signal.throwIfAborted();
        if (
          group.component === 'paseo' ||
          group.evidence.some(
            ({ source, sourceUnavailable }) => source === 'paseo' || sourceUnavailable,
          )
        ) {
          delete group.sourceRevision;
          group.sourceBlocker =
            'This diagnostic group provides operational evidence without authorized LTCook source provenance.';
          continue;
        }
        if (group.sourceRevision) continue;
        try {
          const candidateRevisions = new Set(
            group.evidence.flatMap((item) => (item.sourceRevision ? [item.sourceRevision] : [])),
          );
          const candidateRevision =
            candidateRevisions.size === 1 ? candidateRevisions.values().next().value : undefined;
          const revision = await this.options.resolveSource(
            group.buildIdentity,
            hunt.scope,
            signal,
            candidateRevision,
          );
          signal.throwIfAborted();
          if (revision && sourceRevision.safeParse(revision).success) {
            group.sourceRevision = revision;
            delete group.sourceBlocker;
          } else {
            group.sourceBlocker =
              'The affected build could not be associated with an exact source revision.';
          }
        } catch (error) {
          signal.throwIfAborted();
          group.sourceBlocker =
            diagnosticCause(error) ?? 'The affected source revision is unavailable.';
        }
        this.persist();
      }
      if (hunt.groups.length <= 2) {
        hunt.findings = await this.ask(hunt, `${requestPrefix}:coordinator`, signal, {
          groups: hunt.groups,
          phase: 'investigate',
          role: 'coordinator',
          findings: [],
        });
      } else {
        const findings: BugScanFinding[] = [];
        const workerSlots = [0, 1, 2] as const;
        for (let offset = 0; offset < hunt.groups.length; offset += this.workers) {
          const wave = hunt.groups.slice(offset, offset + this.workers);
          const results = await Promise.allSettled(
            wave.map((group, slot) =>
              this.ask(
                hunt,
                `${requestPrefix}:group:${group.id}`,
                signal,
                {
                  groups: [group, ...hunt.groups.filter((other) => other.id !== group.id)],
                  phase: 'investigate',
                  role: 'investigator',
                  workerSlot: workerSlots[slot],
                  findings: [],
                },
                [group],
              ),
            ),
          );
          for (const result of results) {
            if (result.status === 'rejected') throw result.reason;
            findings.push(...result.value);
          }
        }
        hunt.findings = await this.ask(hunt, `${requestPrefix}:consolidate`, signal, {
          groups: hunt.groups,
          phase: 'consolidate',
          role: 'coordinator',
          findings,
        });
      }
      hunt.status = hunt.findings.some((finding) => finding.confidence === 'demonstrated')
        ? 'completed'
        : 'blocked';
      if (hunt.status === 'blocked')
        hunt.failure = 'The investigation could not confirm a cause with available evidence.';
    } catch (error) {
      if (budget.aborted || !timeLeft) {
        hunt.status = 'budget-exhausted';
        hunt.failure = 'The BugScan execution budget was exhausted.';
      } else if (this.closed && controller.signal.aborted && hunt.status !== 'paused') {
        hunt.status = 'queued';
      } else if (!controller.signal.aborted) {
        hunt.status = 'failed';
        hunt.failure = diagnosticCause(error) ?? 'The investigation did not complete.';
        // > Persist the failure before asking the Coordinator to account for remaining work.
        this.persist();
        try {
          const report = await this.options.investigate(
            {
              huntId: hunt.id,
              requestId: `${requestPrefix}:failure`,
              scope: hunt.scope,
              groups: hunt.groups.map((group) => ({
                ...group,
                evidence: group.evidence.slice(-1),
              })),
              phase: 'failure-report',
              role: 'coordinator',
              findings: structuredClone(hunt.findings),
              failure: hunt.failure,
            },
            signal,
          );
          if (
            report &&
            typeof report === 'object' &&
            'summary' in report &&
            typeof report.summary === 'string'
          )
            hunt.failureReport = sanitize(report.summary);
        } catch {
          // > The deterministic record remains available when the reporting Task also fails.
        }
      }
    } finally {
      hunt.elapsedMs = initialElapsedMs + Math.max(0, this.now() - started);
      this.persist();
    }
  }
}
