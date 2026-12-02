import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { isRepositoryPathVisible, readBoundedFile } from '../filesystem.js';
import type { RepositoryFilter } from '../filter.js';
import type { RepositoryResult } from '../results.js';
import type { RepositoryWorkspace } from '../workspace.js';

interface WorkflowEvidence {
  source: string;
  name: string;
  ownership: WorkflowOwnership;
  purpose?: string;
  prerequisites?: string[];
}

type WorkflowOwnership = 'agent-owned' | 'repository-owned' | 'unclassified';

export type DevelopmentWorkflow = WorkflowEvidence &
  ({ kind: 'invocation'; argv: string[]; cwd: string; workflowSource?: string } | { kind: 'lead' });

export interface DevelopmentWorkflows {
  source: 'workflows';
  items: DevelopmentWorkflow[];
}

const maximumItems = 40;
const maximumDirectoryEntries = 300;
const maximumSourceBytes = 96 * 1024;
const maximumInputBytes = 512 * 1024;
const maximumJustSources = 20;
const taskName = /^[a-zA-Z0-9_][\w.:-]{0,95}$/;
const justIdentifier = /^[a-zA-Z_][\w-]{0,95}$/;
const descriptiveJustAttribute =
  /^\[(?:group|doc)\s*\(\s*(?:'[^'\\]*'|"[^"\\]*")\s*\)\s*\]\s*(?:#.*)?$/;
const developmentPurpose =
  /\b(?:tests?|testing|verification|lint(?:ing)?|format(?:ting)?|checks?|build(?:ing)?|release[sd]?|releasing|setup|environment|maintenance|diagnostics?)\b/i;
const scriptName = /\.(?:sh|bash|zsh|fish|ps1|cmd|bat|py|rb|pl|js|mjs|cjs|ts|lua)$/i;
const justFiles = ['justfile', 'Justfile', 'JUSTFILE', '.justfile', '.Justfile'];
const makeFiles = ['GNUmakefile', 'makefile', 'Makefile'];
const packageLocks = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
};

function object(input: unknown): Record<string, unknown> | undefined {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
}

function absent(error: unknown): boolean {
  const cause: unknown = error instanceof Error ? (error.cause ?? error) : error;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')
  );
}

function visible(source: string): boolean {
  return (
    source.length <= 240 && !/[\u0000-\u001f\\]/.test(source) && isRepositoryPathVisible(source)
  );
}

function workflowOwnership(source: string, runner = false): WorkflowOwnership {
  if (source.startsWith('agents/dev/')) return 'agent-owned';
  if (runner || source.startsWith('scripts/') || /^src\/[a-zA-Z_][\w-]*_dev(?:\/|$)/.test(source))
    return 'repository-owned';
  return 'unclassified';
}

class WorkflowDiscovery {
  private readonly itemsBySource = new Map<string, Map<string, DevelopmentWorkflow>>();
  private readonly sources = new Map<string, Promise<string | undefined>>();
  private sourceBytes = maximumInputBytes;
  private directoryEntries = maximumDirectoryEntries;
  readonly result: RepositoryResult<DevelopmentWorkflows> = {
    provider: 'workflows',
    value: { source: 'workflows', items: [] },
    diagnostics: [],
    partial: false,
    truncated: false,
    capturedAt: new Date().toISOString(),
    freshness: 'current',
  };

  constructor(
    private readonly workspace: RepositoryWorkspace,
    private readonly filter?: RepositoryFilter,
  ) {}

  diagnose(source: string, code: string, message: string, truncated = false) {
    this.result.partial = true;
    if (truncated) this.result.truncated = true;
    if (this.result.diagnostics.length < 6) this.result.diagnostics.push({ source, code, message });
  }

  add(item: DevelopmentWorkflow) {
    if (!item.name || item.name.length > 120 || /[\u0000-\u001f]/.test(item.name)) return;
    if (this.filter && (!this.filter.allowsPath(item.source) || !this.filter.allowsText(item.name)))
      return;
    let items = this.itemsBySource.get(item.source);
    if (!items) {
      items = new Map<string, DevelopmentWorkflow>();
      this.itemsBySource.set(item.source, items);
    }
    const key =
      item.kind === 'invocation' && item.workflowSource
        ? `${item.name}\0${item.workflowSource}`
        : item.name;
    if (items.has(key)) return;
    if (items.size === maximumItems) {
      this.result.truncated = true;
      return;
    }
    items.set(key, item);
  }

  lead(source: string, name: string, purpose: string, runner = false) {
    this.add({ kind: 'lead', source, name, purpose, ownership: workflowOwnership(source, runner) });
  }

  invocation(source: string, name: string, argv: string[], workflowSource?: string) {
    this.add({
      kind: 'invocation',
      source,
      name,
      argv,
      cwd: '.',
      prerequisites: [argv[0]!],
      ownership: workflowOwnership(workflowSource ?? source, workflowSource === undefined),
      ...(workflowSource !== undefined && { workflowSource }),
    });
  }

  private async resolve(source: string, kind: 'file' | 'directory') {
    if (!visible(source)) return;
    try {
      const selected = await this.workspace.resolvePath(source, {
        allowRoot: kind === 'directory',
      });
      return selected.kind === kind ? selected : undefined;
    } catch (error) {
      if (!absent(error))
        this.diagnose(
          source,
          'source-unavailable',
          'Workflow source is outside the readable scope.',
        );
    }
  }

  async file(source: string) {
    if (this.filter && !this.filter.allowsPath(source)) return;
    return this.resolve(source, 'file');
  }

  async first(sources: readonly string[]) {
    for (const candidate of sources) if (await this.file(candidate)) return candidate;
  }

  text(source: string): Promise<string | undefined> {
    let input = this.sources.get(source);
    if (!input) {
      input = this.read(source);
      this.sources.set(source, input);
    }
    return input;
  }

  private async read(source: string) {
    const file = await this.file(source);
    if (!file) return;
    try {
      const limit = Math.min(this.sourceBytes, maximumSourceBytes);
      const data = await readBoundedFile(file.absolute, limit);
      if (data) {
        this.sourceBytes -= data.length;
        return new TextDecoder('utf-8', { fatal: true }).decode(data);
      }
      this.diagnose(source, 'input-limit', 'Workflow source reached its byte limit.', true);
    } catch {
      this.diagnose(source, 'source-unavailable', 'Workflow source could not be read as UTF-8.');
    }
  }

  async list(
    source: string,
    select: (name: string, kind: 'file' | 'directory') => boolean,
    limit = 60,
  ) {
    if (this.filter && !this.filter.allowsDirectory(source)) return [];
    const directory = await this.resolve(source, 'directory');
    if (!directory) return [];
    const paths: { source: string; kind: 'file' | 'directory' }[] = [];
    try {
      for await (const entry of await opendir(directory.absolute)) {
        if (this.directoryEntries-- <= 0 || paths.length === limit) {
          this.result.truncated = true;
          break;
        }
        const kind = entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : undefined;
        if (!kind || !select(entry.name, kind)) continue;
        const child = path.posix.join(source, entry.name);
        if (
          this.filter &&
          !(kind === 'file' ? this.filter.allowsPath(child) : this.filter.allowsDirectory(child))
        )
          continue;
        if (await this.resolve(child, kind)) paths.push({ source: child, kind });
      }
    } catch {
      this.diagnose(source, 'source-unavailable', 'Workflow directory could not be read.');
    }
    return paths.sort((left, right) => left.source.localeCompare(right.source, 'en'));
  }

  finish() {
    const sources = [...this.itemsBySource.values()].map((items) => [...items.values()]);
    // > Sample across files so one task manifest cannot crowd out other workflow sources.
    sample: for (let index = 0; index < maximumItems; index++) {
      for (const source of sources) {
        const item = source[index];
        if (!item) continue;
        if (this.result.value.items.length === maximumItems) {
          this.result.truncated = true;
          break sample;
        }
        this.result.value.items.push(item);
      }
    }
    this.result.truncated ||= this.filter?.exhaustedContentBudget ?? false;
    if (this.result.truncated && this.result.diagnostics.length < 6)
      this.result.diagnostics.push({
        source: 'workflows',
        code: 'workflow-limit',
        message: 'Workflow discovery reached its input or result limit.',
      });
    return this.result;
  }
}

async function discoverPackageScripts(scan: WorkflowDiscovery) {
  const source = 'package.json';
  const input = await scan.text(source);
  if (input === undefined) return;
  let manifest: Record<string, unknown> | undefined;
  try {
    manifest = object(JSON.parse(input));
    if (!manifest) throw new Error('Expected an object');
  } catch {
    scan.diagnose(source, 'invalid-manifest', 'Package scripts could not be read as JSON.');
    return;
  }
  const scripts = object(manifest.scripts);
  if (!scripts) return;
  const explicit = manifest.packageManager;
  const declared =
    typeof explicit === 'string'
      ? /^(npm|pnpm|yarn|bun)(?:@[^\s]+)?$/.exec(explicit)?.[1]
      : undefined;
  const locked: string[] = [];
  if (explicit === undefined) {
    for (const [manager, files] of Object.entries(packageLocks))
      if (await scan.first(files)) locked.push(manager);
  }
  const manager = declared ?? (locked.length === 1 ? locked[0] : undefined);
  for (const [name, script] of Object.entries(scripts)) {
    if (typeof script !== 'string' || !script.trim() || !taskName.test(name)) continue;
    if (manager) scan.invocation(source, name, [manager, 'run', name]);
    else scan.lead(source, name, 'Package script with no unambiguous package manager.', true);
  }
}

async function discoverMake(scan: WorkflowDiscovery) {
  const source = await scan.first(makeFiles);
  if (!source) return;
  const input = await scan.text(source);
  if (input === undefined) return;
  const lines = input.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  const phony = new Set<string>();
  const rules = new Map<string, boolean>();
  let definition = 0;
  let conditional = 0;
  let dynamic = false;
  const recipePrefix =
    /^(?!\t)\s*(?:(?:override|export|private)\s+)*\.RECIPEPREFIX\s*(?::+|[+?!])?=/;
  if (lines.some((line) => recipePrefix.test(line))) {
    scan.lead(
      source,
      path.posix.basename(source),
      'Make recipe prefixes require inspection.',
      true,
    );
    return;
  }
  for (const [index, raw] of lines.entries()) {
    if (raw.startsWith('\t')) continue;
    const line = raw.trimStart();
    if (!line || line.startsWith('#')) continue;
    if (/^(?:(?:override|export|private)\s+)*define\s+/.test(line)) {
      definition++;
      dynamic = true;
    } else if (definition && /^endef(?:\s|$)/.test(line)) definition--;
    else if (!definition) {
      if (/^(?:ifeq|ifneq|ifdef|ifndef)(?:\s|$)/.test(line)) {
        conditional++;
        dynamic = true;
      } else if (conditional && /^endif(?:\s|$)/.test(line)) conditional--;
      else if (/^(?:include|-include|sinclude)\s|^\$[({]/.test(line)) dynamic = true;
      else if (!conditional) {
        const declared = /^\.PHONY\s*:\s*([\w.\s-]+?)(?:\s*#.*)?$/.exec(line)?.[1];
        if (declared) for (const name of declared.trim().split(/\s+/)) phony.add(name);
        const rule = /^([^#:=]+?)\s*:{1,2}(?![:=])\s*(.*)$/.exec(line);
        if (!rule || /^(?:(?:private|export|override)\s+)*[\w.-]*\s*[:+?!]?=/.test(rule[2]!))
          continue;
        const names = rule[1]!.trim().split(/\s+/);
        if (!names.every((name) => /^[\w][\w-]{0,95}$/.test(name))) continue;
        const hasBody = rule[2]!.includes(';') || lines[index + 1]?.startsWith('\t') === true;
        for (const name of names) rules.set(name, rules.get(name) === true || hasBody);
      }
    }
  }
  const recipes = [...rules].filter(([name, body]) => body || phony.has(name));
  for (const [name] of recipes) scan.invocation(source, name, ['make', '-f', source, name]);
  if (dynamic || !recipes.length)
    scan.lead(
      source,
      path.posix.basename(source),
      'Additional Make targets require inspection.',
      true,
    );
}

type JustSource = { source: string; modules: string[]; uncertain?: true };

function justStatements(input: string) {
  const statements: string[] = [];
  let fence: string | undefined;
  let continued = false;
  for (const line of input.split(/\r?\n/)) {
    if (!fence && /^\s*#/.test(line)) continue;
    if (!fence && !continued && !/^\s/.test(line)) statements.push(line);
    if (!fence && /^\s/.test(line)) continue;
    for (const { 0: marker } of line.matchAll(/'''|"""|```/g)) {
      if (!fence) fence = marker;
      else if (fence === marker) fence = undefined;
    }
    continued = line.endsWith('\\');
  }
  return statements;
}

function justDependency(current: string, literal: string): string | undefined {
  if (!/^[\w.\-/]+$/.test(literal) || literal.startsWith('/')) return;
  const target = path.posix.join(path.posix.dirname(current), literal);
  return target === '.' || target === '..' || target.startsWith('../') ? undefined : target;
}

async function justModule(scan: WorkflowDiscovery, target: string, implicit: boolean) {
  const candidates = [
    ...(implicit ? [`${target}.just`] : [target]),
    ...['mod.just', ...justFiles].map((name) => `${target}/${name}`),
  ];
  const sources: string[] = [];
  for (const source of candidates) if (await scan.file(source)) sources.push(source);
  return sources.length === 1 ? sources[0] : undefined;
}

async function discoverJust(scan: WorkflowDiscovery, directory: string) {
  const root = await scan.first(justFiles.map((name) => path.posix.join(directory, name)));
  if (!root) return;
  const sources: JustSource[] = [{ source: root, modules: [] }];
  const visited = new Set<string>();
  const recipes = new Map<string, { source: string; known: boolean }[]>();
  let incomplete = false;
  let references = 0;
  for (const { source, modules, uncertain } of sources) {
    const key = `${source}\0${modules.join('::')}`;
    if (visited.has(key)) continue;
    if (visited.size === maximumJustSources) {
      incomplete = true;
      scan.diagnose(root, 'input-limit', 'Just source lookup reached its limit.', true);
      break;
    }
    visited.add(key);
    const input = await scan.text(source);
    if (input === undefined) {
      incomplete = true;
      continue;
    }
    let attributes: string[] = [];
    for (const line of justStatements(input)) {
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        attributes.push(line);
        continue;
      }
      const privateItem = attributes.some((attribute) => /^\[private[\s,\]]/.test(attribute));
      const undecided =
        uncertain || attributes.some((attribute) => !descriptiveJustAttribute.test(attribute));
      attributes = [];
      const imported = /^import\??\s+(['"])([^'"\\]+)\1\s*(?:#.*)?$/.exec(line);
      const module = /^mod\??\s+([\w-]+)(?:\s+(['"])([^'"\\]+)\2)?\s*(?:#.*)?$/.exec(line);
      if (imported || module) {
        if (privateItem) continue;
        if (++references > maximumJustSources * 2) {
          if (references === maximumJustSources * 2 + 1)
            scan.diagnose(root, 'input-limit', 'Just source references reached their limit.', true);
          incomplete = true;
          continue;
        }
        const literal = imported?.[2] ?? module?.[3] ?? module?.[1];
        const target = literal && justDependency(source, literal);
        const child = target && (module ? await justModule(scan, target, !module[3]) : target);
        const name = module?.[1];
        if (child && (!name || justIdentifier.test(name))) {
          sources.push({
            source: child,
            modules: name ? [...modules, name] : modules,
            ...(undecided && { uncertain: true }),
          });
        } else if (!/^(?:import|mod)\?\s/.test(line)) incomplete = true;
        continue;
      }
      if (/^(?:import|mod)\??\s/.test(line)) incomplete = true;
      const recipe = /^@?([a-zA-Z_][\w-]*)([\t ][^:#]*?)?\s*:(?!=)/.exec(line);
      if (!recipe || !justIdentifier.test(recipe[1]!) || privateItem || recipe[1]!.startsWith('_'))
        continue;
      const name = [...modules, recipe[1]!].join('::');
      const evidence = recipes.get(name) ?? [];
      evidence.push({ source, known: !undecided && !recipe[2]?.trim() });
      recipes.set(name, evidence);
    }
  }
  for (const [name, evidence] of recipes) {
    for (const item of evidence) {
      if (!incomplete && evidence.length === 1 && item.known)
        scan.invocation(item.source, name, ['just', '--justfile', root, name]);
      else
        scan.lead(
          item.source,
          name,
          'Just recipe arguments or applicability require inspection.',
          true,
        );
    }
  }
  if (incomplete || !recipes.size)
    scan.lead(root, path.posix.basename(root), 'Additional Just recipes require inspection.', true);
}

function developmentScript(name: string) {
  return (
    scriptName.test(name) ||
    (!name.includes('.') && developmentPurpose.test(name.replace(/[_-]/g, ' ')))
  );
}

function developmentDocumentLead(scan: WorkflowDiscovery, source: string) {
  scan.add({
    kind: 'lead',
    source,
    name: path.posix.basename(source),
    purpose: 'Development documentation. Inspect its procedures.',
    ownership: 'unclassified',
  });
}

async function discoverScriptLocations(scan: WorkflowDiscovery) {
  const directories = ['agents/dev', 'scripts', 'dev', 'tools', 'maintenance'];
  for (const directory of directories) {
    const entries = await scan.list(
      directory,
      (name, kind) =>
        kind === 'directory' ||
        developmentScript(name) ||
        /^(?:README(?:\.[\w]+)?|Makefile|Justfile|package\.json)$/i.test(name),
    );
    for (const { source, kind } of entries) {
      if (kind === 'file') {
        if (/^README(?:\.[\w]+)?$/i.test(path.posix.basename(source))) {
          if (!developmentDocuments.includes(source)) developmentDocumentLead(scan, source);
          continue;
        }
        scan.lead(
          source,
          path.posix.basename(source),
          'Development workflow source. Inspect its invocation.',
        );
        continue;
      }
      for (const { source: script } of await scan.list(
        source,
        (name, kind) => kind === 'file' && developmentScript(name),
      ))
        scan.lead(
          script,
          path.posix.basename(script),
          'Development script. Inspect its invocation.',
        );
    }
  }
  for (const { source } of await scan.list(
    'src',
    (name, kind) => kind === 'directory' && /^[a-zA-Z_][\w-]*_dev$/.test(name),
  ))
    scan.lead(
      source,
      path.posix.basename(source),
      'Development package. Inspect its commands and prerequisites.',
    );
  for (const { source } of await scan.list(
    '.',
    (name, kind) =>
      kind === 'file' &&
      developmentScript(name) &&
      developmentPurpose.test(name.replace(/[_-]/g, ' ')),
  ))
    scan.lead(source, path.posix.basename(source), 'Development script. Inspect its invocation.');
}

const developmentDocuments = [
  'README.md',
  'README.rst',
  'CONTRIBUTING.md',
  'DEVELOPMENT.md',
  'TESTING.md',
  'BUILDING.md',
  'RELEASING.md',
  'docs/Development.md',
  'docs/development.md',
  'docs/Testing.md',
  'docs/testing.md',
  'docs/Building.md',
  'docs/building.md',
  'docs/Releasing.md',
  'docs/releasing.md',
  'docs/Release.md',
  'docs/release.md',
  'agents/dev/README.md',
  'scripts/README.md',
];

const maximumDocumentInvocations = 5;
const rootCommandIntro =
  /^ {0,3}Run (?:these commands |this command )?from the repository root:[ \t]*$/i;

function documentedScript(line: string) {
  const command =
    /^(bash|uv[ \t]+run[ \t]+--script)[ \t]+((?:[a-zA-Z0-9_][\w.-]*\/)+[a-zA-Z0-9_][\w.-]*)$/.exec(
      line.trim(),
    );
  const launcher = command?.[1];
  const target = command?.[2];
  if (!launcher || !target || workflowOwnership(target) === 'unclassified') return;
  if (launcher === 'bash' ? !/\.(?:sh|bash)$/.test(target) : !target.endsWith('.py')) return;
  return { target, argv: [...launcher.split(/[ \t]+/), target] };
}

async function discoverDocumentation(scan: WorkflowDiscovery) {
  for (const source of developmentDocuments) {
    const input = await scan.text(source);
    if (input === undefined) continue;
    let headings = 0;
    let invocations = 0;
    let comment = false;
    let rootContext = false;
    let fence: string | undefined;
    let scripts: NonNullable<ReturnType<typeof documentedScript>>[] | undefined;
    for (const line of input.split(/\r?\n/)) {
      if (!fence && (comment || line.includes('<!--'))) {
        for (const token of line.matchAll(/<!--|-->/g)) comment = token[0] === '<!--';
        rootContext = false;
        continue;
      }
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        const closing = marker?.[1];
        if (
          closing &&
          closing[0] === fence[0] &&
          closing.length >= fence.length &&
          !marker?.[2]?.trim()
        ) {
          for (const { target, argv } of scripts ?? []) {
            if (invocations === maximumDocumentInvocations) break;
            invocations++;
            if (await scan.file(target))
              scan.invocation(source, path.posix.basename(target), argv, target);
          }
          fence = undefined;
          scripts = undefined;
        } else if (scripts && line.trim()) {
          const script = documentedScript(line);
          if (script && scripts.length < maximumDocumentInvocations) scripts.push(script);
          else scripts = undefined;
        }
        continue;
      }
      if (marker?.[1]) {
        fence = marker[1];
        if (rootContext && /^(?:bash|sh|shell)$/.test(marker[2]?.trim() ?? '')) scripts = [];
        rootContext = false;
        continue;
      }
      if (line.trim()) rootContext = rootCommandIntro.test(line);
      const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
      if (headings === 5 || !heading || !developmentPurpose.test(heading)) continue;
      scan.add({
        kind: 'lead',
        source,
        name: heading,
        purpose: 'Documented procedure. Inspect its invocation and prerequisites.',
        ownership: 'unclassified',
      });
      headings++;
    }
    if (!headings && (!/^readme\./i.test(path.posix.basename(source)) || source.includes('/')))
      developmentDocumentLead(scan, source);
  }
}

const ciFiles = [
  '.gitlab-ci.yml',
  '.circleci/config.yml',
  '.buildkite/pipeline.yml',
  'azure-pipelines.yml',
  'Jenkinsfile',
];

async function discoverCi(scan: WorkflowDiscovery) {
  const workflows = await scan.list(
    '.github/workflows',
    (name, kind) => kind === 'file' && /\.ya?ml$/i.test(name),
  );
  for (const { source } of workflows) {
    const input = await scan.text(source);
    const name =
      input && /^name:[ \t]*['"]?([^'"#\r\n]{1,120}?)['"]?[ \t]*(?:#.*)?\r?$/m.exec(input)?.[1];
    scan.lead(
      source,
      name?.trim() || path.posix.basename(source),
      'CI workflow. Inspect runner, inputs, and prerequisites.',
    );
  }
  for (const source of ciFiles)
    if (await scan.file(source))
      scan.lead(
        source,
        path.posix.basename(source),
        'CI workflow. Inspect runner, inputs, and prerequisites.',
      );
}

const runnerEvidence = [
  ['noxfile.py', 'Nox sessions may be defined dynamically.'],
  ['tox.ini', 'Tox environment configuration.'],
  ['tox.toml', 'Tox environment configuration.'],
  ['pytest.ini', 'Pytest configuration.'],
  ['pyproject.toml', 'Python project configuration. Inspect development tooling.'],
  ['Cargo.toml', 'Cargo project configuration. Inspect development tooling.'],
  ['build.gradle', 'Gradle build configuration. Inspect tasks and prerequisites.'],
  ['build.gradle.kts', 'Gradle build configuration. Inspect tasks and prerequisites.'],
  ['pom.xml', 'Maven build configuration. Inspect goals and prerequisites.'],
  ['Taskfile.yml', 'Task definitions. Inspect argument and environment requirements.'],
  ['Taskfile.yaml', 'Task definitions. Inspect argument and environment requirements.'],
  ['build.xml', 'Build configuration. Inspect tasks and prerequisites.'],
] as const;

/** Read bounded workflow evidence from the current checkout without invoking its tools or scripts. */
export async function readDevelopmentWorkflows(
  workspace: RepositoryWorkspace,
  filter?: RepositoryFilter,
): Promise<RepositoryResult<DevelopmentWorkflows>> {
  const scan = new WorkflowDiscovery(workspace, filter);
  for (const directory of ['.', 'agents/dev', 'scripts']) await discoverJust(scan, directory);
  await discoverMake(scan);
  await discoverPackageScripts(scan);
  await discoverScriptLocations(scan);
  await discoverDocumentation(scan);
  await discoverCi(scan);
  for (const [source, purpose] of runnerEvidence)
    if (await scan.file(source)) scan.lead(source, path.posix.basename(source), purpose, true);
  await workspace.assertUnchanged();
  return scan.finish();
}
