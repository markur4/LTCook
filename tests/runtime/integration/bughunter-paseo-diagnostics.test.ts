import { startBugHunter } from '../../../runtime/src/services/bugscan-integration.js';
import { expect, mock, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DaemonClient, DaemonConnectionError } from '@getpaseo/client/internal/daemon-client';
import { Telemetry } from '../../../runtime/src/diagnostics/telemetry.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { bugHunterDetailsSchema } from '../../../runtime/src/paseo-plugin/shared/bughunter.js';
import { createPaseoDaemonDiagnosticReporter } from '../../../runtime/src/paseo-plugin/shared/paseo-diagnostic-forwarding.mjs';
import {
  createActivityTimelineWindows,
  createPaseoDiagnosticReporter,
  observePaseoTimeline,
} from '../../../runtime/src/paseo-plugin/server/paseo-diagnostics.js';
import { BugScanService, type BugScanState } from '../../../runtime/src/services/bugscan.js';

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  server.close();
  if (!address || typeof address === 'string') throw new Error('No local port available');
  return address.port;
}

test('Paseo producers forward observations and qualify only distinct connected timeline deadlines', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-paseo-diagnostic-'));
  const logPath = path.join(directory, 'runtime.jsonl');
  const telemetry = new Telemetry(logPath, path.join(directory, 'trace.json'));
  const revision = 'a'.repeat(40);
  const buildIdentity = `source:${revision}`;
  telemetry.setBuildIdentity(buildIdentity, revision);
  const secret = 'local-diagnostic-fixture';
  const api = new RuntimeApi(
    undefined,
    secret,
    `127.0.0.1:${await freePort()}`,
    new SessionActivation(),
    {},
    telemetry,
  );
  let state: BugScanState | undefined;
  let canStart = false;
  const scanner = new BugScanService({
    logPath,
    load: () => state,
    save: (next) => {
      state = next;
    },
    scopeFor: (diagnostic) => (diagnostic.component === 'paseo' ? directory : undefined),
    resolveSource: async () => undefined,
    investigate: (_request, signal) =>
      new Promise<never>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      ),
    canStartHunt: () => canStart,
    canStartAutomatic: () => true,
    requestAdmission: () => {},
  });
  api.setBugScan(scanner, directory, false);
  let client: DaemonClient | undefined;
  async function waitForRows(count: number) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const input = await readFile(logPath, 'utf8').catch(() => '');
      if (input.trim().split('\n').length >= count) {
        await scanner.ingest();
        return input
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
      }
      await Bun.sleep(10);
    }
    throw new Error(`Expected ${count} telemetry rows`);
  }
  try {
    const endpoint = await api.listen();
    const daemon = createPaseoDaemonDiagnosticReporter(endpoint, secret);
    const report = createPaseoDiagnosticReporter(endpoint, secret);
    const missing = new Error('GitHub Copilot CLI was not found. Token: sk-fixture-private');
    const timeline = 'fetch_agent_timeline_request';
    for (const elapsed of [
      795, 947, 1060, 1434, 1665, 1802, 2019, 2057, 2714, 2712, 2801, 3596, 3879, 4142, 4187, 4301,
      4141, 4705, 4835, 5021, 5163, 2555,
    ])
      daemon.slowHandler(timeline, elapsed, 'caller-private-request-id');
    daemon.slowHandler('plugin.rpc.invoke.request', 625);
    daemon.slowHandler('agent.provider_subagents.list.request', 2864);
    daemon.slowHandler('list_commands_request', 2893);
    daemon.slowHandler('list_commands_request', 2021);
    daemon.slowHandler('checkout_status_request', 3988);
    for (let i = 0; i < 6; i++) daemon.copilotMissing('copilot', missing, false);
    for (let i = 0; i < 3; i++) daemon.sourceDelivery();
    daemon.copilotMissing('copilot', missing, true);
    const observedCount = 37;
    const observed = await waitForRows(observedCount);
    expect(scanner.list()).toHaveLength(0);
    expect(scanner.diagnostics(directory).aggregates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'paseo.handler.slow',
          operation: timeline,
          count: 22,
          threshold: 0,
        }),
        expect.objectContaining({ code: 'paseo.source.delivery', count: 3, threshold: 0 }),
        expect.objectContaining({ code: 'paseo.copilot.unavailable', count: 6, threshold: 0 }),
        expect.objectContaining({ code: 'paseo.copilot.configuration', count: 1, threshold: 0 }),
      ]),
    );
    expect(
      observed.every(
        (row) =>
          row.source === 'paseo' &&
          row.buildIdentity === buildIdentity &&
          row.sourceRevision === undefined,
      ),
    ).toBe(true);
    expect(JSON.stringify(observed)).not.toContain('caller-private-request-id');
    expect(JSON.stringify(observed)).not.toContain('sk-fixture-private');

    const budget =
      'Combined user instructions use 35949 bytes, above the 32768-byte `project_doc_max_bytes` setting. The total includes global and thread instructions. The limit applies only to project files.';
    daemon.instructionBudget('warning with unrelated private text', 'private-thread');
    daemon.instructionBudget(budget, 'private-thread');
    let afterBudget = await waitForRows(observedCount + 1);
    expect(afterBudget.at(-1)).toMatchObject({
      code: 'paseo.codex.instruction-budget',
      source: 'paseo',
      context: { reportedBytes: 35949, limitBytes: 32768, provider: 'codex' },
    });
    expect(afterBudget.at(-1).context.nativeThreadId).toBeUndefined();
    expect(scanner.list()).toHaveLength(0);
    const first = scanner
      .diagnostics(directory)
      .findings.find(({ code }) => code === 'paseo.codex.instruction-budget');
    expect(first).toMatchObject({ status: 'open', count: 1 });
    expect(first?.recovery).toMatch(/unverified/i);

    const nativeThread = '10000000-0000-0000-0000-000000000001';
    daemon.instructionBudget(budget, nativeThread);
    afterBudget = await waitForRows(observedCount + 2);
    expect(afterBudget.at(-1).context.nativeThreadId).toBe(nativeThread);
    expect(JSON.stringify(afterBudget)).not.toContain('private-thread');
    expect(JSON.stringify(afterBudget)).not.toContain(budget);
    const repeated = scanner
      .diagnostics(directory)
      .findings.filter(({ code }) => code === 'paseo.codex.instruction-budget');
    expect(repeated).toEqual([expect.objectContaining({ id: first?.id, count: 2 })]);

    const windowMs = 5 * 60_000;
    const boundary = Math.floor(Date.now() / windowMs) * windowMs;
    let measuredAt = boundary - 2 * windowMs + 1;
    const record = createActivityTimelineWindows(report, () => measuredAt);
    record('fixture-workspace', 600);
    measuredAt = boundary - windowMs;
    record('fixture-workspace', 342);
    record('fixture-workspace', 2001);
    measuredAt = boundary;
    record('fixture-workspace', 525);
    const afterWindows = await waitForRows(observedCount + 4);
    expect(afterWindows.slice(-2)).toMatchObject([
      {
        code: 'paseo.activity.timeline-window',
        context: {
          paseoWorkspaceId: 'fixture-workspace',
          windowStartedAt: boundary - 2 * windowMs,
          requestCount: 1,
          slowCount: 0,
          complete: false,
        },
      },
      {
        code: 'paseo.activity.timeline-window',
        context: {
          paseoWorkspaceId: 'fixture-workspace',
          windowStartedAt: boundary - windowMs,
          requestCount: 2,
          slowCount: 1,
          complete: true,
        },
      },
    ]);
    expect(scanner.list()).toHaveLength(0);

    const sentIds: string[] = [];
    let receive: (data: unknown, binary: boolean) => void | Promise<void> = () => {};
    client = new DaemonClient({
      url: 'ws://127.0.0.1:12345',
      clientId: 'fixture',
      connectTimeoutMs: 500,
      reconnect: { enabled: false },
      transportFactory: () => ({
        send(data) {
          if (typeof data !== 'string') return;
          const frame = JSON.parse(data);
          if (frame.type === 'hello') {
            queueMicrotask(
              () =>
                void receive(
                  JSON.stringify({
                    type: 'session',
                    message: {
                      type: 'status',
                      payload: {
                        status: 'server_info',
                        serverId: 'fixture-daemon',
                        protocolVersion: 1,
                        features: { ownedSubscriptions: true, providerOptionControls: true },
                      },
                    },
                  }),
                  false,
                ),
            );
          } else if (frame.message?.type === timeline) {
            sentIds.push(frame.message.requestId);
            daemon.slowHandler(timeline, 501, frame.message.requestId);
          }
        },
        close() {},
        onOpen(handler) {
          queueMicrotask(handler);
          return () => {};
        },
        onMessage(handler) {
          receive = handler;
          return () => {};
        },
        onClose() {
          return () => {};
        },
        onError() {
          return () => {};
        },
      }),
    });
    await client.connect();
    const connected = () => client?.getConnectionState().status === 'connected';
    const refetch = (options: Parameters<typeof client.fetchAgentTimeline>[1]) =>
      client!.fetchAgentTimeline('fixture-agent', { ...options, timeout: 15 });
    const connectionWait = new DaemonConnectionError(
      'Timed out waiting for connection to send message',
      'DAEMON_REQUEST_TIMEOUT',
    );
    await expect(
      observePaseoTimeline(
        {
          refetch: async () => {
            throw connectionWait;
          },
        },
        {},
        report,
        { connected },
      ),
    ).rejects.toBe(connectionWait);
    await expect(
      observePaseoTimeline({ refetch }, {}, report, { internal: true, connected }),
    ).rejects.toThrow('Timeout waiting for message');
    for (let i = 0; i < 3; i++)
      await expect(observePaseoTimeline({ refetch }, {}, report, { connected })).rejects.toThrow(
        'Timeout waiting for message',
      );

    const rows = await waitForRows(observedCount + 12);
    const timeouts = rows.filter((row) => row.code === 'paseo.timeline.timeout');
    expect(timeouts.map((row) => row.operationId)).toEqual(sentIds.slice(1));
    expect(timeouts.every((row) => row.context.progressDeadlineMs === 15)).toBe(true);
    const correlated = rows.filter(
      (row) => row.code === 'paseo.handler.slow' && sentIds.includes(row.operationId),
    );
    expect(correlated.map((row) => row.operationId)).toEqual(sentIds.slice(1));
    expect(scanner.list()).toHaveLength(1);
    expect(
      scanner.list()[0]?.groups.flatMap(({ evidence }) => evidence.map(({ code }) => code)),
    ).toEqual(Array(3).fill('paseo.timeline.timeout'));

    canStart = true;
    expect(scanner.admit()).toBe(true);
    const details = await fetch(`${endpoint}/v1/activity/bughunter`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(details.status).toBe(200);
    expect(bugHunterDetailsSchema.parse(await details.json())).toMatchObject({
      available: true,
      installationScan: { status: 'running' },
      diagnostics: {
        findings: expect.arrayContaining([
          expect.objectContaining({
            code: 'paseo.codex.instruction-budget',
            count: 2,
            status: 'open',
          }),
        ]),
        aggregates: expect.arrayContaining([
          expect.objectContaining({ code: 'paseo.timeline.timeout', status: 'running' }),
          expect.objectContaining({
            code: 'paseo.copilot.configuration',
            message: 'GitHub Copilot was requested. Install its CLI or select another provider.',
          }),
        ]),
      },
    });

    daemon.copilotLaunched('copilot', 'another-workspace');
    await waitForRows(observedCount + 13);
    expect(scanner.diagnostics(directory).findings).toContainEqual(
      expect.objectContaining({ code: 'paseo.copilot.configuration', status: 'open' }),
    );
    daemon.copilotLaunched('copilot');
    await waitForRows(observedCount + 14);
    expect(scanner.diagnostics(directory).findings).toContainEqual(
      expect.objectContaining({ code: 'paseo.copilot.configuration', status: 'recovered' }),
    );

    const denied = await fetch(`${endpoint}/v1/diagnostics/paseo`, {
      method: 'POST',
      headers: { authorization: `Bearer ${agentBearer(secret, 'fixture-agent')}` },
      body: JSON.stringify({ observations: [{ kind: 'source-delivery' }] }),
    });
    expect(denied.status).toBe(401);
  } finally {
    await client?.close();
    await Promise.all([api.close(), scanner.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test('BugHunter cancels its polling and honors disabled or foreground-blocked admission', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-bughunter-owner-'));
  const log = path.join(directory, 'runtime.jsonl');
  const controller = new AbortController();
  const admission = mock(async () => false);
  const telemetry = { record: mock(async () => {}), onUrgentDiagnostic: undefined };
  let assetSignal: AbortSignal | undefined;
  const options = {
    runtime: {
      canStartBackgroundInference: admission,
      bugScanRecords: () => ({ load: () => undefined, save: () => {} }),
      bugHunterRecords: () => ({ load: () => undefined, save: () => {} }),
    },
    telemetry,
    colgrep: {
      verifyAssets(signal: AbortSignal) {
        assetSignal = signal;
        return new Promise<boolean>((resolve) =>
          signal.addEventListener('abort', () => resolve(false), { once: true }),
        );
      },
    },
    preferences: { enabled: () => true },
    registeredWorkspace: () => undefined,
    logs: log,
    stateDirectory: directory,
    runningBuildIdentity: 'test-fixture',
    signal: controller.signal,
  } as unknown as Omit<Parameters<typeof startBugHunter>[0], 'environment'>;
  try {
    expect(await startBugHunter({ ...options, environment: {} })).toBeUndefined();
    expect(admission).not.toHaveBeenCalled();
    expect(
      await startBugHunter({
        ...options,
        environment: {
          LTCOOK_BUGHUNTER_ENABLED: 'true',
          LTCOOK_INTERNAL_EDITABLE_CHECKOUT: 'relative',
        },
      }),
    ).toBeUndefined();
    expect(telemetry.record).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'bugscan.setup-blocked' }),
    );
    expect(telemetry.onUrgentDiagnostic).toBeUndefined();

    const owner = await startBugHunter({
      ...options,
      environment: { LTCOOK_BUGHUNTER_ENABLED: 'true' },
    });
    if (!owner) throw new Error('Expected the BugHunter integration to start');
    try {
      expect(telemetry.onUrgentDiagnostic).toBeFunction();
      for (let attempt = 0; admission.mock.calls.length === 0 && attempt < 100; attempt++)
        await Bun.sleep(10);
      expect(admission).toHaveBeenCalledTimes(1);
      expect(owner.scan.service.hasActive()).toBe(false);
      expect(assetSignal?.aborted).toBe(false);
    } finally {
      await owner.close();
    }
    expect(assetSignal?.aborted).toBe(true);
    expect(telemetry.onUrgentDiagnostic).toBeUndefined();
  } finally {
    controller.abort();
    await rm(directory, { recursive: true, force: true });
  }
});
