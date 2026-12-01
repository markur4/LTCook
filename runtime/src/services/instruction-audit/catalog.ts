import { sanitizeEvaluationText } from '../../evals/diagnostics.js';
import type {
  CatalogClaim,
  CatalogEntry,
  CatalogSource,
} from '../../paseo-plugin/shared/catalog.js';
import type {
  AuditFinding,
  AuditSessionIdentity,
} from '../../paseo-plugin/shared/instruction-audit.js';
import type { AuditCatalogCapture } from '../catalog/service.js';
import type { InstructionAuditFacts } from './analyzer.js';
import { instructionHash, type InstructionInventory, type InstructionRoot } from './inventory.js';

/** Only an owning runtime policy may assert an expected capability and its coverage domain. */
export interface AuditCapabilityPolicy {
  category: 'tools' | 'skills';
  name: string;
  path?: string;
  claim: CatalogClaim;
  expectation: 'required' | 'forbidden';
  provenance: string;
  source?: CatalogSource;
  domain?: string;
}

const findingLimit = 64;
const privateSessionMaterial =
  /(?:^|[/_.-])(?:sessions?|conversations?|transcripts?|history|memories|memory|prompts?|auth|credentials?|secrets?)(?:[/_.-]|$)/i;

export function auditCatalogLinks(
  capture: AuditCatalogCapture | undefined,
  inventory: InstructionInventory,
  roots: readonly InstructionRoot[],
): ReadonlyMap<string, string> {
  const links = new Map<string, string>();
  if (!capture) return links;
  const identifiers = new Set(capture.snapshot.entries.map(({ id }) => id));
  const sources = new Map(
    capture.files
      .filter(({ entryId }) => identifiers.has(entryId))
      .map((file) => [
        JSON.stringify([file.rootPath, file.rootIdentity, file.relative, file.hash]),
        file.entryId,
      ]),
  );
  const workspaces = new Map(roots.map(({ id, workspace }) => [id, workspace]));
  for (const source of inventory.sources) {
    const root = workspaces.get(source.rootId);
    if (!root) continue;
    const entryId = sources.get(
      JSON.stringify([root.root, root.cacheIdentity, source.path, source.hash]),
    );
    if (entryId) links.set(source.id, entryId);
  }
  return links;
}

/** Admit only verified, recognized file guidance to the session semantic prompt. */
export function sessionSemanticSourceIds(
  inventory: InstructionInventory,
  links: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  return new Set(
    inventory.sources
      .filter(
        ({ id, kind, path, applicability }) =>
          links.has(id) &&
          (kind === 'rule' || kind === 'role' || kind === 'skill') &&
          applicability !== 'excluded' &&
          !privateSessionMaterial.test(path),
      )
      .map(({ id }) => id),
  );
}

function nativeState(
  entry: CatalogEntry,
  session: AuditSessionIdentity,
  claims: readonly CatalogClaim[],
): 'confirmed' | 'excluded' | 'unknown' {
  const states = entry.observations
    .filter(
      (row) =>
        claims.includes(row.claim) &&
        row.freshness === 'current' &&
        row.agentId === session.agentId &&
        row.nativeSessionId === session.nativeSessionId &&
        row.checkoutId === session.checkoutId,
    )
    .map(({ state }) => state);
  if (states.includes('confirmed') && !states.includes('excluded')) return 'confirmed';
  if (states.length && states.every((state) => state === 'excluded')) return 'excluded';
  return 'unknown';
}

function entryNames(entry: CatalogEntry, name: string): boolean {
  return (
    entry.name === name ||
    (entry.namespace !== undefined && `mcp__${entry.namespace}__${entry.name}` === name) ||
    (entry.source === 'ltcook' && `mcp__ltcook_workspace__${entry.name}` === name)
  );
}

function explicitReferences(line: string) {
  const tools = [
    ...line.matchAll(
      /\x60(?:tool:)?((?:ltcook_|mcp__)[a-zA-Z0-9_-]+)\x60|\x60tool:([a-zA-Z0-9_.-]+)\x60/g,
    ),
  ].map((match) => match[1] ?? match[2]!);
  const skills = [
    ...line.matchAll(
      /(?:^|[\s\x60])\$([a-z][a-z0-9]*(?:-[a-z0-9]+)+)\b|\b(?:use|load|invoke)\s+(?:the\s+)?skill\s+\x60([a-zA-Z0-9_.-]+)\x60/gi,
    ),
  ].map((match) => match[1] ?? match[2]!);
  return { tools: new Set(tools), skills: new Set(skills) };
}

export function auditSessionFacts(
  capture: AuditCatalogCapture,
  inventory: InstructionInventory,
  links: ReadonlyMap<string, string>,
  session: AuditSessionIdentity,
  role: string | undefined,
): InstructionAuditFacts {
  const findings: InstructionAuditFacts['findings'][number][] = [];
  const entries = capture.snapshot.entries;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const registeredLtcookTools = capture.snapshot.coverage.some(
    ({ source, category, claim, domain, state }) =>
      source === 'ltcook' &&
      category === 'tools' &&
      claim === 'registered' &&
      domain === 'LTCook tool registry' &&
      state === 'complete',
  );
  const registryNames = new Set(
    entries
      .filter(({ source, category }) => source === 'ltcook' && category === 'tools')
      .map(({ name }) => name),
  );
  const assessments: InstructionAuditFacts['assessments'] = {
    'unavailable-tools': 'partial',
    'unavailable-skills': 'partial',
    ...(role && { 'applicability-conflict': 'partial' }),
    ...(registeredLtcookTools && { 'outdated-guidance': 'partial' }),
  };
  for (const source of inventory.sources) {
    const entryId = links.get(source.id);
    const guidance = entryId && byId.get(entryId);
    if (findings.length >= findingLimit) break;
    if (role && guidance && source.scope.actors?.length && !source.scope.actors.includes(role)) {
      const loaded = nativeState(guidance, session, ['loaded']) === 'confirmed';
      const selected = loaded || nativeState(guidance, session, ['selected']) === 'confirmed';
      const line = source.text.split(/\r?\n/).findIndex((value) => value.trim()) + 1;
      if (selected && line)
        findings.push({
          category: 'applicability-conflict',
          explanation: loaded
            ? 'The runtime loaded this source in a role excluded by its declared applicability.'
            : 'The runtime selected guidance declared for another role. Loaded content is unknown.',
          evidence: [{ sourceId: source.id, startLine: line, endLine: line }],
          ...(loaded && { confirmed: true }),
        });
    }
    if (source.applicability === 'excluded') continue;
    let fence: string | undefined;
    for (const [index, line] of source.text.split(/\r?\n/).entries()) {
      if (findings.length >= findingLimit) break;
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fenceMatch) {
        if (!fence) fence = fenceMatch;
        else if (fenceMatch[0] === fence[0] && fenceMatch.length >= fence.length) fence = undefined;
        continue;
      }
      if (fence) continue;
      const refs = explicitReferences(line);
      for (const kind of ['tools', 'skills'] as const) {
        const claims: CatalogClaim[] = kind === 'tools' ? ['exposed'] : ['active'];
        for (const name of refs[kind]) {
          if (findings.length >= findingLimit) break;
          const matches = entries.filter(
            (entry) => entry.category === kind && entryNames(entry, name),
          );
          const states = matches.map((entry) => nativeState(entry, session, claims));
          if (states.includes('confirmed')) continue;
          const ltcookName = name.replace(/^mcp__ltcook_workspace__/, '');
          const possiblyOutdated =
            kind === 'tools' &&
            /^ltcook_[a-z_]+$/.test(ltcookName) &&
            !matches.length &&
            registeredLtcookTools &&
            !registryNames.has(ltcookName);
          if (possiblyOutdated) {
            findings.push({
              category: 'outdated-guidance',
              explanation: `This explicit instruction may use an outdated LTCook tool name: ${name}. The current file-backed registry has no registration under that name.`,
              evidence: [{ sourceId: source.id, startLine: index + 1, endLine: index + 1 }],
            });
            continue;
          }
          const excluded = states.length > 0 && states.every((state) => state === 'excluded');
          const exactRegistration =
            kind === 'tools' &&
            (/^mcp__[^_].+__[^_].+$/.test(name) ||
              (/^ltcook_[a-z_]+$/.test(name) &&
                matches.every(({ source }) => source === 'ltcook')));
          const capability = kind === 'tools' ? 'tool exposure' : 'skill availability';
          findings.push({
            category: kind === 'tools' ? 'unavailable-tools' : 'unavailable-skills',
            explanation: excluded
              ? `Current Catalog evidence excludes the observed ${capability} for this explicit reference: ${name}.`
              : `Catalog has insufficient current evidence of ${capability} for this explicit reference: ${name}.`,
            evidence: [{ sourceId: source.id, startLine: index + 1, endLine: index + 1 }],
            catalogEntryIds: matches.slice(0, 8).map(({ id }) => id),
            ...(excluded &&
              exactRegistration &&
              source.applicability === 'applies' && { confirmed: true }),
          });
        }
      }
    }
  }
  return { assessments, findings };
}

export function auditCatalogPolicy(
  capture: AuditCatalogCapture,
  session: AuditSessionIdentity,
  policy: readonly AuditCapabilityPolicy[],
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const rule of policy) {
    if (findings.length >= findingLimit) break;
    const matches = capture.snapshot.entries.filter(
      (entry) =>
        entry.category === rule.category &&
        (rule.source === undefined || entry.source === rule.source) &&
        (rule.path
          ? entry.provenance.some(({ path }) => path === rule.path)
          : entryNames(entry, rule.name)),
    );
    const present = matches.filter(
      (entry) => nativeState(entry, session, [rule.claim]) === 'confirmed',
    );
    const excluded =
      matches.length > 0 &&
      matches.every((entry) => nativeState(entry, session, [rule.claim]) === 'excluded');
    const completeAbsence =
      matches.length === 0 &&
      Boolean(
        rule.source &&
        rule.domain &&
        capture.snapshot.coverage.some(
          ({ source, category, claim, domain, state }) =>
            source === rule.source &&
            category === rule.category &&
            claim === rule.claim &&
            domain === rule.domain &&
            state === 'complete',
        ),
      );
    if (rule.expectation === 'required' ? present.length : !present.length) continue;
    const confirmed =
      rule.expectation === 'forbidden' ||
      (excluded && Boolean(rule.path || rule.source)) ||
      completeAbsence;
    const category = rule.expectation === 'required' ? 'missing-capability' : 'unexpected-exposure';
    const reason =
      rule.expectation === 'forbidden'
        ? 'Current native evidence shows a capability that the owning policy forbids'
        : confirmed
          ? 'The owning policy requires a capability that current evidence excludes'
          : 'The owning policy requires a capability whose status is unknown';
    findings.push({
      id: instructionHash(
        JSON.stringify([
          category,
          session,
          rule.category,
          rule.source,
          rule.domain,
          rule.claim,
          rule.path ?? rule.name,
        ]),
      ),
      category,
      confidence: confirmed ? 'confirmed' : 'potential',
      status: 'active',
      explanation: sanitizeEvaluationText(
        `${reason}: ${rule.name} (${rule.claim}). Policy: ${rule.provenance}.`,
      ),
      sources: (rule.expectation === 'forbidden' ? present : matches).slice(0, 8).map((entry) => ({
        id: entry.id,
        label: sanitizeEvaluationText(entry.name),
        catalogEntryId: entry.id,
        locationAvailable: false as const,
      })),
    });
  }
  return findings;
}
