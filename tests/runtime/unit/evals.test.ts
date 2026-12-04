import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EvalRunService } from '../../../runtime/src/evals/service.js';
import { createEvalEngine } from '../../../runtime/src/evals/engine.js';
import { residentGpuModel } from '../../../runtime/src/evals/gpu-admission.js';
import { EVAL_CONTEXT_WINDOW, EVAL_MODEL } from '../../../runtime/src/evals/setup.js';
import {
  EvalStartRequestSchema,
  evaluationCaseCount,
  paseoComparisonArms,
  type PaseoComparisonArm,
  type PaseoComparisonCapture,
} from '../../../runtime/src/evals/contracts.js';
import {
  PASEO_EVAL_READ_ONLY_TOOLS,
  PASEO_EVAL_WRAPPER_STATUS_TOOL,
} from '../../../runtime/src/guidance-api/index.js';
import { comparePaseoManifests } from '../../../runtime/src/evals/instruction-audit.js';
import { evaluatePaseoComparison } from '../../../runtime/src/evals/paseo-comparison.js';
import type { EvaluationResult } from '../../../runtime/src/evals/runner.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { evaluationRoutes } from '../../../runtime/src/integrations/runtime-eval-routes.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';

const roots: string[] = [];
afterEach(async () =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
);
async function stateRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ltcook-evals-test-'));
  roots.push(root);
  return root;
}
async function finish(service: EvalRunService, runId: string) {
  for (let count = 0; count < 100; count++) {
    const value = await service.status(runId);
    // > Terminal summaries precede the final persisted event; wait for both before asserting it.
    if (
      value.summary.status !== 'running' &&
      value.events.some((event) => event.event === `run.${value.summary.status}`)
    )
      return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Agent Evals fake run did not finish');
}

describe('Agent Evals run service', () => {
  test('runs static audit offline and retains the engine startup bundle fingerprint', async () => {
    const root = await stateRoot();
    await mkdir(path.join(root, 'teams', 'fixture-selected'), { recursive: true });
    await writeFile(
      path.join(root, 'teams', 'fixture-selected', 'package.json'),
      JSON.stringify({ name: '@ltcook/team-default-minimal' }),
    );
    const projectRoot = path.resolve(import.meta.dir, '../../..');
    await symlink(
      path.join(projectRoot, 'node_modules'),
      path.join(root, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const bundle = await Bun.build({
      entrypoints: [path.join(projectRoot, 'runtime/src/evals/engine.ts')],
      outdir: path.join(root, 'runtime/dist'),
      naming: 'engine.js',
      target: 'node',
      packages: 'external',
    });
    expect(bundle.success).toBe(true);
    const bundlePath = bundle.outputs[0]!.path;
    const startupHash = createHash('sha256')
      .update(await readFile(bundlePath))
      .digest('hex');
    const compiled = (await import(
      pathToFileURL(bundlePath).href
    )) as typeof import('../../../runtime/src/evals/engine.js');
    await writeFile(path.join(root, 'guide.md'), 'guidance '.repeat(3001));
    await writeFile(
      path.join(root, 'catalog.json'),
      JSON.stringify([{ path: 'guide.md', kind: 'rule', required: true }]),
    );
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.reject(new Error('unexpected network')),
    );
    try {
      const service = new EvalRunService(
        root,
        compiled.createEvalEngine({
          resources: root,
          appRoot: root,
          context: {
            teamSelection: 'fixture-selected',
            guidanceDirectory: root,
            sharedSkillsDirectory: '',
            webConfiguration: {},
            limitations: [],
          },
        }),
      );
      await service.initialize();
      const runId = await service.start({ preset: 'audit', setup: 'current', staticOnly: true });
      const completed = await finish(service, runId);
      expect(completed.summary.status).toBe('completed');
      expect(completed.summary.total).toBe(1);
      expect(service.report(runId).result).toMatchObject({
        results: {
          static: {
            findings: expect.arrayContaining([
              expect.objectContaining({ kind: 'large_resource', source: 'core/guide.md' }),
            ]),
            resources: expect.arrayContaining([
              expect.objectContaining({ name: 'guide.md', loaded: true }),
            ]),
          },
        },
      });
      await writeFile(bundlePath, '// Replacement bundle written while the engine was live.\n');
      const summarizationRun = await service.start({
        preset: 'behavior',
        setup: 'synthetic',
        scenario: 'summarization',
      });
      await finish(service, summarizationRun);
      expect(service.report(summarizationRun).result).toMatchObject({
        results: { summarization: { code: { kind: 'bundle', sha256: startupHash } } },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      await expect(
        service.start({ preset: 'quick', setup: 'current', staticOnly: true }),
      ).rejects.toThrow('staticOnly requires the audit preset');
    } finally {
      fetchSpy.mockRestore();
    }
  });
  test('reports the number of checks in each preset', async () => {
    const service = new EvalRunService(await stateRoot(), async () => ({ result: {}, trace: {} }));
    await service.initialize();
    for (const [preset, total] of [
      ['quick', 2],
      ['audit', 2],
      ['behavior', 4],
      ['bottlenecks', 3],
      ['full', 6],
    ] as const) {
      const runId = await service.start({ preset, setup: 'current' });
      expect((await service.status(runId)).summary.total).toBe(total);
      await finish(service, runId);
    }
  });

  test('API requires user authentication for Agent Evals operations', async () => {
    const service = new EvalRunService(await stateRoot(), async () => ({ result: {}, trace: {} }));
    await service.initialize();
    const socket = createServer();
    await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No test port assigned');
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    const secret = 'test-user-token';
    const api = new RuntimeApi(
      undefined,
      secret,
      `127.0.0.1:${address.port}`,
      new SessionActivation(),
    );
    api.setEval(service);
    const base = await api.listen();
    try {
      const invoke = (token: string, body = '{}') =>
        fetch(`${base}/v1/evals/list`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body,
        });
      expect((await invoke('invalid')).status).toBe(401);
      expect(
        (await invoke(agentBearer(secret, 'agent-1'), '{"nativeAgentId":"agent-1"}')).status,
      ).toBe(403);
      expect((await invoke(secret)).status).toBe(200);
    } finally {
      await api.close();
    }
  });

  test('Current Setup uses the selected registered Leader Team and reports ambiguous CLI workspaces', async () => {
    const root = await stateRoot();
    const observed: Array<{ teamSelection?: string; limitations?: string[] }> = [];
    const service = new EvalRunService(root, async (input) => {
      observed.push({ teamSelection: input.teamSelection, limitations: input.limitations });
      if (observed.length === 3) throw new Error('fixture startup failure');
      return { result: {}, trace: {} };
    });
    await service.initialize();
    const socket = createServer();
    await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No test port assigned');
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    const activation = new SessionActivation();
    const api = new RuntimeApi(
      undefined,
      'test-user-token',
      `127.0.0.1:${address.port}`,
      activation,
    );
    api.setEval(service);
    let workspaceTeamIds: Array<string | null> = ['team-a', 'team-b'];
    api.setRuntime({
      snapshot: () => ({ session: { workspaceRoot: root, teamId: 'team-b' } }),
      listSessions: () => workspaceTeamIds.map((teamId) => ({ teamId })),
      teamCatalog: () => [{ teamId: 'team-b', selection: 'team-b-selection', status: 'installed' }],
    } as never);
    activation.register(root, 'leader-b');
    const base = await api.listen();
    const start = (body: Record<string, unknown>) =>
      fetch(`${base}/v1/evals/start`, {
        method: 'POST',
        headers: { authorization: 'Bearer test-user-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          preset: 'audit',
          setup: 'current',
          staticOnly: true,
          workspaceRoot: root,
          ...body,
        }),
      });
    try {
      let response = await start({ sessionId: 'leader-b' });
      expect(response.status).toBe(200);
      await finish(service, ((await response.json()) as { runId: string }).runId);
      expect(observed[0]?.teamSelection).toBe('team-b-selection');
      response = await start({});
      expect(response.status).toBe(200);
      await finish(service, ((await response.json()) as { runId: string }).runId);
      expect(observed[1]?.teamSelection).toBeUndefined();
      expect(observed[1]?.limitations).toEqual([
        'Multiple Teams have Sessions in this workspace; using the configured runtime Team.',
      ]);
      response = await start({});
      const failedRunId = ((await response.json()) as { runId: string }).runId;
      expect((await finish(service, failedRunId)).summary.status).toBe('failed');
      const restarted = new EvalRunService(root, async () => ({ result: {}, trace: {} }));
      await restarted.initialize();
      expect(restarted.report(failedRunId).summary.limitations).toEqual(observed[1]?.limitations);
      expect((await start({ sessionId: 'unregistered' })).status).not.toBe(200);
      expect(
        (await start({ sessionId: 'leader-b', workspaceRoot: path.dirname(root) })).status,
      ).not.toBe(200);
      expect((await start({ sessionId: 'leader-b', setup: 'synthetic' })).status).not.toBe(200);
      workspaceTeamIds = ['team-b', null];
      response = await start({});
      expect(response.status).toBe(200);
      await finish(service, ((await response.json()) as { runId: string }).runId);
      expect(observed).toHaveLength(4);
      expect(observed[3]?.limitations).toBeUndefined();
    } finally {
      await api.close();
    }
  });

  test('persists actual progress and reports; limits concurrency and allows deletion', async () => {
    const service = new EvalRunService(await stateRoot(), async ({ progress }) => {
      progress({ event: 'suite.started', suite: 'fixture', completed: 0, total: 1 });
      progress({
        event: 'case.completed',
        suite: 'fixture',
        case: 'fixed',
        completed: 1,
        total: 1,
      });
      return { result: { passed: true, prompt: 'must not persist' }, trace: { spans: 1 } };
    });
    await service.initialize();
    const runId = await service.start({ preset: 'quick', setup: 'current' });
    await expect(service.start({ preset: 'quick', setup: 'current' })).rejects.toThrow(
      'already active',
    );
    const completed = await finish(service, runId);
    expect(completed.summary.status).toBe('completed');
    expect(completed.events.map(({ event }) => event)).toEqual([
      'run.started',
      'suite.started',
      'case.completed',
      'run.completed',
    ]);
    expect(service.report(runId).result).toEqual({ passed: true });
    await service.delete(runId);
    expect(service.list()).toHaveLength(0);
  });

  test('cancels a running run and marks unfinished persisted runs interrupted on restart', async () => {
    const root = await stateRoot();
    let release!: () => void;
    const service = new EvalRunService(root, async ({ signal }) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      signal.throwIfAborted();
      return { result: {}, trace: {} };
    });
    await service.initialize();
    const runId = await service.start({ preset: 'quick', setup: 'current' });
    const cancelled = await service.cancel(runId);
    expect(cancelled.status).toBe('cancelled');
    release();

    const second = await service.start({ preset: 'quick', setup: 'current' });
    const restarted = new EvalRunService(root, async () => ({ result: {}, trace: {} }));
    await restarted.initialize();
    expect(restarted.list().find(({ runId: id }) => id === second)?.status).toBe('interrupted');
  });
});

test('Synthetic Setup attempts authorized hosted preparation when local GPU inference is unusable', async () => {
  const root = await stateRoot();
  const hosted: AbortSignal[] = [];
  const engine = createEvalEngine({
    resources: root,
    gpuModel: async () => undefined,
    async prepareHostedRelay(signal) {
      hosted.push(signal);
      throw new Error('No authorized hosted sign-in is available.');
    },
  });
  const signal = new AbortController().signal;
  const counts: number[] = [];
  const output = await engine({
    preset: 'behavior',
    setup: 'synthetic',
    staticOnly: false,
    runDirectory: root,
    signal,
    progress: ({ total }) => {
      if (total !== undefined) counts.push(total);
    },
  });
  expect(hosted).toEqual([signal]);
  expect(output.pending).toBe(true);
  expect(output.result).toMatchObject({
    results: {
      summarization: { deferred: true },
      behavior: { pending: true, reason: 'No authorized hosted sign-in is available.' },
    },
  });
  expect(counts.at(-1)).toBe(evaluationCaseCount({ preset: 'behavior', setup: 'synthetic' }) - 1);
});

test('Current Setup leaves unavailable workspace inference pending without opening the hosted route', async () => {
  const root = await stateRoot();
  const engine = createEvalEngine({
    resources: root,
    gpuModel: async () => undefined,
    async prepareHostedRelay() {
      throw new Error('Current workspace data must not start this hosted route');
    },
    context: {
      teamSelection: 'default-minimal',
      guidanceDirectory: '',
      sharedSkillsDirectory: '',
      webConfiguration: {},
      limitations: [],
    },
  });
  const output = await engine({
    preset: 'behavior',
    scenario: 'read-only',
    setup: 'current',
    staticOnly: false,
    runDirectory: root,
    signal: new AbortController().signal,
    progress: () => {},
  });
  expect(output.pending).toBe(true);
  expect(output.result).toMatchObject({
    results: { behavior: { pending: true, reason: expect.stringContaining('workspace') } },
  });
  expect(JSON.stringify(output.result)).not.toContain('Current workspace data must not start');
});

test('GPU readiness requires the selected model at the requested context with actual VRAM', async () => {
  const gpuModel = {
    name: EVAL_MODEL,
    digest: 'target-digest',
    size_vram: 100,
    context_length: EVAL_CONTEXT_WINDOW,
  };
  const fetchSpy = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ models: [gpuModel] }))
    .mockResolvedValueOnce(Response.json({ modelfile: `PARAMETER num_ctx ${EVAL_CONTEXT_WINDOW}` }))
    .mockResolvedValueOnce(
      Response.json({
        models: [
          { ...gpuModel, size_vram: 0 },
          { ...gpuModel, name: 'other-model' },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({ models: [{ ...gpuModel, context_length: 8192 }] }));
  try {
    const ready = () =>
      residentGpuModel(
        'http://127.0.0.1:11434',
        EVAL_MODEL,
        new AbortController().signal,
        EVAL_CONTEXT_WINDOW,
        async () => ({ devices: [] }),
      );
    await expect(ready()).resolves.toBe(gpuModel.digest);
    await expect(ready()).resolves.toBeUndefined();
    await expect(ready()).resolves.toBeUndefined();
    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:11434/api/ps',
      'http://127.0.0.1:11434/api/show',
      'http://127.0.0.1:11434/api/ps',
      'http://127.0.0.1:11434/api/ps',
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});

test('Current Setup preserves allowed caller overrides while rejecting credentials and Session mismatches', async () => {
  const root = await stateRoot();
  const observed: Array<{ teamSelection?: string; environmentOverrides?: unknown }> = [];
  const service = new EvalRunService(root, async (input) => {
    observed.push({
      teamSelection: input.teamSelection,
      environmentOverrides: input.environmentOverrides,
    });
    return { result: {}, trace: {} };
  });
  await service.initialize();
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('No test port assigned');
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const activation = new SessionActivation();
  const api = new RuntimeApi(undefined, 'user-secret', `127.0.0.1:${address.port}`, activation);
  api.setEval(service);
  api.setRuntime({
    snapshot: () => ({ session: { workspaceRoot: root, teamId: 'team-b' } }),
    listSessions: () => [],
    teamCatalog: () => [
      { teamId: 'team-a', selection: 'team-a-selection', status: 'installed' },
      { teamId: 'team-b', selection: 'team-b-selection', status: 'installed' },
    ],
  } as never);
  activation.register(root, 'leader-b');
  const base = await api.listen();
  const start = (body: Record<string, unknown>, token = 'user-secret') =>
    fetch(`${base}/v1/evals/start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        preset: 'audit',
        setup: 'current',
        staticOnly: true,
        workspaceRoot: root,
        ...body,
      }),
    });
  try {
    const overrides = {
      LTCOOK_TEAM: 'team-a-selection',
      LTCOOK_SEARXNG_URL: 'http://127.0.0.1:8123',
    };
    const response = await start({ environmentOverrides: overrides });
    expect(response.status).toBe(200);
    const id = ((await response.json()) as { runId: string }).runId;
    await finish(service, id);
    expect(observed).toEqual([
      { teamSelection: 'team-a-selection', environmentOverrides: overrides },
    ]);
    expect(JSON.stringify(service.report(id))).not.toContain('8123');
    const matching = await start({
      sessionId: 'leader-b',
      environmentOverrides: { LTCOOK_TEAM: 'team-b' },
    });
    expect(matching.status).toBe(200);
    await finish(service, ((await matching.json()) as { runId: string }).runId);
    expect(observed[1]?.teamSelection).toBe('team-b');
    expect((await start({ environmentOverrides: { OPENAI_API_KEY: 'not-allowed' } })).status).toBe(
      400,
    );
    expect((await start({ environmentOverrides: { LTCOOK_TEAM: 'missing' } })).status).toBe(400);
    expect((await start({ sessionId: 'leader-b', environmentOverrides: overrides })).status).toBe(
      409,
    );
    expect((await start({ environmentOverrides: overrides }, 'wrong-token')).status).toBe(401);
    expect(observed).toHaveLength(2);
  } finally {
    await api.close();
    await service.close();
  }
});

function comparisonCapture(
  arm: PaseoComparisonArm,
  mode: PaseoComparisonCapture['mode'] = 'capture',
): PaseoComparisonCapture {
  const actors = ['leader', 'member', 'ordinary-pi'] as const;
  const phases = ['fresh', 'resumed'] as const;
  return {
    arm,
    mode,
    manifests: actors.flatMap((actor) =>
      phases.map((phase) => {
        const managed = actor !== 'ordinary-pi';
        const tools = ['read', ...(managed ? ['ltcook_team'] : [])];
        if (arm === 'B' || arm === 'C') tools.push(...PASEO_EVAL_READ_ONLY_TOOLS);
        if (arm === 'D' && managed) tools.push(PASEO_EVAL_WRAPPER_STATUS_TOOL);
        return {
          actor,
          phase,
          agentId: `private-${arm}-${actor}`,
          harness: managed ? 'managed' : 'ordinary-pi',
          ...(managed ? { memberKey: actor } : {}),
          stage: 'request',
          promptSha256: 'digest',
          ...(arm === 'C' ? { educationSha256: 'paseo-excerpt-digest' } : {}),
          tools: tools.map((name) => ({
            name,
            description: `Description of ${name}`,
            schema: { type: 'object', properties: { prompt: { type: 'string' } } },
          })),
          registeredTools: tools,
          permissions: { projectTrusted: true, managed },
          skills: [{ name: 'paseo', scope: 'user', explicitOnly: false }],
          rules: [{ name: 'delegation', scope: 'team', sha256: 'rule-digest' }],
        };
      }),
    ),
    observations: (arm === 'B'
      ? ['native-agent-status']
      : arm === 'D'
        ? ['scoped-agent-status', 'wrapper-cleanup']
        : []
    ).map((id) => ({ id, verdict: 'passed', detail: 'Confirmed in the test fixture.' })),
  };
}

function comparisonResult(
  arm: PaseoComparisonArm,
  mode: PaseoComparisonCapture['mode'],
): EvaluationResult {
  return {
    success: true,
    elapsedMs: 17,
    toolCalls: 2,
    instructions: { resources: [] },
    trace: { traceEvents: [{ name: 'model.fixture', ts: 2, ph: 'X', dur: 2_000 }] },
    comparison: comparisonCapture(arm, mode),
  };
}

describe('Paseo tool and education comparison', () => {
  test('qualifies native catalogs separately from an existing baseline Paseo skill', () => {
    const baseline = Object.fromEntries(
      paseoComparisonArms.map((arm) => [arm, comparisonCapture(arm)]),
    );
    const audit = comparePaseoManifests(baseline);
    expect(audit.qualification).toBe('passed');
    expect(audit.references.C).toHaveLength(6);
    expect(audit.findings).toContainEqual(expect.objectContaining({ kind: 'potential-conflict' }));

    baseline.C!.manifests[0]!.tools[0]!.description = 'Modified definition';
    expect(comparePaseoManifests(baseline)).toMatchObject({
      qualification: 'failed',
      findings: expect.arrayContaining([
        expect.objectContaining({
          arm: 'C',
          kind: 'control',
          detail: 'B and C have different effective tool catalogs.',
        }),
      ]),
    });
    baseline.C = comparisonCapture('C');
    baseline.C.manifests[1]!.tools.push({
      name: 'mcp__paseo__future_mutation',
      description: '',
      schema: {},
    });
    expect(comparePaseoManifests(baseline)).toMatchObject({
      qualification: 'failed',
      findings: expect.arrayContaining([
        expect.objectContaining({ arm: 'C', context: 'leader:resumed', kind: 'control' }),
      ]),
    });
    baseline.C = comparisonCapture('C');
    baseline.C.manifests = baseline.C.manifests.filter(
      ({ actor, phase }) => actor !== 'ordinary-pi' || phase !== 'resumed',
    );
    expect(comparePaseoManifests(baseline)).toMatchObject({
      qualification: 'blocked',
      findings: expect.arrayContaining([
        expect.objectContaining({ arm: 'C', context: 'ordinary-pi:resumed', kind: 'coverage' }),
      ]),
    });
  });

  test('uses the same measured executions and enforces the fixed A/B/C hosted cap', async () => {
    const calls: string[] = [];
    const checkpoints: number[] = [];
    const traceEvents: unknown[] = [];
    const profile = { provider: 'openai-codex', model: 'gpt-6-luna', reasoning: 'high' };
    const report = await evaluatePaseoComparison({
      deterministicOnly: false,
      signal: new AbortController().signal,
      traceEvents,
      progress() {},
      checkpoint: async ({ hostedAttempts }) => {
        checkpoints.push(hostedAttempts);
      },
      prepareHosted: async () => {
        calls.push('prepare');
        return profile;
      },
      async run({ arm, mode, timeoutMs, hosted, expectedManifests }) {
        calls.push(`${mode}:${arm}`);
        expect(timeoutMs).toBe(120_000);
        if (mode === 'hosted') {
          expect(hosted).toBe(profile);
          expect(expectedManifests).toHaveLength(6);
          expect(checkpoints.at(-1)).toBe(['A', 'B', 'C'].indexOf(arm) + 1);
        }
        const result = comparisonResult(arm, mode);
        if (arm === 'B' && mode === 'hosted')
          return { ...result, success: false, failureCategory: 'inference' };
        return result;
      },
    });
    expect(calls).toEqual([
      'capture:A',
      'capture:B',
      'capture:C',
      'capture:D',
      'prepare',
      'hosted:A',
      'hosted:B',
      'hosted:C',
    ]);
    expect(report).toMatchObject({
      liveStatus: 'pending',
      verdict: 'blocked',
      hostedAttempts: 3,
      hostedModel: profile,
      arms: { A: { behavior: { timings: { model: 2 } } } },
    });
    expect(traceEvents).toHaveLength(3);
    expect(report.arms.D?.behavior).toBeUndefined();
    expect(report.arms.A?.audit?.manifests[0]?.tools[0]?.schemaJson).toContain('"prompt"');
    expect(report.arms.A?.audit?.manifests[0]).not.toHaveProperty('agentId');
  });

  test('keeps the hosted provider untouched if any live-arm catalog is unqualified', async () => {
    const report = await evaluatePaseoComparison({
      deterministicOnly: false,
      signal: new AbortController().signal,
      traceEvents: [],
      progress() {},
      checkpoint: async () => {},
      prepareHosted: async () => {
        throw new Error('Unexpected hosted preparation');
      },
      async run({ arm, mode }) {
        const result = comparisonResult(arm, mode);
        if (arm === 'C') result.comparison!.manifests[1]!.educationSha256 = undefined;
        return result;
      },
    });
    expect(report).toMatchObject({ verdict: 'failed', liveStatus: 'pending', hostedAttempts: 0 });
    expect(report.hostedModel).toBeUndefined();
    expect(report.limitations.join(' ')).not.toContain('Unexpected hosted preparation');
  });

  test('defaults to model-free and restores real partial progress from the existing service', async () => {
    const root = await stateRoot();
    const service = new EvalRunService(
      root,
      async ({ deterministicOnly, progress, checkpoint }) => {
        expect(deterministicOnly).toBe(true);
        progress({
          event: 'case.completed',
          suite: 'paseo-instruction-audit',
          case: 'A',
          completed: 1,
        });
        const output = {
          result: { results: { 'paseo-comparison': { hostedAttempts: 0 } } },
          trace: { traceEvents: [] },
          metadata: { paseoComparisonQualification: 'blocked' as const },
        };
        await checkpoint?.(output);
        return output;
      },
    );
    await service.initialize();
    const id = await service.start({ preset: 'paseo-comparison' });
    expect((await finish(service, id)).summary).toMatchObject({
      completed: 1,
      total: 4,
      paseoComparisonQualification: 'blocked',
    });
    const restarted = new EvalRunService(root, async () => {
      throw new Error('Unexpected execution');
    });
    await restarted.initialize();
    expect(restarted.report(id)).toMatchObject({
      summary: { completed: 1, total: 4, paseoComparisonQualification: 'blocked' },
      result: { results: { 'paseo-comparison': { hostedAttempts: 0 } } },
    });

    for (const unrelated of [
      { repetitions: 2 },
      { staticOnly: true },
      { scenario: 'read-only' },
      { environmentOverrides: {} },
    ]) {
      expect(
        EvalStartRequestSchema.safeParse({ preset: 'paseo-comparison', ...unrelated }).success,
      ).toBe(false);
    }
  });
});

test('disabled local inference leaves explicitly local qualification pending without probing or preparing', async () => {
  const root = await stateRoot();
  const fail = async () => {
    throw new Error('Unexpected local or hosted operation');
  };
  const engine = createEvalEngine({
    resources: root,
    localInferenceEnabled: false,
    gpuModel: fail,
    prepareModel: fail,
    prepareHostedRelay: fail,
  });
  const result = await engine({
    preset: 'behavior',
    scenario: 'summarization',
    setup: 'current',
    staticOnly: false,
    signal: new AbortController().signal,
    runDirectory: root,
    progress: () => {},
  });
  expect(result.pending).toBe(true);
  expect(result.result).toMatchObject({
    results: { summarization: { deferred: true } },
  });
});

test('the implicit hosted default discards workspace context before starting the run', async () => {
  const prior = process.env.LTCOOK_INTERNAL_LOCAL_INFERENCE;
  process.env.LTCOOK_INTERNAL_LOCAL_INFERENCE = JSON.stringify({
    requested: 'off',
    enabled: false,
    source: 'fixture',
    reason: 'disabled',
  });
  const called = Promise.withResolvers<{ setup: string; workspaceRoot?: string }>();
  const service = new EvalRunService(await stateRoot(), async (input) => {
    called.resolve(input);
    return { result: {}, trace: {} };
  });
  await service.initialize();
  try {
    const { runId } = await evaluationRoutes['/v1/evals/start'](
      { preset: 'behavior', workspaceRoot: '/private-fixture', sessionId: 'private-session' },
      { evaluations: service, runtime: undefined, registeredWorkspace: () => undefined },
    );
    const run = await called.promise;
    expect(run.setup).toBe('synthetic');
    expect(run.workspaceRoot).toBeUndefined();
    await finish(service, runId);
  } finally {
    if (prior === undefined) delete process.env.LTCOOK_INTERNAL_LOCAL_INFERENCE;
    else process.env.LTCOOK_INTERNAL_LOCAL_INFERENCE = prior;
  }
});

test('GPU readiness recognizes the canonical tag after preparing an untagged model', async () => {
  const name = 'summary-fixture:latest';
  const fetchSpy = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ models: [] }))
    .mockResolvedValueOnce(Response.json({ models: [{ name }] }))
    .mockResolvedValueOnce(Response.json({ modelfile: 'fixture' }))
    .mockResolvedValueOnce(Response.json({ done: true }))
    .mockResolvedValueOnce(
      Response.json({ models: [{ name, digest: 'resident-fixture', size_vram: 100 }] }),
    );
  try {
    const prepare = async (_endpoint: string, model: string) => {
      expect(model).toBe('summary-fixture');
    };
    await expect(
      residentGpuModel(
        'http://127.0.0.1:11434',
        'summary-fixture',
        new AbortController().signal,
        undefined,
        async () => ({ devices: [{ id: 'fixture', label: 'Fixture GPU' }] }),
        prepare,
      ),
    ).resolves.toBe('resident-fixture');
  } finally {
    fetchSpy.mockRestore();
  }
});
