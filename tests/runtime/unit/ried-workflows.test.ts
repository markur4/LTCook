import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RiedService } from '../../../runtime/src/repository/discovery.js';
import type { RiedRequest } from '../../../runtime/src/repository/requests.js';
import { createRiedTool } from '../../../runtime/src/tools/ried.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function workflowFixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ltcook-workflows-')));
  directories.push(home);
  const workspaceRoot = join(home, 'workspace');
  mkdirSync(workspaceRoot);
  const service = new RiedService(join(home, 'cache'), undefined, () => ({
    PATH: process.env.PATH ?? '',
  }));
  const context = {
    agentId: 'workflow-inventory',
    workspaceRoot,
    workspaceFileAccess: true,
    signal: new AbortController().signal,
  };
  const binding = { id: context.agentId, workspaceRoot, boundWorkspace: true as const };
  const tool = createRiedTool(service);
  return {
    home,
    workspaceRoot,
    service,
    binding,
    write(relative: string, contents: string) {
      const file = join(workspaceRoot, relative);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    },
    read(filter?: RiedRequest['filter'], workspaceFileAccess = true) {
      return tool.invoke(
        { operation: 'section', section: 'workflows', ...(filter && { filter }) },
        { ...context, workspaceFileAccess },
      );
    },
  };
}

test('RIED reports evidenced commands and leads from a checkout without a Justfile', async () => {
  const fixture = workflowFixture();
  const sentinel = join(fixture.home, 'project-command-ran');
  fixture.write(
    'package.json',
    JSON.stringify({ packageManager: 'npm@10.9.0', scripts: { test: `touch "${sentinel}"` } }),
  );
  fixture.write(
    'Makefile',
    `# .RECIPEPREFIX = >\n.PHONY: check-local\ncheck-local:\n\ttouch "${sentinel}"\n`,
  );
  fixture.write('agents/dev/verify-release.sh', `#!/bin/sh\ntouch "${sentinel}"\n`);
  fixture.write('scripts/verify.sh', `#!/bin/sh\ntouch "${sentinel}"\n`);
  fixture.write('src/self_dev/__init__.py', '');
  fixture.write('src/fixture_dev/__init__.py', '');
  fixture.write('README.md', '# Fixture\n\n## Testing\n\nRun the test suite from the workspace.\n');
  fixture.write(
    '.github/workflows/check.yml',
    'name: Checks\non: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n',
  );
  fixture.write('.github/workflows/unnamed.yml', 'name:\non: push\n');

  const result = await fixture.read();
  expect(result).toMatchObject({
    value: {
      section: 'workflows',
      provider: 'workflows',
      freshness: 'current',
      value: {
        source: 'workflows',
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: 'invocation',
            name: 'test',
            source: 'package.json',
            ownership: 'repository-owned',
            argv: ['npm', 'run', 'test'],
          }),
          expect.objectContaining({
            kind: 'invocation',
            name: 'check-local',
            source: 'Makefile',
            argv: ['make', '-f', 'Makefile', 'check-local'],
          }),
          expect.objectContaining({
            kind: 'lead',
            source: 'agents/dev/verify-release.sh',
            ownership: 'agent-owned',
          }),
          expect.objectContaining({
            kind: 'lead',
            source: 'scripts/verify.sh',
            ownership: 'repository-owned',
          }),
          expect.objectContaining({
            kind: 'lead',
            source: 'src/self_dev',
            ownership: 'repository-owned',
          }),
          expect.objectContaining({
            kind: 'lead',
            source: 'src/fixture_dev',
            ownership: 'repository-owned',
          }),
          expect.objectContaining({
            kind: 'lead',
            name: 'Testing',
            source: 'README.md',
            ownership: 'unclassified',
          }),
          expect.objectContaining({
            kind: 'lead',
            name: 'Checks',
            source: '.github/workflows/check.yml',
          }),
          expect.objectContaining({
            kind: 'lead',
            name: 'unnamed.yml',
            source: '.github/workflows/unnamed.yml',
          }),
        ]),
      },
    },
  });
  expect(JSON.stringify(result)).not.toContain(sentinel);
  expect(existsSync(sentinel)).toBe(false);
});

test('RIED reports literal documented launchers without inferring commands from mixed shell blocks', async () => {
  const fixture = workflowFixture();
  const sentinel = join(fixture.home, 'project-command-ran');
  fixture.write('agents/dev/example.sh', `#!/bin/bash\ntouch "${sentinel}"\n`);
  fixture.write('agents/dev/example.py', 'print("check")\n');
  fixture.write('agents/dev/mixed.sh', 'echo mixed\n');
  fixture.write('agents/dev/ambiguous.sh', 'echo ambiguous\n');
  fixture.write('agents/dev/commented.sh', 'echo commented\n');
  fixture.write('agents/dev/indented.sh', 'echo indented\n');
  fixture.write('scripts/README.txt', 'Local test procedures.\n');
  fixture.write('agents/dev/justfile', 'check-agent:\n    @true\n');
  fixture.write('scripts/repository.sh', 'echo check\n');
  const outside = join(fixture.home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'outside.sh'), 'echo outside\n');
  symlinkSync(outside, join(fixture.workspaceRoot, 'agents/dev/linked'), 'junction');
  fixture.write(
    'agents/dev/README.md',
    [
      '## Checks',
      'Run these commands from the repository root:',
      '',
      '```bash',
      'bash agents/dev/example.sh',
      'uv run --script agents/dev/example.py',
      '```',
      'Run from the repository root:',
      '```bash',
      'cd scripts',
      'bash agents/dev/mixed.sh',
      '```',
      'Run from the repository root:',
      '```bash',
      'bash agents/dev/mixed.sh && echo extra',
      '```',
      'Run from the repository root:',
      '```bash',
      'bash agents/dev/missing.sh',
      'bash agents/dev/linked/outside.sh',
      '```',
      'From the samples directory:',
      '```bash',
      'bash agents/dev/ambiguous.sh',
      '```',
      '<!--',
      'Run from the repository root:',
      '```bash',
      'bash agents/dev/commented.sh',
      '```',
      '-->',
      '    Run from the repository root:',
      '```bash',
      'bash agents/dev/indented.sh',
      '```',
    ].join('\n'),
  );
  fixture.write(
    'docs/Development.md',
    '## Checks\nRun these commands from the repository root:\n```sh\nbash scripts/repository.sh\nbash agents/dev/example.sh\n```\n',
  );
  const result = await fixture.read();
  expect(result).toMatchObject({
    value: {
      value: {
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: 'lead',
            name: 'Checks',
            source: 'agents/dev/README.md',
            ownership: 'unclassified',
          }),
          expect.objectContaining({
            kind: 'lead',
            source: 'scripts/README.txt',
            ownership: 'unclassified',
          }),
          expect.objectContaining({
            kind: 'invocation',
            source: 'agents/dev/README.md',
            workflowSource: 'agents/dev/example.py',
            ownership: 'agent-owned',
            argv: ['uv', 'run', '--script', 'agents/dev/example.py'],
            cwd: '.',
          }),
          expect.objectContaining({
            kind: 'invocation',
            source: 'agents/dev/README.md',
            workflowSource: 'agents/dev/example.sh',
            ownership: 'agent-owned',
            argv: ['bash', 'agents/dev/example.sh'],
          }),
          expect.objectContaining({
            kind: 'invocation',
            source: 'docs/Development.md',
            workflowSource: 'agents/dev/example.sh',
            ownership: 'agent-owned',
          }),
          expect.objectContaining({
            kind: 'invocation',
            source: 'docs/Development.md',
            workflowSource: 'scripts/repository.sh',
            ownership: 'repository-owned',
          }),
          expect.objectContaining({
            kind: 'invocation',
            source: 'agents/dev/justfile',
            ownership: 'agent-owned',
          }),
        ]),
      },
    },
  });
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain('"workflowSource":"agents/dev/mixed.sh"');
  expect(serialized).not.toContain('"workflowSource":"agents/dev/ambiguous.sh"');
  expect(serialized).not.toContain('"workflowSource":"agents/dev/commented.sh"');
  expect(serialized).not.toContain('"workflowSource":"agents/dev/indented.sh"');
  expect(serialized).not.toContain('"workflowSource":"agents/dev/missing.sh"');
  expect(serialized).not.toContain('"workflowSource":"agents/dev/linked/outside.sh"');
  expect(existsSync(sentinel)).toBe(false);
  rmSync(join(fixture.workspaceRoot, 'agents/dev', 'example.py'));
  expect(JSON.stringify(await fixture.read())).not.toContain('agents/dev/example.py');
});

test('RIED observes created, changed, and deleted workflows with a warm inventory cache', async () => {
  const fixture = workflowFixture();
  const manifest = (name: string) =>
    JSON.stringify({ packageManager: 'npm@10.9.0', scripts: { [name]: 'echo check' } });
  fixture.write('package.json', manifest('before-edit'));
  fixture.write('scripts/delete-me.sh', '#!/bin/sh\necho old\n');
  await fixture.service.warm(fixture.binding);

  const before = JSON.stringify(await fixture.read());
  expect(before).toContain('before-edit');
  expect(before).toContain('scripts/delete-me.sh');

  fixture.write('package.json', manifest('after-edit'));
  rmSync(join(fixture.workspaceRoot, 'scripts', 'delete-me.sh'));
  fixture.write('agents/dev/new-check.sh', '#!/bin/sh\necho new\n');
  const after = await fixture.read();
  const serialized = JSON.stringify(after);
  expect(after).toMatchObject({ value: { freshness: 'current' } });
  expect(serialized).toContain('after-edit');
  expect(serialized).toContain('agents/dev/new-check.sh');
  expect(serialized).not.toContain('before-edit');
  expect(serialized).not.toContain('scripts/delete-me.sh');
  expect(await fixture.service.get(fixture.binding, { operation: 'summary' })).toMatchObject({
    freshness: 'cached',
  });
});

test('RIED reports static Just recipe provenance and leaves required arguments unresolved', async () => {
  const fixture = workflowFixture();
  const sentinel = join(fixture.home, 'just-config-ran');
  fixture.write(
    'justfile',
    'import "checks.just"\nmod verify "verify.just"\n' + `dynamic := \`touch "${sentinel}"\`\n`,
  );
  fixture.write('checks.just', 'check:\n    @true\ncustom value:\n    @echo {{value}}\n');
  fixture.write('verify.just', 'lint:\n    @true\n');

  const result = await fixture.read();
  expect(result).toMatchObject({
    value: {
      value: {
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: 'invocation',
            name: 'check',
            source: 'checks.just',
            argv: ['just', '--justfile', 'justfile', 'check'],
          }),
          expect.objectContaining({
            kind: 'invocation',
            name: 'verify::lint',
            source: 'verify.just',
            argv: ['just', '--justfile', 'justfile', 'verify::lint'],
          }),
          expect.objectContaining({ kind: 'lead', name: 'custom', source: 'checks.just' }),
        ]),
      },
    },
  });
  expect(existsSync(sentinel)).toBe(false);
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('RIED leaves Just recipes with unverified compound attributes as leads', async () => {
  const fixture = workflowFixture();
  fixture.write(
    'justfile',
    [
      "[group('development'), windows]",
      'check-windows:',
      '    @true',
      "[doc('Windows tooling'), windows]",
      'mod tooling "tooling.just"',
      "[group('development')]",
      'check:',
      '    @true',
      '',
    ].join('\n'),
  );
  fixture.write('tooling.just', 'lint:\n    @true\n');

  expect(await fixture.read()).toMatchObject({
    value: {
      value: {
        items: expect.arrayContaining([
          expect.objectContaining({ kind: 'lead', name: 'check-windows', source: 'justfile' }),
          expect.objectContaining({ kind: 'lead', name: 'tooling::lint', source: 'tooling.just' }),
          expect.objectContaining({
            kind: 'invocation',
            name: 'check',
            argv: ['just', '--justfile', 'justfile', 'check'],
          }),
        ]),
      },
    },
  });
});

test('RIED enforces workflow file access, filters paths, and stays inside the checkout', async () => {
  const fixture = workflowFixture();
  fixture.write('scripts/check.sh', '#!/bin/sh\necho check\n');
  fixture.write('scripts/private.sh', '#!/bin/sh\necho private\n');
  fixture.write('agents/dev/verify.sh', '#!/bin/sh\necho verify\n');
  mkdirSync(join(fixture.workspaceRoot, 'src'));
  const outside = join(fixture.home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'outside.sh'), '#!/bin/sh\necho outside\n');
  symlinkSync(outside, join(fixture.workspaceRoot, 'src', 'linked_dev'), 'junction');

  await expect(fixture.read(undefined, false)).rejects.toThrow(
    'Development workflows require trusted workspace file-read access',
  );
  const unfiltered = JSON.stringify(await fixture.read());
  expect(unfiltered).not.toContain('"source":"src/linked_dev');
  expect(unfiltered).not.toContain('outside.sh');

  const filter = { includePaths: ['scripts/**'], excludePaths: ['scripts/private.sh'] };
  const result = await fixture.read(filter);
  expect(result).toMatchObject({
    value: {
      filter: { effective: filter, budgetExhausted: false },
      value: {
        items: expect.arrayContaining([expect.objectContaining({ source: 'scripts/check.sh' })]),
      },
    },
  });
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain('"source":"scripts/private.sh"');
  expect(serialized).not.toContain('agents/dev/verify.sh');
});

test('RIED does not evaluate dynamic Make expressions and bounds workflow output', async () => {
  const fixture = workflowFixture();
  const sentinel = join(fixture.home, 'configuration-ran');
  fixture.write('Makefile', `include $(shell touch "${sentinel}")\ncheck-local:\n\t@true\n`);
  const scripts = Object.fromEntries(
    Array.from({ length: 256 }, (_, index) => [`check-${index}`, 'echo check']),
  );
  fixture.write('package.json', JSON.stringify({ packageManager: 'npm@10.9.0', scripts }));

  const result = await fixture.read();
  expect(result).toMatchObject({ value: { status: 'partial', truncated: true } });
  expect(JSON.stringify(result).length).toBeLessThan(12_000);
  expect(existsSync(sentinel)).toBe(false);
});

test('RIED samples multiple workflow sources and filters names before applying the output cap', async () => {
  const fixture = workflowFixture();
  const scripts = Object.fromEntries(
    Array.from({ length: 60 }, (_, index) => [`check-${index}`, 'echo check']),
  );
  fixture.write('package.json', JSON.stringify({ packageManager: 'npm@10.9.0', scripts }));
  fixture.write('agents/dev/verify-release.sh', '#!/bin/sh\necho verify\n');

  const sample = await fixture.read();
  expect(sample).toMatchObject({
    value: {
      truncated: true,
      value: {
        items: expect.arrayContaining([
          expect.objectContaining({ kind: 'invocation', source: 'package.json' }),
          expect.objectContaining({ kind: 'lead', source: 'agents/dev/verify-release.sh' }),
        ]),
      },
    },
  });
  expect(JSON.stringify(sample)).not.toContain('check-59');

  const filtered = await fixture.read({
    includePaths: ['package.json'],
    includeText: ['check-'],
    excludeText: ['check-50'],
    includeRegex: ['-5[089]$'],
    excludeRegex: ['-58$'],
  });
  expect(filtered).toMatchObject({
    value: {
      truncated: false,
      filter: { rejectedUnits: 59, budgetExhausted: false },
      value: {
        items: [
          expect.objectContaining({
            kind: 'invocation',
            source: 'package.json',
            name: 'check-59',
            argv: ['npm', 'run', 'check-59'],
          }),
        ],
      },
    },
  });
});
