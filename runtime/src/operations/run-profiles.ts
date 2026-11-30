import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedFile } from '../repository/filesystem.js';
import { findRepositoryExecutable } from '../repository/process.js';
import type { DeclaredRepositoryTask } from '../repository/providers/run-tasks.js';
import type { RepositoryWorkspace } from '../repository/workspace.js';

const profileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const taskName = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !value.includes('\0'));
const relativeDirectory = z.string().min(1).max(4096);
const timeoutSeconds = z.number().int().min(1).max(3600);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]{0,127}$/);
const envValue = z
  .string()
  .max(4096)
  .refine((value) => !value.includes('\0'));
const pythonVersion = z.string().regex(/^3\.\d{1,2}(?:\.\d{1,3})?$/);
const defaultTimeout = 120;
const defaultOutputBytes = 512 * 1024;
const maxSettingsBytes = 48 * 1024;

const uvManagedKeys = [
  'UV_ACTIVE',
  'UV_FROZEN',
  'UV_LOCKED',
  'UV_NO_PROJECT',
  'UV_NO_SYNC',
  'UV_PROJECT',
  'UV_PROJECT_ENVIRONMENT',
  'UV_PYTHON',
  'UV_PYTHON_DOWNLOADS',
  'UV_VENV_ALLOW_EXISTING',
  'UV_VENV_CLEAR',
  'VIRTUAL_ENV',
] as const;
const uvManagedNames = new Set<string>(uvManagedKeys);
const privateEnvironmentNames = new Set([
  'LTCOOK_AGENT_API_TOKEN',
  'LTCOOK_API_TOKEN',
  'LTCOOK_RUNTIME_USER_TOKEN',
  'LTCOOK_RUN_PROFILES',
  'LTCOOK_RUN_RECIPES',
  'LTCOOK_SHELL_PROVENANCE',
]);

function configurableEnvironmentKey(key: string) {
  const upper = key.toUpperCase();
  return !upper.startsWith('LTCOOK_') && !uvManagedNames.has(upper);
}

const profileSchema = z.strictObject({
  environment: z.enum(['project', 'isolated', 'inherited']).default('project'),
  runtime: z.enum(['python', 'native']).optional(),
  python: pythonVersion.optional(),
  dependencyPolicy: z.enum(['locked', 'no-sync']).default('locked'),
  env: z.record(envName.refine(configurableEnvironmentKey), envValue).optional(),
  removeEnv: z.array(envName.refine(configurableEnvironmentKey)).max(64).optional(),
  aliases: z.record(taskName, taskName).optional(),
  cwd: relativeDirectory.optional(),
  timeout: timeoutSeconds.default(defaultTimeout),
  maxOutputBytes: z
    .number()
    .int()
    .min(1024)
    .max(4 * 1024 * 1024)
    .default(defaultOutputBytes),
});

const recipeSchema = z.strictObject({
  name: taskName,
  argv: z
    .array(envValue)
    .min(1)
    .max(128)
    .refine(([command]) => Boolean(command?.trim())),
  workingDirectory: relativeDirectory.optional(),
  retryable: z.boolean().optional(),
});

export type RunProfile = z.output<typeof profileSchema> & { name: string };

export type RunSettings = {
  enabled: boolean;
  profiles: Readonly<Record<string, RunProfile>>;
  recipes: DeclaredRepositoryTask[];
};

function parseSettingsText(text: unknown): unknown {
  if (typeof text !== 'string' || Buffer.byteLength(text) > maxSettingsBytes)
    throw new Error('Run settings exceed the configuration limit.');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Run settings must contain valid JSON.');
  }
}

export function parseRunSettings(value: unknown): RunSettings {
  const input = z
    .strictObject({ enabled: z.boolean(), profiles: z.string(), recipes: z.string() })
    .safeParse(value);
  if (!input.success) throw new Error('The AppRC Run settings are unavailable.');
  const profiles = z
    .record(profileName, profileSchema)
    .safeParse(parseSettingsText(input.data.profiles));
  const recipes = z.array(recipeSchema).max(128).safeParse(parseSettingsText(input.data.recipes));
  if (!profiles.success || !recipes.success || Object.keys(profiles.data).length > 32)
    throw new Error('The AppRC Run profiles or recipes are invalid.');
  const configuredProfiles = Object.entries({ default: profileSchema.parse({}), ...profiles.data });
  if (
    new Set(configuredProfiles.map(([name]) => name.toLowerCase())).size !==
    configuredProfiles.length
  )
    throw new Error('AppRC Run profile names must differ beyond their capitalization.');
  for (const profile of Object.values(profiles.data)) {
    if (
      (profile.python && (profile.environment === 'inherited' || profile.runtime === 'native')) ||
      (profile.environment === 'isolated' && profile.runtime === 'native')
    )
      throw new Error('Python selection and isolation require a managed Python environment.');
  }
  if (new Set(recipes.data.map(({ name }) => name)).size !== recipes.data.length)
    throw new Error('AppRC Run recipe names must be unique.');
  return {
    enabled: input.data.enabled,
    profiles: Object.fromEntries(
      configuredProfiles.map(([name, profile]) => [name, { name, ...profile }]),
    ),
    recipes: recipes.data,
  };
}

export function resolveRunProfile(settings: RunSettings, name = 'default'): RunProfile {
  if (!Object.hasOwn(settings.profiles, name))
    throw new Error('The requested Run profile is not configured.');
  return settings.profiles[name]!;
}

export function resolveRunTaskAlias(profile: RunProfile, task: string): string {
  const aliases = profile.aliases;
  return aliases && Object.hasOwn(aliases, task) ? aliases[task]! : task;
}

export interface RunExecutionPlan {
  profile: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  steps: string[][];
  timeoutMs: number;
  maxOutputBytes: number;
  environmentKey?: string;
  mutationKey?: string;
  mutationPath?: string;
}

export interface RunExecutionPlanInput {
  workspace: RepositoryWorkspace;
  profile: RunProfile;
  environment: NodeJS.ProcessEnv;
  argv?: readonly string[];
  cwd?: string;
  workingDirectory?: string;
  timeout?: number;
  prepare?: true;
}

function pathKey(key: string) {
  return process.platform === 'win32' ? key.toUpperCase() : key;
}

function childEnvironment(profile: RunProfile, nativeEnvironment: NodeJS.ProcessEnv) {
  const env = Object.fromEntries(
    Object.entries(nativeEnvironment)
      .filter(
        ([key, value]) => value !== undefined && !privateEnvironmentNames.has(key.toUpperCase()),
      )
      .map(([key, value]) => [pathKey(key), value]),
  );
  for (const key of profile.removeEnv ?? []) delete env[pathKey(key)];
  for (const [key, value] of Object.entries(profile.env ?? {})) env[pathKey(key)] = value;
  return env;
}

async function optionalPath(
  workspace: RepositoryWorkspace,
  absolute: string,
  kind: 'file' | 'directory',
) {
  try {
    await lstat(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return workspace.resolvePath(path.relative(workspace.root, absolute), { kind });
}

async function findPythonProject(workspace: RepositoryWorkspace, cwd: string) {
  let project: string | undefined;
  let directory = cwd;
  for (;;) {
    if (await optionalPath(workspace, path.join(directory, 'pyproject.toml'), 'file')) {
      project ??= directory;
      if (await optionalPath(workspace, path.join(directory, 'uv.lock'), 'file'))
        return { directory, locked: true };
    }
    if (directory === workspace.root) break;
    directory = path.dirname(directory);
  }
  return { directory: project ?? workspace.root, locked: false };
}

async function existingEnvironment(
  workspace: RepositoryWorkspace,
  directory: string,
  expectedVersion: string | undefined,
) {
  if (!(await optionalPath(workspace, directory, 'directory'))) return undefined;
  const config = await optionalPath(workspace, path.join(directory, 'pyvenv.cfg'), 'file');
  const metadata = config && (await readBoundedFile(config.absolute, 8192));
  const version = /^version(?:_info)?\s*=\s*(\d+\.\d+(?:\.\d+)?)/im.exec(
    metadata?.toString('utf8') ?? '',
  )?.[1];
  if (
    !version ||
    (expectedVersion && version !== expectedVersion && !version.startsWith(`${expectedVersion}.`))
  )
    throw new Error('The selected Run environment is incompatible. Select a different profile.');
  const bin = path.join(directory, process.platform === 'win32' ? 'Scripts' : 'bin');
  await workspace.resolvePath(path.relative(workspace.root, bin), { kind: 'directory' });
  // > Normal Python virtual environments use an interpreter symlink.
  const python = path.join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  if (!(await stat(python).catch(() => undefined))?.isFile())
    throw new Error('The selected Run environment has no Python interpreter.');
  return { bin, python };
}

function selectManagedEnvironment(
  env: NodeJS.ProcessEnv,
  directory: string,
  selected: Awaited<ReturnType<typeof existingEnvironment>>,
  profile: RunProfile,
  prepare: boolean,
) {
  const previous = env.VIRTUAL_ENV;
  const searchPath = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  if (previous && path.isAbsolute(previous)) {
    const previousBin = path.join(previous, process.platform === 'win32' ? 'Scripts' : 'bin');
    env.PATH = searchPath
      .filter((entry) => path.relative(previousBin, entry) !== '')
      .join(path.delimiter);
  }
  for (const key of Object.keys(env)) {
    if (uvManagedNames.has(key.toUpperCase())) delete env[key];
  }
  env.UV_PROJECT_ENVIRONMENT = directory;
  if (selected) {
    env.PATH = [selected.bin, env.PATH].filter(Boolean).join(path.delimiter);
    env.UV_PYTHON = selected.python;
  } else if (profile.python) {
    env.UV_PYTHON = profile.python;
  }
  if (!prepare) {
    env.UV_NO_SYNC = '1';
    env.UV_PYTHON_DOWNLOADS = 'never';
    if (profile.dependencyPolicy === 'locked') env.UV_LOCKED = '1';
  }
}

/** Plan the exact child invocation for an already authorized native adapter. */
export async function planRunExecution(input: RunExecutionPlanInput): Promise<RunExecutionPlan> {
  const { workspace, profile, prepare = false } = input;
  if (prepare ? input.argv !== undefined : !input.argv?.[0]?.trim())
    throw new Error('Run requires either a command or explicit environment preparation.');
  const invocationTimeout = timeoutSeconds.safeParse(input.timeout ?? profile.timeout);
  if (!invocationTimeout.success) throw new Error('The Run execution timeout is invalid.');
  const cwd = (
    await workspace.resolvePath(input.cwd ?? input.workingDirectory ?? profile.cwd ?? '.', {
      kind: 'directory',
      allowRoot: true,
    })
  ).absolute;
  const env = childEnvironment(profile, input.environment);
  const plan: RunExecutionPlan = {
    profile: profile.name,
    cwd,
    env,
    steps: input.argv ? [[...input.argv]] : [],
    timeoutMs: invocationTimeout.data * 1000,
    maxOutputBytes: profile.maxOutputBytes,
  };
  if (profile.environment === 'inherited' || profile.runtime === 'native') {
    if (prepare) throw new Error('This Run profile does not manage a Python environment.');
    env.UV_NO_SYNC = '1';
    env.UV_PYTHON_DOWNLOADS = 'never';
    await workspace.assertUnchanged();
    return plan;
  }

  const project = await findPythonProject(workspace, cwd);
  const separate = profile.environment === 'isolated' || profile.python !== undefined;
  const envName = separate
    ? `.venv-ltcook-${profile.name.toLowerCase()}${profile.python ? `-${profile.python}` : ''}`
    : '.venv';
  const directory = path.join(project.directory, envName);
  const selected = await existingEnvironment(workspace, directory, profile.python);
  if (!prepare && !selected && separate)
    throw new Error('The selected Run environment is missing. Prepare the profile explicitly.');
  const parent = await stat(project.directory, { bigint: true });
  plan.environmentKey = `${parent.dev}:${parent.ino}:${envName}`;
  selectManagedEnvironment(env, directory, selected, profile, prepare);
  if (prepare) {
    plan.cwd = project.directory;
    const interpreter = selected?.python ?? profile.python;
    const python = interpreter ? ['--python', interpreter] : [];
    let preparation: string[] | undefined;
    if (profile.dependencyPolicy === 'locked') {
      if (!project.locked)
        throw new Error('Locked Run preparation requires pyproject.toml and uv.lock.');
      preparation = ['sync', '--locked', '--project', project.directory, ...python];
    } else if (!selected) {
      preparation = ['venv', ...python, directory];
    }
    if (preparation) {
      const nativePath = Object.entries(input.environment).find(
        ([key]) => pathKey(key) === 'PATH',
      )?.[1];
      const uv = findRepositoryExecutable('uv', nativePath ?? '', workspace);
      if (!uv) throw new Error('Run environment preparation requires uv on the native tool path.');
      plan.steps = [[uv, ...preparation]];
      plan.mutationKey = plan.environmentKey;
      plan.mutationPath = directory;
    }
  }
  await workspace.assertUnchanged();
  return plan;
}
