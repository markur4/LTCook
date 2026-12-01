import { expect, test } from 'bun:test';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startBugScan } from '../../../runtime/src/services/bugscan-integration.js';
import {
  BugScanService,
  type BugScanRequest,
  type BugScanState,
} from '../../../runtime/src/services/bugscan.js';

const now = Date.parse('2026-11-20T12:00:00Z');
const build = `deployment:${'a'.repeat(64)}`;
const first = 'workspace-one';
const second = 'workspace-two';

function event(operationId: string, fields: Readonly<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    eventId: `record-${operationId}`,
    operationId,
    timestamp: new Date(now).toISOString(),
    code: 'repository-index.retrying',
    component: 'repository-index',
    outcome: 'failure',
    severity: 'warn',
    buildIdentity: build,
    ...fields,
  });
}

function answer(request: BugScanRequest) {
  const groups = request.role === 'investigator' ? request.groups.slice(0, 1) : request.groups;
  return {
    findings: [
      {
        groupIds: groups.map(({ id }) => id),
        confidence: 'demonstrated',
        violatedExpectation: 'Refresh should publish a generation.',
        mechanism: 'The worker exits before publication.',
        cause: 'The builder rejects the current format.',
        contributingConditions: ['A refresh started while artifacts were being staged.'],
        evidence: ['No output was available at the publication step.'],
        remedy: {
          kind: 'proper-fix',
          description: 'Reject a partial artifact before refresh starts.',
          acceptanceCriteria: ['Valid generation publishes with a fully staged artifact.'],
        },
        technicalDebt: [
          {
            problem: 'The artifact store has no consistency signal.',
            decision: 'deferred',
            rationale: 'The immediate change can validate the required files.',
          },
        ],
      },
    ],
  };
}

async function withLog(check: (logPath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-bugscan-'));
  try {
    await check(path.join(directory, 'diagnostics.jsonl'));
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await Bun.sleep(2);
  }
  throw new Error('The hunt did not reach its expected state.');
}

test('persists the read position and counts distinct warning operations across a restart', () =>
  withLog(async (logPath) => {
    let state: BugScanState | undefined;
    let calls = 0;
    const candidate = 'd'.repeat(40);
    const candidates: (string | undefined)[] = [];
    const create = () =>
      new BugScanService({
        logPath,
        load: () => state,
        save: (value) => {
          state = value;
        },
        scopeFor: () => first,
        resolveSource: async (_build, _scope, _signal, revision) => {
          candidates.push(revision);
          return 'c'.repeat(40);
        },
        investigate: async (request) => {
          calls++;
          return answer(request);
        },
        canStartAutomatic: () => true,
        now: () => now,
      });
    const prefix = event('distinct-3');
    const previousBuild = event('distinct-2', { buildIdentity: `deployment:${'b'.repeat(64)}` });
    const currentBuild = event('distinct-1', { sourceRevision: candidate });
    await appendFile(
      logPath,
      `${currentBuild}\n${currentBuild}\n${previousBuild}\n${prefix.slice(0, 17)}`,
    );
    const prior = create();
    await prior.ingest();
    expect(prior.list()).toHaveLength(0);
    expect(state?.pending).toHaveLength(2);
    expect(state?.cursor?.offset).toBeGreaterThan(0);
    await prior.close();

    await appendFile(logPath, `${prefix.slice(17)}\n`);
    const resumed = create();
    try {
      await resumed.ingest();
      await eventually(() => resumed.list()[0]?.status === 'completed');
      const hunt = resumed.list()[0];
      expect(hunt?.groups.map((group) => group.evidence.length)).toEqual([2, 1]);
      expect(hunt?.groups[0]?.sourceRevision).toBe('c'.repeat(40));
      expect(candidates).toEqual([candidate, undefined]);
      expect(hunt?.findings[0]?.technicalDebt).toMatchObject([{ decision: 'deferred' }]);
      expect(calls).toBe(1);
      await appendFile(logPath, `${event('distinct-1')}\n`);
      await resumed.ingest();
      expect(resumed.list()).toHaveLength(1);
      expect(state?.pending).toHaveLength(0);
    } finally {
      await resumed.close();
    }
  }));

test('a single stall starts a hunt and known dependency, test and recursive events are filtered', () =>
  withLog(async (logPath) => {
    let request: BugScanRequest | undefined;
    const service = new BugScanService({
      logPath,
      load: () => undefined,
      save: () => {},
      scopeFor: () => first,
      resolveSource: async () => undefined,
      investigate: async (input) => {
        request = input;
        return answer(input);
      },
      canStartAutomatic: () => true,
      now: () => now,
    });
    try {
      await appendFile(
        logPath,
        [
          event('known-dependency', { severity: 'critical', context: { dependencyOutage: true } }),
          event('test-fixture', { severity: 'critical', context: { deliberateFailure: true } }),
          event('recursive-error', { severity: 'critical', component: 'bughunter' }),
          event('stalled', {
            message: 'Authorization: Bearer seeded-secret',
            code: 'repository-index.stalled',
            severity: 'error',
            outcome: 'incomplete',
          }),
          '',
        ].join('\n'),
      );
      await service.ingest();
      await eventually(() => service.list()[0]?.status === 'blocked');
      expect(request?.groups[0]?.evidence.map((item) => item.operationId)).toEqual(['stalled']);
      expect(JSON.stringify(request)).not.toContain('seeded-secret');
      expect(service.list()[0]?.findings[0]).toMatchObject({ confidence: 'hypothesis' });
      expect(service.list()[0]?.findings[0]?.remedy).toBeUndefined();
    } finally {
      await service.close();
    }
  }));

test('the native bridge sends one investigation per assigned group and includes sibling context', () =>
  withLog(async (logPath) => {
    const nativeRequests: (BugScanRequest & { relatedGroups?: BugScanRequest['groups'] })[] = [];
    const { service, scope } = await startBugScan({
      stateDirectory: path.dirname(logPath),
      logPath,
      runtime: {
        bugScanRecords: () => ({ load: () => undefined, save: () => {} }),
        async investigateBugScan(input) {
          const request = input.evidence as (typeof nativeRequests)[number];
          nativeRequests.push(request);
          return {
            summary: 'Investigation reported.',
            evidence: JSON.stringify(answer(request)),
            outcome: 'success',
          };
        },
      },
    });
    try {
      const records = ['a', 'b', 'c'].map((fingerprint) =>
        event(fingerprint, {
          timestamp: new Date().toISOString(),
          component: 'runtime',
          code: 'runtime.failure',
          buildIdentity: `deployment:${fingerprint.repeat(64)}`,
        }),
      );
      await appendFile(logPath, `${records.join('\n')}\n`);
      await service.trigger(scope);
      await eventually(() => service.list()[0]?.status === 'blocked');
      const investigator = nativeRequests.filter((request) => request.role === 'investigator');
      expect(investigator).toHaveLength(3);
      expect(investigator.map((request) => request.groups.length)).toEqual([1, 1, 1]);
      expect(investigator.map((request) => request.relatedGroups?.length)).toEqual([2, 2, 2]);
      expect(new Set(investigator.map((request) => request.groups[0]?.id)).size).toBe(3);
      expect(nativeRequests.at(-1)?.phase).toBe('consolidate');
      expect(service.list()[0]?.findings[0]?.groupIds).toHaveLength(3);
    } finally {
      await service.close();
    }
  }));

test('a paused hunt releases capacity and a later manual investigation can proceed', () =>
  withLog(async (logPath) => {
    let firstRequestCount = 0;
    const service = new BugScanService({
      logPath,
      load: () => undefined,
      save: () => {},
      scopeFor: (item) => (item.operationId === 'first' ? first : second),
      resolveSource: async () => 'f'.repeat(40),
      investigate: async (request, signal) => {
        if (request.scope === first && ++firstRequestCount === 1) {
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          );
        }
        return answer(request);
      },
      now: () => now,
    });
    try {
      await appendFile(logPath, `${event('first')}\n${event('second')}\n`);
      await service.trigger(first);
      await eventually(() => firstRequestCount === 1);
      service.pause(first);
      await service.trigger(second);
      await eventually(() =>
        service.list().some((item) => item.scope === second && item.status === 'completed'),
      );
      const paused = service.list().find((item) => item.scope === first);
      expect(paused?.status).toBe('paused');
      if (!paused) throw new Error('The original hunt should still exist.');
      service.resume(paused.id);
      await eventually(() =>
        service.list().some((item) => item.id === paused.id && item.status === 'completed'),
      );
      expect(firstRequestCount).toBe(2);
    } finally {
      await service.close();
    }
  }));

test('more than two groups delegate in bounded waves before the Coordinator consolidates', () =>
  withLog(async (logPath) => {
    let workers = 0;
    let peakWorkers = 0;
    const requests: BugScanRequest[] = [];
    const service = new BugScanService({
      logPath,
      load: () => undefined,
      save: () => {},
      scopeFor: () => first,
      resolveSource: async () => 'f'.repeat(40),
      investigate: async (request) => {
        requests.push(request);
        if (request.role === 'investigator') {
          peakWorkers = Math.max(peakWorkers, ++workers);
          await Bun.sleep(5);
          workers--;
        }
        return answer(request);
      },
      maxConcurrentAgents: 2,
      now: () => now,
    });
    try {
      await appendFile(
        logPath,
        ['runtime', 'router', 'pi']
          .map((component) => event(component, { component, code: `${component}.failure` }))
          .join('\n') + '\n',
      );
      await service.trigger(first);
      await eventually(() => service.list()[0]?.status === 'completed');
      expect(peakWorkers).toBe(2);
      expect(requests.map((request) => request.role)).toEqual([
        'investigator',
        'investigator',
        'investigator',
        'coordinator',
      ]);
      expect(requests.at(-1)?.findings).toHaveLength(3);
      expect(service.list()[0]?.findings[0]?.groupIds).toHaveLength(3);
    } finally {
      await service.close();
    }
  }));

test('an investigation failure releases later work and preserves the generic report', () =>
  withLog(async (logPath) => {
    const service = new BugScanService({
      logPath,
      load: () => undefined,
      save: () => {},
      scopeFor: (item) => (item.operationId === 'first' ? first : second),
      resolveSource: async () => 'f'.repeat(40),
      investigate: async (request) => {
        if (request.phase === 'failure-report')
          return { summary: 'Review the model availability.' };
        if (request.scope === first) throw new Error('Provider unavailable.');
        return answer(request);
      },
      now: () => now,
    });
    try {
      await appendFile(logPath, `${event('first')}\n${event('second')}\n`);
      await service.trigger(first);
      await service.trigger(second);
      await eventually(() =>
        service.list().some((item) => item.scope === second && item.status === 'completed'),
      );
      expect(service.list().find((item) => item.scope === first)).toMatchObject({
        status: 'failed',
        failure: 'Provider unavailable.',
        failureReport: 'Review the model availability.',
      });
    } finally {
      await service.close();
    }
  }));

function paseoTimeout(operationId: string, at: number, fields = {}): string {
  return event(operationId, {
    component: 'paseo',
    source: 'paseo',
    code: 'paseo.timeline.timeout',
    operation: 'fetch_agent_timeline_request',
    timestamp: new Date(at).toISOString(),
    durationMs: 30_000,
    context: { progressDeadlineMs: 30_000 },
    ...fields,
  });
}

test.each(['before', 'after'] as const)(
  'recovers qualification and cursor together after interruption %s checkpoint persistence',
  (interrupt) =>
    withLog(async (logPath) => {
      let stored: BugScanState | undefined;
      let fail = false;
      let time = now;
      const create = () =>
        new BugScanService({
          logPath,
          load: () => stored,
          save(value) {
            const interrupted = fail && value.hunts.some(({ status }) => status === 'queued');
            if (interrupted && interrupt === 'before') throw new Error('Interrupted before save');
            stored = value;
            if (interrupted) throw new Error('Interrupted after save');
          },
          scopeFor: () => first,
          resolveSource: async () => undefined,
          investigate: async () => {
            throw new Error('Unexpected investigation');
          },
          canStartAutomatic: () => true,
          requestAdmission: () => {},
          now: () => time,
        });
      let service = create();
      await appendFile(
        logPath,
        ['one', 'two'].map((id) => paseoTimeout(id, time)).join('\n') + '\n',
      );
      await service.ingest();
      const oldCursor = stored?.cursor?.offset ?? 0;
      await appendFile(logPath, paseoTimeout('three', time) + '\n');
      fail = true;
      await expect(service.ingest()).rejects.toThrow('Interrupted');
      expect(service.diagnostics(first).intake).toBe('error');
      const savedHunt = stored?.hunts[0]?.id;
      expect(stored?.cursor?.offset === oldCursor).toBe(interrupt === 'before');
      expect(Boolean(savedHunt)).toBe(interrupt === 'after');

      await service.close();
      fail = false;
      time += 31 * 60_000;
      service = create();
      try {
        await service.ingest();
        expect(service.list()).toHaveLength(1);
        expect(
          service.list()[0]?.groups[0]?.evidence.map(({ operationId }) => operationId),
        ).toEqual(['one', 'two', 'three']);
        if (savedHunt) expect(service.list()[0]?.id).toBe(savedHunt);
        await service.ingest();
        expect(service.list()).toHaveLength(1);
      } finally {
        await service.close();
      }
    }),
);

test('independent qualifications survive an active hunt and manual investigations get continued failures', () =>
  withLog(async (logPath) => {
    let time = now;
    let stored: BugScanState | undefined;
    let eligible = false;
    let admissionRequests = 0;
    let activeId: string | undefined;
    let failActive: (() => void) | undefined;
    let sourceReads = 0;
    const requests: BugScanRequest[] = [];
    const create = () =>
      new BugScanService({
        logPath,
        load: () => stored,
        save: (value) => {
          stored = value;
        },
        scopeFor: () => first,
        canStartAutomatic: () => true,
        canStartHunt: () => eligible,
        requestAdmission: () => {
          admissionRequests++;
        },
        now: () => time,
        resolveSource: async () => {
          sourceReads++;
          return 'c'.repeat(40);
        },
        async investigate(request) {
          if (request.phase === 'failure-report') return { summary: 'Follow-up needed.' };
          requests.push(request);
          if (request.huntId === activeId)
            await new Promise<void>((_resolve, reject) => {
              failActive = () => reject(new Error('Investigation did not complete.'));
            });
          return answer(request);
        },
      });
    const record = async (ids: string[], fields = {}) =>
      appendFile(logPath, ids.map((id) => paseoTimeout(id, time, fields)).join('\n') + '\n');
    let service = create();
    try {
      expect(service.diagnostics(first).intake).toBe('waiting');
      await record(['first', 'second', 'third'], { sourceRevision: 'd'.repeat(40) });
      await service.ingest();
      const started = service.list()[0];
      expect(started?.status).toBe('queued');
      expect(admissionRequests).toBe(1);
      expect(service.admit()).toBe(false);
      expect(requests).toHaveLength(0);
      if (!started) throw new Error('Expected initial qualification');
      activeId = started.id;
      eligible = true;
      expect(service.admit()).toBe(true);
      await eventually(() => failActive !== undefined);
      time += 20 * 60_000;
      await record(['continued-1', 'continued-2', 'continued-3']);
      await record(['independent-1', 'independent-2', 'independent-3'], {
        buildIdentity: `deployment:${'b'.repeat(64)}`,
      });
      await record(['normal-reply'], {
        code: 'paseo.timeline.slow',
        severity: 'warn',
        outcome: 'success',
      });
      await service.ingest();
      const queuedId = service.list()[1]?.id;
      expect(service.list().map(({ status }) => status)).toEqual(['running', 'queued']);
      expect(service.list()[0]?.groups[0]?.evidence.map(({ operationId }) => operationId)).toEqual([
        'first',
        'second',
        'third',
      ]);
      expect(service.list()[0]?.groups[0]?.sourceRevision).toBeUndefined();
      expect(sourceReads).toBe(0);
      failActive?.();
      await eventually(() => service.list()[0]?.status === 'failed');
      expect(service.diagnostics(first).findings).toContainEqual(
        expect.objectContaining({
          code: 'paseo.timeline.timeout',
          huntId: activeId,
          status: 'open',
          count: 6,
        }),
      );
      time += 31 * 60_000;
      await service.close();
      service = create();
      await service.ingest();
      expect(service.list()[1]).toMatchObject({ id: queuedId, status: 'queued' });
      expect(service.list()[1]?.groups[0]?.evidence).toHaveLength(3);
      await service.trigger(first);
      expect(service.list()[1]?.automatic).toBe(false);
      expect(
        service
          .list()[1]
          ?.groups.flatMap(({ evidence }) => evidence.map(({ operationId }) => operationId)),
      ).toEqual([
        'independent-1',
        'independent-2',
        'independent-3',
        'continued-1',
        'continued-2',
        'continued-3',
      ]);
    } finally {
      failActive?.();
      await service.close();
    }
  }));

test('a queued automatic hunt keeps its qualifying and newest failures under the evidence cap', () =>
  withLog(async (logPath) => {
    const service = new BugScanService({
      logPath,
      load: () => undefined,
      save: () => {},
      scopeFor: () => first,
      resolveSource: async () => undefined,
      investigate: async () => {
        throw new Error('Unexpected investigation');
      },
      canStartAutomatic: () => true,
      requestAdmission: () => {},
      now: () => now,
    });
    try {
      const operationIds = Array.from({ length: 2_051 }, (_, index) => `timeout-${index}`);
      await appendFile(
        logPath,
        operationIds
          .map((id, index) => paseoTimeout(id, now - operationIds.length + index))
          .join('\n') + '\n',
      );
      await service.ingest();

      const [hunt] = service.list();
      expect(service.list()).toHaveLength(1);
      expect(hunt?.status).toBe('queued');
      expect(hunt?.groups[0]?.evidence.map(({ operationId }) => operationId)).toEqual([
        ...operationIds.slice(0, 3),
        ...operationIds.slice(6),
      ]);
    } finally {
      await service.close();
    }
  }));

test('only verified indexing readiness dismisses a never-started index stall', () =>
  withLog(async (logPath) => {
    let time = now;
    let ready = false;
    const workspaceId = 'c'.repeat(64);
    const service = new BugScanService({
      logPath,
      load: () => undefined,
      save: () => {},
      scopeFor: () => first,
      resolveSource: async () => undefined,
      investigate: async () => {
        throw new Error('Unexpected investigation');
      },
      canStartAutomatic: () => true,
      requestAdmission: () => {},
      confirmIndexReady: async (scope, generation) =>
        ready && scope === first && generation === 'published-generation',
      now: () => time,
    });
    try {
      await appendFile(
        logPath,
        event('stall', {
          code: 'repository-index.stalled',
          outcome: 'incomplete',
          context: { workspaceId, progressDeadlineMs: 2_000 },
        }) + '\n',
      );
      await service.ingest();
      expect(service.list()[0]?.status).toBe('queued');

      time += 10_000;
      await appendFile(
        logPath,
        event('recovery', {
          timestamp: new Date(time).toISOString(),
          code: 'repository-index.completed',
          severity: 'info',
          outcome: 'success',
          context: { workspaceId, elapsedMs: 1_000, generation: 'published-generation' },
        }) + '\n',
      );
      await service.ingest();
      expect(service.list()[0]?.status).toBe('queued');
      ready = true;
      await service.ingest();
      expect(service.list()[0]?.status).toBe('recovered-before-investigation');
      expect(service.list()[0]?.automaticStartedAt).toBeUndefined();
    } finally {
      await service.close();
    }
  }));

test('the same timeout can qualify again after a quiet window', () =>
  withLog(async (logPath) => {
    let time = now;
    let invocations = 0;
    const service = new BugScanService({
      logPath,
      load: () => undefined,
      save: () => {},
      scopeFor: () => first,
      resolveSource: async () => undefined,
      async investigate(request) {
        invocations++;
        return answer(request);
      },
      canStartAutomatic: () => true,
      requestAdmission: () => {},
      now: () => time,
    });
    const record = (prefix: string) =>
      appendFile(
        logPath,
        [1, 2, 3].map((id) => paseoTimeout(`${prefix}-${id}`, time)).join('\n') + '\n',
      );
    try {
      await record('initial');
      await service.ingest();
      expect(service.admit()).toBe(true);
      await eventually(() => !service.hasActive());

      time += 29 * 60_000;
      await record('continued');
      await service.ingest();
      time += 29 * 60_000;
      await record('still-continued');
      await service.ingest();
      expect(service.list()).toHaveLength(1);
      expect(invocations).toBe(1);

      time += 30 * 60_000;
      await record('after-gap');
      await service.ingest();
      expect(service.list()).toHaveLength(2);
      expect(service.list()[1]?.groups[0]?.evidence.map(({ operationId }) => operationId)).toEqual([
        'after-gap-1',
        'after-gap-2',
        'after-gap-3',
      ]);
    } finally {
      await service.close();
    }
  }));

test('installation and Codex findings persist independently of foreground admission', () =>
  withLog(async (logPath) => {
    let time = now;
    let state: BugScanState | undefined;
    const create = () =>
      new BugScanService({
        logPath,
        load: () => state,
        save: (snapshot) => {
          state = snapshot;
        },
        scopeFor: () => ({ scope: first, sourceUnavailable: true }),
        currentBuildIdentity: build,
        resolveSource: async () => {
          throw new Error('No source access');
        },
        investigate: async () => {
          throw new Error('No investigation was admitted');
        },
        canStartAutomatic: () => true,
        canStartHunt: () => false,
        now: () => time,
      });
    let service = create();
    const codex = {
      component: 'paseo',
      source: 'paseo',
      code: 'paseo.codex.instruction-budget',
      outcome: 'degraded',
      context: { reportedBytes: 36_100, limitBytes: 32_768 },
    };
    const assetFault = { code: 'repository-index.assets-invalid', source: 'ltcook' };
    const probe = { context: { assetCheck: 'current' } };
    try {
      await appendFile(
        logPath,
        [
          event('old-build', {
            ...assetFault,
            ...probe,
            buildIdentity: `deployment:${'b'.repeat(64)}`,
          }),
          event('legacy', {
            code: 'repository-index.failed',
            cause: 'ColGREP assets are missing or invalid. Repeat setup.',
          }),
          event('old-probe', {
            ...assetFault,
            ...probe,
            timestamp: new Date(now - 1).toISOString(),
          }),
        ].join('\n') + '\n',
      );
      await service.ingest();
      expect(service.diagnostics(first).findings).toEqual([]);

      await appendFile(
        logPath,
        [
          event('first-probe', { ...assetFault, ...probe }),
          ...Array.from({ length: 86 }, (_, index) =>
            event(`checkout-${index}`, {
              ...assetFault,
              context: { workspaceId: index.toString(16).padStart(64, '0') },
            }),
          ),
          event('codex-1', codex),
          event('codex-1', codex),
          event('codex-2', codex),
        ].join('\n') + '\n',
      );
      await service.ingest();
      expect(service.list()).toEqual([]);
      const before = service.diagnostics(first, { hostOnly: true }).findings;
      expect(before).toHaveLength(2);
      expect(
        Object.values(state?.diagnosticFindings ?? {}).find(
          (finding) => finding.code === 'repository-index.assets-invalid',
        )?.affectedWorkspaceIds,
      ).toHaveLength(86);
      expect(before).toContainEqual(
        expect.objectContaining({
          code: 'repository-index.assets-invalid',
          status: 'open',
          count: 87,
        }),
      );
      expect(before).toContainEqual(
        expect.objectContaining({
          code: 'paseo.codex.instruction-budget',
          status: 'open',
          count: 2,
          message: expect.stringContaining('36100'),
          recovery: expect.stringContaining('unverified'),
        }),
      );

      await service.close();
      time++;
      service = create();
      await service.ingest();
      expect(service.diagnostics(first).findings).toEqual(before);
      const healthy = {
        ...probe,
        code: 'repository-index.assets-verified',
        source: 'ltcook',
        outcome: 'success',
        timestamp: new Date(time).toISOString(),
      };
      await appendFile(logPath, event('healthy', healthy) + '\n');
      await service.ingest();
      expect(service.diagnostics(first).findings).toContainEqual(
        expect.objectContaining({
          code: 'repository-index.assets-invalid',
          status: 'recovered',
        }),
      );
      expect(service.diagnostics(first).findings).toContainEqual(
        expect.objectContaining({
          code: 'paseo.codex.instruction-budget',
          status: 'open',
        }),
      );
      expect(service.list()).toEqual([]);
    } finally {
      await service.close();
    }
  }));

test('Activity latency requires two adjacent complete measured windows to open or recover', () =>
  withLog(async (logPath) => {
    let time = now;
    const service = new BugScanService({
      logPath,
      load: () => undefined,
      save: () => {},
      scopeFor: () => first,
      resolveSource: async () => undefined,
      investigate: async () => {
        throw new Error('Trial latency must not schedule model work');
      },
      canStartAutomatic: () => true,
      now: () => time,
    });
    const windowMs = 5 * 60_000;
    const streamId = 'c4695848-10e5-4e16-9818-af3254465c4c';
    const sample = async (
      window: number,
      slowCount: number,
      complete = true,
      producerId = streamId,
    ) => {
      const windowStartedAt = now + window * windowMs;
      time = Math.max(time, windowStartedAt + windowMs);
      await appendFile(
        logPath,
        event(`${producerId}:${window}`, {
          code: 'paseo.activity.timeline-window',
          component: 'paseo',
          source: 'paseo',
          outcome: 'success',
          timestamp: new Date(time).toISOString(),
          context: {
            producerId,
            windowStartedAt,
            requestCount: 20,
            slowCount,
            complete,
            paseoWorkspaceId: 'native-workspace',
          },
        }) + '\n',
      );
      await service.ingest();
    };
    try {
      await sample(0, 20, false);
      await sample(1, 4);
      await sample(2, 20, true, 'e56a7b27-56cf-4fc7-aabd-564e773d6399');
      expect(service.diagnostics(first).findings).toEqual([]);
      await sample(2, 4);
      expect(service.diagnostics(first).findings).toContainEqual(
        expect.objectContaining({
          code: 'paseo.activity.timeline-latency',
          scope: 'installation',
          status: 'open',
        }),
      );
      expect(service.diagnostics(first, { hostOnly: true }).findings).toEqual(
        service.diagnostics(first).findings,
      );
      expect(service.diagnostics(first).findings[0]).toMatchObject({
        status: 'open',
        coverage: 'complete',
      });
      time += windowMs;
      expect(service.diagnostics(first).findings[0]).toMatchObject({
        status: 'open',
        coverage: 'incomplete',
      });
      await sample(3, 0, false);
      expect(service.diagnostics(first).findings[0]).toMatchObject({
        status: 'open',
        coverage: 'incomplete',
      });
      await sample(4, 0);
      expect(service.diagnostics(first).findings[0]).toMatchObject({ status: 'open' });
      await sample(5, 0);
      expect(service.diagnostics(first).findings[0]).toMatchObject({ status: 'recovered' });
      expect(service.list()).toEqual([]);
    } finally {
      await service.close();
    }
  }));
