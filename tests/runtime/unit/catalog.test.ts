import { afterEach, expect, test } from 'bun:test';
import { codexTest } from '../codex.js';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  CatalogCoverage,
  CatalogEntry,
  CatalogScope,
} from '@ltcook/inspection-contracts/catalog';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';
import {
  CatalogPiObservations,
  createCatalogHarnessAdapter,
} from '../../../runtime/src/services/catalog/harnesses.js';
import {
  CatalogService,
  type CatalogContext,
} from '../../../runtime/src/services/catalog/service.js';
import {
  collectInstructionInventory,
  instructionHash,
} from '../../../runtime/src/services/instruction-audit/inventory.js';
import { resolveInstructionSources } from '../../../runtime/src/services/instruction-audit/sources.js';

const tempPaths: string[] = [];
const global = { kind: 'global' } satisfies CatalogScope;
const instruction = '# Workspace rules\nAuthorization: Bearer abcdef-test-secret\n';

async function tempRoot() {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-catalog-'));
  tempPaths.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    tempPaths.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function checkout() {
  const directory = await tempRoot();
  const file = path.join(directory, 'AGENTS.md');
  await writeFile(file, instruction);
  const workspace = await openRepositoryWorkspace(directory);
  const context = {
    identity: 'fixture',
    instructions: {
      roots: [{ id: 'workspace-fixture', kind: 'workspace', workspace }],
      seeds: [],
      unavailable: [],
    },
    workspaces: new Map([['workspace-fixture', 'paseo-workspace']]),
  } satisfies CatalogContext;
  return { directory, file, context };
}

test('retains the document registration across global and agent scopes and verifies its opening scope', async () => {
  const { file, context } = await checkout();
  let selected = false;
  const service = new CatalogService({
    resolve: async (scope) =>
      scope.kind === 'agent'
        ? {
            ...context,
            identity: 'native-fixture',
            agentId: scope.agentId,
            nativeSessionId: 'native-session',
            checkoutId: 'fixture-checkout',
            harness: 'pi',
            teamId: 'team-a',
            role: 'worker',
            agentLive: true,
            nativeGuidance: {
              sources: [
                { path: file, kind: 'rule', applicable: true, loaded: selected },
                {
                  path: path.join(path.dirname(file), 'different', 'AGENTS.md'),
                  kind: 'rule',
                  applicable: true,
                  loaded: true,
                },
              ],
              nativeSessionId: 'native-session',
              freshness: 'current',
              observedAt: 34,
            },
          }
        : context,
  });
  const a = await service.snapshot(global);
  const agent = await service.snapshot({ kind: 'agent', agentId: 'agent-a' });
  expect(agent.session).toMatchObject({
    agentId: 'agent-a',
    nativeSessionId: 'native-session',
    checkoutId: 'fixture-checkout',
    role: 'worker',
    live: true,
  });
  expect(a.entries.map(({ id }) => id)).toEqual(agent.entries.map(({ id }) => id));
  expect(agent.entries[0]!.observations[0]).toMatchObject({
    agentId: 'agent-a',
    nativeSessionId: 'native-session',
    checkoutId: 'fixture-checkout',
  });
  expect(agent.entries[0]!.observations.filter(({ claim }) => claim === 'loaded')).toEqual([
    expect.objectContaining({
      state: 'excluded',
      observedAt: 34,
      nativeSessionId: 'native-session',
    }),
  ]);
  expect(agent.entries[0]!.observations).toContainEqual(
    expect.objectContaining({
      claim: 'applicable',
      state: 'confirmed',
      observedAt: 34,
    }),
  );
  selected = true;
  const updated = await service.snapshot({ kind: 'agent', agentId: 'agent-a' }, true);
  expect(updated.entries[0]!.observations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ claim: 'selected', state: 'confirmed', observedAt: 34 }),
      expect.objectContaining({ claim: 'loaded', state: 'unknown', observedAt: 34 }),
    ]),
  );
  expect(a.entries[0]).toMatchObject({
    name: 'AGENTS.md',
    source: 'repository',
    category: 'instructions',
    scopes: expect.arrayContaining([
      { kind: 'global' },
      { kind: 'workspace', workspaceId: 'paseo-workspace' },
    ]),
  });
  expect(a.coverage).toContainEqual(
    expect.objectContaining({
      claim: 'discovered',
      state: 'complete',
      category: 'instructions',
      source: 'repository',
    }),
  );
  expect(a.coverage).toContainEqual(
    expect.objectContaining({
      claim: 'loaded',
      state: 'unknown',
      category: 'instructions',
      source: 'repository',
    }),
  );
  const detail = await service.detail(a.id, a.entries[0]!.id);
  expect(detail).toMatchObject({
    contentStatus: 'available',
    sourceTarget: {
      workspaceId: 'paseo-workspace',
      path: file,
      lineStart: 1,
      lineEnd: 1,
    },
  });
  expect(detail?.content).toContain('# Workspace rules');
  expect(detail?.content).not.toContain('abcdef-test-secret');
});

test('historic details never substitute changed text, follow a replacement root, or bypass scope access', async () => {
  const { directory, file, context } = await checkout();
  let active: CatalogContext | undefined = context;
  const service = new CatalogService({ resolve: async () => active });
  const snapshot = await service.snapshot(global);
  const entryId = snapshot.entries[0]!.id;

  await writeFile(file, '# New text\n');
  expect(await service.detail(snapshot.id, entryId)).toMatchObject({ contentStatus: 'changed' });
  expect((await service.detail(snapshot.id, entryId))?.content).toBeUndefined();
  expect((await service.detail(snapshot.id, entryId))?.sourceTarget).toBeUndefined();

  await rm(file);
  expect(await service.detail(snapshot.id, entryId)).toMatchObject({
    contentStatus: 'unavailable',
  });

  const other = await tempRoot();
  const replacement = path.join(other, 'replacement');
  await mkdir(replacement);
  await writeFile(path.join(replacement, 'AGENTS.md'), instruction);
  await rename(directory, path.join(other, 'old-authorized'));
  await rename(replacement, directory);
  active = {
    ...context,
    instructions: {
      ...context.instructions,
      roots: [
        {
          ...context.instructions.roots[0]!,
          workspace: await openRepositoryWorkspace(directory),
        },
      ],
    },
  };
  expect(await service.detail(snapshot.id, entryId)).toMatchObject({
    contentStatus: 'unavailable',
  });
  active = undefined;
  expect(await service.detail(snapshot.id, entryId)).toBeNull();
});

test('preserves independent coverage and tool variants across adapter failure, cache and refresh', async () => {
  const { context } = await checkout();
  let now = 100;
  let collections = 0;
  const coverage = {
    source: 'harness-codex',
    category: 'tools',
    claim: 'exposed',
    state: 'unknown',
    domain: 'Codex provider tools',
  } satisfies CatalogCoverage;
  const base = {
    id: 'tool-a',
    source: 'ltcook',
    category: 'tools',
    name: 'Search',
    scopes: [global],
    provenance: [{ origin: 'Core registry' }],
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    observations: [
      {
        claim: 'registered',
        state: 'confirmed',
        freshness: 'current',
        observedAt: 50,
        provenance: 'Core registry',
      },
    ],
  } satisfies CatalogEntry;
  const service = new CatalogService({
    resolve: async () => context,
    now: () => now,
    adapters: [
      {
        unavailable: [],
        collect() {
          collections++;
          return {
            entries: [
              base,
              {
                ...base,
                parameters: undefined,
                transport: 'native',
                provenance: [{ origin: 'Core wrapper' }],
              },
              { ...base, id: 'tool-b', source: 'third-party', namespace: 'remote' },
            ],
            coverage: [],
          };
        },
      },
      {
        unavailable: [coverage],
        collect() {
          throw new Error('test-specific private server error');
        },
      },
    ],
  });
  const original = await service.snapshot(global);
  expect(original.entries.filter(({ category }) => category === 'tools')).toHaveLength(2);
  const registered = original.entries.find(({ id }) => id === 'tool-a');
  expect(registered?.provenance).toHaveLength(2);
  expect(registered).toMatchObject({ transport: 'native', parameters: base.parameters });
  expect(original.coverage).toContainEqual(expect.objectContaining(coverage));
  expect(JSON.stringify(original)).not.toContain('test-specific private server error');
  expect((await service.snapshot(global)).id).toBe(original.id);
  expect(collections).toBe(1);

  now += 1;
  const refreshed = await service.snapshot(global, true);
  expect(refreshed.id).not.toBe(original.id);
  expect(refreshed.entries.find(({ id }) => id === 'tool-a')?.observations[0]?.observedAt).toBe(50);
  expect((await service.detail(original.id, 'tool-a'))?.entry.observations[0]).toMatchObject({
    freshness: 'historical',
    observedAt: 50,
  });

  const agentScope = { kind: 'agent', agentId: 'changing-agent' } as const;
  const agent = await service.snapshot(agentScope);
  service.invalidate(agentScope);
  expect((await service.snapshot(global)).id).toBe(refreshed.id);
  expect((await service.snapshot(agentScope)).id).not.toBe(agent.id);

  service.invalidate();
  expect((await service.detail(refreshed.id, 'tool-a'))?.entry.observations[0]).toMatchObject({
    freshness: 'stale',
    observedAt: 50,
  });
});

test('refuses to publish a discovery that outlives its native session binding', async () => {
  const { context } = await checkout();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let identity = 'first-binding';
  const service = new CatalogService({
    resolve: async () => ({ ...context, identity }),
    adapters: [
      {
        unavailable: [],
        async collect() {
          started.resolve();
          await finish.promise;
          return { entries: [], coverage: [] };
        },
      },
    ],
  });
  const scope = { kind: 'agent', agentId: 'agent-a' } as const;
  const refreshing = service.snapshot(scope);
  await started.promise;
  identity = 'replaced-binding';
  finish.resolve();
  await expect(refreshing).rejects.toThrow('Catalog scope changed during discovery');
  expect((await service.snapshot(scope)).scope).toEqual(scope);
});

codexTest(
  'limits passive Codex config-home discovery to the named instructions and skill roots',
  async () => {
    const home = await tempRoot();
    const appRoot = path.join(home, 'application');
    const codex = path.join(home, 'custom-codex-home');
    const skill = path.join(codex, 'skills', 'packaged-name');
    await mkdir(path.join(appRoot, 'runtime/resources'), { recursive: true });
    await mkdir(path.join(codex, 'sessions'), { recursive: true });
    await mkdir(skill, { recursive: true });
    await writeFile(path.join(appRoot, 'runtime/resources/catalog.json'), '[]');
    await writeFile(path.join(codex, 'AGENTS.md'), '# User instructions\n');
    await writeFile(path.join(codex, 'sessions', 'INSTRUCTIONS.md'), '# Private session file\n');
    await writeFile(
      path.join(skill, 'SKILL.md'),
      '---\nname: native-skill-name\n---\nUse the skill.\n',
    );
    const sourceOptions = {
      appRoot,
      environment: { HOME: home, CODEX_HOME: codex },
      teams: {
        catalog: () => [],
        resolve() {
          throw new Error('No teams expected');
        },
      },
      selectTeam: () => false,
    };
    const sharedAuditSources = await resolveInstructionSources(sourceOptions);
    expect(sharedAuditSources.roots.map(({ id }) => id)).toEqual(['core-guidance']);
    const sources = await resolveInstructionSources({
      ...sourceOptions,
      includeCatalogSources: true,
    });
    const service = new CatalogService({
      resolve: async () => ({
        identity: 'codex-home',
        instructions: sources,
        workspaces: new Map(),
      }),
    });
    const snapshot = await service.snapshot(global);
    expect(snapshot.entries.map(({ name, source, category }) => [name, source, category])).toEqual([
      ['AGENTS.md', 'user', 'instructions'],
      ['native-skill-name', 'user', 'skills'],
    ]);
  },
);

test('inspects only bounded authorized skill files and preserves the snapshot digest', async () => {
  const { directory, context } = await checkout();
  const skill = path.join(directory, '.agents', 'skills', 'fixture');
  const references = path.join(skill, 'references');
  const asset = path.join(skill, 'assets', 'image.png');
  const outside = path.join(directory, 'elsewhere.txt');
  await mkdir(references, { recursive: true });
  await mkdir(path.dirname(asset), { recursive: true });
  await mkdir(path.join(references, 'nested-skill'), { recursive: true });
  await writeFile(
    path.join(skill, 'SKILL.md'),
    '---\nname: fixture\ndescription: >\n  Inspect bounded skill files.\ndisable-model-invocation: true\n---\n# Fixture skill\n',
  );
  await writeFile(path.join(references, 'guide.md'), '# Original\napi_key=remove-this-key\n');
  await writeFile(path.join(references, 'fixture-credentials.json'), '{"key":"private"}');
  await writeFile(path.join(references, 'large.txt'), Buffer.alloc(260 * 1024));
  await writeFile(path.join(references, 'nested-skill', 'SKILL.md'), '# Separate package');
  await writeFile(path.join(references, 'nested-skill', 'inside.txt'), 'separate text');
  await writeFile(asset, Buffer.from([137, 80, 78, 71, 0, 0]));
  await writeFile(outside, 'unrelated text');
  if (process.platform !== 'win32') await symlink(outside, path.join(references, 'outside.txt'));
  for (let index = 0; index < 30; index++) {
    await writeFile(
      path.join(references, `z-sample-${String(index).padStart(2, '0')}.txt`),
      'Bounded',
    );
  }

  const service = new CatalogService({ resolve: async () => context });
  const snapshot = await service.snapshot(global);
  const entry = snapshot.entries.find(
    ({ name, category }) => name === 'fixture' && category === 'skills',
  )!;
  expect(entry.description).toBe('Inspect bounded skill files.');
  expect(entry.restrictions).toEqual(['The skill manifest disables model invocation in Pi.']);
  const request = (supportingFile?: string) =>
    service.detail(snapshot.id, entry.id, supportingFile);
  const parent = await request();
  expect(parent?.entry.supportingFiles).toContain('references/guide.md');
  expect(parent?.entry.supportingFiles).toHaveLength(24);
  expect(parent?.reason).toContain('limit');
  for (const relative of [
    'references/fixture-credentials.json',
    'references/large.txt',
    'references/outside.txt',
    'references/z-sample-29.txt',
    'references/nested-skill/inside.txt',
    '../elsewhere.txt',
    outside,
    'references/../references/guide.md',
  ]) {
    expect(parent?.entry.supportingFiles).not.toContain(relative);
    expect(await request(relative)).toBeNull();
  }
  const canonicalSkill = path.join(
    context.instructions.roots[0]!.workspace.root,
    '.agents',
    'skills',
    'fixture',
  );
  const guide = await request('references/guide.md');
  expect(guide).toMatchObject({
    supportingFile: 'references/guide.md',
    contentStatus: 'available',
    sourceTarget: {
      workspaceId: 'paseo-workspace',
      path: path.join(canonicalSkill, 'references', 'guide.md'),
      lineStart: 1,
    },
  });
  expect(guide?.content).toContain('# Original');
  expect(guide?.content).not.toContain('remove-this-key');
  const image = await request('assets/image.png');
  expect(image).toMatchObject({
    supportingFile: 'assets/image.png',
    contentStatus: 'available',
    sourceTarget: { path: path.join(canonicalSkill, 'assets', 'image.png'), lineStart: 1 },
  });
  expect(image?.content).toBeUndefined();

  await writeFile(path.join(references, 'guide.md'), '# Replacement');
  const changed = await request('references/guide.md');
  expect(changed?.contentStatus).toBe('changed');
  expect(changed?.content).toBeUndefined();
  expect(changed?.sourceTarget).toBeUndefined();
  if (process.platform !== 'win32') {
    await rm(path.join(references, 'guide.md'));
    await symlink(outside, path.join(references, 'guide.md'));
    expect((await request('references/guide.md'))?.contentStatus).toBe('unavailable');
  }

  await writeFile(path.join(skill, 'SKILL.md'), '# New parent');
  const changedParent = await request('assets/image.png');
  expect(changedParent?.contentStatus).toBe('changed');
  expect(changedParent?.sourceTarget).toBeUndefined();
});

test('presents the current authorized scope labels when the inventory cache sees scope changes', async () => {
  const { context } = await checkout();
  let label = 'Fixture workspace';
  const workspaceScope = { kind: 'workspace', workspaceId: 'paseo-workspace' } as const;
  const service = new CatalogService({
    resolve: async () => ({ ...context, scopeOptions: [{ scope: workspaceScope, label }] }),
  });
  const first = await service.snapshot(global);
  expect(first.scopeOptions).toEqual([{ scope: workspaceScope, label }]);
  label = 'Renamed workspace';
  const next = await service.snapshot(global);
  expect(next.id).not.toBe(first.id);
  expect(next.scopeOptions).toEqual([{ scope: workspaceScope, label }]);
});

test('loads the exact retained capture while the authorized session and checkout still match', async () => {
  const { context, file } = await checkout();
  const scope = { kind: 'agent', agentId: 'native-agent' } satisfies CatalogScope;
  let now = 100;
  let contextIdentity = 'first-checkout';
  let live = true;
  const service = new CatalogService({
    now: () => now,
    resolve: async () => ({
      ...context,
      identity: contextIdentity,
      agentId: scope.agentId,
      workspaceId: 'paseo-workspace',
      nativeSessionId: 'native-session',
      agentLive: live,
    }),
  });
  const original = await service.snapshot(scope);
  expect(original.session?.workspaceId).toBe('paseo-workspace');
  live = false;
  now = 10_000;
  await writeFile(file, '# Later source text\n');
  const later = await service.snapshot(scope, true);
  expect(later.id).not.toBe(original.id);
  const retained = await service.retainedSnapshot(scope, original.id);
  expect(retained).toEqual(original);
  retained.entries.splice(0);
  expect((await service.retainedSnapshot(scope, original.id)).entries).toEqual(original.entries);
  await expect(
    service.retainedSnapshot({ kind: 'agent', agentId: 'other' }, original.id),
  ).rejects.toThrow('another scope');
  await expect(service.retainedSnapshot(scope, 'expired')).rejects.toThrow('expired');
  contextIdentity = 'replacement-checkout';
  await expect(service.retainedSnapshot(scope, original.id)).rejects.toThrow(
    'source access changed',
  );
});

test('ties Audit file references to the exact captured Catalog entry and digest, with metadata only', async () => {
  const { context, file } = await checkout();
  const roots = context.instructions.roots.map((root) => ({ ...root, id: 'existing-audit-root' }));
  const inventory = await collectInstructionInventory({ roots });
  const service = new CatalogService({ resolve: async () => context });
  const capture = await service.auditCapture(
    { kind: 'workspace', workspaceId: 'paseo-workspace' },
    { roots, inventory },
  );
  expect(capture.files).toContainEqual({
    entryId: capture.snapshot.entries.find(({ name }) => name === 'AGENTS.md')!.id,
    rootIdentity: roots[0]!.workspace.cacheIdentity,
    rootPath: roots[0]!.workspace.root,
    relative: 'AGENTS.md',
    hash: instructionHash(instruction),
  });
  expect(JSON.stringify(capture)).not.toContain('abcdef-test-secret');
  const changedText = '# Changed after the Audit inventory was read\n';
  await writeFile(file, changedText);
  const changed = await service.auditCapture(
    { kind: 'workspace', workspaceId: 'paseo-workspace' },
    { roots, inventory },
  );
  expect(changed.files.find(({ relative }) => relative === 'AGENTS.md')?.hash).toBe(
    instructionHash(changedText),
  );
  expect(await service.detail(capture.snapshot.id, capture.files[0]!.entryId)).toMatchObject({
    contentStatus: 'changed',
  });
});

codexTest(
  'attributes a disabled Codex skill to an authorized user config path rule only',
  async () => {
    const codexHome = await tempRoot();
    const skillHome = path.join(codexHome, 'skills');
    async function writeSkill(root: string, name: string) {
      const directory = path.join(root, name);
      await mkdir(directory, { recursive: true });
      const file = path.join(directory, 'SKILL.md');
      await writeFile(file, `---\nname: ${name}\n---\n# ${name}\n`);
      return file;
    }
    const disabled = await writeSkill(skillHome, 'declared-disabled');
    const reenabled = await writeSkill(skillHome, 'enabled-by-name');
    const privatePath = await writeSkill(await tempRoot(), 'out-of-scope-private');
    await writeFile(
      path.join(codexHome, 'config.toml'),
      [
        ...[disabled, reenabled, privatePath].map(
          (file) => `[[skills.config]]\npath = ${JSON.stringify(file)}\nenabled = false\n`,
        ),
        '[[skills.config]]\nname = "enabled-by-name"\nenabled = true\n',
      ].join('\n'),
    );
    const environment = { CODEX_HOME: codexHome, HOME: codexHome };
    const service = new CatalogService({
      resolve: async () => ({
        identity: 'fixture',
        workspaces: new Map(),
        instructions: {
          roots: [
            {
              id: 'codex-user-skills',
              kind: 'global',
              workspace: await openRepositoryWorkspace(skillHome),
            },
          ],
          seeds: [],
          unavailable: [],
        },
      }),
      adapters: [
        createCatalogHarnessAdapter({ environment, observations: new CatalogPiObservations() }),
      ],
    });
    const snapshot = await service.snapshot(global);
    const entries = snapshot.entries.filter(({ category }) => category === 'skills');
    expect(entries.map(({ name }) => name).sort()).toEqual([
      'declared-disabled',
      'enabled-by-name',
    ]);
    expect(entries.find(({ name }) => name === 'declared-disabled')?.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          claim: 'configured',
          state: 'excluded',
          freshness: 'current',
          provenance: 'Codex user skill configuration',
        }),
        ...['exposed', 'loaded', 'invoked'].map((claim) =>
          expect.objectContaining({ claim, state: 'unknown' }),
        ),
      ]),
    );
    expect(entries.find(({ name }) => name === 'enabled-by-name')?.observations).not.toContainEqual(
      expect.objectContaining({ claim: 'configured', state: 'excluded' }),
    );
    expect(JSON.stringify(snapshot)).not.toContain(privatePath);
  },
);
