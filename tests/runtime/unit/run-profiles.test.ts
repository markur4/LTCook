import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseRunSettings,
  planRunExecution,
  resolveRunProfile,
  resolveRunTaskAlias,
} from '../../../runtime/src/operations/run-profiles.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';

function settings(profiles: Record<string, unknown> = {}) {
  return parseRunSettings({ enabled: true, profiles: JSON.stringify(profiles), recipes: '[]' });
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-run-profiles-'));
  await Promise.all([mkdir(path.join(root, 'repository')), mkdir(path.join(root, 'bin'))]);
  const workspace = await openRepositoryWorkspace(path.join(root, 'repository'));
  const toolDirectory = await realpath(path.join(root, 'bin'));
  const uv = path.join(toolDirectory, process.platform === 'win32' ? 'uv.exe' : 'uv');
  await writeFile(uv, '', { mode: 0o700 });
  return {
    workspace,
    toolDirectory,
    uv,
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

const binName = process.platform === 'win32' ? 'Scripts' : 'bin';
const executableName = process.platform === 'win32' ? 'python.exe' : 'python';

async function writeEnvironment(root: string, version: string) {
  await mkdir(path.join(root, binName), { recursive: true });
  await writeFile(path.join(root, 'pyvenv.cfg'), `version = ${version}\n`);
  await writeFile(path.join(root, binName, executableName), '');
}

test('Run resolves AppRC recipes and the invocation, recipe, and profile settings in order', async () => {
  const { workspace, dispose } = await fixture();
  try {
    for (const directory of ['profile', 'recipe', 'invocation'])
      await mkdir(path.join(workspace.root, directory));
    const config = parseRunSettings({
      enabled: true,
      profiles: JSON.stringify({
        default: {
          cwd: 'profile',
          aliases: { check: 'recipe:lint' },
          timeout: 10,
          maxOutputBytes: 16_384,
          env: { COLOR: 'always', REMOVED: 'profile-wins' },
          removeEnv: ['REMOVED', 'UNWANTED'],
        },
      }),
      recipes: JSON.stringify([
        { name: 'lint', argv: ['just', 'lint'], workingDirectory: 'recipe' },
      ]),
    });
    const profile = resolveRunProfile(config);
    expect(resolveRunTaskAlias(profile, 'check')).toBe('recipe:lint');
    const recipe = config.recipes[0]!;
    const input = {
      workspace,
      profile,
      environment: {
        COLOR: 'never',
        REMOVED: 'native',
        UNWANTED: 'native',
        LTCOOK_SHELL_PROVENANCE: 'native configuration data',
        LTCOOK_RUN_PROFILES: 'private configuration data',
        LTCOOK_AGENT_API_TOKEN: 'internal capability',
      },
      argv: [...recipe.argv, '--flag', '$unchanged literal'],
    };
    const base = await planRunExecution(input);
    expect(base.cwd).toBe(path.join(workspace.root, 'profile'));
    expect(base.timeoutMs).toBe(10_000);
    const declared = await planRunExecution({
      ...input,
      workingDirectory: recipe.workingDirectory,
    });
    expect(declared.cwd).toBe(path.join(workspace.root, 'recipe'));
    const explicit = await planRunExecution({
      ...input,
      workingDirectory: recipe.workingDirectory,
      cwd: 'invocation',
      timeout: 21,
    });
    expect(explicit).toMatchObject({
      cwd: path.join(workspace.root, 'invocation'),
      timeoutMs: 21_000,
      maxOutputBytes: 16_384,
      steps: [['just', 'lint', '--flag', '$unchanged literal']],
      env: { COLOR: 'always', REMOVED: 'profile-wins', UV_NO_SYNC: '1' },
    });
    expect(explicit.env).not.toHaveProperty('UNWANTED');
    expect(explicit.env).not.toHaveProperty('LTCOOK_SHELL_PROVENANCE');
    expect(explicit.env).not.toHaveProperty('LTCOOK_RUN_PROFILES');
    expect(explicit.env).not.toHaveProperty('LTCOOK_AGENT_API_TOKEN');
    expect(() => resolveRunProfile(config, 'missing')).toThrow('not configured');
  } finally {
    await dispose();
  }
});

test('Python profiles require prepared versions and remove the previous virtual environment', async () => {
  const { workspace, dispose } = await fixture();
  try {
    const config = settings({ py312: { python: '3.12' }, py313: { python: '3.13' } });
    const py312 = path.join(workspace.root, '.venv-ltcook-py312-3.12');
    const py313 = path.join(workspace.root, '.venv-ltcook-py313-3.13');
    const previous = path.join(workspace.root, '.previous');
    const input = {
      workspace,
      environment: {
        VIRTUAL_ENV: previous,
        PATH: [path.join(previous, binName), workspace.root].join(path.delimiter),
        UV_NO_SYNC: '0',
        UV_PYTHON_DOWNLOADS: 'automatic',
      },
      argv: ['python', '-V'],
    };
    await expect(
      planRunExecution({ ...input, profile: resolveRunProfile(config, 'py312') }),
    ).rejects.toThrow('Prepare the profile explicitly');
    await writeEnvironment(py312, '3.12.8');
    await writeEnvironment(py313, '3.13.4');
    const a = await planRunExecution({ ...input, profile: resolveRunProfile(config, 'py312') });
    const b = await planRunExecution({ ...input, profile: resolveRunProfile(config, 'py313') });
    expect(a.env).toMatchObject({
      UV_PROJECT_ENVIRONMENT: py312,
      UV_PYTHON: path.join(py312, binName, executableName),
      UV_NO_SYNC: '1',
      UV_PYTHON_DOWNLOADS: 'never',
      PATH: [path.join(py312, binName), workspace.root].join(path.delimiter),
    });
    expect(a.env).not.toHaveProperty('VIRTUAL_ENV');
    expect(b.env.UV_PROJECT_ENVIRONMENT).toBe(py313);
    expect(a.environmentKey).not.toBe(b.environmentKey);
    await writeFile(path.join(py312, 'pyvenv.cfg'), 'version = 3.13.4');
    await expect(
      planRunExecution({ ...input, profile: resolveRunProfile(config, 'py312') }),
    ).rejects.toThrow('incompatible');
  } finally {
    await dispose();
  }
});

test('Run plans locked preparation explicitly and keeps its physical environment key stable', async () => {
  const { workspace, toolDirectory, uv, dispose } = await fixture();
  try {
    const config = settings({ isolated: { environment: 'isolated', python: '3.12' } });
    const profile = resolveRunProfile(config, 'isolated');
    const directory = path.join(workspace.root, '.venv-ltcook-isolated-3.12');
    const input = {
      workspace,
      profile,
      environment: { PATH: toolDirectory, UV_VENV_CLEAR: '1', UV_FROZEN: '1', UV_NO_SYNC: '1' },
      prepare: true as const,
    };
    await writeFile(path.join(workspace.root, 'pyproject.toml'), '[project]\nname = "fixture"\n');
    await expect(planRunExecution(input)).rejects.toThrow('uv.lock');
    await writeFile(path.join(workspace.root, 'uv.lock'), '');
    const initial = await planRunExecution(input);
    expect(initial.steps).toEqual([
      [uv, 'sync', '--locked', '--project', workspace.root, '--python', '3.12'],
    ]);
    expect(initial.env.UV_PROJECT_ENVIRONMENT).toBe(directory);
    expect(initial.env).not.toHaveProperty('UV_VENV_CLEAR');
    expect(initial.env).not.toHaveProperty('UV_FROZEN');
    expect(initial.env).not.toHaveProperty('UV_NO_SYNC');
    await writeEnvironment(directory, '3.12.5');
    const next = await planRunExecution(input);
    expect(next.mutationKey).toBe(initial.mutationKey);
    expect(next.steps[0]?.at(-1)).toBe(path.join(directory, binName, executableName));
    expect(next.mutationKey).toBe(next.environmentKey);
  } finally {
    await dispose();
  }
});

test('no-sync preparation plans only environment creation and keeps ordinary argv unchanged', async () => {
  const { workspace, toolDirectory, uv, dispose } = await fixture();
  try {
    const profile = resolveRunProfile(settings({ default: { dependencyPolicy: 'no-sync' } }));
    const directory = path.join(workspace.root, '.venv');
    const base = { workspace, profile, environment: { PATH: toolDirectory } };
    expect((await planRunExecution({ ...base, prepare: true })).steps).toEqual([
      [uv, 'venv', directory],
    ]);
    await writeEnvironment(directory, '3.12.8');
    const prepared = await planRunExecution({ ...base, prepare: true });
    expect(prepared.steps).toEqual([]);
    expect(prepared.mutationKey).toBeUndefined();
    const ordinary = await planRunExecution({ ...base, argv: ['uv', 'run', 'pytest'] });
    expect(ordinary.steps).toEqual([['uv', 'run', 'pytest']]);
    expect(ordinary.env.UV_NO_SYNC).toBe('1');
    expect(ordinary.env.UV_LOCKED).toBeUndefined();
  } finally {
    await dispose();
  }
});

test('unsafe environment overrides and unsafe paths are rejected', async () => {
  expect(() => settings({ default: { env: { UV_NO_SYNC: '0' } } })).toThrow('invalid');
  expect(() => settings({ py312: {}, PY312: {} })).toThrow('capitalization');
  expect(() => settings({ default: { removeEnv: ['LTCOOK_RUNTIME_USER_TOKEN'] } })).toThrow(
    'invalid',
  );
  const { workspace, dispose } = await fixture();
  try {
    const input = { workspace, profile: resolveRunProfile(settings()), environment: {} };
    await expect(planRunExecution({ ...input, argv: ['node'], cwd: '..' })).rejects.toThrow(
      'workspace-relative',
    );
    if (process.platform !== 'win32') {
      await symlink(tmpdir(), path.join(workspace.root, '.venv'));
      await expect(planRunExecution({ ...input, argv: ['node'] })).rejects.toThrow(
        'cannot traverse symbolic links',
      );
    }
  } finally {
    await dispose();
  }
});

test('preparation resolves uv from the original native tool path', async () => {
  const { workspace, toolDirectory, uv, dispose } = await fixture();
  try {
    const repositoryBin = path.join(workspace.root, 'bin');
    await mkdir(repositoryBin);
    await writeFile(path.join(repositoryBin, path.basename(uv)), '', { mode: 0o700 });
    const profile = resolveRunProfile(
      settings({ default: { dependencyPolicy: 'no-sync', env: { PATH: repositoryBin } } }),
    );
    const input = {
      workspace,
      profile,
      prepare: true as const,
      environment: { PATH: toolDirectory },
    };
    const result = await planRunExecution(input);
    expect(result.steps[0]?.[0]).toBe(uv);
    await expect(
      planRunExecution({ ...input, environment: { PATH: repositoryBin } }),
    ).rejects.toThrow('native tool path');
  } finally {
    await dispose();
  }
});
