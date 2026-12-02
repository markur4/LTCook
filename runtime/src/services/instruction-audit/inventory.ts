import { createHash } from 'node:crypto';
import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import {
  assertRepositoryPathVisible,
  isRepositoryPathVisible,
  readBoundedFile,
} from '../../repository/filesystem.js';
import type { RepositoryWorkspace } from '../../repository/workspace.js';

const sourceByteLimit = 256 * 1024;
const evidenceLineLimit = 64;

export interface InstructionRange {
  startLine: number;
  endLine: number;
}

export interface InstructionAnchor extends InstructionRange {
  fileHash: string;
  evidenceHash: string;
}

export interface VerifiedInstructionLocation {
  path: string;
  lineStart: number;
  lineEnd: number;
}

export function instructionHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sourceLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function evidenceHash(lines: string[], startLine: number, endLine: number): string {
  return instructionHash(lines.slice(startLine - 1, endLine).join('\n'));
}

/** Capture the exact lines from trusted source bytes. The persistent anchor needs no excerpt. */
export function captureInstructionAnchor(
  text: string,
  { startLine, endLine }: InstructionRange,
): InstructionAnchor | undefined {
  const lines = sourceLines(text);
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length ||
    endLine - startLine >= evidenceLineLimit ||
    !lines.slice(startLine - 1, endLine).some((line) => line.trim())
  ) {
    return;
  }
  return {
    fileHash: instructionHash(text),
    evidenceHash: evidenceHash(lines, startLine, endLine),
    startLine,
    endLine,
  };
}

function relocateInstruction(
  text: string,
  anchor: InstructionAnchor,
): InstructionRange | undefined {
  const lines = sourceLines(text);
  const length = anchor.endLine - anchor.startLine + 1;
  if (!Number.isSafeInteger(length) || length < 1 || length > evidenceLineLimit) return;

  if (
    instructionHash(text) === anchor.fileHash &&
    anchor.endLine <= lines.length &&
    anchor.startLine >= 1 &&
    evidenceHash(lines, anchor.startLine, anchor.endLine) === anchor.evidenceHash
  ) {
    return { startLine: anchor.startLine, endLine: anchor.endLine };
  }

  let match: InstructionRange | undefined;
  for (let startLine = 1; startLine + length - 1 <= lines.length; startLine++) {
    const endLine = startLine + length - 1;
    if (evidenceHash(lines, startLine, endLine) !== anchor.evidenceHash) continue;
    if (match) return;
    match = { startLine, endLine };
  }
  return match;
}

/** Recheck current access and evidence in the root selected by the authenticated caller. */
export async function verifyInstructionLocation(
  workspace: RepositoryWorkspace,
  relative: string,
  anchor: InstructionAnchor,
): Promise<VerifiedInstructionLocation | undefined> {
  try {
    await workspace.assertUnchanged();
    const file = await workspace.resolvePath(relative, { kind: 'file' });
    assertRepositoryPathVisible(file.relative);
    const bytes = await readBoundedFile(file.absolute, sourceByteLimit);
    if (!bytes) return;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const location = relocateInstruction(text, anchor);
    if (!location) return;
    await workspace.assertUnchanged();
    return { path: file.absolute, lineStart: location.startLine, lineEnd: location.endLine };
  } catch {
    // > Missing, changed, unreadable and unauthorized sources cannot be navigated.
    return;
  }
}

export type InstructionApplicability = 'applies' | 'unknown' | 'excluded';
export type InstructionKind = 'rule' | 'skill' | 'role' | 'reference';
export type InstructionRootKind = 'workspace' | 'global' | 'core' | 'team' | 'harness';

export interface InstructionScope {
  authority?: string;
  precedence?: { overrides?: readonly string[]; subjectTo?: readonly string[] };
  actors?: readonly string[];
  harnesses?: readonly string[];
  phases?: readonly string[];
  directory?: string;
  conditions?: Readonly<Record<string, string>>;
  exceptions?: readonly string[];
}

export function scopeIdentity(scope: InstructionScope | undefined) {
  return (
    scope && [
      scope.authority,
      scope.directory,
      [...(scope.actors ?? [])].sort(),
      [...(scope.harnesses ?? [])].sort(),
      [...(scope.phases ?? [])].sort(),
      [...(scope.exceptions ?? [])].sort(),
      scope.precedence && [
        [...(scope.precedence.overrides ?? [])].sort(),
        [...(scope.precedence.subjectTo ?? [])].sort(),
      ],
      Object.entries(scope.conditions ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ]
  );
}

export interface InstructionRoot {
  id: string;
  workspace: RepositoryWorkspace;
  kind: InstructionRootKind;
  scope?: InstructionScope;
}

export interface InstructionSeed {
  rootId: string;
  path: string;
  kind?: InstructionKind;
  scope?: InstructionScope;
  applicability?: InstructionApplicability;
}

export interface InstructionObservation {
  rootId: string;
  path: string;
  actor: string;
  intended: boolean;
  loaded: boolean;
  harness?: string;
  phase?: string;
}

export interface InstructionSource {
  id: string;
  rootId: string;
  path: string;
  kind: InstructionKind;
  scope: InstructionScope;
  applicability: InstructionApplicability;
  hash: string;
  /** In-memory evidence only. Use coverage and anchors for durable reports. */
  text: string;
  observations: readonly Omit<InstructionObservation, 'rootId' | 'path'>[];
}

export interface InstructionCoverage {
  rootId: string;
  path: string;
  state: 'discovered' | 'excluded' | 'inaccessible';
  applicability: InstructionApplicability;
  observedLoaded: boolean;
  reason?: string;
}

export interface InstructionInventory {
  revision: string;
  sources: InstructionSource[];
  coverage: InstructionCoverage[];
  complete: boolean;
}

const sourceCountLimit = 512;
const sourceByteTotalLimit = 4 * 1024 * 1024;
const entriesPerRootLimit = 16_384;
const referenceDepthLimit = 4;
const secretBasename =
  /^(?:auth(?:entication)?|credentials?|secrets?|tokens?|api[-_]?keys?)(?:[.-].+)?$/i;
const instructionBasename =
  /^(?:AGENTS(?:\.override)?|CLAUDE|GEMINI|CONTRIBUTING|SKILL|INSTRUCTIONS)\.md$/i;

function isAuditPath(relative: string): boolean {
  return (
    !relative.includes('\\') &&
    !relative.split('/').some((part) => secretBasename.test(part)) &&
    /\.(?:md|mdx|txt)$/i.test(relative)
  );
}

function directoryScope(relative: string): string | undefined {
  const dir = path.posix.dirname(relative);
  if (dir !== '.') return dir;
}

function discoverySeed(root: InstructionRoot, relative: string): InstructionSeed | undefined {
  const name = path.posix.basename(relative);
  const workspace = root.kind === 'workspace';
  const scopedGuidance = /(?:^|\/)(?:rules|skills|roles|instructions|prompts)\//.test(relative);
  const harnesses = /^\.github\/(?:copilot-instructions\.md$|instructions\/)/i.test(relative)
    ? ['copilot']
    : /(?:^|\/)CLAUDE\.md$/i.test(relative) || relative.startsWith('.claude/')
      ? ['claude']
      : /(?:^|\/)GEMINI\.md$/i.test(relative)
        ? ['gemini']
        : relative.startsWith('.pi/')
          ? ['pi']
          : relative.startsWith('.codex/')
            ? ['codex']
            : undefined;
  if (
    !instructionBasename.test(name) &&
    !(harnesses?.[0] === 'copilot' || /\.instructions\.md$/i.test(name)) &&
    !((!workspace || /^\.(?:agents|pi|codex|claude|github)\//.test(relative)) && scopedGuidance)
  ) {
    return;
  }
  const kind =
    /^SKILL\.md$/i.test(name) || /(?:^|\/)skills\//.test(relative)
      ? 'skill'
      : /(?:^|\/)roles\//.test(relative)
        ? 'role'
        : /^CONTRIBUTING\.md$/i.test(name)
          ? 'reference'
          : 'rule';
  const directory =
    workspace && /^(?:AGENTS(?:\.override)?|CLAUDE|GEMINI)\.md$/i.test(name)
      ? directoryScope(relative)
      : undefined;
  return {
    rootId: root.id,
    path: relative,
    kind,
    ...(harnesses || directory ? { scope: { harnesses, directory } } : {}),
  };
}

async function discoverInstructions(
  root: InstructionRoot,
  signal: AbortSignal,
  managedGlobalRules: boolean,
): Promise<{ seeds: InstructionSeed[]; complete: boolean }> {
  const seeds: InstructionSeed[] = [];
  const pending = ['.'];
  let visited = 0;
  let complete = true;
  while (pending.length) {
    signal.throwIfAborted();
    const relative = pending.pop()!;
    try {
      const directory = await root.workspace.resolvePath(relative, {
        kind: 'directory',
        allowRoot: true,
      });
      const directories: string[] = [];
      for await (const entry of await opendir(directory.absolute)) {
        if (++visited > entriesPerRootLimit) return { seeds, complete: false };
        const child = relative === '.' ? entry.name : path.posix.join(relative, entry.name);
        if (secretBasename.test(entry.name) || !isRepositoryPathVisible(child)) continue;
        if (entry.isDirectory()) directories.push(child);
        // > Full managed Pi loads regular Markdown files in the configured user rules directory.
        if (
          managedGlobalRules &&
          entry.isFile() &&
          child.startsWith('rules/') &&
          child.endsWith('.md')
        ) {
          seeds.push({
            rootId: root.id,
            path: child,
            kind: 'rule',
            applicability: 'applies',
            scope: { harnesses: ['pi'] },
          });
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          const seed = discoverySeed(root, child);
          if (seed) seeds.push(seed);
        }
      }
      directories.sort().reverse();
      pending.push(...directories);
    } catch {
      signal.throwIfAborted();
      complete = false;
    }
  }
  return { seeds, complete };
}

function referencedPaths(text: string, relative: string): string[] {
  const references = new Set<string>();
  const withoutFences = text.replace(/^`{3}[^\n]*\n[\s\S]*?^`{3}[^\n]*$/gm, '');
  for (const match of withoutFences.matchAll(/!?\[[^\]\n]*\]\(<?([^\s)>#]+)(?:#[^\s)>]*)?>?/g)) {
    if (match[0].startsWith('!')) continue;
    const token = match[1];
    if (!token || /[:\\%]/.test(token) || token.startsWith('/')) continue;
    const resolved = path.posix.join(path.posix.dirname(relative), token);
    if (resolved !== '..' && !resolved.startsWith('../') && /\.(?:md|mdx|txt)$/i.test(resolved)) {
      references.add(resolved);
    }
  }
  return [...references].sort();
}

async function instructionFileRemoved(root: RepositoryWorkspace, name: string): Promise<boolean> {
  try {
    const directory = await root.resolvePath(path.posix.dirname(name), {
      kind: 'directory',
      allowRoot: true,
    });
    return await lstat(path.join(directory.absolute, path.posix.basename(name))).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
  } catch {
    return false;
  }
}

/** Inventory roots and any runtime observations are supplied by trusted, authenticated owners. */
export async function collectInstructionInventory({
  roots,
  seeds = [],
  observations = [],
  unavailable = [],
  managedGlobalRules = false,
  signal = new AbortController().signal,
}: {
  roots: readonly InstructionRoot[];
  seeds?: readonly InstructionSeed[];
  observations?: readonly InstructionObservation[];
  unavailable?: readonly InstructionCoverage[];
  managedGlobalRules?: boolean;
  signal?: AbortSignal;
}): Promise<InstructionInventory> {
  const sources: InstructionSource[] = [];
  const coverage: InstructionCoverage[] = [...unavailable];
  const rootById = new Map(roots.map((root) => [root.id, root]));
  if (rootById.size !== roots.length)
    throw new Error('Instruction audit roots must have unique IDs.');
  let complete = unavailable.length === 0;
  const candidates = new Map<string, { seed: InstructionSeed; depth: number }>();
  const keyOf = ({ rootId, path: relative }: Pick<InstructionSeed, 'rootId' | 'path'>) =>
    JSON.stringify([rootId, relative]);
  for (const seed of seeds) candidates.set(keyOf(seed), { seed, depth: 0 });
  for (const root of [...roots].sort((a, b) => a.id.localeCompare(b.id))) {
    const result = await discoverInstructions(
      root,
      signal,
      managedGlobalRules && root.kind === 'global' && root.id === 'global-guidance',
    );
    for (const seed of result.seeds.sort((a, b) => a.path.localeCompare(b.path))) {
      const key = keyOf(seed);
      if (!candidates.has(key)) candidates.set(key, { seed, depth: 0 });
    }
    if (!result.complete) {
      complete = false;
      coverage.push({
        rootId: root.id,
        path: '.',
        state: 'inaccessible',
        applicability: 'unknown',
        observedLoaded: false,
        reason:
          'Discovery could not inspect the entire authorized root within its traversal limit.',
      });
    }
  }

  let totalBytes = 0;
  let inspected = 0;
  for (const { seed, depth } of candidates.values()) {
    signal.throwIfAborted();
    const root = rootById.get(seed.rootId);
    const relative = seed.path;
    const matching = observations
      .filter((observation) => observation.rootId === seed.rootId && observation.path === relative)
      .map(({ rootId: _rootId, path: _path, ...observation }) => observation);
    const applicability =
      seed.applicability ?? (matching.some(({ intended }) => intended) ? 'applies' : 'unknown');
    const entry = {
      rootId: seed.rootId,
      path: relative,
      applicability,
      observedLoaded: matching.some(({ loaded }) => loaded),
    } satisfies Omit<InstructionCoverage, 'state'>;
    if (
      !root ||
      applicability === 'excluded' ||
      !isAuditPath(relative) ||
      path.isAbsolute(relative) ||
      relative.split('/').includes('..')
    ) {
      coverage.push({
        ...entry,
        state: 'excluded',
        reason: 'Source falls outside authorized audit coverage.',
      });
      continue;
    }
    try {
      if (++inspected > sourceCountLimit) throw new Error('limit');
      const file = await root.workspace.resolvePath(relative, { kind: 'file' });
      assertRepositoryPathVisible(file.relative);
      const bytes = await readBoundedFile(file.absolute, sourceByteLimit);
      if (!bytes || totalBytes + bytes.length > sourceByteTotalLimit) throw new Error('limit');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      totalBytes += bytes.length;
      const scope: InstructionScope = {
        authority: root.kind,
        ...root.scope,
        ...seed.scope,
        conditions: { ...root.scope?.conditions, ...seed.scope?.conditions },
        exceptions: [...(root.scope?.exceptions ?? []), ...(seed.scope?.exceptions ?? [])],
      };
      sources.push({
        id: instructionHash(keyOf(seed)),
        rootId: root.id,
        path: file.relative,
        kind: seed.kind ?? 'rule',
        scope,
        applicability,
        hash: instructionHash(text),
        text,
        observations: matching,
      });
      coverage.push({ ...entry, state: 'discovered' });
      for (const referenced of referencedPaths(text, file.relative)) {
        const referencedSeed = {
          rootId: root.id,
          path: referenced,
          kind: 'reference',
          scope,
        } satisfies InstructionSeed;
        const key = keyOf(referencedSeed);
        if (candidates.has(key)) continue;
        if (depth >= referenceDepthLimit || candidates.size >= sourceCountLimit * 2) {
          complete = false;
          coverage.push({
            rootId: root.id,
            path: referenced,
            state: 'excluded',
            applicability: 'unknown',
            observedLoaded: false,
            reason: 'The audit reference limit was reached.',
          });
          continue;
        }
        candidates.set(key, { seed: referencedSeed, depth: depth + 1 });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (await instructionFileRemoved(root.workspace, relative)) {
        coverage.push({ ...entry, state: 'excluded', reason: 'The instruction file is absent.' });
        continue;
      }
      complete = false;
      coverage.push({
        ...entry,
        state: 'inaccessible',
        reason:
          error instanceof Error && error.message === 'limit'
            ? 'The audit file count or byte limit was reached.'
            : 'The instruction file is unavailable, unsafe to read, or not valid UTF-8.',
      });
    }
  }
  await Promise.all(roots.map(({ workspace }) => workspace.assertUnchanged()));
  sources.sort((a, b) => a.id.localeCompare(b.id));
  coverage.sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  return {
    revision: instructionHash(
      JSON.stringify({
        sources: sources.map(({ text: _text, ...source }) => source),
        coverage,
      }),
    ),
    sources,
    coverage,
    complete,
  };
}

/** Check only claims tied to the authorized filesystem or an applicable registered tool catalog. */
export async function verifyInstructionFacts(
  inventory: InstructionInventory,
  roots: readonly InstructionRoot[],
  tools: ReadonlySet<string> | undefined,
  signal: AbortSignal,
): Promise<import('./analyzer.js').InstructionAuditFacts> {
  const findings: import('./analyzer.js').InstructionAuditFacts['findings'][number][] = [];
  let checkedLinks = false;
  let checkedTools = false;
  const rootById = new Map(roots.map((root) => [root.id, root]));
  for (const source of inventory.sources) {
    if (source.applicability === 'excluded') continue;
    const root = rootById.get(source.rootId);
    if (!root) continue;
    for (const [index, line] of source.text.split(/\r?\n/).entries()) {
      signal.throwIfAborted();
      const evidence = [{ sourceId: source.id, startLine: index + 1, endLine: index + 1 }];
      for (const match of line.matchAll(/\[[^\]]+\]\(((?:\.\.?\/)?[\w./-]+\.md)(?:#[^ )]+)?\)/gi)) {
        const linked = path.posix.normalize(
          path.posix.join(path.posix.dirname(source.path), match[1]!),
        );
        if (linked === '..' || linked.startsWith('../') || !isAuditPath(linked)) continue;
        try {
          assertRepositoryPathVisible(linked);
          await root.workspace.resolvePath(linked, { kind: 'file' });
          checkedLinks = true;
        } catch (error) {
          const cause = error instanceof Error ? error.cause : undefined;
          if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) continue;
          checkedLinks = true;
          findings.push({
            category: 'outdated-guidance',
            explanation:
              'This repository-relative instruction link names a file that is absent in the audited checkout.',
            evidence,
          });
        }
      }
      if (
        !tools ||
        source.applicability !== 'applies' ||
        !source.scope.harnesses?.includes('pi') ||
        (root.kind !== 'team' && root.kind !== 'core')
      )
        continue;
      const tool = /\b(?:use|call|invoke)\s+`(?:mcp__ltcook_workspace__)?(ltcook_[a-z_]+)`/i.exec(
        line,
      )?.[1];
      if (!tool) continue;
      checkedTools = true;
      if (!tools.has(tool))
        findings.push({
          category: 'unavailable-tools',
          explanation:
            'This instruction names an LTCook tool absent from the applicable managed Pi registry.',
          evidence,
        });
    }
  }
  return {
    assessments: {
      ...(checkedLinks && { 'outdated-guidance': 'partial' }),
      ...(checkedTools && { 'unavailable-tools': 'partial' }),
    },
    findings,
  };
}
