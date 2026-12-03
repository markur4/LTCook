import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  parseFrontmatter,
} from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { redactDiagnosticText } from '@ltcook/inspection-contracts/diagnostic-redaction';
import type {
  CatalogCoverage,
  CatalogEntry,
  CatalogObservation,
  CatalogScope,
  CatalogSource,
} from '@ltcook/inspection-contracts/catalog';
import { readBoundedFile } from '../../repository/filesystem.js';
import { parseInspectDocuments, type InspectNode } from '../../repository/inspect/adapters.js';
import { openRepositoryWorkspace, type RepositoryWorkspace } from '../../repository/workspace.js';
import { managedPiRegistryDomain } from '@ltcook/inspection-contracts/catalog';
import type { CatalogAdapter, CatalogContext } from './service.js';

const piOrigin = 'Pi native tool registry';
const maxToolCount = 128;
const maxObservationAgeMs = 120_000;
const maxObservationBytes = 56_000;
const maxConfigBytes = 256 * 1024;
const maxRetainedSessions = 256;
const text = z.string().min(1).max(256);
const transport = z.enum(['stdio', 'http', 'sse']);
const exposure = z.enum(['direct', 'model-only', 'codemode', 'deferred', 'hidden']);
const serverSchema = z.strictObject({
  name: text,
  transport: transport.optional(),
  enabled: z.boolean().optional(),
});
const nativeToolSchema = z.strictObject({
  name: text,
  description: z.string().max(2048).optional(),
  active: z.boolean(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  sourcePath: z.string().max(1024).optional(),
  namespace: text.optional(),
  exposure: exposure.optional(),
  builtin: z.boolean().optional(),
  ltcook: z.boolean().optional(),
  sourceKind: z.enum(['user', 'repository', 'third-party', 'session']).optional(),
});
const guidanceSchema = z.strictObject({
  path: z.string().min(1).max(1024),
  kind: z.enum(['rule', 'skill']),
  applicable: z.boolean(),
  loaded: z.boolean(),
  explicitOnly: z.boolean().optional(),
});
export const piCatalogObservationSchema = z.strictObject({
  nativeSessionId: text,
  observedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  tools: z.array(nativeToolSchema).max(maxToolCount),
  servers: z.array(serverSchema).max(maxToolCount).optional(),
  guidance: z.array(guidanceSchema).max(maxToolCount).optional(),
  limited: z.boolean().optional(),
});

export type PiCatalogObservation = z.infer<typeof piCatalogObservationSchema>;
export type CatalogMcpDeclaration = z.infer<typeof serverSchema>;
export type PiCatalogGuidance = z.infer<typeof guidanceSchema>;
type PiCatalogTool = z.infer<typeof nativeToolSchema>;

export interface CatalogPaseoAgent {
  id: string;
  cwd: string;
  workspaceId?: string;
  harness: 'pi' | 'codex';
  provider: string;
  runtimeSessionId?: string;
  storedSessionId?: string;
  sessionId?: string;
  teamId?: string;
  role?: string;
  live: boolean;
  model?: string;
}

interface PiEvidence {
  sessionId: string;
  checkoutId: string;
  observation: PiCatalogObservation;
  historical?: boolean;
}

/** Retain observations only for the authenticated native session and checkout that supplied them. */
export class CatalogPiObservations {
  private readonly sessions = new Map<string, PiEvidence>();

  constructor(private readonly now = Date.now) {}

  record(agent: CatalogPaseoAgent, checkoutId: string, observation: PiCatalogObservation): boolean {
    if (
      !agent.live ||
      agent.harness !== 'pi' ||
      !agent.sessionId ||
      agent.runtimeSessionId !== observation.nativeSessionId ||
      observation.observedAt > this.now() + 5000
    )
      return false;
    const previous = this.sessions.get(agent.id);
    if (
      previous?.sessionId === agent.sessionId &&
      previous.checkoutId === checkoutId &&
      previous.observation.nativeSessionId === observation.nativeSessionId &&
      previous.observation.observedAt >= observation.observedAt
    )
      return true;
    this.sessions.delete(agent.id);
    this.sessions.set(agent.id, { sessionId: agent.sessionId, checkoutId, observation });
    if (this.sessions.size > maxRetainedSessions) {
      const oldest = this.sessions.keys().next();
      if (!oldest.done) this.sessions.delete(oldest.value);
    }
    return true;
  }

  get(agent: CatalogPaseoAgent, checkoutId: string) {
    const stored = this.sessions.get(agent.id);
    const nativeSessionId = agent.runtimeSessionId ?? agent.storedSessionId;
    if (
      !stored ||
      agent.sessionId !== stored.sessionId ||
      checkoutId !== stored.checkoutId ||
      nativeSessionId !== stored.observation.nativeSessionId
    )
      return;
    if (!agent.live || !agent.runtimeSessionId) stored.historical = true;
    const freshness: CatalogObservation['freshness'] = stored.historical
      ? 'historical'
      : this.now() - stored.observation.observedAt >= maxObservationAgeMs
        ? 'stale'
        : 'current';
    return { observation: stored.observation, freshness };
  }
}

function entryId(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

const safeSchemaKey = /^[\w .$:/-]{1,256}$/;
const sensitiveSchemaKey = /^(?:default|example|examples|const|enum|description|\$comment)$/i;

function safeParameters(input: unknown, environment: NodeJS.ProcessEnv) {
  const budget = { remaining: 600, bytes: 10_000 };
  function copy(value: unknown, depth: number): unknown {
    if (--budget.remaining < 0 || depth > 12) throw new Error('Tool schema exceeds limits.');
    if (typeof value === 'string') {
      const result = redactDiagnosticText(value, environment).slice(0, 2048);
      budget.bytes -= result.length;
      if (budget.bytes < 0) throw new Error('Tool schema exceeds limits.');
      return result;
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (Array.isArray(value)) return value.map((child) => copy(child, depth + 1));
    if (!value || typeof value !== 'object') return undefined;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => safeSchemaKey.test(key) && !sensitiveSchemaKey.test(key))
        .map(([key, child]) => [redactDiagnosticText(key, environment), copy(child, depth + 1)]),
    );
  }
  try {
    const parsed = z.record(z.string(), z.unknown()).safeParse(copy(input, 0));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Sample declarations from Pi's registries. No tools, commands, or providers are invoked. */
export function collectPiCatalogObservation({
  nativeSessionId,
  tools,
  activeNames,
  ltcookNames,
  servers = [],
  guidance,
  now = Date.now,
  environment = process.env,
}: {
  nativeSessionId: string;
  tools: readonly {
    name: string;
    description: string;
    parameters: unknown;
    sourceInfo: {
      path: string;
      source: string;
      scope: 'user' | 'project' | 'temporary';
      origin: 'package' | 'top-level';
    };
    exposure: PiCatalogTool['exposure'];
    namespace?: { name: string };
  }[];
  activeNames: readonly string[];
  ltcookNames: ReadonlySet<string>;
  servers?: readonly CatalogMcpDeclaration[];
  guidance?: readonly PiCatalogGuidance[];
  now?: () => number;
  environment?: NodeJS.ProcessEnv;
}): PiCatalogObservation {
  const active = new Set(activeNames);
  const clean = (data: string, limit: number) =>
    redactDiagnosticText(data, environment).slice(0, limit);
  const observation: PiCatalogObservation = {
    nativeSessionId,
    observedAt: now(),
    tools: [],
    servers: servers.slice(0, maxToolCount).map(({ name, transport, enabled }) => ({
      name: clean(name, 256),
      ...(transport && { transport }),
      ...(enabled !== undefined && { enabled }),
    })),
  };
  let bytes = Buffer.byteLength(JSON.stringify(observation));
  for (const tool of tools) {
    if (observation.tools.length === maxToolCount) break;
    const { path: sourcePath, scope, origin } = tool.sourceInfo;
    const sourceKind =
      origin === 'package'
        ? 'third-party'
        : scope === 'project'
          ? 'repository'
          : scope === 'temporary'
            ? 'session'
            : 'user';
    const row: PiCatalogTool = {
      name: clean(tool.name, 256),
      description: clean(tool.description, 2048),
      active: active.has(tool.name),
      parameters: safeParameters(tool.parameters, environment),
      sourcePath: clean(sourcePath, 1024),
      namespace: tool.namespace ? clean(tool.namespace.name, 256) : undefined,
      exposure: tool.exposure,
      builtin: tool.sourceInfo.source === 'builtin',
      sourceKind,
      ltcook: sourcePath === '<inline:ltcook-native>' && ltcookNames.has(tool.name),
    };
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > maxObservationBytes) break;
    observation.tools.push(row);
  }
  if (guidance) {
    observation.guidance = [];
    for (const resource of guidance) {
      if (!path.isAbsolute(resource.path) || clean(resource.path, 1024) !== resource.path) continue;
      if (observation.guidance.length === maxToolCount) break;
      const { path: file, kind, applicable, loaded, explicitOnly } = resource;
      const row = { path: file, kind, applicable, loaded, explicitOnly };
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > maxObservationBytes) break;
      observation.guidance.push(row);
    }
  }
  if (observation.tools.length !== tools.length || servers.length > maxToolCount)
    observation.limited = true;
  return observation;
}

const builtins = [
  createReadToolDefinition,
  createBashToolDefinition,
  createPowerShellToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
];

function piBuiltinId(name: string) {
  return entryId('harness-pi', 'built-in', name);
}

function piBuiltinEntries(observedAt: number, environment: NodeJS.ProcessEnv): CatalogEntry[] {
  return builtins.map((definition) => {
    const { name, description, parameters } = definition(process.cwd());
    return {
      id: piBuiltinId(name),
      category: 'tools',
      name,
      description,
      parameters: safeParameters(parameters, environment),
      source: 'harness-pi',
      transport: 'native',
      scopes: [{ kind: 'harness', harness: 'pi' }],
      provenance: [{ origin: 'Pi SDK built-in definition' }],
      observations: [
        {
          claim: 'discovered',
          state: 'confirmed',
          freshness: 'current',
          observedAt,
          provenance: 'Pi SDK built-in definition',
        },
      ],
    };
  });
}

const opaqueCoverage: readonly CatalogCoverage[] = [
  {
    source: 'harness-codex',
    category: 'tools',
    claim: 'registered',
    domain: 'Codex runtime registry',
    state: 'unknown',
    reason: 'The pinned host exposes no read-only Codex tool registry.',
  },
  {
    source: 'harness-codex',
    category: 'tools',
    claim: 'exposed',
    domain: 'Codex model exposure',
    state: 'unknown',
    reason: 'The pinned host exposes no native tool exposure list.',
  },
  {
    source: 'harness-codex',
    category: 'instructions',
    claim: 'loaded',
    domain: 'Effective Codex instructions',
    state: 'unknown',
    reason: 'The host exposes no effective instruction inventory.',
  },
  {
    source: 'harness-codex',
    category: 'skills',
    claim: 'loaded',
    domain: 'Effective Codex skills',
    state: 'unknown',
    reason: 'Paseo command discovery can start or reconnect a Codex session.',
  },
  {
    source: 'harness-codex',
    category: 'skills',
    claim: 'invoked',
    domain: 'Codex skill invocation',
    state: 'unknown',
    reason: 'The pinned host exposes no invocation registry.',
  },
  {
    source: 'harness-pi',
    category: 'instructions',
    claim: 'loaded',
    domain: 'Effective Pi prompt',
    state: 'partial',
    reason:
      'File-backed guidance evidence is available separately. The effective prompt is opaque.',
  },
  {
    source: 'harness-pi',
    category: 'skills',
    claim: 'invoked',
    domain: 'Pi skill invocation',
    state: 'unknown',
    reason: 'The native registration inventory does not observe invocation.',
  },
  {
    source: 'model-provider',
    category: 'tools',
    claim: 'exposed',
    domain: 'Provider-side tool assembly',
    state: 'unknown',
    reason: 'Tools supplied or rewritten by a model provider are opaque to Catalog.',
  },
  {
    source: 'model-provider',
    category: 'instructions',
    claim: 'loaded',
    domain: 'Provider-side instructions',
    state: 'unknown',
    reason: 'Instructions supplied by a model provider are opaque to Catalog.',
  },
  {
    source: 'paseo',
    category: 'tools',
    claim: 'registered',
    domain: 'Paseo native tool registry',
    state: 'unknown',
    reason: 'The pinned host does not expose a passive Paseo tool registry.',
  },
  {
    source: 'third-party',
    category: 'tools',
    claim: 'registered',
    domain: 'External MCP registrations',
    state: 'partial',
    reason:
      'Catalog observes passive declarations and tools already materialized in a native registry.',
  },
  {
    source: 'third-party',
    category: 'tools',
    claim: 'executable',
    domain: 'External MCP execution',
    state: 'unknown',
    reason: 'Catalog does not connect to servers or test execution.',
  },
];

function piCoverage(evidence: ReturnType<CatalogPiObservations['get']>): CatalogCoverage[] {
  return (['registered', 'active', 'exposed', 'executable'] as const).map((claim) => {
    const state =
      claim === 'exposed' || claim === 'executable' || evidence?.freshness !== 'current'
        ? 'unknown'
        : evidence.observation.limited
          ? 'partial'
          : 'complete';
    return {
      source: 'harness-pi',
      category: 'tools',
      claim,
      domain: managedPiRegistryDomain,
      state,
      reason:
        claim === 'exposed'
          ? 'Pi can filter active registrations when preparing each model request.'
          : claim === 'executable'
            ? 'Runtime policies and approvals are checked for each request.'
            : state === 'complete'
              ? undefined
              : !evidence
                ? 'No matching native Pi observation is available.'
                : evidence.freshness === 'current'
                  ? 'The native observation exceeded the collection bounds.'
                  : 'Only an older native Pi observation is available.',
    };
  });
}

function piToolEntry(
  tool: PiCatalogTool,
  agent: CatalogPaseoAgent,
  checkoutId: string,
  evidence: NonNullable<ReturnType<CatalogPiObservations['get']>>,
): CatalogEntry {
  const { observation, freshness } = evidence;
  const mcp = tool.namespace?.startsWith('mcp__');
  const source: CatalogSource = tool.ltcook
    ? 'ltcook'
    : tool.builtin
      ? 'harness-pi'
      : mcp
        ? 'third-party'
        : (tool.sourceKind ?? 'session');
  const provenance = { origin: piOrigin, path: tool.sourcePath, mechanism: 'Pi extension API' };
  const common = {
    observedAt: observation.observedAt,
    freshness,
    provenance: piOrigin,
    agentId: agent.id,
    nativeSessionId: observation.nativeSessionId,
    checkoutId,
  };
  return {
    id: tool.ltcook
      ? `ltcook:tool:${tool.name}`
      : tool.builtin && tool.sourcePath === `builtin:${tool.name}`
        ? piBuiltinId(tool.name)
        : entryId(
            source,
            tool.sourcePath ?? observation.nativeSessionId,
            tool.namespace ?? '',
            tool.name,
          ),
    category: 'tools',
    name: tool.name,
    description: tool.description,
    source,
    scopes: [{ kind: 'agent', agentId: agent.id }],
    provenance: [provenance],
    observations: [
      { ...common, claim: 'registered', state: 'confirmed' },
      { ...common, claim: 'active', state: tool.active ? 'confirmed' : 'excluded' },
      {
        ...common,
        claim: 'exposed',
        state: 'unknown',
        reason: 'The prepared model request can filter active registrations.',
      },
      {
        ...common,
        claim: 'executable',
        state: 'unknown',
        reason: 'The native registry does not establish approval or permission for an invocation.',
      },
    ],
    parameters: tool.parameters,
    namespace: tool.namespace,
    transport: mcp ? 'mcp' : 'native',
    restrictions: tool.exposure ? [`Pi exposure policy: ${tool.exposure}`] : undefined,
  };
}

const mcpDeclarationSchema = z.object({
  command: z.string().optional(),
  url: z.string().optional(),
  enabled: z.boolean().optional(),
  type: z.string().optional(),
});

/** Keep credentials, commands, endpoints, environment and arguments outside the Catalog boundary. */
export function declaredMcpServer(name: string, input: unknown): CatalogMcpDeclaration | undefined {
  const parsed = mcpDeclarationSchema.safeParse(input);
  if (!parsed.success || !text.safeParse(name).success) return;
  const { command, url, enabled, type } = parsed.data;
  if (command === undefined && url === undefined && enabled === undefined && type === undefined)
    return;
  return {
    name,
    transport:
      command !== undefined || type === 'stdio'
        ? 'stdio'
        : type === 'sse'
          ? 'sse'
          : url !== undefined || type === 'http' || type === 'streamable-http'
            ? 'http'
            : undefined,
    enabled,
  };
}

function inspectField(node: InspectNode | undefined, key: string): InspectNode | undefined {
  return node?.kind === 'object'
    ? node.entries.find((entry) => entry.key === key)?.node
    : undefined;
}

function configDeclarations(
  document: InspectNode | undefined,
  harness: CatalogPaseoAgent['harness'],
) {
  const table = inspectField(document, harness === 'pi' ? 'mcpServers' : 'mcp_servers');
  if (table === undefined) return [];
  if (table.kind !== 'object') throw new Error('Invalid MCP declaration table.');
  return table.entries.map(({ key, node }) => {
    const fields = ['command', 'url', 'type', 'enabled'].flatMap((field) => {
      const value = inspectField(node, field);
      return value?.kind === 'string' || value?.kind === 'boolean' ? [[field, value.value]] : [];
    });
    return declaredMcpServer(key, Object.fromEntries(fields));
  });
}

/** Report file-backed user-layer declarations. Session flags can still override the result. */
async function codexDisabledSkills(
  document: InspectNode | undefined,
  workspace: RepositoryWorkspace,
  environment: NodeJS.ProcessEnv,
): Promise<CatalogEntry[]> {
  const config = inspectField(inspectField(document, 'skills'), 'config');
  if (config?.kind !== 'array') return [];
  const rules = config.items.flatMap<{ path?: string; name?: string; enabled: boolean }>((item) => {
    const file = inspectField(item, 'path');
    const name = inspectField(item, 'name');
    const enabled = inspectField(item, 'enabled');
    if (enabled?.kind !== 'boolean') return [];
    if (!name && file?.kind === 'string' && path.isAbsolute(file.value))
      return [{ path: path.normalize(file.value), enabled: enabled.value }];
    if (!file && name?.kind === 'string' && name.value.trim())
      return [{ name: name.value.trim(), enabled: enabled.value }];
    return [];
  });
  const entries: CatalogEntry[] = [];
  const origin = 'Codex user skill configuration';
  const observedAt = Date.now();
  const paths = new Set(rules.flatMap((rule) => (rule.path && !rule.enabled ? [rule.path] : [])));
  for (const selector of [...paths].slice(0, 128)) {
    const relative = path.relative(workspace.root, selector).split(path.sep).join('/');
    if (path.posix.basename(relative) !== 'SKILL.md' || relative.startsWith('../')) continue;
    try {
      await workspace.assertUnchanged();
      const file = await workspace.resolvePath(relative, { kind: 'file' });
      const content = await readBoundedFile(file.absolute, maxConfigBytes);
      if (!content) continue;
      const { name } = parseFrontmatter(content.toString('utf8')).frontmatter;
      if (typeof name !== 'string' || !/^[\w.-]+$/.test(name)) continue;
      const rule = rules.findLast(
        (candidate) => candidate.path === selector || candidate.name === name,
      );
      if (rule?.enabled !== false) continue;
      await workspace.assertUnchanged();
      const evidence = { observedAt, freshness: 'current' as const, provenance: origin };
      entries.push({
        id: entryId(workspace.root, workspace.cacheIdentity, file.relative),
        name: redactDiagnosticText(name, environment),
        category: 'skills',
        source: 'user',
        scopes: [{ kind: 'global' }, { kind: 'harness', harness: 'codex' }],
        provenance: [{ origin, mechanism: 'config.toml [[skills.config]] path rule' }],
        restrictions: [
          'The Codex user configuration declares this skill disabled. Session flags may override it.',
        ],
        observations: [
          {
            ...evidence,
            claim: 'configured',
            state: 'excluded',
            reason: 'The Codex user configuration declares this skill disabled.',
          },
          ...(['exposed', 'loaded', 'invoked'] as const).map((claim) => ({
            ...evidence,
            claim,
            state: 'unknown' as const,
            reason: 'This declaration does not establish effective native session behavior.',
          })),
        ],
      });
    } catch {
      // > Do not expose declarations for paths that Catalog cannot verify or read.
    }
  }
  return entries;
}

function mcpEntry({
  declaration,
  scopes,
  sourceIdentity,
  origin,
  relative,
  observation,
  environment,
}: {
  declaration: CatalogMcpDeclaration;
  scopes: CatalogScope[];
  sourceIdentity: string;
  origin: string;
  relative?: string;
  observation: Pick<
    CatalogObservation,
    'observedAt' | 'freshness' | 'agentId' | 'nativeSessionId' | 'checkoutId'
  >;
  environment: NodeJS.ProcessEnv;
}): CatalogEntry {
  const name = redactDiagnosticText(declaration.name, environment);
  return {
    id: entryId('mcp-server', sourceIdentity, name),
    category: 'tools',
    name,
    description: 'MCP server declaration',
    source: 'third-party',
    scopes,
    provenance: [{ origin, path: relative, mechanism: 'MCP configuration' }],
    transport: declaration.transport ? `mcp/${declaration.transport}` : 'mcp',
    restrictions:
      declaration.enabled === false ? ['Disabled in this configuration layer.'] : undefined,
    observations: [
      { ...observation, provenance: origin, claim: 'configured', state: 'confirmed' },
      {
        ...observation,
        provenance: origin,
        claim: 'registered',
        state: 'unknown',
        reason: 'A configuration declaration does not enumerate the server’s registrations.',
      },
      {
        ...observation,
        provenance: origin,
        claim: 'exposed',
        state: 'unknown',
        reason: 'The declaration does not establish exposure in a session.',
      },
      {
        ...observation,
        provenance: origin,
        claim: 'executable',
        state: 'unknown',
        reason:
          declaration.enabled === false
            ? 'This declaration is disabled. Effective layered permissions are unverified.'
            : 'The server was not contacted by Catalog.',
      },
    ],
  };
}

interface McpConfigTarget {
  workspace: RepositoryWorkspace;
  relative: string;
  harness: CatalogPaseoAgent['harness'];
  scope: CatalogScope;
  origin: string;
}

async function inspectMcpConfig(
  target: McpConfigTarget,
  environment: NodeJS.ProcessEnv,
  codexUserSkills?: RepositoryWorkspace,
) {
  const { workspace, relative, harness, scope, origin } = target;
  const domain = `MCP declarations in ${origin}`;
  const coverage: CatalogCoverage = {
    source: 'third-party',
    category: 'tools',
    claim: 'configured',
    domain,
    state: 'complete',
  };
  try {
    await workspace.assertUnchanged();
    const parent = path.posix.dirname(relative);
    const parentPath = path.join(workspace.root, parent);
    const absent = (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    };
    const parentExists = await lstat(parentPath).catch(absent);
    if (!parentExists) return { entries: [], coverage };
    const directory = await workspace.resolvePath(parent, { kind: 'directory', allowRoot: true });
    const stat = await lstat(path.join(directory.absolute, path.posix.basename(relative))).catch(
      absent,
    );
    if (!stat) return { entries: [], coverage };
    const file = await workspace.resolvePath(relative, { kind: 'file' });
    const buffer = await readBoundedFile(file.absolute, maxConfigBytes);
    if (!buffer) throw new Error('MCP configuration exceeds the read limit.');
    const [document] = parseInspectDocuments(
      buffer.toString('utf8'),
      harness === 'pi' ? 'json' : 'toml',
    );
    const declarations = configDeclarations(document, harness);
    const disabledSkills =
      harness === 'codex' &&
      scope.kind === 'global' &&
      relative === 'config.toml' &&
      codexUserSkills?.root === path.join(workspace.root, 'skills')
        ? await codexDisabledSkills(document, codexUserSkills, environment)
        : [];
    await workspace.assertUnchanged();
    return {
      entries: [
        ...disabledSkills,
        ...declarations
          .filter((value) => value !== undefined)
          .map((declaration) =>
            mcpEntry({
              declaration,
              scopes: [{ kind: 'harness', harness }, scope],
              sourceIdentity: `${workspace.root}/${relative}`,
              origin,
              relative,
              observation: { observedAt: Date.now(), freshness: 'current' },
              environment,
            }),
          ),
      ],
      coverage: declarations.every((value) => value !== undefined)
        ? coverage
        : {
            ...coverage,
            state: 'partial' as const,
            reason: 'Some declarations were invalid or could not be represented safely.',
          },
    };
  } catch {
    return {
      entries: [],
      coverage: {
        ...coverage,
        state: 'unknown' as const,
        reason: 'The authorized configuration could not be inspected safely.',
      },
    };
  }
}

export function createCatalogHarnessAdapter({
  observations,
  environment = process.env,
}: {
  observations: CatalogPiObservations;
  environment?: NodeJS.ProcessEnv;
}): CatalogAdapter {
  return {
    unavailable: [
      {
        source: 'harness-pi',
        category: 'tools',
        claim: 'registered',
        domain: 'Native harness evidence',
        state: 'unknown',
        reason: 'The harness adapter is unavailable.',
      },
    ],
    async collect(scope: CatalogScope, context: CatalogContext) {
      const harness = scope.kind === 'harness' ? scope.harness : context.nativeAgent?.harness;
      const entries: CatalogEntry[] =
        harness === 'codex' ? [] : piBuiltinEntries(Date.now(), environment);
      const coverage = opaqueCoverage.filter(
        ({ source }) =>
          !(harness === 'pi' && source === 'harness-codex') &&
          !(harness === 'codex' && source === 'harness-pi'),
      );
      if (harness !== 'pi') {
        coverage.push({
          source: 'user',
          category: 'skills',
          claim: 'configured',
          domain: 'Codex user skill path rules',
          state: 'partial',
          reason:
            'Catalog verifies disabled declarations for authorized skill files. Other selectors and session-layer overrides remain unknown.',
        });
      }
      const agent = context.nativeAgent;
      const checkoutId = context.checkoutId;
      if (harness !== 'codex') {
        const evidence = agent && checkoutId ? observations.get(agent, checkoutId) : undefined;
        coverage.push(...piCoverage(evidence));
        if (evidence && agent && checkoutId) {
          entries.push(
            ...evidence.observation.tools.map((tool) =>
              piToolEntry(tool, agent, checkoutId, evidence),
            ),
          );
          entries.push(
            ...(evidence.observation.servers ?? []).map((declaration) =>
              mcpEntry({
                declaration,
                scopes: [{ kind: 'agent', agentId: agent.id }],
                sourceIdentity: `native-pi:${evidence.observation.nativeSessionId}`,
                origin: 'Managed Pi launch or extension configuration',
                observation: {
                  freshness: evidence.freshness,
                  observedAt: evidence.observation.observedAt,
                  agentId: agent.id,
                  nativeSessionId: evidence.observation.nativeSessionId,
                  checkoutId,
                },
                environment,
              }),
            ),
          );
        }
      }
      const targets: McpConfigTarget[] = [];
      const home = environment.HOME || homedir();
      for (const candidate of ['pi', 'codex'] as const) {
        if (harness && candidate !== harness) continue;
        const directory =
          candidate === 'pi'
            ? environment.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent')
            : environment.CODEX_HOME || path.join(home, '.codex');
        if (path.isAbsolute(directory)) {
          try {
            targets.push({
              workspace: await openRepositoryWorkspace(directory),
              relative: candidate === 'pi' ? 'mcp.json' : 'config.toml',
              harness: candidate,
              scope: { kind: 'global' },
              origin: `${candidate === 'pi' ? 'Pi' : 'Codex'} user configuration`,
            });
          } catch {
            coverage.push({
              source: 'third-party',
              category: 'tools',
              claim: 'configured',
              domain: `${candidate === 'pi' ? 'Pi' : 'Codex'} user configuration`,
              state: 'unknown',
              reason: 'The configured harness home is unavailable.',
            });
          }
        }
        for (const root of context.instructions.roots) {
          if (root.kind !== 'workspace') continue;
          const workspaceId = context.workspaces.get(root.id);
          const workspaceScope: CatalogScope = workspaceId
            ? { kind: 'workspace', workspaceId }
            : scope;
          targets.push({
            workspace: root.workspace,
            relative: candidate === 'pi' ? '.pi/mcp.json' : '.codex/config.toml',
            harness: candidate,
            scope: workspaceScope,
            origin: `${candidate === 'pi' ? 'Pi' : 'Codex'} repository configuration`,
          });
        }
      }
      const codexUserSkills = context.instructions.roots.find(
        ({ id }) => id === 'codex-user-skills',
      )?.workspace;
      for (const result of await Promise.all(
        targets.map((target) => inspectMcpConfig(target, environment, codexUserSkills)),
      )) {
        entries.push(...result.entries);
        coverage.push(result.coverage);
      }
      return { entries, coverage };
    },
  };
}
