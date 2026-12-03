import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  AgentSession,
  ModelRuntime,
  ResourceDiagnostic,
  ResourceLoader,
  Skill,
} from '@earendil-works/pi-coding-agent';
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
  type Tool,
} from '@earendil-works/pi-ai';
import {
  PASEO_EVAL_READ_ONLY_TOOLS,
  PASEO_EVAL_WRAPPER_STATUS_TOOL,
  type GuidanceInspection,
  type GuidanceResource,
  type GuidanceScope,
  type NativeInstructionManifest,
} from '../guidance-api/index.js';
import type { TeamPackage } from '../team-api/index.js';
import { isWithin } from '../path-containment.js';
import {
  REPO_LOCATE_TOOL_NAME,
  WORKTREE_TOOL_NAME,
  REPO_SEARCH_TOOL_NAME,
} from '../tools/workspace-tools.js';
import { readManagedNativeFile, type ManagedNativePolicy } from './native-policy.js';

export const workspaceDiscoveryGuidance =
  `When LTCook workspace tools are available, prefer ${REPO_LOCATE_TOOL_NAME} with a known symbol to find its definition, callers, or tests. ` +
  'For multi-file investigations, call Locate trace with the question and up to four independent leads, such as behaviors, symbols, routes, or settings. Use its numbered evidence and check only specific gaps. ' +
  `Use ${REPO_SEARCH_TOOL_NAME} in semantic mode when common words produce irrelevant matches. Use hybrid when keyword matches are useful alongside semantic results. Discover these tools through tool search if needed. ` +
  'For a conceptual Locate query use mode: "semantic" to retrieve by meaning only. For a trace set trace.mode to "semantic" to generate semantic leads, or set mode on each lead to mix semantic evidence with exact identifiers and literal strings intentionally. ' +
  'Use filter.includePaths or filter.excludePaths with workspace-relative globs to scope discovery. Prefer filter.includeText and filter.excludeText for literal content such as "__main__"; use regex filters when literal text cannot express the rule. RIED accepts path rules only on supported discovery operations. ' +
  'Batch independent symbols with symbols. Open an enclosing source block with Locate location {path, line}, or use follow: true for one local connection. ' +
  'Use native search for quick literal checks. If ranked retrieval is unavailable or indexing, report the evidence gap. Use native search and file reads when they fit the requested evidence. ' +
  'Use known repository procedures directly. For an unknown procedure, use the ltcook_ried workflows section when offered or read the repository guidance. ' +
  'Use ordinary authorized Git or gh commands for GitHub issue and PR work outside managed delivery, such as reading a PR’s final state. ' +
  'When LTCook web tools are available, prefer ltcook_web_search for web searches and ltcook_web_fetch to read sources. Use ltcook_web_content to continue reading stored results. Search reports sources, snippets, and engine issues; check source content and use another available tool when a needed capability is missing or evidence is incomplete. Follow higher-priority tool and source requirements. ' +
  `Where offered in an unmanaged session, call ${WORKTREE_TOOL_NAME} with use after adopting a checkout and release after successful removal.`;

const INSPECT_GUIDANCE = 'rules/file-exploration.md';

export function appendNativeModeGuidance(
  systemPrompt: string,
  { guidance }: ManagedNativePolicy,
): string {
  const workspaceGuidance = systemPrompt.includes(workspaceDiscoveryGuidance)
    ? ''
    : workspaceDiscoveryGuidance;
  return [systemPrompt, workspaceGuidance, guidance].filter(Boolean).join('\n\n');
}

/** Load project standing context only from the native workspace itself. */
export async function managedProjectContext(workspace: string) {
  for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
    const file = path.join(workspace, name);
    const content = await readManagedNativeFile(workspace, file).catch(() => undefined);
    if (content) return [{ path: file, content: content.toString('utf8').replace(/^\uFEFF/, '') }];
  }
  return [];
}

/** Load readable skill documents without enabling trusted project extensions or settings. */
export function managedProjectSkillPaths(workspace: string): string[] {
  const root = realpathSync(workspace);
  const paths = new Set<string>();
  const visited = new Set<string>();
  const visit = (directory: string, topLevel: boolean, allowLoose: boolean) => {
    if (!existsSync(directory)) return;
    const physical = realpathSync(directory);
    if (!isWithin(root, physical, true) || visited.has(physical)) return;
    visited.add(physical);
    for (const entry of readdirSync(physical, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const file = path.join(physical, entry.name);
      if (entry.isDirectory()) visit(file, false, allowLoose);
      else if (
        entry.isFile() &&
        (entry.name === 'SKILL.md' || (topLevel && allowLoose && entry.name.endsWith('.md')))
      )
        paths.add(file);
    }
  };
  visit(path.join(workspace, '.pi', 'skills'), true, true);
  visit(path.join(workspace, '.agents', 'skills'), true, false);
  return [...paths];
}

/** Managed Pi lacks the workspace file-read grant for Inspect. */
export function nativePiIncludesCoreGuidance(resourcePath: string): boolean {
  return resourcePath !== INSPECT_GUIDANCE;
}

/** Safe resource diagnostics contain only resource identity and failure reason. */
export class NativeGuidanceError extends Error {}

/** Resolve mandatory and selected guidance before the native loader builds standing context. */
export class NativeGuidance {
  readonly inspection: GuidanceInspection = { resources: [], diagnostics: [] };
  readonly skillPaths: string[] = [];
  readonly rules: Array<{ path: string; content: string }> = [];
  private readonly sources = new Map<string, GuidanceResource>();
  private readonly userDirectory: string;
  private readonly resourceDiagnostics: GuidanceInspection['diagnostics'] = [];

  constructor(
    team: TeamPackage | undefined,
    memberKey: string,
    userDirectory: string,
    coreDirectory: string,
    private readonly reduced = false,
    private readonly sharedSkillsDirectory = '',
  ) {
    if (!path.isAbsolute(userDirectory))
      throw new NativeGuidanceError('User guidance directory must be an absolute AppRC path');
    if (sharedSkillsDirectory && !path.isAbsolute(sharedSkillsDirectory))
      throw new NativeGuidanceError('Shared skills directory must be an absolute user path');
    this.userDirectory = userDirectory;
    const member = team?.definition.members.find((item) => item.key === memberKey);
    if (team && !member)
      throw new NativeGuidanceError('Native guidance member is not declared by the selected Team');
    const catalog: unknown = JSON.parse(
      readFileSync(path.join(coreDirectory, 'catalog.json'), 'utf8'),
    );
    if (!Array.isArray(catalog))
      throw new NativeGuidanceError('Core guidance catalog must be an array');
    const resources: GuidanceResource[] = catalog.map(
      (entry: { path: string; kind: 'rule' | 'skill'; required: boolean }) => ({
        ...entry,
        url: pathToFileURL(path.join(coreDirectory, entry.path)).href,
        scope: 'core',
      }),
    );
    resources.push(
      ...(team?.definition.resources ?? []).map((item) => ({ ...item, scope: 'team' as const })),
    );
    const userRules = path.join(userDirectory, 'rules');
    if (existsSync(userRules))
      for (const item of readdirSync(userRules, { recursive: true, withFileTypes: true })) {
        if (item.isFile() && item.name.endsWith('.md')) {
          const file = path.join(item.parentPath, item.name);
          resources.push({
            path: file,
            url: pathToFileURL(file).href,
            kind: 'rule',
            scope: 'user',
          });
        }
      }
    const names = new Map<string, string>();
    for (const resource of resources) {
      const file = resource.url.startsWith('file:') ? fileURLToPath(resource.url) : resource.path;
      // > Managed Pi has no workspace file-read grant for Inspect.
      const applicable =
        resource.scope === 'core'
          ? nativePiIncludesCoreGuidance(resource.path)
          : resource.scope !== 'team' ||
            (member && [...member.rules, ...member.skills].includes(resource.path));
      const row = {
        name: resource.path,
        path: file,
        scope: resource.scope ?? ('team' as GuidanceScope),
        kind: resource.kind,
        applicable: Boolean(applicable),
        loaded: false,
      };
      this.inspection.resources.push(row);
      if (!applicable || (this.reduced && resource.scope !== 'core')) continue;
      if (!existsSync(file)) {
        this.inspection.diagnostics.push({ source: file, reason: 'Guidance resource is missing' });
        if (resource.required)
          throw new NativeGuidanceError(`Required guidance is missing: ${file}`);
        continue;
      }
      const physical = realpathSync(file);
      if (this.sources.has(physical)) continue;
      this.sources.set(physical, resource);
      if (resource.kind === 'rule') {
        const name = path.basename(file, '.md');
        const previous = names.get(name);
        if (previous && previous !== physical)
          throw new NativeGuidanceError(`Conflicting rule name ${name}: ${previous}, ${physical}`);
        names.set(name, physical);
        this.rules.push({ path: physical, content: readFileSync(physical, 'utf8') });
        row.loaded = true;
      } else this.skillPaths.push(file);
    }
    const userSkills = path.join(userDirectory, 'skills');
    if (!this.reduced && existsSync(userSkills)) this.skillPaths.push(userSkills);
    if (!this.reduced && sharedSkillsDirectory && existsSync(sharedSkillsDirectory))
      this.skillPaths.push(sharedSkillsDirectory);
    this.resourceDiagnostics.push(...this.inspection.diagnostics);
  }

  /** Native parser supplies names, invocation settings and actual successful load results. */
  skillsOverride = (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
    // > A reload replaces native loading results rather than accumulating old successes.
    this.inspection.diagnostics.splice(
      0,
      this.inspection.diagnostics.length,
      ...this.resourceDiagnostics,
    );
    for (const row of this.inspection.resources) if (row.kind === 'skill') row.loaded = false;
    for (const diagnostic of base.diagnostics) {
      const collision = diagnostic.collision;
      if (collision && realpathSync(collision.winnerPath) !== realpathSync(collision.loserPath))
        throw new NativeGuidanceError(
          `Conflicting skill name ${collision.name}: ${collision.winnerPath}, ${collision.loserPath}`,
        );
      this.inspection.diagnostics.push({
        source: diagnostic.path ?? 'native skill loader',
        reason: diagnostic.message,
        conflict: Boolean(collision),
      });
    }
    const physical = new Set<string>();
    const names = new Map<string, string>();
    const skills = base.skills.filter((skill) => {
      if (
        this.reduced &&
        !this.inspection.resources.some(
          (row) =>
            row.scope === 'core' &&
            existsSync(row.path) &&
            realpathSync(row.path) === realpathSync(skill.filePath),
        )
      )
        return false;
      const file = realpathSync(skill.filePath);
      const previous = names.get(skill.name);
      if (previous && previous !== file)
        throw new NativeGuidanceError(`Conflicting skill name ${skill.name}: ${previous}, ${file}`);
      names.set(skill.name, file);
      if (physical.has(file)) return false;
      physical.add(file);
      const resource = this.sources.get(file);
      const row = this.inspection.resources.find(
        (item) => existsSync(item.path) && realpathSync(item.path) === file,
      );
      if (row)
        Object.assign(row, {
          name: skill.name,
          loaded: true,
          explicitOnly: skill.disableModelInvocation,
        });
      else
        this.inspection.resources.push({
          name: skill.name,
          path: file,
          scope:
            resource?.scope ??
            ((this.userDirectory && file.startsWith(this.userDirectory + path.sep)) ||
            (this.sharedSkillsDirectory &&
              (skill.filePath.startsWith(this.sharedSkillsDirectory + path.sep) ||
                (existsSync(this.sharedSkillsDirectory) &&
                  file.startsWith(realpathSync(this.sharedSkillsDirectory) + path.sep))))
              ? 'user'
              : 'project'),
          kind: 'skill',
          applicable: true,
          loaded: true,
          explicitOnly: skill.disableModelInvocation,
        });
      return true;
    });
    for (const [file, resource] of this.sources)
      if (resource.kind === 'skill' && resource.required && !physical.has(file))
        throw new NativeGuidanceError(`Required skill was not loaded by Pi: ${file}`);
    return { skills, diagnostics: base.diagnostics.filter((item) => item.type !== 'collision') };
  };

  agentsFilesOverride = (
    base: { agentsFiles: Array<{ path: string; content: string }> },
    personalPaths?: ReadonlySet<string>,
  ) => {
    const files = new Map<string, { path: string; content: string }>();
    for (const row of this.inspection.resources) if (row.kind === 'rule') row.loaded = false;
    const rules: Array<{ path: string; content: string }> = [];
    for (const [file, resource] of this.sources) {
      if (resource.kind !== 'rule') continue;
      if (!existsSync(file)) {
        if (resource.required)
          throw new NativeGuidanceError(`Required guidance is missing: ${file}`);
        continue;
      }
      rules.push({ path: file, content: readFileSync(file, 'utf8') });
    }
    for (const item of [...(this.reduced ? [] : base.agentsFiles), ...rules]) {
      const file = realpathSync(item.path);
      if (files.has(file)) continue;
      files.set(file, item);
      const row = this.inspection.resources.find(
        (item) => existsSync(item.path) && realpathSync(item.path) === file,
      );
      if (row) row.loaded = true;
      else
        this.inspection.resources.push({
          name: path.basename(file),
          path: file,
          scope: personalPaths?.has(item.path) ? 'user' : 'project',
          kind: 'rule',
          applicable: true,
          loaded: true,
        });
    }
    return { agentsFiles: [...files.values()] };
  };
}

export function coreGuidanceDirectory(): string {
  return process.env.LTCOOK_JS_ROOT
    ? path.join(process.env.LTCOOK_JS_ROOT, 'runtime', 'resources')
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../resources');
}

export function readInspectGuidance(coreDirectory = coreGuidanceDirectory()): string {
  return readFileSync(path.join(coreDirectory, INSPECT_GUIDANCE), 'utf8').trim();
}

export const paseoEvaluationEnvironment = {
  arm: 'LTCOOK_PASEO_EVAL_ARM',
  capture: 'LTCOOK_PASEO_EVAL_CAPTURE',
  education: 'LTCOOK_PASEO_EVAL_EDUCATION',
  reference: 'LTCOOK_PASEO_EVAL_REFERENCE',
  referenceDigest: 'LTCOOK_PASEO_EVAL_REFERENCE_DIGEST',
} as const;

export function readPaseoInstructionEvaluation() {
  const arm = process.env[paseoEvaluationEnvironment.arm];
  if (!arm) return undefined;
  const captureDirectory = process.env[paseoEvaluationEnvironment.capture];
  const agentId = process.env.PASEO_AGENT_ID;
  if (
    (arm !== 'A' && arm !== 'B' && arm !== 'C' && arm !== 'D') ||
    !captureDirectory ||
    !path.isAbsolute(captureDirectory)
  )
    throw new Error('Paseo instruction evaluation configuration is invalid.');
  return {
    arm,
    agentId,
    captureDirectory,
    education: process.env[paseoEvaluationEnvironment.education],
    referencePath: process.env[paseoEvaluationEnvironment.reference],
    referenceDigest: process.env[paseoEvaluationEnvironment.referenceDigest],
  };
}

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

function catalogIdentity(tools: NativeInstructionManifest['tools']) {
  return digest(
    JSON.stringify(tools, (_key, value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
      );
    }),
  );
}

/** Record launch evidence, then verify the actual catalog before any model turn. */
export function capturePaseoInstructions(input: {
  evaluation: NonNullable<ReturnType<typeof readPaseoInstructionEvaluation>> & { agentId: string };
  runtime: ModelRuntime;
  session: AgentSession;
  loader: ResourceLoader;
  inspection?: GuidanceInspection;
  phase: NativeInstructionManifest['phase'];
  cwd: string;
  projectTrusted: boolean;
}) {
  const { evaluation, runtime, session, loader, inspection, phase, cwd, projectTrusted } = input;
  const managed = Boolean(inspection);
  const memberKey = managed ? process.env.LTCOOK_MEMBER_KEY : undefined;
  const harness = managed ? 'managed' : 'ordinary-pi';
  const normalize = (value: string) => {
    const deployment = path.dirname(evaluation.captureDirectory);
    const app = process.env.LTCOOK_JS_ROOT;
    const scoped = value
      .replaceAll(cwd, '<workspace>')
      .replaceAll(deployment, '<deployment>')
      .replaceAll(path.dirname(deployment), '<execution>');
    return app ? scoped.replaceAll(app, '<app>') : scoped;
  };
  const scopeOf = (file: string): GuidanceScope =>
    inspection?.resources.find((resource) => resource.path === file)?.scope ??
    (isWithin(cwd, file) ? 'project' : 'user');
  const sorted = (left: { name: string }, right: { name: string }) =>
    left.name.localeCompare(right.name);
  const expectedNative =
    evaluation.arm === 'B' || evaluation.arm === 'C' ? [...PASEO_EVAL_READ_ONLY_TOOLS] : [];
  const expectedWrapper = evaluation.arm === 'D' && managed;
  let expectedCatalogs: Set<string> | undefined;
  if (evaluation.referencePath) {
    const saved = readFileSync(evaluation.referencePath);
    if (digest(saved) !== evaluation.referenceDigest)
      throw new Error('Paseo instruction catalog reference changed before launch.');
    const references: unknown = JSON.parse(saved.toString('utf8'));
    if (!Array.isArray(references))
      throw new Error('Paseo instruction catalog reference is malformed.');
    expectedCatalogs = new Set(
      references
        .filter(
          (reference): reference is NativeInstructionManifest =>
            reference?.stage === 'request' &&
            reference.harness === harness &&
            reference.memberKey === memberKey &&
            reference.phase === phase &&
            Array.isArray(reference.tools),
        )
        .map(({ tools }) => catalogIdentity([...tools].sort(sorted))),
    );
  }
  const recorded = new Set<string>();
  const record = (
    stage: NativeInstructionManifest['stage'],
    prompt: string,
    tools: Tool[],
    model = session.model,
  ) => {
    const observedTools = tools
      .map(({ name, description, parameters, constrainedSampling }) => ({
        name,
        description: normalize(description),
        schema: JSON.parse(
          JSON.stringify(parameters, (_key, value: unknown) =>
            typeof value === 'string' ? normalize(value) : value,
          ),
        ) as unknown,
        ...(constrainedSampling !== undefined && { constrainedSampling }),
      }))
      .sort(sorted);
    const registeredTools = session
      .getAllTools()
      .map(({ name }) => name)
      .sort();
    const education = evaluation.education;
    const manifest: NativeInstructionManifest = {
      agentId: evaluation.agentId,
      harness,
      ...(memberKey ? { memberKey } : {}),
      phase,
      stage,
      promptSha256: digest(normalize(prompt)),
      ...(education && prompt.includes(education) ? { educationSha256: digest(education) } : {}),
      tools: observedTools,
      registeredTools,
      skills: loader
        .getSkills()
        .skills.map(({ name, filePath, disableModelInvocation }) => ({
          name,
          scope: scopeOf(filePath),
          explicitOnly: Boolean(disableModelInvocation),
          sha256: digest(readFileSync(filePath)),
        }))
        .sort(sorted),
      rules: loader
        .getAgentsFiles()
        .agentsFiles.map(({ path: file, content }) => ({
          name: path.basename(file),
          scope: scopeOf(file),
          sha256: digest(normalize(content)),
        }))
        .sort(sorted),
      ...(model
        ? { model: { provider: model.provider, id: model.id, reasoning: session.thinkingLevel } }
        : {}),
      permissions: {
        projectTrusted,
        managed,
        ...(managed && { readOnly: process.env.LTCOOK_READONLY === '1' }),
      },
    };
    const serialized = JSON.stringify(manifest);
    const identity = digest(serialized);
    if (!recorded.has(identity)) {
      const temporary = path.join(evaluation.captureDirectory, `.${randomUUID()}.tmp`);
      writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path.join(evaluation.captureDirectory, `observation-${identity}.json`));
      recorded.add(identity);
    }
    if (stage === 'request') {
      const nativeTools = observedTools
        .filter(({ name }) => name.startsWith('mcp__paseo__'))
        .map(({ name }) => name);
      if (
        nativeTools.join('\n') !== expectedNative.join('\n') ||
        registeredTools.some(
          (name) =>
            name.startsWith('mcp__paseo__') &&
            !expectedNative.some((expected) => expected === name),
        ) ||
        observedTools.some(({ name }) => name === PASEO_EVAL_WRAPPER_STATUS_TOOL) !==
          expectedWrapper
      )
        throw new Error('Paseo instruction evaluation observed an unexpected native tool catalog.');
      if (evaluation.arm === 'C' && !manifest.educationSha256)
        throw new Error('Selected Paseo education did not reach the model prompt.');
      if (expectedCatalogs && !expectedCatalogs.has(catalogIdentity(observedTools)))
        throw new Error(
          'Paseo instruction evaluation does not match the model-free catalog for this launch.',
        );
    }
  };
  record('launch', session.systemPrompt, session.state.tools);
  const stream = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    if (options?.sessionId === session.sessionId) {
      const { messages } = normalizeContext(context);
      record('request', getCurrentSystemPrompt(messages), getCurrentTools(messages), model);
    }
    return stream(model, context, options);
  };
}
