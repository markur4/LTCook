import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  WorkspacePreparationCache,
  type NativeInputGuard,
} from '../../../runtime/src/integrations/workspace-preparation.js';
import { createPaseoAgentBackend } from '../../../runtime/src/integrations/paseo.js';
import { bugHunterTeam, bugHunterTeamId } from '../../../runtime/src/services/bughunter-team.js';
import team from '@ltcook/team-default-minimal';

const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');

function inputGuard(file: string): NativeInputGuard {
  const stat = lstatSync(file, { bigint: true });
  return {
    identity: [
      String(stat.dev),
      String(stat.ino),
      String(stat.mode),
      String(stat.uid),
      String(stat.gid),
    ],
    version: [String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)],
  };
}

test('workspace preparation is shared concurrently and invalidated by input and output changes', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ltcook-preparation-'));
  try {
    const config = path.join(root, 'workspace.env');
    const generated = path.join(root, 'models.json');
    const optional = path.join(root, 'workspace.secret.env');
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace);
    writeFileSync(config, 'first');
    writeFileSync(generated, 'generated');
    const cache = new WorkspacePreparationCache();
    let calls = 0;
    const prepare = () => ({
      environment: { MODEL: String(++calls) },
      dependencies: [workspace, config, optional, generated],
      identityPaths: [],
      outputHashes: {},
      inputGuards: {},
      reusable: true,
    });
    const [one, two] = await Promise.all([
      cache.get('session-a', prepare),
      cache.get('session-a', prepare),
    ]);
    expect(one.environment.MODEL).toBe('1');
    expect(two.environment.MODEL).toBe('1');
    expect((await cache.get('session-a', prepare)).environment.MODEL).toBe('1');
    expect((await cache.get('session-b', prepare)).environment.MODEL).toBe('2');
    writeFileSync(config, 'other');
    expect((await cache.get('session-a', prepare)).environment.MODEL).toBe('3');
    writeFileSync(optional, 'new private setting');
    expect((await cache.get('session-a', prepare)).environment.MODEL).toBe('4');
    writeFileSync(generated, 'changed by user');
    expect((await cache.get('session-a', prepare)).environment.MODEL).toBe('5');
    rmSync(workspace, { recursive: true });
    expect((await cache.get('session-a', prepare)).environment.MODEL).toBe('6');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'native agents reuse Python-attested preparation and keep their own identities',
  async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ltcook-native-preparation-')));
    const previousResponse = process.env.LTCOOK_TEST_PREPARATION_RESPONSE;
    const previousCount = process.env.LTCOOK_TEST_PREPARATION_COUNT;
    try {
      const app = path.join(root, 'app');
      const modules = path.join(app, 'node_modules');
      for (const name of ['pi-web-access', '@nicknisi/pi-codesearch']) {
        const directory = path.join(modules, ...name.split('/'));
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          path.join(directory, 'package.json'),
          JSON.stringify({ name, pi: { extensions: ['extension.js'] } }),
        );
        writeFileSync(path.join(directory, 'extension.js'), '');
      }
      const extension = path.join(app, 'extension.js');
      writeFileSync(extension, '');
      const workspace = path.join(root, 'workspace');
      mkdirSync(workspace);
      const dependency = path.join(root, 'settings.env');
      writeFileSync(dependency, 'one');
      const repository = path.resolve(import.meta.dir, '../../..');
      const fixturePython = path.join(
        process.env.UV_PROJECT_ENVIRONMENT ?? path.join(repository, '.venv'),
        'bin/python',
      );
      const readPythonGuards = () => {
        const result = Bun.spawnSync(
          [
            fixturePython,
            '-c',
            [
              'import json, sys',
              'from pathlib import Path',
              'from ltcook.launch import NativePreparationInputs',
              'inputs = NativePreparationInputs(dependencies={Path(sys.argv[1])})',
              'before = inputs.observe()',
              'assert before is not None',
              'print(json.dumps(inputs.attest(inputs, before)))',
            ].join('\n'),
            dependency,
          ],
          {
            env: {
              ...process.env,
              PYTHONPATH: [path.join(repository, 'src'), process.env.PYTHONPATH]
                .filter(Boolean)
                .join(path.delimiter),
            },
          },
        );
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        const guards: Record<string, NativeInputGuard | null> | null = JSON.parse(
          result.stdout.toString(),
        );
        if (!guards?.[dependency]) throw new Error('Python did not attest the fixture input.');
        return guards;
      };
      const response = path.join(root, 'response.json');
      const count = path.join(root, 'count');
      const piHome = path.join(root, 'pi');
      const piHomeAlias = path.join(root, 'pi-link');
      const models = path.join(piHome, 'models.json');
      const web = path.join(piHome, 'web-search.json');
      mkdirSync(piHome);
      symlinkSync(piHome, piHomeAlias);
      writeFileSync(models, '{}');
      writeFileSync(web, '{}');
      const inputGuards = readPythonGuards();
      writeFileSync(
        response,
        JSON.stringify({
          workspaceRoot: workspace,
          environment: {
            PI_CODING_AGENT_DIR: piHomeAlias,
            LTCOOK_MODEL_SMART: 'fixture/smart-model',
            LTCOOK_MODEL_SMOL: 'fixture/small-model',
            LTCOOK_MODEL_MEDIUM: 'fixture/medium-model',
            LTCOOK_CONTEXT7_ENABLED: 'true',
            LTCOOK_CONTEXT7_URL: 'https://context7.example.test',
            PATH: process.env.PATH,
          },
          dependencies: [dependency, models, web],
          identityPaths: Object.keys(inputGuards),
          outputHashes: { [models]: sha256('{}'), [web]: sha256('{}') },
          inputGuards,
          reusable: true,
        }),
      );
      const python = path.join(root, 'python');
      writeFileSync(
        python,
        '#!/bin/sh\nprintf "x" >> "$LTCOOK_TEST_PREPARATION_COUNT"\ncat "$LTCOOK_TEST_PREPARATION_RESPONSE"\n',
      );
      chmodSync(python, 0o700);
      process.env.LTCOOK_TEST_PREPARATION_RESPONSE = response;
      process.env.LTCOOK_TEST_PREPARATION_COUNT = count;
      const shutdown = new AbortController();
      const backend = await createPaseoAgentBackend({
        api: {} as never,
        python,
        runtimeApiUrl: 'http://127.0.0.1:1234',
        piHome,
        extensionPath: extension,
        appNodeModules: modules,
        deploymentNode: process.execPath,
        browserAvailable: true,
        workspacePreparationSignal: shutdown.signal,
        identity: (id) => ({ agentId: id, token: `token-${id}` }),
      });
      const options = {
        workspaceRoot: workspace,
        sessionId: 'session',
        teamId: 'team',
        teamInstanceId: 'instance',
        member: team.definition.members[0]!,
      };
      const [first, second] = await Promise.all([
        backend.prepare(options, 'one'),
        backend.prepare({ ...options, member: team.definition.members[1]! }, 'two'),
      ]);
      expect(readFileSync(count, 'utf8')).toBe('x');
      expect(first.env.LTCOOK_AGENT_API_TOKEN).toBe('token-one');
      expect(second.env.LTCOOK_AGENT_API_TOKEN).toBe('token-two');
      expect(first.env.PI_CODING_AGENT_DIR).toBe(piHome);
      expect(first.model).toMatchObject({ provider: 'fixture', model: 'smart-model' });
      expect(second.model).toMatchObject({ provider: 'fixture', model: 'small-model' });
      expect(first.env.LTCOOK_BROWSER_ENABLED).toBe('true');
      expect(first.mcpServers?.context7).toBeDefined();
      const nativeOptions = {
        ...options,
        member: { ...options.member, modelAlias: 'expensive' as const },
      };
      await expect(backend.prepare(nativeOptions, 'native')).rejects.toThrow(
        'LTCOOK_MODEL_EXPENSIVE',
      );
      const native = await backend.prepareNative(nativeOptions, 'native');
      expect(native.env.LTCOOK_RESOLVED_MODEL).toBe('');
      expect(native.env.LTCOOK_AGENT_API_TOKEN).toBe('token-native');
      expect(native.mcpServers?.context7).toEqual(first.mcpServers?.context7);
      const investigation = await backend.prepare(
        { ...options, teamId: bugHunterTeamId, member: bugHunterTeam.definition.members[0]! },
        'bugscan',
      );
      expect(investigation.env.LTCOOK_BROWSER_ENABLED).toBe('false');
      expect(investigation.env.PI_OFFLINE).toBe('1');
      expect(investigation.mcpServers).toBeUndefined();
      writeFileSync(dependency, 'two');
      // > This response still describes the previous version of the input.
      expect((await backend.prepare(options, 'three')).model.model).toBe('smart-model');
      const changedResponse = JSON.parse(readFileSync(response, 'utf8'));
      changedResponse.environment.LTCOOK_MODEL_SMART = 'fixture/updated-model';
      changedResponse.inputGuards = readPythonGuards();
      writeFileSync(response, JSON.stringify(changedResponse));
      expect((await backend.prepare(options, 'four')).model.model).toBe('updated-model');
      const reopened = await backend.prepare(options, 'one', first.model);
      expect(JSON.parse(reopened.env.LTCOOK_RESOLVED_MODEL!)).toEqual(first.model);
      expect(readFileSync(count, 'utf8')).toBe('xxx');
      await backend.prepare({ ...options, sessionId: 'another' }, 'five');
      expect(readFileSync(count, 'utf8')).toBe('xxxx');
      const otherWorkspace = path.join(root, 'other-workspace');
      mkdirSync(otherWorkspace);
      const otherResponse = JSON.parse(readFileSync(response, 'utf8'));
      otherResponse.workspaceRoot = otherWorkspace;
      writeFileSync(response, JSON.stringify(otherResponse));
      await backend.prepare({ ...options, workspaceRoot: otherWorkspace }, 'six');
      expect(readFileSync(count, 'utf8')).toBe('xxxxx');
      const foreignPiHome = path.join(root, 'foreign-pi');
      mkdirSync(foreignPiHome);
      rmSync(piHomeAlias);
      symlinkSync(foreignPiHome, piHomeAlias);
      await expect(
        backend.prepare({ ...options, workspaceRoot: otherWorkspace }, 'seven'),
      ).rejects.toThrow('workspace preparation outputs changed');
      expect(readFileSync(count, 'utf8')).toBe('xxxxxx');
      shutdown.abort(new Error('Runtime is stopping'));
      await expect(backend.create(options)).rejects.toThrow('Runtime is stopping');
      expect(readFileSync(count, 'utf8')).toBe('xxxxxx');
    } finally {
      if (previousResponse === undefined) delete process.env.LTCOOK_TEST_PREPARATION_RESPONSE;
      else process.env.LTCOOK_TEST_PREPARATION_RESPONSE = previousResponse;
      if (previousCount === undefined) delete process.env.LTCOOK_TEST_PREPARATION_COUNT;
      else process.env.LTCOOK_TEST_PREPARATION_COUNT = previousCount;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('ordered preparation continues after a rejected asynchronous writer', async () => {
  const cache = new WorkspacePreparationCache();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const reason = new Error('Failed to prepare the first workspace');
  const first = cache.get('first', async () => {
    started.resolve();
    await release.promise;
    order.push('first finished');
    throw reason;
  });
  const firstResult = Promise.allSettled([first]);
  await started.promise;
  const prepare = () => {
    order.push('second started');
    return {
      environment: {},
      dependencies: [],
      identityPaths: [],
      outputHashes: {},
      inputGuards: {},
      reusable: true,
    };
  };
  const second = cache.get('second', prepare);
  const repeated = cache.get('second', prepare);
  release.resolve();
  expect(await firstResult).toEqual([{ status: 'rejected', reason }]);
  const result = await second;
  expect(await repeated).toBe(result);
  expect(order).toEqual(['first finished', 'second started']);
});

test('shutdown rejects active and queued workspace preparations', async () => {
  const shutdown = new AbortController();
  const cache = new WorkspacePreparationCache({ signal: shutdown.signal });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const prepare = () => ({
    environment: {},
    dependencies: [],
    identityPaths: [],
    outputHashes: {},
    inputGuards: {},
    reusable: true,
  });
  const active = cache.get('first', async () => {
    started.resolve();
    await finish.promise;
    return prepare();
  });
  await started.promise;
  let queuedStarts = 0;
  const queued = cache.get('second', () => {
    queuedStarts++;
    return prepare();
  });
  const results = Promise.allSettled([active, queued]);
  const reason = new Error('Runtime is stopping');
  shutdown.abort(reason);
  finish.resolve();
  expect(await results).toEqual([
    { status: 'rejected', reason },
    { status: 'rejected', reason },
  ]);
  expect(queuedStarts).toBe(0);
});

test('completed preparations evict the least recently reused entry', async () => {
  const cache = new WorkspacePreparationCache({ maxEntries: 2 });
  const prepare = () => ({
    environment: {},
    dependencies: [],
    identityPaths: [],
    outputHashes: {},
    inputGuards: {},
    reusable: true,
  });
  const first = await cache.get('first', prepare);
  const second = await cache.get('second', prepare);
  expect(await cache.get('first', prepare)).toBe(first);
  await cache.get('third', prepare);
  expect(await cache.get('first', prepare)).toBe(first);
  expect(await cache.get('second', prepare)).not.toBe(second);
});

test('preparation refuses to pair fresh configuration with replaced outputs', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ltcook-preparation-output-')));
  try {
    const cache = new WorkspacePreparationCache();
    const output = path.join(root, 'models.json');
    const publish = (content: string) => {
      writeFileSync(output, content);
      return {
        environment: { PI_CODING_AGENT_DIR: root, MODEL: content },
        dependencies: [output],
        identityPaths: [],
        outputHashes: { [output]: sha256(content) },
        inputGuards: {},
        reusable: true,
      };
    };
    const stale = publish('first publication');
    writeFileSync(output, 'competing publication');
    await expect(cache.get('workspace', () => stale)).rejects.toThrow(
      'workspace preparation outputs changed',
    );
    const recovered = await cache.get('workspace', () => publish('second publication'));
    expect(recovered.environment.MODEL).toBe('second publication');
    expect(await cache.get('workspace', () => stale)).toBe(recovered);
    writeFileSync(output, 'another publication');
    expect(
      (await cache.get('workspace', () => publish('third publication'))).environment.MODEL,
    ).toBe('third publication');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unchanged-size source edit after resolution prevents stale cache publication', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ltcook-preparation-source-'));
  try {
    const source = path.join(root, 'workspace.env');
    writeFileSync(source, 'first');
    utimesSync(source, 1_700_000_000, 1_700_000_000);
    const prepare = () => ({
      environment: { MODEL: readFileSync(source, 'utf8') },
      dependencies: [source],
      identityPaths: [source],
      outputHashes: {},
      inputGuards: { [source]: inputGuard(source) },
      reusable: true,
    });
    const cache = new WorkspacePreparationCache();
    const first = await cache.get('workspace', () => {
      const resolved = prepare();
      writeFileSync(source, 'later');
      utimesSync(source, 1_700_000_001, 1_700_000_001);
      return resolved;
    });
    expect(first.environment.MODEL).toBe('first');
    const current = await cache.get('workspace', prepare);
    expect(current.environment.MODEL).toBe('later');
    writeFileSync(source, 'later');
    expect(await cache.get('workspace', prepare)).toBe(current);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing source marker that briefly appears prevents cache publication', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ltcook-preparation-missing-'));
  try {
    const marker = path.join(root, 'workspace.env');
    utimesSync(root, 1_700_000_000, 1_700_000_000);
    const prepare = (model: string) => ({
      environment: { MODEL: model },
      dependencies: [marker],
      identityPaths: [root, marker],
      outputHashes: {},
      inputGuards: { [root]: inputGuard(root), [marker]: null },
      reusable: true,
    });
    const cache = new WorkspacePreparationCache();
    const first = await cache.get('workspace', () => {
      const resolved = prepare('former');
      writeFileSync(marker, 'transient');
      rmSync(marker);
      utimesSync(root, 1_700_000_001, 1_700_000_001);
      return resolved;
    });
    expect(first.environment.MODEL).toBe('former');
    const current = await cache.get('workspace', () => prepare('current'));
    expect(current.environment.MODEL).toBe('current');
    expect(await cache.get('workspace', () => prepare('unexpected'))).toBe(current);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installation authority, ownership and parent permissions invalidate native preparation', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ltcook-preparation-guards-'));
  try {
    const authority = path.join(root, 'installation.json');
    const ownership = path.join(root, '.apprc-owner.json');
    writeFileSync(authority, 'ready');
    writeFileSync(ownership, 'owned');
    chmodSync(root, 0o700);
    const cache = new WorkspacePreparationCache();
    let calls = 0;
    const prepare = () => {
      calls += 1;
      if (readFileSync(authority, 'utf8') !== 'ready')
        throw new Error('Installation is not usable');
      if (readFileSync(ownership, 'utf8') !== 'owned') throw new Error('Ownership changed');
      return {
        environment: {},
        dependencies: [authority, ownership],
        identityPaths: [root],
        outputHashes: {},
        inputGuards: {},
        reusable: true,
      };
    };
    await cache.get('session', prepare);
    await cache.get('session', prepare);
    expect(calls).toBe(1);
    writeFileSync(authority, 'incomplete');
    await expect(cache.get('session', prepare)).rejects.toThrow('Installation is not usable');
    writeFileSync(authority, 'ready');
    await cache.get('session', prepare);
    writeFileSync(ownership, 'unowned');
    await expect(cache.get('session', prepare)).rejects.toThrow('Ownership changed');
    writeFileSync(ownership, 'owned');
    await cache.get('session', prepare);
    if (process.platform !== 'win32') {
      chmodSync(root, 0o755);
      await cache.get('session', prepare);
      expect(calls).toBe(6);
    } else expect(calls).toBe(5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unrepresentable AppRC guards force resolution for every caller', async () => {
  const cache = new WorkspacePreparationCache();
  let calls = 0;
  const prepare = () => ({
    environment: { MODEL: String(++calls) },
    dependencies: [],
    identityPaths: [],
    outputHashes: {},
    inputGuards: null,
    reusable: false,
  });
  const [first, second] = await Promise.all([
    cache.get('session', prepare),
    cache.get('session', prepare),
  ]);
  expect(first.environment.MODEL).toBe('1');
  expect(second.environment.MODEL).toBe('2');
});

test('an invalid old dependency path falls back to fresh preparation', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ltcook-preparation-stale-'));
  try {
    const directory = path.join(root, 'old-layout');
    const dependency = path.join(directory, 'settings.env');
    mkdirSync(directory);
    writeFileSync(dependency, 'old');
    const cache = new WorkspacePreparationCache();
    let calls = 0;
    const prepare = () => ({
      environment: { MODEL: String(++calls) },
      dependencies: calls === 1 ? [dependency] : [],
      identityPaths: [],
      outputHashes: {},
      inputGuards: {},
      reusable: true,
    });
    await cache.get('session', prepare);
    rmSync(directory, { recursive: true });
    writeFileSync(directory, 'no longer a directory');
    expect((await cache.get('session', prepare)).environment.MODEL).toBe('2');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'linked ancestors disable preparation reuse',
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ltcook-preparation-links-'));
    try {
      const actual = path.join(root, 'actual');
      const linked = path.join(root, 'linked');
      mkdirSync(actual);
      symlinkSync(actual, linked);
      const cache = new WorkspacePreparationCache();
      let calls = 0;
      const prepare = () => ({
        environment: { MODEL: String(++calls) },
        dependencies: [],
        identityPaths: [linked],
        outputHashes: {},
        inputGuards: {},
        reusable: true,
      });
      await cache.get('session', prepare);
      await cache.get('session', prepare);
      expect(calls).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
