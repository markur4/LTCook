import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { redact, redactDiagnosticText } from '../../diagnostics/telemetry.js';
import {
  catalogCoverageSchema,
  catalogEntrySchema,
  type CatalogCoverage,
  type CatalogDetail,
  type CatalogEntry,
  type CatalogObservation,
  type CatalogScope,
  type CatalogScopeOption,
  type CatalogSnapshot,
  type CatalogSource,
} from '@ltcook/inspection-contracts/catalog';
import {
  assertRepositoryPathVisible,
  isRepositoryPathVisible,
  readBoundedFile,
  readRepositoryMap,
} from '../../repository/filesystem.js';
import {
  captureInstructionAnchor,
  collectInstructionInventory,
  instructionHash,
  verifyInstructionLocation,
  type InstructionAnchor,
  type InstructionCoverage,
  type InstructionInventory,
  type InstructionRoot,
  type InstructionSeed,
  type InstructionSource,
} from '../instruction-audit/inventory.js';
import type { ResolvedInstructionSources } from '../instruction-audit/sources.js';
import type { CatalogPaseoAgent, PiCatalogGuidance } from './harnesses.js';

export interface CatalogContext {
  identity: string;
  instructions: ResolvedInstructionSources;
  workspaces: ReadonlyMap<string, string>;
  scopeOptions?: readonly CatalogScopeOption[];
  nativeAgent?: CatalogPaseoAgent;
  nativeGuidance?: {
    sources: readonly PiCatalogGuidance[];
    observedAt: number;
    freshness: CatalogObservation['freshness'];
    nativeSessionId: string;
  };
  nativeSessionId?: string;
  agentId?: string;
  checkoutId?: string;
  workspaceId?: string;
  harness?: 'pi' | 'codex';
  teamId?: string;
  role?: string;
  model?: string;
  agentLive?: boolean;
}

export interface CatalogContribution {
  entries: readonly CatalogEntry[];
  coverage: readonly CatalogCoverage[];
}

export interface CatalogWorkspaceToolOffer {
  checkoutId: string;
  sessionKind: 'ordinary' | 'managed Codex' | 'managed delivery-only';
  workflowTools: readonly Pick<CatalogEntry, 'name' | 'description' | 'parameters'>[];
  restrictions: ReadonlyMap<string, string | undefined>;
}

export interface CatalogAdapter {
  unavailable: readonly CatalogCoverage[];
  collect(
    scope: CatalogScope,
    context: CatalogContext,
  ): Promise<CatalogContribution> | CatalogContribution;
}

interface CatalogOptions {
  resolve(scope: CatalogScope): Promise<CatalogContext | undefined>;
  adapters?: readonly CatalogAdapter[];
  now?: () => number;
}

interface AuditCatalogSource {
  roots: readonly InstructionRoot[];
  inventory: InstructionInventory;
}

export interface AuditCatalogCapture {
  snapshot: CatalogSnapshot;
  files: readonly {
    entryId: string;
    rootIdentity: string;
    rootPath: string;
    relative: string;
    hash: string;
  }[];
}

interface CapturedFile {
  rootId: string;
  rootIdentity: string;
  relative: string;
  hash: string;
  anchor?: InstructionAnchor;
  isSkillManifest?: boolean;
  skillSupport?: {
    files: ReadonlyMap<string, CapturedSupportingFile>;
    partial: boolean;
  };
}

interface CapturedSupportingFile {
  relative: string;
  hash: string;
}

interface CapturedSnapshot {
  snapshot: CatalogSnapshot;
  scopeIdentity: string;
  accessIdentity: string;
  generation: number;
  offerKey: string | undefined;
  files: ReadonlyMap<string, CapturedFile>;
}

const freshnessMs = 5_000;
const maxSnapshots = 32;
const maxDocumentBytes = 256 * 1024;
const instructionCategories = ['instructions', 'skills'] as const;
const supportingDirectories = new Set(['references', 'scripts', 'assets', 'examples']);
const sensitiveSupportingName =
  /(?:^|[_.-])(?:auth(?:entication)?|credentials?|secrets?|tokens?|api[-_]?keys?|passwords?|private[-_]?keys?|keypairs?|cookies?|histories?|sessions?|transcripts?)(?:$|[_.-])/i;
const supportingText =
  /\.(?:mdx?|txt|rst|csv|jsonc?|ya?ml|toml|xml|ini|sh|bash|js|mjs|cjs|tsx?|py|rb|go|rs|sql)$/i;
const supportingBinary = /\.(?:png|jpe?g|gif|webp|ico|pdf)$/i;
const maxSupportingFilesPerSkill = 24;
const maxSupportingSkillsPerSnapshot = 120;
const maxSupportingFilesPerSnapshot = 160;
const maxSupportingBytesPerSnapshot = 8 * 1024 * 1024;

function workspaceOfferKey(offer: CatalogWorkspaceToolOffer | undefined): string | undefined {
  if (offer) return JSON.stringify([offer.checkoutId, offer.sessionKind, [...offer.restrictions]]);
}

function scopeKey(scope: CatalogScope) {
  switch (scope.kind) {
    case 'global':
      return scope.kind;
    case 'harness':
      return JSON.stringify([scope.kind, scope.harness]);
    case 'workspace':
      return JSON.stringify([scope.kind, scope.workspaceId]);
    case 'team':
      return JSON.stringify([scope.kind, scope.teamId]);
    case 'role':
      return JSON.stringify([scope.kind, scope.teamId, scope.role]);
    case 'agent':
      return JSON.stringify([scope.kind, scope.agentId]);
  }
}

function scopeIdentity(context: CatalogContext): string {
  return instructionHash(
    JSON.stringify([context.identity, context.workspaceId, context.teamId, context.role]),
  );
}

function accessIdentity(context: CatalogContext): string {
  const roots = context.instructions.roots.map(({ id, workspace }) =>
    JSON.stringify([id, workspace.root, workspace.cacheIdentity, context.workspaces.get(id)]),
  );
  return instructionHash(JSON.stringify([scopeIdentity(context), roots.sort()]));
}

function scopeOptions(context: CatalogContext): CatalogScopeOption[] | undefined {
  return (
    context.scopeOptions && [
      ...new Map(
        context.scopeOptions.map(({ scope, label }) => [
          scopeKey(scope),
          { scope, label: redactDiagnosticText(label).trim().slice(0, 256) || scope.kind },
        ]),
      ).values(),
    ]
  );
}

function rootSource(id: string, kind?: InstructionRoot['kind']): CatalogSource {
  if (kind === 'global') return 'user';
  if (
    kind === 'workspace' ||
    id.startsWith('workspace') ||
    id.startsWith('paseo-workspace') ||
    id === 'agent-checkout'
  )
    return 'repository';
  if (kind === 'core' || id === 'core-guidance') return 'ltcook';
  if (kind === 'team' || id.startsWith('team-')) return 'ltcook-team';
  if (kind === 'harness' || id.startsWith('native-'))
    return id.includes('codex') ? 'harness-codex' : 'harness-pi';
  return 'user';
}

function rootCoverage(
  rootId: string,
  state: CatalogCoverage['state'],
  reason?: string,
  kind?: InstructionRoot['kind'],
) {
  return instructionCategories.map((category): CatalogCoverage => ({
    source: rootSource(rootId, kind),
    category,
    claim: 'discovered',
    domain: `Recognized guidance files and references in ${redactDiagnosticText(rootId)}`,
    state,
    reason: reason && redactDiagnosticText(reason),
  }));
}

function describeUnavailable(
  row: InstructionCoverage,
  kind?: InstructionRoot['kind'],
  state: CatalogCoverage['state'] = 'partial',
) {
  return rootCoverage(
    row.rootId,
    state,
    row.reason ?? 'An authorized source could not be inspected.',
    kind,
  ).map((entry) => ({ ...entry, domain: `${entry.domain}: ${redactDiagnosticText(row.path)}` }));
}

function scopesFor(
  selection: CatalogScope,
  root: InstructionRoot,
  context: CatalogContext,
  source: InstructionSource,
): CatalogScope[] {
  const scopes: CatalogScope[] = [{ kind: 'global' }];
  const workspaceId = context.workspaces.get(root.id);
  if (root.kind === 'workspace' && workspaceId) scopes.push({ kind: 'workspace', workspaceId });
  if (root.kind === 'team') {
    const teamId =
      source.scope.conditions?.teamId ?? context.teamId ?? root.id.replace(/^team-/, '');
    scopes.push({ kind: 'team', teamId });
    for (const role of source.scope.actors ?? []) scopes.push({ kind: 'role', teamId, role });
  }
  for (const harness of source.scope.harnesses ?? []) {
    if (harness === 'pi' || harness === 'codex') scopes.push({ kind: 'harness', harness });
  }
  if (selection.kind === 'agent') scopes.push(selection);
  return unique(scopes, scopeKey);
}

function applicability(source: InstructionSource, scope: CatalogScope, context: CatalogContext) {
  const harness = scope.kind === 'harness' ? scope.harness : context.harness;
  const role = scope.kind === 'role' ? scope.role : context.role;
  const harnesses = source.scope.harnesses;
  const roles = source.scope.actors;
  if (harness && harnesses?.length && !harnesses.includes(harness)) return 'excluded';
  if (role && roles?.length && !roles.includes(role)) return 'excluded';
  if ((harnesses?.length && !harness) || (roles?.length && !role)) return 'unknown';
  return source.applicability === 'applies' ? 'confirmed' : 'unknown';
}

function skillManifest(text: string) {
  try {
    const { frontmatter } = parseFrontmatter(text);
    const { name, description } = frontmatter;
    if (typeof name !== 'string' || !/^[\w.-]+$/.test(name)) return;
    return {
      name,
      description:
        typeof description === 'string'
          ? redactDiagnosticText(description).trim().slice(0, 2048)
          : undefined,
      disableModelInvocation: frontmatter['disable-model-invocation'] === true,
    };
  } catch {
    return undefined;
  }
}

function fileEntry(
  root: InstructionRoot,
  source: InstructionSource,
  scope: CatalogScope,
  context: CatalogContext,
  observedAt: number,
): { entry: CatalogEntry; file: CapturedFile } {
  const workspace = root.workspace;
  const line = source.text.split(/\r?\n/).findIndex((value) => value.trim());
  const anchor =
    line < 0
      ? undefined
      : captureInstructionAnchor(source.text, {
          startLine: line + 1,
          endLine: line + 1,
        });
  const kind = source.kind === 'skill' ? 'skills' : 'instructions';
  const registration = [workspace.root, workspace.cacheIdentity, source.path];
  const scopedEvidence =
    scope.kind === 'agent'
      ? {
          agentId: context.agentId ?? scope.agentId,
          nativeSessionId: context.nativeSessionId,
          checkoutId: context.checkoutId,
        }
      : {};
  const observations: CatalogObservation[] = [
    {
      claim: 'discovered',
      state: 'confirmed',
      freshness: 'current',
      observedAt,
      provenance: 'Authorized file discovery',
      ...scopedEvidence,
    },
    {
      claim: 'applicable',
      state: applicability(source, scope, context),
      freshness: 'current',
      observedAt,
      provenance: 'Declared instruction scope',
      ...scopedEvidence,
    },
  ];
  const native = scope.kind === 'agent' ? context.nativeGuidance : undefined;
  const absolute = path.resolve(workspace.root, source.path);
  const loaded = native?.sources.find(
    (entry) => (entry.kind === 'skill') === (kind === 'skills') && entry.path === absolute,
  );
  if (native && loaded) {
    // > The native registration confirms which file was selected. It supplies no content digest.
    const evidence = {
      ...scopedEvidence,
      nativeSessionId: native.nativeSessionId,
      freshness: native.freshness,
      observedAt: native.observedAt,
      provenance: 'Managed Pi guidance inspection',
    };
    observations.push(
      {
        ...evidence,
        claim: 'applicable',
        state: loaded.applicable ? 'confirmed' : 'excluded',
      },
      {
        ...evidence,
        claim: 'selected',
        state: loaded.loaded ? 'confirmed' : 'excluded',
      },
      {
        ...evidence,
        claim: 'loaded',
        state: loaded.loaded ? 'unknown' : 'excluded',
        reason: loaded.loaded
          ? 'The native result identifies the selected file but provides no digest of its loaded content.'
          : undefined,
      },
    );
  }
  const filename = path.posix.basename(source.path);
  const isSkillDocument = kind === 'skills' && /^SKILL\.md$/i.test(filename);
  const manifest = isSkillDocument ? skillManifest(source.text) : undefined;
  const name = isSkillDocument
    ? (manifest?.name ?? path.posix.basename(path.posix.dirname(source.path)))
    : filename;
  return {
    entry: {
      id: instructionHash(JSON.stringify(registration)),
      category: kind,
      name: redactDiagnosticText(name),
      description: manifest?.description || undefined,
      restrictions: manifest?.disableModelInvocation
        ? ['The skill manifest disables model invocation in Pi.']
        : undefined,
      source: rootSource(root.id, root.kind),
      scopes: scopesFor(scope, root, context, source),
      provenance: [
        {
          origin: redactDiagnosticText(source.scope.authority ?? root.id),
          path: redactDiagnosticText(source.path),
          mechanism: 'Authorized file discovery',
        },
      ],
      observations,
      precedence: source.scope.precedence?.subjectTo?.map((value) => redactDiagnosticText(value)),
    },
    file: {
      rootId: root.id,
      rootIdentity: workspace.cacheIdentity,
      relative: source.path,
      hash: source.hash,
      anchor,
      isSkillManifest: Boolean(manifest),
    },
  };
}

function unique<T>(
  values: readonly T[],
  key: (value: T) => string = (value) => JSON.stringify(value),
): T[] {
  const rows = new Map(values.map((value) => [key(value), value]));
  return [...rows.keys()].sort().map((id) => rows.get(id)!);
}

function combineOptional(first?: string[], second?: string[]) {
  return first || second ? unique([...(first ?? []), ...(second ?? [])]) : undefined;
}

function mergeEntries(entries: readonly CatalogEntry[]): CatalogEntry[] {
  const byId = new Map<string, CatalogEntry>();
  for (const entry of unique(entries)) {
    const prior = byId.get(entry.id);
    if (!prior) {
      byId.set(entry.id, entry);
      continue;
    }
    const usesRegistry = prior.provenance.some(({ origin }) => origin === 'LTCook tool registry');
    const [main, supplement] = usesRegistry ? [prior, entry] : [entry, prior];
    byId.set(entry.id, {
      ...main,
      description: main.description ?? supplement.description,
      namespace: main.namespace ?? supplement.namespace,
      transport: main.transport ?? supplement.transport,
      parameters: main.parameters ?? supplement.parameters,
      instructionOrder: main.instructionOrder ?? supplement.instructionOrder,
      scopes: unique([...prior.scopes, ...entry.scopes], scopeKey),
      provenance: unique([...prior.provenance, ...entry.provenance]),
      observations: unique([...prior.observations, ...entry.observations]),
      restrictions: combineOptional(prior.restrictions, entry.restrictions),
      dependencies: combineOptional(prior.dependencies, entry.dependencies),
      precedence: combineOptional(prior.precedence, entry.precedence),
      supportingFiles: combineOptional(prior.supportingFiles, entry.supportingFiles),
    });
  }
  return [...byId.values()].sort(
    (first, second) =>
      first.category.localeCompare(second.category) ||
      first.name.localeCompare(second.name) ||
      first.id.localeCompare(second.id),
  );
}

/** Config homes can contain private runtime state. Read only their explicitly named guidance. */
async function collectExactInstructions(root: InstructionRoot, seeds: readonly InstructionSeed[]) {
  const sources: InstructionSource[] = [];
  const coverage: InstructionCoverage[] = [];
  for (const seed of seeds) {
    const text = await currentFile(root, seed.path);
    if (text !== undefined) {
      sources.push({
        id: instructionHash(JSON.stringify([root.id, seed.path])),
        rootId: root.id,
        path: seed.path,
        kind: seed.kind ?? 'rule',
        scope: { ...root.scope, ...seed.scope },
        applicability: seed.applicability ?? 'unknown',
        hash: instructionHash(text),
        text,
        observations: [],
      });
      continue;
    }
    const absent = await lstat(path.join(root.workspace.root, seed.path)).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
    if (!absent)
      coverage.push({
        rootId: root.id,
        path: seed.path,
        state: 'inaccessible',
        applicability: 'unknown',
        observedLoaded: false,
        reason: 'The named instruction file is unavailable, unsafe to read, or too large.',
      });
  }
  await root.workspace.assertUnchanged();
  return { sources, coverage, complete: coverage.length === 0 };
}

function supportDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function supportRelativeIsVisible(relative: string): boolean {
  return (
    relative.length <= 1024 &&
    isRepositoryPathVisible(relative) &&
    relative
      .split('/')
      .every(
        (part) =>
          part &&
          !part.startsWith('.') &&
          !sensitiveSupportingName.test(part) &&
          !/[\u0000-\u001f\u007f\\:]/u.test(part),
      ) &&
    redactDiagnosticText(relative) === relative
  );
}

/** Record only bounded package files and digests, under the authorized SKILL.md directory. */
async function captureSkillSupport(
  root: InstructionRoot,
  file: CapturedFile,
  budget: { skills: number; files: number; bytes: number },
): Promise<CapturedFile['skillSupport']> {
  const skillDirectory = path.posix.dirname(file.relative);
  const files = new Map<string, CapturedSupportingFile>();
  if (budget.skills <= 0 || budget.files <= 0 || budget.bytes <= 0) return { files, partial: true };
  budget.skills--;
  const map = await readRepositoryMap(root.workspace, skillDirectory, {
    maxDepth: 4,
    maxEntries: 160,
  });
  const relativeToSkill = (relative: string) => path.posix.relative(skillDirectory, relative);
  const nestedSkills = map.value.entries
    .filter(
      (entry) =>
        entry.kind === 'file' &&
        /^SKILL\.md$/i.test(path.posix.basename(entry.path)) &&
        entry.path !== file.relative,
    )
    .map((entry) => path.posix.dirname(relativeToSkill(entry.path)));
  let partial = map.partial || map.truncated;
  for (const candidate of map.value.entries) {
    if (candidate.kind !== 'file' || candidate.path === file.relative) continue;
    const relative = relativeToSkill(candidate.path);
    if (
      !supportRelativeIsVisible(relative) ||
      (skillDirectory === '.' && !supportingDirectories.has(relative.split('/')[0] ?? '')) ||
      nestedSkills.some(
        (directory) => relative === directory || relative.startsWith(directory + '/'),
      ) ||
      !(supportingText.test(relative) || supportingBinary.test(relative))
    )
      continue;
    if (files.size >= maxSupportingFilesPerSkill || budget.files <= 0 || budget.bytes <= 0) {
      partial = true;
      break;
    }
    budget.files--;
    const source = await currentFileBytes(
      root,
      candidate.path,
      Math.min(maxDocumentBytes, budget.bytes),
    );
    if (!source) {
      partial = true;
      continue;
    }
    budget.bytes -= source.bytes.length;
    files.set(relative, { relative: candidate.path, hash: supportDigest(source.bytes) });
  }
  return { files, partial };
}

/** Reuse the same authorized repository discovery after revalidating its current digests. */
async function reuseAuditRoot(root: InstructionRoot, audit?: AuditCatalogSource) {
  if (root.kind !== 'workspace' || !audit) return;
  const match = audit.roots.find(
    (candidate) =>
      candidate.kind === 'workspace' &&
      candidate.workspace.root === root.workspace.root &&
      candidate.workspace.cacheIdentity === root.workspace.cacheIdentity &&
      JSON.stringify(candidate.scope) === JSON.stringify(root.scope),
  );
  if (!match || !audit.inventory.complete) return;
  const sources: InstructionSource[] = [];
  for (const source of audit.inventory.sources) {
    if (source.rootId !== match.id) continue;
    const text = await currentFile(root, source.path);
    if (text === undefined || instructionHash(text) !== source.hash) return;
    sources.push({ ...source, rootId: root.id, text });
  }
  return {
    sources,
    // > The supplied discovery establishes the prior file set. Digest checks do not enumerate newer files.
    complete: false,
    coverage: audit.inventory.coverage
      .filter(({ rootId }) => rootId === match.id)
      .map((row) => ({ ...row, rootId: root.id })),
  };
}

async function instructionContribution(
  scope: CatalogScope,
  context: CatalogContext,
  observedAt: number,
  audit?: AuditCatalogSource,
) {
  const { roots, seeds, unavailable, exactRoots } = context.instructions;
  const entries: CatalogEntry[] = [];
  const files = new Map<string, CapturedFile>();
  const supportBudget = {
    skills: maxSupportingSkillsPerSnapshot,
    files: maxSupportingFilesPerSnapshot,
    bytes: maxSupportingBytesPerSnapshot,
  };
  const coverage = unavailable
    .filter(({ rootId }) => !roots.some(({ id }) => id === rootId))
    .flatMap((row) => describeUnavailable(row, undefined, 'unknown'));
  for (const root of [...roots].sort((a, b) => a.id.localeCompare(b.id))) {
    for (const category of instructionCategories) {
      const domain = `Authorized instruction files in ${redactDiagnosticText(root.id)}`;
      const source = rootSource(root.id, root.kind);
      coverage.push(
        {
          source,
          category,
          claim: 'applicable',
          domain,
          state: 'partial',
          reason: 'Declared scope can constrain applicability, but files alone do not prove it.',
        },
        {
          source,
          category,
          claim: 'loaded',
          domain,
          state: 'unknown',
          reason: 'Filesystem discovery does not confirm native loading.',
        },
      );
      if (category === 'skills')
        coverage.push({
          source,
          category,
          claim: 'invoked',
          domain,
          state: 'unknown',
          reason: 'Filesystem discovery does not establish skill invocation.',
        });
    }
    try {
      const rootSeeds = seeds.filter(({ rootId }) => rootId === root.id);
      const exact = exactRoots?.has(root.id);
      const inaccessible = unavailable.filter(({ rootId }) => rootId === root.id);
      const reused =
        !exact && rootSeeds.length === 0 && inaccessible.length === 0
          ? await reuseAuditRoot(root, audit)
          : undefined;
      const inventory = exact
        ? await collectExactInstructions(root, rootSeeds)
        : (reused ??
          (await collectInstructionInventory({
            roots: [root],
            seeds: rootSeeds,
            unavailable: inaccessible,
          })));
      for (const source of inventory.sources) {
        const { entry, file } = fileEntry(root, source, scope, context, observedAt);
        entries.push(entry);
        const prior = files.get(entry.id);
        if (!prior || context.workspaces.has(root.id)) {
          if (file.isSkillManifest) {
            file.skillSupport =
              prior?.skillSupport ??
              (await captureSkillSupport(root, file, supportBudget).catch(() => ({
                files: new Map(),
                partial: true,
              })));
          }
          files.set(entry.id, file);
        }
      }
      coverage.push(
        ...rootCoverage(
          root.id,
          inventory.complete ? 'complete' : 'partial',
          inventory.complete
            ? undefined
            : reused
              ? 'Reused Instruction Audit discovery with current source digests. Later additions were not enumerated.'
              : 'Some authorized instruction files could not be inspected.',
          root.kind,
        ),
      );
      for (const row of inventory.coverage) {
        if (row.state === 'inaccessible') coverage.push(...describeUnavailable(row, root.kind));
      }
    } catch {
      coverage.push(
        ...rootCoverage(
          root.id,
          'unknown',
          'The authorized instruction root changed or could not be inspected.',
          root.kind,
        ),
      );
    }
  }
  return { entries, coverage, files };
}

async function currentFileBytes(root: InstructionRoot, relative: string, limit = maxDocumentBytes) {
  try {
    await root.workspace.assertUnchanged();
    const file = await root.workspace.resolvePath(relative, { kind: 'file' });
    assertRepositoryPathVisible(file.relative);
    const bytes = await readBoundedFile(file.absolute, limit);
    await root.workspace.assertUnchanged();
    if (bytes) return { bytes, path: file.absolute };
  } catch {
    return undefined;
  }
}

function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

async function currentFile(root: InstructionRoot, relative: string): Promise<string | undefined> {
  const source = await currentFileBytes(root, relative);
  return source && utf8(source.bytes);
}

/** Assemble passive inventory and retain bounded, metadata-only snapshots for inspection. */
export class CatalogSelectionError extends Error {
  constructor(
    readonly kind: 'forbidden' | 'stale' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}

export class CatalogService {
  private readonly snapshots = new Map<string, CapturedSnapshot>();
  private readonly latest = new Map<string, CapturedSnapshot>();
  private readonly pending = new Map<string, { key: string; snapshot: Promise<CatalogSnapshot> }>();
  private readonly scopeGenerations = new Map<string, number>();
  private globalGeneration = 0;
  private generationCounter = 0;
  private sequence = 0;
  private workspaceToolOffer?: (agentId: string) => Promise<CatalogWorkspaceToolOffer | undefined>;

  constructor(private readonly options: CatalogOptions) {}

  setWorkspaceToolOffer(
    read: (agentId: string) => Promise<CatalogWorkspaceToolOffer | undefined>,
  ): void {
    this.workspaceToolOffer = read;
  }

  private async matchingWorkspaceOffer(scope: CatalogScope, context: CatalogContext) {
    if (scope.kind !== 'agent' || !context.checkoutId) return;
    const offer = await this.workspaceToolOffer?.(scope.agentId).catch(() => undefined);
    if (offer?.checkoutId === context.checkoutId) return offer;
  }

  invalidate(scope?: CatalogScope): void {
    if (!scope) {
      this.globalGeneration = ++this.generationCounter;
      this.scopeGenerations.clear();
      return;
    }
    const key = scopeKey(scope);
    if (this.latest.has(key) || [...this.pending.values()].some((request) => request.key === key))
      this.scopeGenerations.set(key, ++this.generationCounter);
  }

  async snapshot(scope: CatalogScope, refresh = false): Promise<CatalogSnapshot> {
    return this.capture(scope, refresh);
  }

  /** Return evidence and coverage exactly as captured after revalidating scope access. */
  async retainedSnapshot(scope: CatalogScope, snapshotId: string): Promise<CatalogSnapshot> {
    const record = this.snapshots.get(snapshotId);
    if (!record)
      throw new CatalogSelectionError(
        'stale',
        'This Catalog snapshot has expired or is no longer retained.',
      );
    if (scopeKey(scope) !== scopeKey(record.snapshot.scope))
      throw new CatalogSelectionError(
        'forbidden',
        'This Catalog snapshot belongs to another scope.',
      );
    const context = await this.options.resolve(scope);
    if (!context || accessIdentity(context) !== record.accessIdentity)
      throw new CatalogSelectionError(
        'stale',
        'This Catalog snapshot is unavailable because its session, checkout, or source access changed.',
      );
    return structuredClone(record.snapshot);
  }

  /** Give the local Audit only captured file identities and hashes alongside Catalog metadata. */
  async auditCapture(
    scope: CatalogScope,
    source?: AuditCatalogSource,
  ): Promise<AuditCatalogCapture> {
    const snapshot = await this.capture(scope, true, source);
    const record = this.snapshots.get(snapshot.id);
    const context = await this.options.resolve(scope);
    if (!record || !context || accessIdentity(context) !== record.accessIdentity)
      throw new Error('Catalog source access changed during Instruction Audit capture.');
    const files: AuditCatalogCapture['files'][number][] = [];
    for (const [entryId, { rootId, rootIdentity, relative, hash }] of record.files) {
      const root = context.instructions.roots.find(({ id }) => id === rootId);
      if (root?.workspace.cacheIdentity === rootIdentity)
        files.push({ entryId, rootIdentity, rootPath: root.workspace.root, relative, hash });
    }
    return { snapshot: structuredClone(snapshot), files };
  }

  private async capture(
    scope: CatalogScope,
    refresh: boolean,
    audit?: AuditCatalogSource,
  ): Promise<CatalogSnapshot> {
    const context = await this.options.resolve(scope);
    if (!context) throw new CatalogSelectionError('unavailable', 'Catalog scope is unavailable.');
    const offer = await this.matchingWorkspaceOffer(scope, context);
    const offerKey = workspaceOfferKey(offer);
    const key = scopeKey(scope);
    const generation = this.generation(key);
    const prior = this.latest.get(key);
    if (
      !refresh &&
      prior?.accessIdentity === accessIdentity(context) &&
      prior.generation === generation &&
      prior.offerKey === offerKey &&
      prior.snapshot.session?.live === context.agentLive &&
      JSON.stringify(prior.snapshot.scopeOptions) === JSON.stringify(scopeOptions(context)) &&
      this.now() - prior.snapshot.capturedAt < freshnessMs
    )
      return prior.snapshot;
    const request = JSON.stringify([
      key,
      accessIdentity(context),
      context.agentLive,
      generation,
      offerKey,
      audit && [
        audit.inventory.revision,
        audit.roots.map(({ workspace }) => workspace.cacheIdentity),
      ],
    ]);
    const pending = this.pending.get(request);
    if (pending) return pending.snapshot;
    const snapshot = this.collect(scope, context, generation, offer, audit);
    this.pending.set(request, { key, snapshot });
    try {
      return await snapshot;
    } finally {
      this.pending.delete(request);
      this.releaseScope(key);
    }
  }

  async detail(
    snapshotId: string,
    entryId: string,
    supportingFile?: string,
  ): Promise<CatalogDetail | null> {
    const record = this.snapshots.get(snapshotId);
    const stored = record?.snapshot.entries.find(({ id }) => id === entryId);
    if (!record || !stored) return null;
    const context = await this.options.resolve(record.snapshot.scope);
    if (!context || scopeIdentity(context) !== record.scopeIdentity) return null;
    let freshness =
      record.snapshot.session?.live && context.agentLive === false
        ? 'historical'
        : this.freshness(record);
    if (!freshness && stored.category === 'tools' && record.offerKey !== undefined) {
      const currentOffer = await this.matchingWorkspaceOffer(record.snapshot.scope, context);
      if (workspaceOfferKey(currentOffer) !== record.offerKey) freshness = 'stale';
    }
    const entry = freshness
      ? {
          ...stored,
          observations: stored.observations.map((observation): CatalogObservation =>
            observation.freshness === 'current' ? { ...observation, freshness } : observation,
          ),
        }
      : stored;
    const detail = { snapshotId, entry, supportingFile };
    const file = record.files.get(entryId);
    const support =
      supportingFile === undefined ? undefined : file?.skillSupport?.files.get(supportingFile);
    if (supportingFile !== undefined && !support) return null;
    if (!file)
      return entry.category === 'tools'
        ? detail
        : {
            ...detail,
            contentStatus: 'unavailable',
            reason: 'The source adapter supplied metadata without accessible document content.',
          };

    const root = context.instructions.roots.find(({ id }) => id === file.rootId);
    const unavailable = {
      ...detail,
      contentStatus: 'unavailable' as const,
      reason: 'The historical source is no longer accessible in this scope.',
    };
    if (root?.workspace.cacheIdentity !== file.rootIdentity) return unavailable;
    const text = await currentFile(root, file.relative);
    if (text === undefined) return unavailable;
    if (instructionHash(text) !== file.hash)
      return {
        ...detail,
        contentStatus: 'changed',
        reason: 'The current source differs from the captured document.',
      };
    const workspaceId = context.workspaces.get(root.id);
    const supportingSource = support && (await currentFileBytes(root, support.relative));
    if (support && !supportingSource)
      return {
        ...unavailable,
        reason: 'The historical supporting file is no longer accessible in this scope.',
      };
    if (support && supportingSource && supportDigest(supportingSource.bytes) !== support.hash)
      return {
        ...detail,
        contentStatus: 'changed',
        reason: 'The current supporting file differs from the captured document.',
      };
    const range = supportingSource
      ? { path: supportingSource.path, lineStart: 1 }
      : workspaceId && file.anchor
        ? await verifyInstructionLocation(root.workspace, file.relative, file.anchor)
        : undefined;
    const latest = await this.options.resolve(record.snapshot.scope);
    if (!latest || scopeIdentity(latest) !== record.scopeIdentity) return null;
    if (
      !latest.instructions.roots.some(
        ({ id, workspace }) => id === root.id && workspace.cacheIdentity === file.rootIdentity,
      )
    )
      return unavailable;
    const preview = supportingSource
      ? supportingText.test(supportingFile ?? '') && !supportingSource.bytes.includes(0)
        ? utf8(supportingSource.bytes)
        : undefined
      : text;
    return {
      ...detail,
      entry: file.skillSupport
        ? { ...entry, supportingFiles: [...file.skillSupport.files.keys()] }
        : entry,
      content: preview === undefined ? undefined : redactDiagnosticText(preview),
      contentStatus: 'available',
      reason:
        supportingSource && preview === undefined
          ? 'This supporting file has no UTF-8 text preview.'
          : !supportingSource && file.skillSupport?.partial
            ? 'The supporting file list reached a discovery or size limit, or some files could not be read.'
            : undefined,
      sourceTarget:
        range && workspaceId && latest.workspaces.get(root.id) === workspaceId
          ? { workspaceId, ...range }
          : undefined,
    };
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private generation(key: string) {
    return this.scopeGenerations.get(key) ?? this.globalGeneration;
  }

  private releaseScope(key: string) {
    if (!this.latest.has(key) && ![...this.pending.values()].some((request) => request.key === key))
      this.scopeGenerations.delete(key);
  }

  private freshness(record: CapturedSnapshot): 'historical' | 'stale' | undefined {
    const key = scopeKey(record.snapshot.scope);
    const latest = this.latest.get(key);
    if (latest && latest !== record) return 'historical';
    if (
      record.generation !== this.generation(key) ||
      this.now() - record.snapshot.capturedAt >= freshnessMs
    )
      return 'stale';
  }

  private async collect(
    scope: CatalogScope,
    context: CatalogContext,
    generation: number,
    offer: CatalogWorkspaceToolOffer | undefined,
    audit?: AuditCatalogSource,
  ): Promise<CatalogSnapshot> {
    const observedAt = this.now();
    const adapters = this.options.adapters ?? [];
    const [instructions, results] = await Promise.all([
      instructionContribution(scope, context, observedAt, audit),
      Promise.allSettled(
        adapters.map(async (adapter) => {
          const result = await adapter.collect(scope, context);
          return {
            entries: result.entries.map((entry) => catalogEntrySchema.parse(redact(entry))),
            coverage: result.coverage.map((entry) => catalogCoverageSchema.parse(redact(entry))),
          };
        }),
      ),
    ]);
    const entries = instructions.entries;
    const coverage = instructions.coverage;
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        entries.push(...result.value.entries);
        coverage.push(...result.value.coverage);
      } else {
        for (const row of adapters[index]!.unavailable)
          coverage.push({
            ...row,
            state: 'unknown',
            reason: row.reason ?? 'The discovery adapter was unavailable.',
          });
      }
    }
    if (offer && scope.kind === 'agent') {
      entries.push(
        ...offer.workflowTools.map((tool): CatalogEntry => ({
          ...tool,
          id: `ltcook:tool:${tool.name}`,
          category: 'tools',
          source: 'ltcook',
          scopes: [scope],
          provenance: [{ origin: 'Workspace MCP workflow tool definitions' }],
          transport: 'mcp',
          observations: [
            {
              claim: 'registered',
              state: 'confirmed',
              observedAt,
              freshness: 'current',
              provenance: 'Workspace MCP workflow tool definitions',
            },
          ],
        })),
      );
      for (const entry of entries) {
        if (entry.source !== 'ltcook' || !offer.restrictions.has(entry.name)) continue;
        const restriction = offer.restrictions.get(entry.name);
        entry.observations.push({
          claim: 'applicable',
          state: restriction ? 'excluded' : 'confirmed',
          observedAt,
          freshness: 'current',
          provenance: 'Workspace MCP adapter offer',
          reason: restriction
            ? `${offer.sessionKind} session. ${restriction}`
            : `Offered by the MCP adapter for this ${offer.sessionKind} session.`,
          agentId: scope.agentId,
          nativeSessionId: context.nativeSessionId,
          checkoutId: offer.checkoutId,
        });
      }
    }
    const current = await this.options.resolve(scope);
    const offerKey = workspaceOfferKey(offer);
    const currentOffer = current && (await this.matchingWorkspaceOffer(scope, current));
    const key = scopeKey(scope);
    if (
      !current ||
      accessIdentity(current) !== accessIdentity(context) ||
      current.agentLive !== context.agentLive ||
      workspaceOfferKey(currentOffer) !== offerKey ||
      generation !== this.generation(key)
    )
      throw new CatalogSelectionError(
        'stale',
        'Catalog scope changed during discovery. Refresh to inspect the current scope.',
      );
    const capturedAt = this.now();
    const session =
      scope.kind === 'agent'
        ? {
            agentId: context.agentId ?? scope.agentId,
            nativeSessionId: context.nativeSessionId,
            checkoutId: context.checkoutId,
            workspaceId: context.workspaceId,
            harness: context.harness,
            model: context.model && redactDiagnosticText(context.model),
            teamId: context.teamId,
            role: context.role,
            live: context.agentLive,
          }
        : undefined;
    const snapshot = {
      id: instructionHash(JSON.stringify([key, context.identity, capturedAt, ++this.sequence])),
      scope,
      capturedAt,
      scopeOptions: scopeOptions(current),
      session,
      entries: mergeEntries(entries),
      coverage: unique(coverage),
    } satisfies CatalogSnapshot;
    const captured = {
      snapshot,
      scopeIdentity: scopeIdentity(context),
      accessIdentity: accessIdentity(context),
      generation,
      offerKey,
      files: instructions.files,
    };
    // > A historical Audit file set must not replace the ordinary browse cache.
    if (!audit) this.latest.set(key, captured);
    this.snapshots.set(snapshot.id, captured);
    if (this.snapshots.size > maxSnapshots) {
      const first = this.snapshots.keys().next().value;
      if (first) {
        const expired = this.snapshots.get(first)!;
        this.snapshots.delete(first);
        const expiredKey = scopeKey(expired.snapshot.scope);
        if (this.latest.get(expiredKey) === expired) this.latest.delete(expiredKey);
        this.releaseScope(expiredKey);
      }
    }
    return snapshot;
  }
}
