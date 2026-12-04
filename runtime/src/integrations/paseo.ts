import { paseoEvaluationEnvironment } from '../paseo-plugin/shared/evals.js';
import { redactDiagnosticText, type Telemetry } from '../diagnostics/telemetry.js';
import { paseoDiagnosticEvent } from '../diagnostics/paseo.js';
import {
  observePaseoTimeline,
  type PaseoDiagnosticReporter,
} from '../paseo-plugin/server/paseo-diagnostics.js';
import type { PlanningDialogEvent } from './planning-dialogs.js';
import { createHostClient } from '@getpaseo/client/node';
import { getParentAddressFromLabels, PARENT_AGENT_ID_LABEL } from '@getpaseo/protocol/agent-labels';
import type { ProviderSubagentDescriptorPayload } from '@getpaseo/protocol/messages';
import {
  createPaseoApi,
  type PaseoAgent,
  type PaseoApi,
  type PaseoAgentCreateOptions,
  type PaseoWorkspace,
} from '@getpaseo/client';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import { z } from 'zod';
import type {
  AgentBackend,
  CreateAgentOptions,
  NativeAgent,
  NativeLifecycleObservation,
  RuntimeController,
  TeamMember,
} from '../workflow-api/index.js';
import { localInferencePolicy, requireLocalInference } from './local-inference.js';
import { prepareOllamaModel } from './ollama-models.js';
import { resolveModel, type ResolvedModel } from '../models/aliases.js';
import { piThinking } from '../models/adapters.js';
import { RESOLVED_MODEL_METADATA_KEY } from '@ltcook/model-contracts';
import { nativeToolAllowed } from '../tools/capabilities.js';
import { agentEnvironment } from './native-policy.js';
import { configurePiExtensions } from './pi-settings.js';
import { isWithin } from '../path-containment.js';
import { PASEO_EVAL_READ_ONLY_TOOLS } from '../guidance-api/index.js';
import { workspaceDiscoveryGuidance } from './native-guidance.js';
import { memoryDispatchId } from './paseo-memory.js';
import { bugHunterTeamId } from '../services/bughunter-team.js';
import {
  CatalogPiObservations,
  createCatalogHarnessAdapter,
  piCatalogObservationSchema,
  type CatalogPaseoAgent,
} from '../services/catalog/harnesses.js';
import { CatalogService, type CatalogContext } from '../services/catalog/service.js';
import { resolveInstructionSources } from '../services/instruction-audit/sources.js';
import type { AuditCapabilityPolicy } from '../services/instruction-audit/catalog.js';
import {
  instructionHash,
  type InstructionRoot,
  type InstructionCoverage,
} from '../services/instruction-audit/inventory.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import type { ToolCatalog } from '../tools/catalog.js';
import type {
  CatalogScope,
  CatalogScopeOption,
  CatalogSnapshot,
} from '@ltcook/inspection-contracts/catalog';
import type { AcceptCatalogObservation } from './runtime-catalog-routes.js';
import type { TeamRegistry } from './team-loader.js';
import { BUG_HUNTER_AGENT_METADATA } from '../paseo-plugin/shared/bughunter.js';
import { workflowAgentMetadataKey } from '../paseo-plugin/shared/workflow.js';
import { WorkspacePreparationCache, type WorkspacePreparation } from './workspace-preparation.js';
import {
  connectPaseoMaintenance,
  connectPaseoTeamTransitions,
  connectPaseoWorkspaceNaming,
  type IdleRestartReservation,
} from './paseo-idle-restart.js';
import { seedWorkspaceLabels, type WorkspaceNativeMutations } from './paseo-workspace-services.js';

function catalogHarness(provider: string) {
  const family = provider.split('/')[0];
  if (family === 'ltcook' || family === 'pi') return 'pi';
  if (family === 'codex') return 'codex';
}

/** Read the host's current or retained agent snapshot without opening a native session. */
export async function catalogPaseoAgent(
  api: Pick<PaseoApi, 'agents'>,
  id: string,
): Promise<CatalogPaseoAgent | undefined> {
  const result = await api.agents.ref(id).refresh();
  const agent = result?.agent;
  if (!agent || agent.id !== id || agent.internal) return;
  const provider = agent.runtimeInfo?.provider ?? agent.provider;
  const harness = catalogHarness(provider);
  if (!harness) return;
  return {
    id,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    harness,
    provider,
    runtimeSessionId: agent.runtimeInfo?.sessionId ?? undefined,
    storedSessionId: agent.persistence?.sessionId,
    sessionId: agent.labels['ltcook.session'] ?? (agent.provider === 'ltcook' ? id : undefined),
    teamId: agent.labels['ltcook.team'],
    role: agent.labels['ltcook.member'] ?? (agent.provider === 'ltcook' ? 'leader' : undefined),
    // > The pinned Paseo host retains runtimeInfo and the last status after a session unloads.
    live:
      agent.capabilities.supportsStreaming &&
      !agent.providerUnavailable &&
      !agent.archivedAt &&
      agent.runtimeInfo?.sessionId != null &&
      (agent.status === 'idle' || agent.status === 'running'),
    model: agent.runtimeInfo?.model ?? agent.model ?? undefined,
  };
}

/** Compose Catalog from already authorized host, runtime, registry and local source owners. */
export function createPaseoCatalog({
  api: nativeApi,
  runtime,
  appRoot,
  teams,
  tools,
  teamSelection,
  environment,
}: {
  api: Pick<PaseoApi, 'agents' | 'workspaces'>;
  runtime: Pick<
    RuntimeController,
    'managedSessionForAgent' | 'isAgentBound' | 'snapshot' | 'resolvePassWorktree' | 'listSessions'
  >;
  appRoot: string;
  teams: Pick<TeamRegistry, 'catalog' | 'resolve'>;
  tools: ToolCatalog;
  teamSelection?: string;
  environment: NodeJS.ProcessEnv;
}) {
  const piCatalog = new CatalogPiObservations();
  const availableWorkspace = (workspace: PaseoWorkspace) =>
    !workspace.internal && !workspace.archivingAt;
  const catalogWorkspaceDirectory = (workspace: PaseoWorkspace) =>
    workspace.workspaceDirectory ?? workspace.projectRootPath;
  async function catalogWorkspaces() {
    const entries: PaseoWorkspace[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await nativeApi.workspaces
        .list({
          filter: { includeBackground: true },
          page: { limit: 200, cursor },
        })
        .catch(() => undefined);
      if (!page) return { entries, complete: false };
      entries.push(...page.entries.filter(availableWorkspace));
      cursor = page.pageInfo.nextCursor ?? undefined;
      if (cursor && seen.has(cursor)) return { entries, complete: false };
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { entries, complete: true };
  }
  async function catalogScopeOptions(
    workspaces: readonly PaseoWorkspace[],
  ): Promise<CatalogScopeOption[]> {
    const options: CatalogScopeOption[] = [
      { scope: { kind: 'global' }, label: 'Global' },
      { scope: { kind: 'harness', harness: 'pi' }, label: 'Harness · Pi' },
      { scope: { kind: 'harness', harness: 'codex' }, label: 'Harness · Codex' },
    ];
    const redactLabel = (label: string) => redactDiagnosticText(label, environment);
    const workspaceLabels = new Map(
      workspaces.map(({ id, title, name }) => [id, redactLabel(title ?? name)]),
    );
    for (const [workspaceId, label] of workspaceLabels) {
      options.push({ scope: { kind: 'workspace', workspaceId }, label: `Workspace · ${label}` });
    }
    for (const { status, teamId, name, selection } of teams.catalog()) {
      if (status !== 'installed') continue;
      const label = redactLabel(name);
      options.push({ scope: { kind: 'team', teamId }, label: `Team · ${label}` });
      for (const member of teams.resolve(selection).definition.members) {
        options.push({
          scope: { kind: 'role', teamId, role: member.key },
          label: `Role · ${label} · ${redactLabel(member.name)}`,
        });
      }
    }
    const pages = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await nativeApi.agents
        .list({
          filter: { includeArchived: false, includeBackground: true },
          page: { limit: 200, cursor },
        })
        .catch(() => undefined);
      if (!page) break;
      for (const { agent } of page.entries) {
        if (agent.internal || !catalogHarness(agent.runtimeInfo?.provider ?? agent.provider))
          continue;
        const workspace = agent.workspaceId && workspaceLabels.get(agent.workspaceId);
        options.push({
          scope: { kind: 'agent', agentId: agent.id },
          label: `Agent · ${redactLabel(agent.title ?? agent.id)}${workspace ? ` · ${workspace}` : ''}`,
        });
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
      if (cursor && pages.has(cursor)) break;
      if (cursor) pages.add(cursor);
    } while (cursor);
    return [
      ...options.slice(0, 3),
      ...options
        .slice(3)
        .sort(
          (a, b) =>
            a.label.localeCompare(b.label) ||
            JSON.stringify(a.scope).localeCompare(JSON.stringify(b.scope)),
        ),
    ];
  }
  async function catalogAgent(agentId: string) {
    const agent = await catalogPaseoAgent(nativeApi, agentId);
    if (!agent) return;
    const sessionId = runtime.managedSessionForAgent(agent.id);
    const bound = Boolean(sessionId && runtime.isAgentBound(sessionId, agent.id));
    const cwd = agent.cwd
      ? await openRepositoryWorkspace(agent.cwd).catch(() => undefined)
      : undefined;
    let targetId: string | undefined;
    if (cwd) {
      const { entries } = await catalogWorkspaces();
      const match = entries.find((workspace) => catalogWorkspaceDirectory(workspace) === cwd.root);
      const observer = entries.find((workspace) => workspace.id === agent.workspaceId);
      targetId = match?.id;
      const observedDirectory = observer && catalogWorkspaceDirectory(observer);
      if (!targetId && observer && observedDirectory) {
        const authorized = await realpath(observedDirectory).catch(() => undefined);
        if (authorized === cwd.root) targetId = observer.id;
      }
      if (!targetId && observer && sessionId && bound) {
        const checkout = await runtime.resolvePassWorktree(sessionId, agent.id);
        if (checkout.kind === 'assigned' || checkout.kind === 'original') {
          const authorized = await realpath(checkout.path).catch(() => undefined);
          if (authorized === cwd.root) targetId = observer.id;
        }
      }
    }
    return {
      agent: bound && sessionId ? { ...agent, sessionId } : agent,
      sessionId,
      bound,
      cwd,
      targetId,
    };
  }
  const resolveCatalog = async (
    scope: CatalogScope,
    includeCatalogSources = true,
  ): Promise<CatalogContext | undefined> => {
    const roots: InstructionRoot[] = [];
    const unavailable: InstructionCoverage[] = [];
    const workspaces = new Map<string, string>();
    const omitWorkspace = (rootId: string, reason: string) =>
      unavailable.push({
        rootId,
        path: '.',
        reason,
        state: 'inaccessible',
        applicability: 'unknown',
        observedLoaded: false,
      });
    async function addWorkspaceRoot(id: string, directory: string) {
      const workspace = await openRepositoryWorkspace(directory).catch(() => undefined);
      const root = workspace && {
        id: `paseo-workspace-${id}`,
        kind: 'workspace' as const,
        workspace,
      };
      if (root) {
        roots.push(root);
        workspaces.set(root.id, id);
      } else {
        omitWorkspace(`paseo-workspace-${id}`, 'The registered workspace could not be opened.');
      }
      return root;
    }
    const fields: Pick<
      CatalogContext,
      | 'nativeAgent'
      | 'nativeSessionId'
      | 'agentId'
      | 'checkoutId'
      | 'harness'
      | 'teamId'
      | 'role'
      | 'model'
      | 'agentLive'
    > = {};
    let navigationWorkspaceId: string | undefined;
    let teamlessAgent = false;
    let scopeOptions: CatalogContext['scopeOptions'];
    if (scope.kind === 'global') {
      const { entries, complete } = await catalogWorkspaces();
      scopeOptions = await catalogScopeOptions(entries);
      if (!complete)
        omitWorkspace('paseo-workspaces', 'The Paseo workspace inventory is incomplete.');
      for (const workspace of entries) {
        const directory = catalogWorkspaceDirectory(workspace);
        if (directory) {
          const root = await addWorkspaceRoot(workspace.id, directory);
          if (root && !navigationWorkspaceId) navigationWorkspaceId = workspace.id;
        }
      }
    } else if (scope.kind === 'workspace') {
      const workspace = await nativeApi.workspaces.ref(scope.workspaceId).refresh();
      if (!workspace || !availableWorkspace(workspace)) return;
      const directory = catalogWorkspaceDirectory(workspace);
      const root = directory && (await addWorkspaceRoot(workspace.id, directory));
      if (root) {
        navigationWorkspaceId = workspace.id;
        fields.checkoutId = root.workspace.cacheIdentity;
      }
    } else if (scope.kind === 'agent') {
      const active = await catalogAgent(scope.agentId);
      if (!active) return;
      const { agent, sessionId, bound, cwd, targetId } = active;
      fields.nativeAgent = agent;
      fields.agentId = agent.id;
      fields.nativeSessionId = agent.runtimeSessionId ?? agent.storedSessionId;
      fields.agentLive = agent.live;
      fields.harness = agent.harness;
      fields.model = agent.model;
      if (sessionId && bound) {
        const session = runtime.snapshot(sessionId);
        teamlessAgent = session.session.teamId === null;
        fields.teamId = session.session.teamId ?? undefined;
        fields.role =
          session.members.find(({ binding }) => binding?.nativeAgentId === agent.id)?.member.key ??
          session.assignments.find(({ nativeAgentId }) => nativeAgentId === agent.id)?.memberKey;
      }
      if (cwd && targetId) {
        const id = `paseo-workspace-${targetId}`;
        roots.push({ id, kind: 'workspace', workspace: cwd });
        workspaces.set(id, targetId);
        navigationWorkspaceId = targetId;
        fields.checkoutId = cwd.cacheIdentity;
      }
      if (!fields.checkoutId)
        omitWorkspace('agent-checkout', 'The native session checkout could not be verified.');
    } else if (scope.kind === 'harness') {
      fields.harness = scope.harness;
    } else {
      const selected = teams.catalog().find(({ teamId }) => teamId === scope.teamId);
      if (!selected || selected.status !== 'installed') return;
      fields.teamId = selected.teamId;
      if (scope.kind === 'role') {
        if (
          !teams
            .resolve(selected.selection)
            .definition.members.some(({ key }) => key === scope.role)
        )
          return;
        fields.role = scope.role;
      }
    }
    const instructions = await resolveInstructionSources({
      appRoot,
      environment: environment,
      teams,
      roots,
      includeCatalogSources,
      selectTeam: (entry) => {
        if (teamlessAgent) return false;
        if (fields.teamId) return entry.teamId === fields.teamId;
        if (scope.kind === 'workspace' && roots[0]) {
          const ids = runtime.listSessions(roots[0].workspace.root).map(({ teamId }) => teamId);
          return ids.length
            ? ids.includes(entry.teamId)
            : entry.selection === (teamSelection || 'default-minimal');
        }
        return scope.kind === 'global' || (includeCatalogSources && fields.harness === 'pi');
      },
    });
    if (navigationWorkspaceId)
      for (const root of instructions.roots)
        if (root.kind !== 'workspace') workspaces.set(root.id, navigationWorkspaceId);
    const evidence =
      fields.nativeAgent && fields.checkoutId
        ? piCatalog.get(fields.nativeAgent, fields.checkoutId)
        : undefined;
    const nativeGuidance = evidence?.observation.guidance && {
      sources: evidence.observation.guidance,
      observedAt: evidence.observation.observedAt,
      freshness: evidence.freshness,
      nativeSessionId: evidence.observation.nativeSessionId,
    };
    return {
      ...fields,
      workspaceId: navigationWorkspaceId,
      scopeOptions,
      nativeGuidance,
      identity: instructionHash(
        JSON.stringify([
          scope,
          fields.nativeSessionId,
          fields.checkoutId,
          navigationWorkspaceId,
          fields.harness,
          fields.teamId,
          fields.role,
        ]),
      ),
      workspaces,
      instructions: {
        ...instructions,
        unavailable: [...instructions.unavailable, ...unavailable],
      },
    };
  };
  async function resolveAuditSession(workspaceId: string, agentId: string) {
    const context = await resolveCatalog({ kind: 'agent', agentId }, false);
    if (!context?.nativeSessionId || !context.checkoutId || !context.workspaceId) return;
    if (context.workspaceId !== workspaceId && context.nativeAgent?.workspaceId !== workspaceId)
      return;
    const policy: AuditCapabilityPolicy[] = [];
    let capturedPolicy:
      ((snapshot: CatalogSnapshot) => readonly AuditCapabilityPolicy[]) | undefined;
    if (context.nativeAgent?.harness === 'pi' && context.teamId && context.role) {
      const installed = teams
        .catalog()
        .find(({ teamId, status }) => teamId === context.teamId && status === 'installed');
      const definition = installed && teams.resolve(installed.selection).definition;
      const member = definition && definition.members.find(({ key }) => key === context.role);
      if (member?.readOnly) {
        capturedPolicy = (snapshot) => {
          const names = new Set(
            snapshot.entries.filter(({ category }) => category === 'tools').map(({ name }) => name),
          );
          return [...names].flatMap((name): AuditCapabilityPolicy[] =>
            nativeToolAllowed(true, name)
              ? []
              : [
                  {
                    category: 'tools',
                    name,
                    claim: 'executable',
                    expectation: 'forbidden',
                    provenance: 'Managed Pi runtime read-only Team role policy',
                  },
                ],
          );
        };
      }
      const root =
        installed &&
        context.instructions.roots.find(({ id }) => id === `team-${installed.selection}`);
      if (definition && member && root) {
        for (const resource of definition.resources) {
          if (
            !resource.required ||
            resource.kind !== 'skill' ||
            !member.skills.includes(resource.path)
          )
            continue;
          if (!resource.url.startsWith('file:')) continue;
          const file = fileURLToPath(resource.url);
          if (!isWithin(root.workspace.root, file)) continue;
          policy.push({
            category: 'skills',
            name: resource.path,
            path: path.relative(root.workspace.root, file).split(path.sep).join('/'),
            claim: 'selected',
            expectation: 'required',
            source: 'ltcook-team',
            provenance: 'Installed Team role skill requirement',
          });
        }
      }
    }
    return {
      ...context.instructions,
      id: workspaceId,
      identity: context.identity,
      session: {
        agentId,
        nativeSessionId: context.nativeSessionId,
        checkoutId: context.checkoutId,
      },
      sourceWorkspaceIds: context.workspaces,
      role: context.role,
      policy,
      capturedPolicy,
      policyRevision: capturedPolicy ? 'managed-pi:read-only' : undefined,
    };
  }
  const runtimeCatalogRegisteredAt = Date.now();
  const catalog = new CatalogService({
    resolve: resolveCatalog,
    adapters: [
      {
        unavailable: [
          {
            source: 'ltcook',
            category: 'tools',
            claim: 'registered',
            domain: 'LTCook tool registry',
            state: 'unknown',
            reason: 'The LTCook tool registry is unavailable.',
          },
        ],
        collect: () => ({
          entries: tools.definitions.map(({ name, description, inputSchema }) => ({
            id: `ltcook:tool:${name}`,
            category: 'tools',
            name,
            description,
            source: 'ltcook',
            scopes: [{ kind: 'global' }],
            parameters: { ...inputSchema },
            provenance: [{ origin: 'LTCook tool registry', mechanism: 'Runtime registration' }],
            observations: [
              {
                claim: 'registered',
                state: 'confirmed',
                freshness: 'current',
                observedAt: runtimeCatalogRegisteredAt,
                provenance: 'LTCook tool registry',
              },
            ],
          })),
          coverage: [
            {
              source: 'ltcook',
              category: 'tools',
              claim: 'registered',
              domain: 'LTCook tool registry',
              state: 'complete',
            },
          ],
        }),
      },
      createCatalogHarnessAdapter({ observations: piCatalog, environment: environment }),
    ],
  });
  const acceptObservation: AcceptCatalogObservation = async (sessionId, agentId, value) => {
    if (!runtime.isAgentBound(sessionId, agentId)) return false;
    const observation = piCatalogObservationSchema.safeParse(value);
    if (!observation.success) return false;
    const active = await catalogAgent(agentId);
    if (!active?.cwd || !active.targetId || active.sessionId !== sessionId || !active.bound)
      return false;
    const accepted = piCatalog.record(active.agent, active.cwd.cacheIdentity, observation.data);
    if (accepted) catalog.invalidate({ kind: 'agent', agentId });
    return accepted;
  };
  return { catalog, acceptObservation, resolveAuditSession };
}

const exec = promisify(execFile);
const exactStatNumber = z.string().regex(/^-?\d{1,24}$/);
const nativeInputGuard = z.object({
  identity: z.tuple([
    exactStatNumber,
    exactStatNumber,
    exactStatNumber,
    exactStatNumber,
    exactStatNumber,
  ]),
  version: z.tuple([exactStatNumber, exactStatNumber, exactStatNumber]).optional(),
});
const workspacePreparationResponse = z.object({
  workspaceRoot: z.string(),
  environment: z.record(z.string(), z.string()),
  dependencies: z.array(z.string()),
  identityPaths: z.array(z.string()),
  outputHashes: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
  inputGuards: z.record(z.string(), nativeInputGuard.nullable()).nullable(),
  reusable: z.boolean(),
});

function readWorkspacePreparation(response: unknown, workspaceRoot: string): WorkspacePreparation {
  const parsed = workspacePreparationResponse.safeParse(response);
  if (!parsed.success) throw new Error('AppRC did not report workspace preparation dependencies');
  const { workspaceRoot: reportedWorkspace, ...preparation } = parsed.data;
  if (path.resolve(reportedWorkspace) !== path.resolve(workspaceRoot))
    throw new Error('AppRC resolved a different native-agent workspace');
  const outputs = Object.keys(preparation.outputHashes);
  const [firstOutput] = outputs;
  if (!firstOutput || !path.isAbsolute(firstOutput) || outputs.length !== 2)
    throw new Error('AppRC did not report the generated Pi configuration');
  const home = path.dirname(firstOutput);
  for (const name of ['models.json', 'web-search.json']) {
    const output = path.join(home, name);
    if (
      !Object.hasOwn(preparation.outputHashes, output) ||
      !preparation.dependencies.includes(output)
    )
      throw new Error('AppRC did not report the generated Pi configuration');
  }
  const { inputGuards, dependencies, identityPaths, outputHashes } = preparation;
  if (preparation.reusable) {
    const guarded = Object.keys(inputGuards ?? {});
    if (
      inputGuards === null ||
      guarded.length === 0 ||
      guarded.some((file) => !path.isAbsolute(file) || !identityPaths.includes(file)) ||
      dependencies.some(
        (file) => !Object.hasOwn(outputHashes, file) && !Object.hasOwn(inputGuards, file),
      )
    )
      throw new Error('AppRC did not attest the workspace preparation inputs');
  }
  return preparation;
}

export interface PaseoHost {
  api: PaseoApi;
  workspaceMutations: WorkspaceNativeMutations;
  workspaceNaming?: Awaited<ReturnType<typeof connectPaseoWorkspaceNaming>>;
  teamTransitions?: Awaited<ReturnType<typeof connectPaseoTeamTransitions>>;
  archiveWorkspacePreservingFiles?: (workspaceId: string, signal?: AbortSignal) => Promise<boolean>;
  listen: string;
  logPath: string;
  reserveIdleRestart?: () => Promise<IdleRestartReservation>;
  listProviderSubagents(agentId: string): Promise<ProviderSubagentDescriptorPayload[]>;
  subscribePlanningDialogs(handler: (event: PlanningDialogEvent) => Promise<void>): () => void;
  close(): Promise<void>;
}
export interface AgentRpcIdentity {
  agentId: string;
  token: string;
}

async function resolvedPath(candidate: string): Promise<string> {
  let current = path.resolve(candidate);
  const missing: string[] = [];
  while (true) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

async function piPackageExtensions(appNodeModules: string, packageName: string): Promise<string[]> {
  const packageDirectory = path.join(appNodeModules, ...packageName.split('/'));
  const manifestPath = await realpath(path.join(packageDirectory, 'package.json'));
  const packageRoot = path.dirname(manifestPath);
  const appRoot = path.dirname(await realpath(appNodeModules));
  if (!isWithin(appRoot, packageRoot)) {
    throw new Error(`Installed Pi package ${packageName} is outside the LTCook app.`);
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    name?: unknown;
    pi?: { extensions?: unknown };
  };
  if (manifest.name !== packageName) {
    throw new Error(`Installed Pi package metadata does not match ${packageName}.`);
  }
  const declarations = manifest.pi?.extensions;
  if (
    !Array.isArray(declarations) ||
    declarations.length === 0 ||
    !declarations.every((item): item is string => typeof item === 'string' && item.length > 0)
  ) {
    throw new Error(`Installed Pi package ${packageName} does not declare Pi extensions.`);
  }
  const extensions = await Promise.all(
    declarations.map(async (item) => {
      const extension = await realpath(path.resolve(packageRoot, item));
      if (!isWithin(packageRoot, extension, true)) {
        throw new Error(`Pi extension declared by ${packageName} is outside its package.`);
      }
      return extension;
    }),
  );
  return extensions;
}
// > The installed Paseo pin accepts a provider-ID denylist. The actual Pi catalog
// > is checked before requests, so a new native tool cannot silently join an arm.
const paseoComparisonDenylist = [
  'archive_agent',
  'archive_workspace',
  'cancel_agent',
  'capture_terminal',
  'create_agent',
  'create_heartbeat',
  'create_schedule',
  'create_terminal',
  'create_workspace',
  'delete_heartbeat',
  'delete_schedule',
  'get_agent_activity',
  'inspect_provider',
  'inspect_schedule',
  'kill_agent',
  'kill_terminal',
  'list_hosts',
  'list_models',
  'list_pending_permissions',
  'list_profiles',
  'list_providers',
  'list_schedules',
  'list_terminals',
  'list_workspace_scripts',
  'pause_schedule',
  'rename_workspace',
  'respond_to_permission',
  'resume_schedule',
  'run_schedule_once',
  'schedule_logs',
  'send_agent_prompt',
  'send_terminal_keys',
  'set_agent_mode',
  'start_workspace_script',
  'stop_workspace_script',
  'update_agent',
  'update_schedule',
];

/** Compose the standing workspace guidance shared by Paseo agent setups. */
export function paseoWorkspacePrompt(terminology: string, restartAvailable: boolean): string {
  return (
    terminology +
    '\n\n' +
    workspaceDiscoveryGuidance +
    (restartAvailable
      ? ' When the user requests an idle LTCook restart, discover ltcook_restart if available. Paseo asks the user to approve the request.'
      : '')
  );
}

type HistoryReadLogger = {
  child(): HistoryReadLogger;
  error(details: { filePath?: string }): void;
};

/** Let the pinned native readers identify incompatible retained metadata before writes. */
async function prepareRetainedHistory(home: string, serverEntry: string): Promise<string[]> {
  const agentStorage = path.join(home, 'agents');
  const marker = path.join(agentStorage, '.ltcook-retained');
  if (!(await lstat(marker).catch(() => undefined))?.isFile()) return [];
  if ((await realpath(agentStorage)) !== agentStorage)
    throw new Error('Retained Paseo history is outside its managed home.');

  type NativeReader = { initialize(): Promise<void> };
  type NativeReaderConstructor = new (file: string, logger: HistoryReadLogger) => NativeReader;
  const importNativeModule = (relativePath: string) =>
    import(new URL(relativePath, pathToFileURL(serverEntry)).href);
  const { FileBackedProjectRegistry, FileBackedWorkspaceRegistry } = (await importNativeModule(
    './workspace-registry.js',
  )) as {
    FileBackedProjectRegistry: NativeReaderConstructor;
    FileBackedWorkspaceRegistry: NativeReaderConstructor;
  };
  const { AgentStorage } = (await importNativeModule('./agent/agent-storage.js')) as {
    AgentStorage: NativeReaderConstructor;
  };
  const rejected = new Set<string>();
  const logger: HistoryReadLogger = {
    child: () => logger,
    error: ({ filePath }) => {
      if (filePath) rejected.add(filePath);
    },
  };
  await new FileBackedProjectRegistry(
    path.join(home, 'projects', 'projects.json'),
    logger,
  ).initialize();
  await new FileBackedWorkspaceRegistry(
    path.join(home, 'projects', 'workspaces.json'),
    logger,
  ).initialize();
  await new AgentStorage(agentStorage, logger).initialize();
  const preserved: string[] = [];
  for (const file of rejected) {
    if (!isWithin(home, file) || !(await lstat(file)).isFile() || (await realpath(file)) !== file) {
      throw new Error('Cannot safely preserve an unreadable Paseo history file.');
    }
    const saved = file + '.unreadable-' + randomUUID();
    await rename(file, saved);
    preserved.push(saved);
  }
  await unlink(marker);
  return preserved;
}

/** Start Paseo's supported supervisor and connect with its native host client. */
export async function startPaseoHost(input: {
  node: string;
  home: string;
  deploymentRoot: string;
  listen: string;
  password?: string;
  runtimeApiUrl: string;
  userToken: string;
  pluginDirectory: string;
  environment?: NodeJS.ProcessEnv;
  piCommand?: string;
  telemetry?: Telemetry;
  onUnreadableHistory?: (paths: string[]) => void;
  evaluation?: {
    arm: 'A' | 'B' | 'C' | 'D';
    captureDirectory: string;
    expectedCatalogPath?: string;
  };
}): Promise<PaseoHost> {
  const deploymentRoot = await realpath(input.deploymentRoot);
  const home = await resolvedPath(input.home);
  const appRoot = await resolvedPath(path.join(deploymentRoot, 'app'));
  if (!isWithin(deploymentRoot, home) || isWithin(appRoot, home, true)) {
    throw new Error(
      'PASEO_HOME must resolve inside the LTCook deployment and outside its immutable app directory.',
    );
  }
  const serverEntry = fileURLToPath(import.meta.resolve('@getpaseo/server'));
  const serverRoot = path.resolve(path.dirname(serverEntry), '../../..');
  const supervisor = path.join(serverRoot, 'dist/scripts/supervisor-entrypoint.js');
  const {
    startDaemonInstance,
    waitForDaemonReady,
    stopDaemonInstance,
    daemonLogPath,
    readDaemonInstance,
  } = await import('@getpaseo/server/daemon-control');
  const { hashDaemonPassword } = await import('@getpaseo/server');
  const appBin = path.join(appRoot, 'node_modules', '.bin');
  const piCommand =
    input.piCommand ??
    path.join(appBin, process.platform === 'win32' ? 'ltcook-pi.cmd' : 'ltcook-pi');
  const pathEntries = [
    ...new Set(
      [path.dirname(input.node), appBin, input.environment?.PATH ?? process.env.PATH].filter(
        Boolean,
      ),
    ),
  ];
  const env: NodeJS.ProcessEnv = {
    ...(input.environment ?? process.env),
    PATH: pathEntries.join(path.delimiter),
    PI_COMMAND: piCommand,
    PASEO_HOME: home,
    LTCOOK_RUNTIME_API_URL: input.runtimeApiUrl,
    LTCOOK_RUNTIME_USER_TOKEN: input.userToken,
  };
  for (const key of Object.values(paseoEvaluationEnvironment)) delete env[key];
  const enabledNativeTools = input.evaluation?.arm === 'B' || input.evaluation?.arm === 'C';
  let education: string | undefined;
  if (input.evaluation) {
    const { arm, captureDirectory, expectedCatalogPath } = input.evaluation;
    const capture = await realpath(captureDirectory);
    if (input.listen !== '127.0.0.1:0' || !isWithin(deploymentRoot, capture))
      throw new Error('Paseo evaluation capture requires a disposable loopback deployment.');
    env[paseoEvaluationEnvironment.arm] = arm;
    env[paseoEvaluationEnvironment.capture] = capture;
    if (expectedCatalogPath) {
      const reference = await realpath(expectedCatalogPath);
      if (!isWithin(capture, reference))
        throw new Error('Paseo evaluation reference must be in its capture directory.');
      env[paseoEvaluationEnvironment.reference] = reference;
      env[paseoEvaluationEnvironment.referenceDigest] = createHash('sha256')
        .update(await readFile(reference))
        .digest('hex');
    }
    if (arm === 'C') {
      const skill = await readFile(
        path.join(serverRoot, 'dist/server/skills/paseo/SKILL.md'),
        'utf8',
      );
      const guidance = skill
        .split(/\r?\n(?:\r?\n)+/)
        .filter((paragraph) =>
          PASEO_EVAL_READ_ONLY_TOOLS.some((name) =>
            paragraph.startsWith(`**\`${name.slice('mcp__paseo__'.length)}\`**`),
          ),
        );
      if (guidance.length < 2)
        throw new Error('The installed Paseo skill lacks the selected read-only guidance.');
      education = ['# Selected guidance from the installed Paseo skill', ...guidance].join('\n\n');
      env[paseoEvaluationEnvironment.education] = education;
    }
  }
  delete env.LTCOOK_API_TOKEN;
  delete env.LTCOOK_BACKEND_LOG_PATH;
  delete env.LTCOOK_PASEO_PASSWORD;
  delete env.LTCOOK_SHELL_PROVENANCE;
  delete env.PASEO_DICTATION_ENABLED;
  delete env.PASEO_VOICE_MODE_ENABLED;
  const patchedWebUi = path.resolve(input.pluginDirectory, '..', 'paseo-web');
  if (
    !env.PASEO_WEB_UI_DIST_DIR &&
    (await stat(path.join(patchedWebUi, 'index.html')).catch(() => undefined))?.isFile()
  ) {
    env.PASEO_WEB_UI_DIST_DIR = patchedWebUi;
  }
  const configuration = {
    daemon: {
      listen: input.listen,
      appendSystemPrompt:
        paseoWorkspacePrompt(
          await readFile(
            path.resolve(input.pluginDirectory, '../../resources/rules/workspace-terminology.md'),
            'utf8',
          ),
          Boolean(input.password),
        ) + (education ? `\n\n${education}` : ''),
      mcp: { enabled: enabledNativeTools, injectIntoAgents: enabledNativeTools },
      ...(input.password ? { auth: { password: hashDaemonPassword(input.password) } } : {}),
    },
    agents: {
      providers: {
        pi: {
          enabled: true,
          env: { PI_COMMAND: piCommand },
          ...(enabledNativeTools && { paseoTools: { disabledTools: paseoComparisonDenylist } }),
        },
        ltcook: {
          enabled: true,
          extends: 'pi',
          label: 'LTCook',
          env: { PI_COMMAND: piCommand },
          ...(enabledNativeTools && { paseoTools: { disabledTools: paseoComparisonDenylist } }),
        },
      },
    },
    features: {
      dictation: { enabled: false },
      voiceMode: { enabled: false },
      webUi: { enabled: true },
    },
    pluginsEnabled: true,
    plugins: {
      ltcook: { source: 'directory', path: input.pluginDirectory, enabled: true },
      'turn-speed': {
        source: 'directory',
        path: path.join(input.pluginDirectory, 'turn-speed'),
        enabled: true,
      },
    },
  };
  await mkdir(home, { recursive: true, mode: 0o700 });
  const configFile = path.join(home, 'config.json');
  await writeFile(configFile, JSON.stringify(configuration, null, 2), { mode: 0o600 });
  await chmod(configFile, 0o600);
  const maintenanceLoader = path.resolve(
    input.pluginDirectory,
    '..',
    'paseo-idle-restart',
    'register.mjs',
  );
  const hasMaintenanceLoader = (await stat(maintenanceLoader).catch(() => undefined))?.isFile();
  if (!(await readDaemonInstance(home))) {
    const unreadable = await prepareRetainedHistory(home, serverEntry);
    if (unreadable.length) input.onUnreadableHistory?.(unreadable);
    await seedWorkspaceLabels(home);
  }
  const started = await startDaemonInstance({
    home,
    command: input.node,
    args: hasMaintenanceLoader
      ? ['--import', pathToFileURL(maintenanceLoader).href, supervisor]
      : [supervisor],
    env,
    mode: 'deployment',
  });
  let client: ReturnType<typeof createHostClient> | undefined;
  try {
    const instance = await waitForDaemonReady(home, { instance: started.instance });
    client = createHostClient(instance.listen, {
      clientId: 'ltcook-runtime',
      ...(input.password ? { password: input.password } : {}),
      connectTimeoutMs: 30_000,
      reconnect: { enabled: true },
    });
    await client.connect();
    const connectedClient = client;
    const api = createPaseoApi(connectedClient);
    const telemetry = input.telemetry;
    if (telemetry) {
      let pendingReports = 0;
      const report: PaseoDiagnosticReporter = (observation) => {
        if (pendingReports >= 64) return;
        pendingReports++;
        void telemetry
          .record(paseoDiagnosticEvent(observation))
          .catch(() => {})
          .finally(() => {
            pendingReports--;
          });
      };
      const nativeRef = api.agents.ref;
      api.agents.ref = (agent) => {
        const handle = nativeRef(agent);
        const refetch = handle.timeline.refetch;
        handle.timeline.refetch = (options) =>
          observePaseoTimeline({ refetch }, options, report, {
            connected: () => connectedClient.getConnectionState().status === 'connected',
            internal: handle.metadata?.[BUG_HUNTER_AGENT_METADATA] === true,
          });
        return handle;
      };
    }
    const [maintenance, workspaceNaming, teamTransitions] = hasMaintenanceLoader
      ? await Promise.all([
          connectPaseoMaintenance(instance.listen, input.userToken),
          connectPaseoWorkspaceNaming(instance.listen, input.userToken),
          connectPaseoTeamTransitions(instance.listen, input.userToken),
        ])
      : [];
    const reserveIdleRestart =
      process.platform === 'linux' && started.spawned ? maintenance?.reserveIdleRestart : undefined;
    return {
      api,
      workspaceMutations: {
        listWorkspaceLabels: connectedClient.listWorkspaceLabels.bind(connectedClient),
        setWorkspaceLabel: connectedClient.setWorkspaceLabel.bind(connectedClient),
        updateWorkspaceLabel: connectedClient.updateWorkspaceLabel.bind(connectedClient),
      },
      workspaceNaming,
      teamTransitions,
      reserveIdleRestart,
      archiveWorkspacePreservingFiles: maintenance?.archiveWorkspacePreservingFiles,
      listen: instance.listen,
      logPath: daemonLogPath(home),
      async listProviderSubagents(agentId) {
        const result = await connectedClient.listProviderSubagents(agentId, { timeout: 3000 });
        if (result.error) throw new Error('Provider subagents are unavailable.');
        return result.subagents;
      },
      subscribePlanningDialogs(handler) {
        const feed = connectedClient.observeEvents([
          'agent_permission_request',
          'agent_permission_resolved',
        ]);
        let sequence = Promise.resolve();
        const unsubscribe = connectedClient.subscribe((event) => {
          if (
            event.type !== 'agent_permission_request' &&
            event.type !== 'agent_permission_resolved'
          )
            return;
          sequence = sequence
            .then(() => handler(event))
            .catch(() => {
              console.error(
                'Native planning dialog could not be correlated; decision remains pending.',
              );
            });
        });
        return () => {
          unsubscribe();
          void feed.release();
        };
      },
      async close() {
        const failures: unknown[] = [];
        for (const cleanup of [
          () => api.dispose(),
          () => connectedClient.close(),
          () =>
            started.spawned
              ? stopDaemonInstance(home, { instance: started.instance })
              : Promise.resolve(),
        ]) {
          try {
            await cleanup();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) throw new AggregateError(failures, 'Paseo cleanup failed');
      },
    };
  } catch (error) {
    const cleanupFailures: unknown[] = [];
    if (client) {
      try {
        await client.close();
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError);
      }
    }
    if (started.spawned) {
      try {
        await stopDaemonInstance(home, { instance: started.instance });
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError);
      }
    }
    if (cleanupFailures.length) {
      throw new AggregateError([error, ...cleanupFailures], 'Paseo startup and cleanup failed');
    }
    throw error;
  }
}

const lifecycleInventoryTimeoutMs = 3000;

function nativeWorkPending(agent: PaseoAgent): boolean {
  return (
    (agent.status !== 'idle' && agent.status !== 'closed' && agent.status !== 'error') ||
    Boolean(agent.providerUnavailable || agent.activeTurn) ||
    agent.pendingPermissions.length > 0 ||
    agent.attentionReason === 'permission' ||
    (agent.backgroundWork?.count ?? 0) > 0
  );
}

async function hasManagedChildren(
  api: PaseoApi,
  id: string,
  pendingOnly = false,
): Promise<boolean> {
  const expiresAt = Date.now() + lifecycleInventoryTimeoutMs;
  const parents = [id];
  const checked = new Set<string>();
  for (const parent of parents) {
    if (checked.has(parent)) throw new Error('Paseo descendant inventory is cyclic.');
    checked.add(parent);
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const timeout = expiresAt - Date.now();
      if (timeout <= 0) throw new Error('Paseo agent inventory exceeded its deadline.');
      const page = await api.agents.list({
        filter: {
          labels: { [PARENT_AGENT_ID_LABEL]: parent },
          includeArchived: false,
          includeBackground: true,
        },
        page: { limit: 200, cursor },
        timeout,
      });
      const children = page.entries.flatMap(({ agent }) =>
        !agent.archivedAt && agent.labels[PARENT_AGENT_ID_LABEL] === parent ? [agent] : [],
      );
      if (children.some((agent) => !pendingOnly || nativeWorkPending(agent))) return true;
      if (pendingOnly) parents.push(...children.map(({ id }) => id));
      cursor = page.pageInfo.nextCursor ?? undefined;
      if ((page.pageInfo.hasMore && !cursor) || (cursor && cursors.has(cursor)))
        throw new Error('Paseo agent inventory has an incomplete cursor.');
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }
  return false;
}

function subscribeAgentLifecycle(
  api: PaseoApi,
  handler: Parameters<NonNullable<AgentBackend['subscribeLifecycle']>>[0],
): () => void {
  const controller = new AbortController();
  const nativeTurns = new Map<string, { turnId?: string; pendingWork: boolean }>();
  const observe = (agent: PaseoAgent) => {
    const turn = { turnId: agent.activeTurn?.turnId, pendingWork: nativeWorkPending(agent) };
    const prior = nativeTurns.get(agent.id);
    nativeTurns.set(agent.id, turn);
    handler(
      agent.id,
      !prior || turn.turnId !== prior.turnId || turn.pendingWork !== prior.pendingWork
        ? turn
        : undefined,
    );
  };
  let releaseDirectory: (() => void) | undefined;
  const providerUpdates = api.observeEvents(['agent.provider_subagents.update'], {
    signal: controller.signal,
  });
  const stopProviderUpdates = providerUpdates.subscribe({
    snapshot() {},
    update(message) {
      if (message.type !== 'agent.provider_subagents.update') return;
      const update = message.payload;
      if (update.kind === 'upsert') handler(update.subagent.parentAgentId);
      else if (update.kind === 'remove') handler(update.parentAgentId);
    },
  });
  const warn = () => {
    if (!controller.signal.aborted)
      console.warn('Paseo lifecycle updates are unavailable. Exact lifecycle reads still apply.');
  };
  void providerUpdates.ready.catch(warn);
  void api.agents
    .list({
      filter: { includeArchived: true, includeBackground: true },
      subscribe: {},
      signal: controller.signal,
    })
    .then(({ subscription }) => {
      if (controller.signal.aborted) {
        void subscription.release();
        return;
      }
      const stop = subscription.subscribe({
        snapshot(page) {
          for (const { agent } of page.entries) observe(agent);
        },
        update(message) {
          if (message.type !== 'agent_update') return;
          const update = message.payload;
          if (update.kind === 'remove') {
            nativeTurns.delete(update.agentId);
            handler(update.agentId);
            return;
          }
          observe(update.agent);
          const parent = update.agent.labels[PARENT_AGENT_ID_LABEL];
          if (parent) handler(parent);
        },
      });
      releaseDirectory = () => {
        stop();
        void subscription.release();
      };
    })
    .catch(warn);
  return () => {
    controller.abort();
    stopProviderUpdates();
    void providerUpdates.release();
    releaseDirectory?.();
  };
}

export async function createCheckoutAgent(
  api: PaseoApi,
  options: PaseoAgentCreateOptions,
  checkoutBound: boolean,
) {
  if (!checkoutBound) return api.agents.create(options);
  const { cwd, ...configured } = options;
  const workspace = await api.workspaces.open(cwd);
  if (workspace.directory !== cwd)
    throw new Error('Paseo did not bind the agent to the requested Pass checkout');
  return workspace.agents.create(configured);
}

type PreparedAgentEnvironment = {
  env: Record<string, string>;
  mcpServers:
    NonNullable<Parameters<PaseoApi['agents']['create']>[0]['config']['mcpServers']> | undefined;
};

export async function createPaseoAgentBackend(input: {
  memoryProvenanceSecret?: string;
  api: PaseoApi;
  listProviderSubagents?: PaseoHost['listProviderSubagents'];
  teamTransitions?: PaseoHost['teamTransitions'];
  python: string;
  runtimeApiUrl: string;
  piHome: string;
  extensionPath: string;
  appNodeModules: string;
  deploymentNode: string;
  browserAvailable: boolean;
  browserExecutable?: string;
  originalShellEnvironment?(
    workspaceRoot: string,
    sessionId: string,
  ): Record<string, string> | undefined;
  preparedEnvironment?: Record<string, string>;
  workspacePreparationSignal?: AbortSignal;
  thinking?: string;
  telemetry?: Telemetry;
  identity(agentId: string, teamBindingRevision?: number): AgentRpcIdentity;
  reserveWorkflowAgent?(nativeAgentId: string, sessionId: string, workspaceRoot: string): void;
}): Promise<
  AgentBackend & {
    resolveSelection(
      workspaceRoot: string,
      member: TeamMember,
      alias?: string,
      reasoning?: string,
    ): Promise<ResolvedModel>;
    prepare(
      options: CreateAgentOptions,
      nativeAgentId: string,
      savedModel?: ResolvedModel,
    ): Promise<PreparedAgentEnvironment & { model: ResolvedModel }>;
    prepareNative(
      options: CreateAgentOptions,
      nativeAgentId: string,
    ): Promise<PreparedAgentEnvironment>;
  }
> {
  const appRoot = path.dirname(await realpath(input.appNodeModules));
  const extensionPath = await realpath(input.extensionPath);
  if (!isWithin(appRoot, extensionPath)) {
    throw new Error('LTCook Pi extension is outside the installed app.');
  }
  const codeSearchExtensions = await piPackageExtensions(
    input.appNodeModules,
    '@nicknisi/pi-codesearch',
  );
  const state = (agent: {
    id: string;
    status: string | null;
    cwd?: string | null;
  }): NativeAgent => ({
    id: agent.id,
    status: agent.status ?? 'unknown',
    ...(agent.cwd ? { workspaceRoot: agent.cwd } : {}),
  });
  const helperEnvironment = (workspaceRoot: string, sessionId: string): NodeJS.ProcessEnv => {
    const shell = input.originalShellEnvironment?.(path.resolve(workspaceRoot), sessionId);
    return { ...process.env, ...(shell && { LTCOOK_SHELL_PROVENANCE: JSON.stringify(shell) }) };
  };
  const signal = input.workspacePreparationSignal;
  const preparations = new WorkspacePreparationCache({ signal });
  const environmentFor = async (workspaceRoot: string, sessionId: string) => {
    signal?.throwIfAborted();
    if (input.preparedEnvironment) return input.preparedEnvironment;
    const helperEnv = helperEnvironment(workspaceRoot, sessionId);
    const shellIdentity = createHash('sha256')
      .update(JSON.stringify(helperEnv.LTCOOK_SHELL_PROVENANCE ?? helperEnv))
      .digest('hex');
    const cacheKey = JSON.stringify([path.resolve(workspaceRoot), sessionId, shellIdentity]);
    const preparation = await preparations.get(cacheKey, async () => {
      let response: unknown;
      try {
        const { stdout } = await exec(
          input.python,
          ['-m', 'ltcook.launch', 'prepare-native', '--workspace', workspaceRoot],
          {
            encoding: 'utf8',
            env: helperEnv,
            signal,
            timeout: 15000,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
          },
        );
        response = JSON.parse(stdout);
      } catch {
        signal?.throwIfAborted();
        throw new Error('AppRC could not prepare the selected native-agent workspace');
      }
      return readWorkspacePreparation(response, workspaceRoot);
    });
    // > Response validation requires both outputs under the same canonical Pi home.
    const [firstOutput] = Object.keys(preparation.outputHashes);
    return {
      ...preparation.environment,
      PI_CODING_AGENT_DIR: path.dirname(firstOutput!),
    };
  };
  const prepareEnvironment = async (
    options: CreateAgentOptions,
    nativeAgentId: string,
    workspaceEnv: Record<string, string>,
  ) => {
    signal?.throwIfAborted();
    const identity = input.identity(nativeAgentId, options.teamBindingRevision);
    const agentHome = workspaceEnv.PI_CODING_AGENT_DIR || input.piHome;
    await mkdir(agentHome, { recursive: true, mode: 0o700 });
    signal?.throwIfAborted();
    const settingsPath = path.join(agentHome, 'settings.json');
    const bugScan = options.teamId === bugHunterTeamId;
    const browserEnabled =
      !bugScan && input.browserAvailable && workspaceEnv.LTCOOK_BROWSER_ENABLED !== 'false';
    const codeSearchEnabled = !bugScan && workspaceEnv.LTCOOK_CODESEARCH_ENABLED === 'true';
    const ownedExtensions = codeSearchEnabled ? codeSearchExtensions : [];
    if (!bugScan) await configurePiExtensions(settingsPath, ownedExtensions);
    signal?.throwIfAborted();
    const browserHome =
      workspaceEnv.LTCOOK_BROWSER_HOME || path.join(path.dirname(agentHome), 'browser-home');
    const appBin = path.join(input.appNodeModules, '.bin');
    const pathEntries = [
      ...new Set([path.dirname(input.deploymentNode), appBin, workspaceEnv.PATH].filter(Boolean)),
    ];
    const agentEnv = agentEnvironment({
      ...workspaceEnv,
      ...(bugScan ? { PI_OFFLINE: '1' } : {}),
      PATH: pathEntries.join(path.delimiter),
      LTCOOK_RUNTIME_API_URL: input.runtimeApiUrl,
      LTCOOK_AGENT_API_TOKEN: identity.token,
      LTCOOK_NATIVE_AGENT_ID: nativeAgentId,
      LTCOOK_INTERNAL_LOCAL_INFERENCE: JSON.stringify(localInferencePolicy()),
      LTCOOK_COLGREP_MODE: process.env.LTCOOK_COLGREP_MODE ?? 'auto',
      LTCOOK_RESOLVED_MODEL: '',
      LTCOOK_SESSION: options.sessionId,
      LTCOOK_SESSION_ID: options.sessionId,
      LTCOOK_TEAM_INSTANCE_ID: options.teamInstanceId ?? '',
      LTCOOK_TEAM_ID: options.teamId ?? '',
      LTCOOK_TEAM: options.teamId ?? '',
      LTCOOK_TEAM_REQUEST_ID: '',
      LTCOOK_MEMBER_KEY: options.member.key,
      ...(options.passId ? { LTCOOK_PASS_WORKTREE: options.workspaceRoot } : {}),
      LTCOOK_READONLY: options.member.readOnly ? '1' : '0',
      LTCOOK_BROWSER_ENABLED: browserEnabled ? 'true' : 'false',
      AGENT_BROWSER_EXECUTABLE_PATH: browserEnabled
        ? input.browserExecutable || workspaceEnv.AGENT_BROWSER_EXECUTABLE_PATH || ''
        : '',
      LTCOOK_COMMAND_HOME: workspaceEnv.HOME || process.env.HOME || '',
      HOME: browserHome,
      ...(process.platform === 'win32' ? { USERPROFILE: browserHome } : {}),
    });
    const context7Enabled = !bugScan && agentEnv.LTCOOK_CONTEXT7_ENABLED === 'true';
    const context7Url = agentEnv.LTCOOK_CONTEXT7_URL;
    if (context7Enabled && !context7Url) {
      throw new Error('LTCOOK_CONTEXT7_URL must be configured when Context7 is enabled.');
    }
    const mcpServers = context7Enabled
      ? {
          context7: {
            type: 'http' as const,
            url: context7Url,
            ...(agentEnv.CONTEXT7_API_KEY
              ? { headers: { Authorization: `Bearer ${agentEnv.CONTEXT7_API_KEY}` } }
              : {}),
          },
        }
      : undefined;
    return { env: agentEnv, mcpServers };
  };
  const prepare = async (
    options: CreateAgentOptions,
    nativeAgentId: string,
    savedModel?: ResolvedModel,
  ) => {
    const workspaceEnv = await environmentFor(options.workspaceRoot, options.sessionId);
    signal?.throwIfAborted();
    const model =
      savedModel ??
      resolveModel(options.member.modelAlias, workspaceEnv, {
        teamReasoning: options.member.thinking,
        sessionReasoning: input.thinking,
      });
    const { env, mcpServers } = await prepareEnvironment(options, nativeAgentId, workspaceEnv);
    if (model.provider === 'ollama') {
      requireLocalInference(localInferencePolicy());
      await prepareOllamaModel(
        process.env.LTCOOK_OLLAMA_ENDPOINT ?? '',
        model.model,
        signal ?? AbortSignal.timeout(3_600_000),
      );
    }
    return { env: { ...env, LTCOOK_RESOLVED_MODEL: JSON.stringify(model) }, model, mcpServers };
  };
  return {
    prepare,
    teamTransitions: input.teamTransitions,
    async inspectTeamOwner(id) {
      const agent = (await input.api.agents.ref(id).refresh())?.agent;
      if (!agent || agent.id !== id || agent.archivedAt) return undefined;
      return {
        provider: agent.provider,
        providerSessionId: agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId,
      };
    },
    async prepareNative(options: CreateAgentOptions, nativeAgentId: string) {
      const workspaceEnv = await environmentFor(options.workspaceRoot, options.sessionId);
      return prepareEnvironment(options, nativeAgentId, workspaceEnv);
    },
    async resolveSelection(workspaceRoot, member, alias, reasoning) {
      const environment = await environmentFor(workspaceRoot, '');
      const selection = resolveModel(alias ?? member.modelAlias, environment, {
        teamReasoning: member.thinking,
        sessionReasoning: reasoning,
      });
      if (selection.provider === 'ollama') requireLocalInference(localInferencePolicy());
      return selection;
    },
    async list() {
      const agents: NativeAgent[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = cursor
          ? await input.api.agents.list({ page: { limit: 200, cursor } })
          : await input.api.agents.list();
        agents.push(...result.entries.map((entry) => state(entry.agent)));
        if (!result.pageInfo.hasMore) return agents;
        cursor = result.pageInfo.nextCursor ?? undefined;
        if (!cursor || seen.has(cursor)) throw new Error('Agent inventory is incomplete.');
        seen.add(cursor);
      } while (cursor);
      return agents;
    },
    async create(options: CreateAgentOptions) {
      const span = input.telemetry?.begin(
        'member.create',
        undefined,
        `${options.sessionId}:${options.member.key}`,
      );
      try {
        const nativeAgentId = randomUUID();
        const title =
          options.member.key === 'leader'
            ? `${path.basename(options.workspaceRoot)} · ${options.teamId}`
            : options.member.name;
        const parent = options.parentAgentId ?? options.leaderAgentId;
        const launch = {
          agentId: nativeAgentId,
          idempotencyKey: nativeAgentId,
          cwd: options.workspaceRoot,
          title,
          ...(parent ? { parent } : {}),
          labels: {
            'ltcook.session': options.sessionId,
            ...(options.teamInstanceId && { 'ltcook.team-instance': options.teamInstanceId }),
            ...(options.teamId && { 'ltcook.team': options.teamId }),
            'ltcook.member': options.member.key,
          },
        };
        if (options.codex) {
          if (!input.reserveWorkflowAgent)
            throw new Error('Managed Codex requires a trusted workflow reservation.');
          signal?.throwIfAborted();
          input.reserveWorkflowAgent(nativeAgentId, options.sessionId, options.workspaceRoot);
          const handle = await createCheckoutAgent(
            input.api,
            {
              ...launch,
              metadata: { [workflowAgentMetadataKey]: nativeAgentId },
              config: {
                provider: options.codex.model ? `codex/${options.codex.model}` : 'codex',
                ...(options.member.readOnly ? { options: { sandbox_mode: 'read-only' } } : {}),
              },
            },
            Boolean(options.passId),
          );
          return state(handle);
        }
        const { env: agentEnv, model, mcpServers } = await prepare(options, nativeAgentId);
        signal?.throwIfAborted();
        const thinkingOptionId = piThinking(model.reasoning);
        const handle = await createCheckoutAgent(
          input.api,
          {
            ...launch,
            config: {
              provider: `pi/${model.provider}/${model.model}`,
              ...(thinkingOptionId ? { thinkingOptionId } : {}),
              ...(mcpServers ? { mcpServers } : {}),
            },
            env: agentEnv,
            metadata: {
              [RESOLVED_MODEL_METADATA_KEY]: model,
              ...(!parent && !options.passId && { [workflowAgentMetadataKey]: nativeAgentId }),
              ...(options.teamId === bugHunterTeamId ? { [BUG_HUNTER_AGENT_METADATA]: true } : {}),
            },
          },
          Boolean(options.passId),
        );
        return state(handle);
      } finally {
        span?.end();
      }
    },
    async inspect(id: string) {
      const result = await input.api.agents.ref(id).refresh();
      return result ? state(result.agent) : null;
    },
    async inspectLifecycle(id, options): Promise<NativeLifecycleObservation> {
      const handle = input.api.agents.ref(id);
      let agent: PaseoAgent;
      let descendants: 'clear' | 'active' | 'unknown' = 'unknown';
      try {
        const initial = await handle.refresh();
        if (!initial) return { state: 'missing', id };
        agent = initial.agent;
        if (agent.id !== id) return { state: 'unreachable', id };
        if (agent.archivedAt) return { state: 'archived', id, archivedAt: agent.archivedAt };
        if (!nativeWorkPending(agent)) {
          try {
            if (await hasManagedChildren(input.api, id, options?.descendants === 'pending-work')) {
              descendants = 'active';
            } else if (agent.status === 'closed') {
              // > Paseo stops provider subagents when closing the runtime. Listing them would reopen it.
              descendants = 'clear';
            } else if (input.listProviderSubagents) {
              const subagents = await input.listProviderSubagents(id);
              descendants = subagents.some(({ status }) => status === 'running')
                ? 'active'
                : 'clear';
            }
          } catch {
            // > Incomplete descendant evidence must block cleanup.
          }
          const refreshed = await handle.refresh();
          if (!refreshed) return { state: 'missing', id };
          const previous = agent;
          agent = refreshed.agent;
          if (agent.id !== id) return { state: 'unreachable', id };
          if (agent.archivedAt) return { state: 'archived', id, archivedAt: agent.archivedAt };
          if (agent.updatedAt !== previous.updatedAt || agent.status !== previous.status)
            descendants = 'unknown';
        }
        const serverId = handle.address.serverId;
        const parent = getParentAddressFromLabels(agent.labels, serverId);
        return {
          state: agent.status === 'closed' ? 'closed' : 'present',
          id,
          parentAgentId: parent?.serverId === serverId ? parent.agentId : null,
          workspaceRoot: agent.cwd,
          pendingWork: nativeWorkPending(agent),
          descendants,
        };
      } catch {
        return { state: 'unreachable', id };
      }
    },
    subscribeLifecycle(handler) {
      return subscribeAgentLifecycle(input.api, handler);
    },
    async send(id: string, message: string) {
      // > Scheduling may hand work back to an agent inside its current tool turn.
      await input.api.agents.ref(id).send(message, {
        activeTurnBehavior: 'steer',
        ...(input.memoryProvenanceSecret
          ? { messageId: memoryDispatchId(input.memoryProvenanceSecret, id) }
          : {}),
      });
    },
    async close(id: string) {
      const { archivedAt } = await input.api.agents.ref(id).archive();
      if (!archivedAt || !Number.isFinite(Date.parse(archivedAt)))
        throw new Error('Paseo did not confirm agent archival.');
      return { archivedAt };
    },
  };
}
