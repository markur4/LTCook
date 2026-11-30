import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RiedService } from '../../../runtime/src/repository/discovery.js';
import { resolveRepositoryTask } from '../../../runtime/src/repository/providers/run-tasks.js';

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-run-tasks-'));
  fixtures.push(directory);
  const workspaceRoot = join(directory, 'workspace');
  const tools = join(directory, 'bin');
  mkdirSync(workspaceRoot);
  mkdirSync(tools);
  const service = new RiedService(join(directory, 'cache'), undefined, () => ({ PATH: tools }));

  function write(relative: string, value: string) {
    const file = join(workspaceRoot, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  }

  const sentinel = join(directory, 'discovery-executed-repository-code');
  const sideEffect = `touch ${JSON.stringify(sentinel)}`;
  function executable(name: string, body = `: > ${JSON.stringify(sentinel)}`) {
    writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  }
  return {
    directory,
    sentinel,
    sideEffect,
    context: { id: 'run-task-fixture', workspaceRoot },
    service,
    write,
    executable,
  };
}

test('RIED discovers static repository tasks without invoking their runners', async () => {
  const { context, sentinel, sideEffect, service, write, executable } = fixture();
  for (const program of ['npm', 'pnpm', 'make', 'uv', 'cargo', 'docker', 'podman-compose'])
    executable(program);
  write(
    'package.json',
    JSON.stringify({
      packageManager: 'pnpm@10.1.0',
      scripts: { lint: sideEffect, 'test:unit': sideEffect },
    }),
  );
  write('package-lock.json', '{}');
  write(
    'Makefile',
    [
      'smoke verify: dependency',
      '\t' + sideEffect,
      'include other.mk',
      'ifeq ($(MODE),on)',
      'conditional:',
      '\t' + sideEffect,
      'endif',
      '%.generated:',
      '\t' + sideEffect,
      '$(shell ' + sideEffect + '):',
      '',
    ].join('\n'),
  );
  write('other.mk', 'unknown:\n\t' + sideEffect + '\n');
  write(
    'pyproject.toml',
    '[project.scripts]\nlaunch = "fixture:main"\n[tool.pytest.ini_options]\n',
  );
  write('uv.lock', 'version = 1\n');
  write('tox.ini', '[tox]\n[testenv:py312]\n');
  write('noxfile.py', `import os\nos.system(${JSON.stringify(sideEffect)})\n`);
  write('Cargo.toml', '[package]\nname = "fixture"\nversion = "1.0.0"\n');
  write('Cargo.lock', '');
  write('.cargo/config.toml', '[alias]\nqualify = ["test", "--locked"]\n');
  write('compose.yaml', 'services:\n  api:\n    image: fixture\n');

  const inventory = await service.getTasks(context);
  const task = (id: string) => resolveRepositoryTask(inventory.tasks, id);
  expect(task('pnpm:test:unit')).toMatchObject({
    argv: ['pnpm', 'run', 'test:unit'],
    source: 'package.json',
    available: true,
  });
  expect(task('make:smoke').argv).toEqual(['make', '-f', 'Makefile', 'smoke']);
  expect(task('uv:launch').argv).toEqual(['uv', 'run', '--locked', '--no-sync', '--', 'launch']);
  expect(task('pytest:test').argv).toEqual([
    'uv',
    'run',
    '--locked',
    '--no-sync',
    '--',
    'python',
    '-m',
    'pytest',
  ]);
  expect(task('tox:py312').argv.slice(-2)).toEqual(['-e', 'py312']);
  expect(task('nox:test').source).toBe('noxfile.py');
  expect(task('cargo:test').argv).toEqual(['cargo', 'test', '--locked']);
  expect(task('cargo:qualify').argv).toEqual(['cargo', 'qualify']);
  expect(task('docker-compose:build:api').argv).toEqual([
    'docker',
    'compose',
    '-f',
    'compose.yaml',
    'build',
    'api',
  ]);
  expect(task('podman-compose:validate').argv).toEqual([
    'podman-compose',
    '-f',
    'compose.yaml',
    'config',
    '--quiet',
  ]);
  for (const omitted of ['npm:lint', 'make:unknown', 'make:conditional', 'make:%.generated'])
    expect(() => task(omitted)).toThrow('No repository task');
  expect(inventory.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: 'Makefile', code: 'dynamic-targets' }),
      expect.objectContaining({ source: 'noxfile.py', code: 'dynamic-sessions' }),
    ]),
  );
  expect(existsSync(sentinel)).toBe(false);
  expect(JSON.stringify(inventory)).not.toContain(sideEffect);
});

test.skipIf(process.platform === 'win32')(
  'RIED reuses isolated Just metadata for qualified module recipes',
  async () => {
    const { context, sentinel, service, write, executable } = fixture();
    write('justfile', 'mod checks "checks.just"\n\nsmoke:\n    touch unsafe\n');
    write('checks.just', 'local:\n    touch unsafe\n');
    write('package.json', '{}');
    executable(
      'just',
      [
        'if [ ! -f checks.just ] || [ -f package.json ]; then',
        `  : > ${JSON.stringify(sentinel)}`,
        '  exit 2',
        'fi',
        'test "$*" = "--dump --dump-format json --no-dotenv" || exit 3',
        'printf \'%s\\n\' \'{"recipes":{"smoke":{}},"modules":{"checks":{"recipes":{"local":{}}}}}\'',
      ].join('\n'),
    );

    const { tasks } = await service.getTasks(context);
    expect(resolveRepositoryTask(tasks, 'just:checks::local')).toMatchObject({
      argv: ['just', 'checks', 'local'],
      available: true,
    });
    expect(resolveRepositoryTask(tasks, 'smoke').argv).toEqual(['just', 'smoke']);
    expect(existsSync(sentinel)).toBe(false);
  },
);

test('explicit recipes take precedence while qualified inferred tasks remain addressable', async () => {
  const { context, service, write, executable } = fixture();
  executable('npm');
  write('package.json', '{"scripts":{"verify":"fixture"}}');
  write('Makefile', 'verify:\n');
  write('src/placeholder.txt', '');

  const { tasks: inferred } = await service.getTasks(context);
  expect(() => resolveRepositoryTask(inferred, 'verify')).toThrow('make:verify, npm:verify');
  const inventory = await service.getTasks(context, [
    { name: 'verify', argv: ['npm', 'run', 'special'], workingDirectory: 'src', retryable: true },
  ]);
  expect(resolveRepositoryTask(inventory.tasks, 'verify')).toMatchObject({
    id: 'recipe:verify',
    argv: ['npm', 'run', 'special'],
    workingDirectory: 'src',
    retryable: true,
    available: true,
  });
  expect(resolveRepositoryTask(inventory.tasks, 'npm:verify').argv).toEqual([
    'npm',
    'run',
    'verify',
  ]);
});

test('RIED observes manifest changes immediately and independently across worktrees', async () => {
  const { context, directory, service, write } = fixture();
  const secondWorktree = join(directory, 'second-worktree');
  mkdirSync(secondWorktree);
  const second = { ...context, workspaceRoot: secondWorktree };
  write('package.json', '{"scripts":{"initial":"fixture"}}');
  writeFileSync(join(secondWorktree, 'package.json'), '{"scripts":{"second":"fixture"}}');
  expect((await service.getTasks(context)).tasks.map(({ id }) => id)).toEqual(['npm:initial']);
  expect((await service.getTasks(second)).tasks.map(({ id }) => id)).toEqual(['npm:second']);
  write('package.json', '{"scripts":{"changed":"fixture"}}');
  expect((await service.getTasks(context)).tasks.map(({ id }) => id)).toEqual(['npm:changed']);
  write('package.json', ' '.repeat(256 * 1024 + 1));
  expect(await service.getTasks(context)).toMatchObject({
    tasks: [],
    truncated: true,
    diagnostics: expect.arrayContaining([
      expect.objectContaining({ source: 'package.json', code: 'source-limit' }),
    ]),
  });
});

test('RIED qualifies scripts from competing lockfiles and observes non-uv Python tasks', async () => {
  const { context, service, write, executable } = fixture();
  for (const program of ['yarn', 'bun', 'python3', 'launch']) executable(program);
  write('package.json', '{"scripts":{"build":"fixture"}}');
  write('yarn.lock', '');
  write('bun.lock', '');
  write('pyproject.toml', '[project.scripts]\nlaunch = "fixture:main"\n');
  write('tox.ini', '[tox]\nenvlist = lint, py312\n');
  write('setup.cfg', '[tool:pytest]\n');
  const { tasks } = await service.getTasks(context);
  expect(() => resolveRepositoryTask(tasks, 'build')).toThrow('bun:build, yarn:build');
  expect(resolveRepositoryTask(tasks, 'python:launch')).toMatchObject({
    argv: ['launch'],
    available: true,
  });
  expect(resolveRepositoryTask(tasks, 'pytest:test')).toMatchObject({
    argv: ['python3', '-m', 'pytest'],
    source: 'setup.cfg',
    available: true,
  });
  expect(resolveRepositoryTask(tasks, 'tox:lint').argv).toEqual([
    'python3',
    '-m',
    'tox',
    '-e',
    'lint',
  ]);
});

test('a truncated inventory requires qualified inferred task IDs', async () => {
  const { context, service, write } = fixture();
  const scripts = Object.fromEntries(
    Array.from({ length: 300 }, (_, index) => [`test${index}`, 'fixture']),
  );
  write('package.json', JSON.stringify({ scripts }));
  const { tasks, truncated } = await service.getTasks(context, [
    { name: 'declared', argv: ['fixture'] },
  ]);
  expect(truncated).toBe(true);
  expect(() => resolveRepositoryTask(tasks, 'test0', truncated)).toThrow('qualified task ID');
  expect(resolveRepositoryTask(tasks, 'npm:test0', truncated).id).toBe('npm:test0');
  expect(resolveRepositoryTask(tasks, 'declared', truncated).id).toBe('recipe:declared');
});
