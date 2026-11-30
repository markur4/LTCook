import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { isMap, isScalar, parseDocument } from 'yaml';
import { assertRepositoryPathVisible, readBoundedFile } from '../filesystem.js';
import { findRepositoryExecutable } from '../process.js';
import type { RepositoryDiagnostic } from '../results.js';
import type { RepositoryWorkspace } from '../workspace.js';
import { readRecipes } from './recipes.js';

export interface DeclaredRepositoryTask {
  name: string;
  argv: readonly string[];
  workingDirectory?: string;
  retryable?: boolean;
}

export interface RepositoryTask {
  id: string;
  name: string;
  runner: string;
  argv: string[];
  source: string;
  available: boolean;
  workingDirectory?: string;
  retryable?: boolean;
}

export interface RepositoryTaskInventory {
  tasks: RepositoryTask[];
  diagnostics: RepositoryDiagnostic[];
  truncated: boolean;
}

const manifestBytes = 256 * 1024;
const maxTasks = 256;
const taskName = /^[\p{L}\p{N}_][\p{L}\p{N}_.:@/+\-]{0,127}$/u;
const simpleTaskName = /^\w[\w.-]{0,127}$/;
const packageManagers = ['npm', 'pnpm', 'yarn', 'bun'] as const;
const packageLocks = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
};

type TaskCandidate = Omit<RepositoryTask, 'id' | 'available'>;

type Discovery = {
  exists(file: string): Promise<boolean>;
  first(candidates: readonly string[]): Promise<string | undefined>;
  text(file: string): Promise<string | undefined>;
  toml(file: string): Promise<Record<string, unknown> | undefined>;
  executable(program: string): boolean;
  add(runner: string, name: string, argv: string[], source: string): void;
  diagnose(source: string, code: string, message: string): void;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function manifestMissing(error: unknown): boolean {
  const cause: unknown = error instanceof Error ? (error.cause ?? error) : error;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')
  );
}

export class RepositoryTaskLookupError extends Error {
  constructor(
    readonly code: 'TASK_NOT_FOUND' | 'TASK_AMBIGUOUS' | 'TASK_INVENTORY_INCOMPLETE',
    readonly candidates: string[] = [],
  ) {
    super(
      code === 'TASK_NOT_FOUND'
        ? 'No repository task matches the requested name.'
        : code === 'TASK_INVENTORY_INCOMPLETE'
          ? 'The task inventory is incomplete. Use a qualified task ID.'
          : `The task name is ambiguous. Use one of ${candidates.slice(0, 8).join(', ')}.`,
    );
  }
}

export function resolveRepositoryTask(
  tasks: readonly RepositoryTask[],
  id: string,
  truncated = false,
): RepositoryTask {
  const qualified = tasks.find((task) => task.id === id);
  if (qualified) return qualified;
  const matches = tasks.filter((task) => task.name === id);
  const declared = matches.find((task) => task.runner === 'recipe');
  if (declared) return declared;
  if (truncated)
    throw new RepositoryTaskLookupError(
      'TASK_INVENTORY_INCOMPLETE',
      matches.map((task) => task.id).sort(),
    );
  if (matches.length > 1)
    throw new RepositoryTaskLookupError('TASK_AMBIGUOUS', matches.map((task) => task.id).sort());
  if (matches[0]) return matches[0];
  throw new RepositoryTaskLookupError('TASK_NOT_FOUND');
}

function validDeclaration(declared: DeclaredRepositoryTask): boolean {
  const { name, argv, workingDirectory } = declared;
  return (
    taskName.test(name) &&
    argv.length > 0 &&
    argv.length <= 64 &&
    Boolean(argv[0]) &&
    argv.every((part) => part.length <= 4096 && !part.includes('\0')) &&
    (workingDirectory === undefined ||
      (workingDirectory.length > 0 && workingDirectory.length <= 4096))
  );
}

async function declaredTaskAvailable(
  workspace: RepositoryWorkspace,
  candidate: TaskCandidate,
  executable: (program: string) => boolean,
) {
  const directory = candidate.workingDirectory ?? '.';
  const program = candidate.argv[0]!;
  try {
    const cwd = await workspace.resolvePath(directory, { kind: 'directory', allowRoot: true });
    assertRepositoryPathVisible(cwd.relative);
    if (path.isAbsolute(program) || path.win32.isAbsolute(program)) return false;
    if (!program.includes('/') && !program.includes('\\')) return executable(program);
    if (program.split(/[\\/]/).includes('..')) return false;
    const file = await workspace.resolvePath(path.join(cwd.relative, program), { kind: 'file' });
    assertRepositoryPathVisible(file.relative);
    if (process.platform !== 'win32') await access(file.absolute, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function discoverJust(
  workspace: RepositoryWorkspace,
  pathValue: string,
  discovery: Discovery,
) {
  const knownJustfiles = ['justfile', 'Justfile', 'JUSTFILE', '.justfile', '.Justfile'];
  if (!(await discovery.first(knownJustfiles))) return;
  const result = await readRecipes(workspace, pathValue);
  for (const { source, code, message } of result.diagnostics)
    discovery.diagnose(source, code, message);
  for (const { name, module } of result.value.items) {
    const modules = module ? module.split(' ') : [];
    if (![...modules, name].every((part) => taskName.test(part))) continue;
    discovery.add('just', [...modules, name].join('::'), ['just', ...modules, name], 'just');
  }
  return result.truncated;
}

async function discoverMake(discovery: Discovery) {
  const file = await discovery.first(['GNUmakefile', 'makefile', 'Makefile']);
  if (!file) return;
  const input = await discovery.text(file);
  if (input === undefined) return;

  // > Includes, generated rules, and conditional targets depend on Make's evaluation.
  const lines = input.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  let conditional = 0;
  let definition = 0;
  let dynamic = false;
  if (lines.some((line) => /^ *(?:override\s+)?\.RECIPEPREFIX\s*[:+?]?=/.test(line))) {
    discovery.diagnose(
      file,
      'dynamic-targets',
      'Custom Make recipe prefixes require explicit tasks.',
    );
    return;
  }
  for (const line of lines) {
    if (line.startsWith('\t')) continue;
    const statement = line.trimStart();
    if (/^(?:override\s+|export\s+)?define\s+/.test(statement)) {
      definition++;
      dynamic = true;
    } else if (/^endef(?:\s|$)/.test(statement)) {
      definition = Math.max(0, definition - 1);
    } else if (definition === 0) {
      if (/^(?:ifeq|ifneq|ifdef|ifndef)(?:\s|$)/.test(statement)) {
        conditional++;
        dynamic = true;
      } else if (/^endif(?:\s|$)/.test(statement)) {
        conditional = Math.max(0, conditional - 1);
      } else if (/^(?:include|-include|sinclude)\s+|^\$\(/.test(statement)) {
        dynamic = true;
      } else if (conditional === 0) {
        const rule = /^([^#:=]+)::?([^\r\n]*)$/.exec(statement);
        if (!rule || /^\s*(?:[\w.-]+\s*)?[:+?!]?=/.test(rule[2]!)) continue;
        const targets = rule[1]!.trim().split(/\s+/);
        if (targets.every((name) => /^[\w][\w./-]{0,127}$/.test(name))) {
          for (const name of targets) discovery.add('make', name, ['make', '-f', file, name], file);
        }
      }
    }
  }
  if (dynamic)
    discovery.diagnose(
      file,
      'dynamic-targets',
      'Declare included or generated Make targets explicitly.',
    );
}

async function discoverPackageScripts(discovery: Discovery) {
  const file = 'package.json';
  const input = await discovery.text(file);
  if (input === undefined) return;
  let manifest: Record<string, unknown> | undefined;
  try {
    manifest = object(JSON.parse(input));
    if (!manifest) throw new Error('Expected a package manifest object');
  } catch {
    discovery.diagnose(file, 'invalid-manifest', 'The package manifest could not be read as JSON.');
    return;
  }
  const scripts = object(manifest.scripts);
  if (!scripts) return;
  const specified =
    typeof manifest.packageManager === 'string'
      ? manifest.packageManager.split('@', 1)[0]
      : undefined;
  const preferred = packageManagers.find((manager) => manager === specified);
  if (specified && !preferred) {
    discovery.diagnose(
      file,
      'unsupported-package-manager',
      'Declare tasks for the configured package manager explicitly.',
    );
    return;
  }
  const managers: (typeof packageManagers)[number][] = [];
  if (preferred) managers.push(preferred);
  else {
    for (const manager of packageManagers) {
      if (await discovery.first(packageLocks[manager])) managers.push(manager);
    }
    if (!managers.length) managers.push('npm');
  }
  for (const [name, script] of Object.entries(scripts)) {
    if (typeof script !== 'string' || !script.trim()) continue;
    for (const manager of managers) discovery.add(manager, name, [manager, 'run', name], file);
  }
}

const uvLockedRun = ['uv', 'run', '--locked', '--no-sync', '--'];

async function findPytestSource(discovery: Discovery, pyproject: boolean) {
  const dedicated = await discovery.first([
    'pytest.toml',
    '.pytest.toml',
    'pytest.ini',
    '.pytest.ini',
  ]);
  if (dedicated) return dedicated;
  if (pyproject) return 'pyproject.toml';
  for (const file of ['tox.ini', 'setup.cfg']) {
    if (/^\[(?:tool:)?pytest\][ \t]*\r?$/m.test((await discovery.text(file)) ?? '')) return file;
  }
}

function toxEnvironments(config: Record<string, unknown> | undefined, ini: string) {
  const environments = new Set(Object.keys(object(config?.env) ?? {}));
  const envList = config?.env_list;
  if (Array.isArray(envList)) {
    for (const entry of envList) if (typeof entry === 'string') environments.add(entry);
  }
  for (const match of ini.matchAll(/^\[testenv:([\w.-]+)\][ \t]*\r?$/gm))
    environments.add(match[1]!);
  const general = /^\[tox\][ \t]*\r?\n([^\[]*)/m.exec(ini)?.[1];
  const staticList = general?.match(/^env_?list[ \t]*=[ \t]*([^\r\n#;]+)/m)?.[1];
  if (staticList && /^[\w., \t-]+$/.test(staticList)) {
    for (const entry of staticList.split(/[,\s]+/)) if (entry) environments.add(entry);
  }
  return environments;
}

async function discoverPython(discovery: Discovery) {
  const file = 'pyproject.toml';
  const manifest = await discovery.toml(file);
  const tool = object(manifest?.tool);
  const project = object(manifest?.project);
  const scripts = object(project?.scripts);
  const locked = await discovery.exists('uv.lock');
  const python =
    discovery.executable('python') || !discovery.executable('python3') ? 'python' : 'python3';
  const moduleArgv = (module: string) =>
    locked ? [...uvLockedRun, 'python', '-m', module] : [python, '-m', module];

  if (scripts) {
    for (const [name, callable] of Object.entries(scripts)) {
      if (typeof callable !== 'string' || !callable.trim()) continue;
      if (!simpleTaskName.test(name)) continue;
      const runner = locked ? 'uv' : 'python';
      discovery.add(runner, name, locked ? [...uvLockedRun, name] : [name], file);
    }
  }
  const pytestSource = await findPytestSource(discovery, Boolean(object(tool?.pytest)));
  if (pytestSource) discovery.add('pytest', 'test', moduleArgv('pytest'), pytestSource);

  const toxProject = object(tool?.tox);
  const toxToml = toxProject ?? (await discovery.toml('tox.toml'));
  const toxIni = await discovery.text('tox.ini');
  if (toxToml || toxIni !== undefined) {
    const source = toxProject ? file : toxToml ? 'tox.toml' : 'tox.ini';
    const ini =
      typeof toxToml?.legacy_tox_ini === 'string' ? toxToml.legacy_tox_ini : (toxIni ?? '');
    for (const name of toxEnvironments(toxToml, ini)) {
      if (simpleTaskName.test(name))
        discovery.add('tox', name, [...moduleArgv('tox'), '-e', name], source);
    }
    discovery.add('tox', 'default', moduleArgv('tox'), source);
  }
  if (await discovery.exists('noxfile.py')) {
    discovery.add('nox', 'test', moduleArgv('nox'), 'noxfile.py');
    discovery.diagnose(
      'noxfile.py',
      'dynamic-sessions',
      'Declare individually named Nox sessions explicitly.',
    );
  }
}

async function discoverCargo(discovery: Discovery) {
  const source = 'Cargo.toml';
  const manifest = await discovery.toml(source);
  if (!manifest || (!object(manifest.package) && !object(manifest.workspace))) return;
  const locked = await discovery.exists('Cargo.lock');
  for (const name of ['build', 'check', 'test', 'clippy'])
    discovery.add('cargo', name, ['cargo', name, ...(locked ? ['--locked'] : [])], source);
  discovery.add('cargo', 'fmt', ['cargo', 'fmt'], source);
  const config = await discovery.first(['.cargo/config', '.cargo/config.toml']);
  const aliases = config ? object((await discovery.toml(config))?.alias) : undefined;
  if (!aliases || !config) return;
  for (const [name, target] of Object.entries(aliases)) {
    if (
      simpleTaskName.test(name) &&
      (typeof target === 'string' ||
        (Array.isArray(target) && target.every((part) => typeof part === 'string')))
    )
      discovery.add('cargo', name, ['cargo', name], config);
  }
}

async function discoverCompose(discovery: Discovery) {
  const file = await discovery.first([
    'compose.yaml',
    'compose.yml',
    'docker-compose.yaml',
    'docker-compose.yml',
  ]);
  if (!file) return;
  const input = await discovery.text(file);
  if (input === undefined) return;
  let document;
  try {
    document = parseDocument(input, { uniqueKeys: true });
    if (document.errors.length || !isMap(document.contents)) throw new Error('Invalid Compose map');
  } catch {
    discovery.diagnose(file, 'invalid-manifest', 'The Compose manifest could not be read as YAML.');
    return;
  }
  const services = document.get('services', true);
  if (document.has('include') || !isMap(services))
    discovery.diagnose(file, 'dynamic-services', 'Declare nonliteral Compose services explicitly.');
  if (!isMap(services) && !document.has('include')) return;
  const docker =
    !discovery.executable('docker') && discovery.executable('docker-compose')
      ? ['docker-compose']
      : ['docker', 'compose'];
  const podman =
    !discovery.executable('podman') && discovery.executable('podman-compose')
      ? ['podman-compose']
      : ['podman', 'compose'];
  for (const [runner, base] of [
    ['docker-compose', docker],
    ['podman-compose', podman],
  ] as const) {
    discovery.add(runner, 'validate', [...base, '-f', file, 'config', '--quiet'], file);
    discovery.add(runner, 'build', [...base, '-f', file, 'build'], file);
    if (!isMap(services)) continue;
    for (const { key } of services.items) {
      if (isScalar(key) && typeof key.value === 'string' && simpleTaskName.test(key.value))
        discovery.add(
          runner,
          `build:${key.value}`,
          [...base, '-f', file, 'build', key.value],
          file,
        );
    }
  }
}

/** Re-read bounded manifest inputs on each request so task names follow the current checkout. */
export async function readRunTasks(
  workspace: RepositoryWorkspace,
  pathValue: string,
  declared: readonly DeclaredRepositoryTask[] = [],
): Promise<RepositoryTaskInventory> {
  const candidates = new Map<string, TaskCandidate>();
  const files = new Map<string, Promise<string | undefined>>();
  const programs = new Map<string, boolean>();
  const diagnostics: RepositoryDiagnostic[] = [];
  let truncated = false;

  function diagnose(source: string, code: string, message: string) {
    diagnostics.push({ source, code, message });
  }

  async function resolve(file: string) {
    try {
      assertRepositoryPathVisible(file);
      return await workspace.resolvePath(file, { kind: 'file' });
    } catch (error) {
      if (!manifestMissing(error))
        diagnose(file, 'source-unavailable', 'The task source is outside the readable file scope.');
    }
  }

  function add(candidate: TaskCandidate) {
    if (!taskName.test(candidate.name)) return;
    const id = `${candidate.runner}:${candidate.name}`;
    if (candidates.has(id)) return;
    if (candidates.size >= maxTasks) {
      truncated = true;
      return;
    }
    candidates.set(id, candidate);
  }

  if (declared.length > maxTasks)
    throw new Error('The declared repository task limit was exceeded.');
  for (const declaration of declared) {
    if (!validDeclaration(declaration) || candidates.has(`recipe:${declaration.name}`))
      throw new Error(
        'Repository task declarations must have unique valid names and bounded argv.',
      );
    add({
      ...declaration,
      argv: [...declaration.argv],
      runner: 'recipe',
      source: 'AppRC',
    });
  }

  const discovery: Discovery = {
    async exists(file) {
      return Boolean(await resolve(file));
    },
    async first(options) {
      for (const file of options) if (await this.exists(file)) return file;
    },
    async text(file) {
      let existing = files.get(file);
      if (!existing) {
        existing = (async () => {
          const source = await resolve(file);
          if (!source) return;
          try {
            const data = await readBoundedFile(source.absolute, manifestBytes);
            if (data) return new TextDecoder('utf-8', { fatal: true }).decode(data);
            truncated = true;
            diagnose(file, 'source-limit', 'The task source exceeds the discovery input limit.');
          } catch {
            diagnose(file, 'source-unavailable', 'The task source could not be read as UTF-8.');
          }
        })();
        files.set(file, existing);
      }
      return existing;
    },
    async toml(file) {
      const input = await this.text(file);
      if (input === undefined) return;
      try {
        return object(getStaticTOMLValue(parseTOML(input)));
      } catch {
        diagnose(file, 'invalid-manifest', 'The task source could not be read as TOML.');
      }
    },
    executable(program) {
      if (!programs.has(program))
        programs.set(program, Boolean(findRepositoryExecutable(program, pathValue, workspace)));
      return programs.get(program) === true;
    },
    add(runner, name, argv, source) {
      add({ runner, name, argv, source });
    },
    diagnose,
  };

  truncated = Boolean(await discoverJust(workspace, pathValue, discovery)) || truncated;
  await discoverMake(discovery);
  await discoverPackageScripts(discovery);
  await discoverPython(discovery);
  await discoverCargo(discovery);
  await discoverCompose(discovery);
  const tasks = await Promise.all(
    [...candidates].map(async ([id, candidate]) => ({
      ...candidate,
      id,
      available:
        candidate.runner === 'recipe'
          ? await declaredTaskAvailable(workspace, candidate, discovery.executable)
          : discovery.executable(candidate.argv[0]!),
    })),
  );
  await workspace.assertUnchanged();
  tasks.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  if (truncated) diagnose('ried', 'task-limit', 'The repository task inventory is incomplete.');
  return { tasks, diagnostics, truncated };
}
