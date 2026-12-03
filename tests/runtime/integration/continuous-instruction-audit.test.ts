import { startPaseoInstructionAudit } from '../../../runtime/src/integrations/paseo-instruction-audit.js';
import { expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AuditModel } from '../../../runtime/src/paseo-plugin/shared/instruction-audit.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';
import type { PreparedAuditModel } from '../../../runtime/src/services/instruction-audit/authorization.js';
import type { ContinuousAuditLimits } from '../../../runtime/src/services/instruction-audit/scheduler.js';
import { InstructionAuditService } from '../../../runtime/src/services/instruction-audit/service.js';
import { InstructionAuditState } from '../../../runtime/src/services/instruction-audit/state.js';

interface Prompt {
  sources: {
    partId: string;
    sourceId: string;
    lines: { line: number; text: string }[];
  }[];
  cases: { caseId: string; parts: string[]; prior?: { id: string } }[];
}

const obligation = 'You must emit the blue marker once in the final report.';
const conflicting = 'You must never emit the blue marker in the final report.';
const neutral = 'Use clear headings in the final report.';

async function until<T>(read: () => Promise<T> | T, predicate: (value: T) => unknown): Promise<T> {
  const timeout = AbortSignal.timeout(3_500);
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (timeout.aborted)
      throw new Error(`State did not settle: ${JSON.stringify(value)}\n${new Error().stack}`);
    await Bun.sleep(10);
  }
}

async function fixture(
  continuous: Partial<ContinuousAuditLimits> = {},
  options: { count?: number; extra?: number; watch?: boolean } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-continuous-audit-'));
  const shared = path.join(root, 'global');
  await mkdir(shared);
  await writeFile(path.join(shared, 'INSTRUCTIONS.md'), 'Use complete sentences.\n');
  const global = await openRepositoryWorkspace(shared);
  const concrete = new Map<string, Awaited<ReturnType<typeof openRepositoryWorkspace>>>();
  for (let index = 1; index <= (options.count ?? 1); index++) {
    const directory = path.join(root, String(index));
    await mkdir(directory);
    await writeFile(path.join(directory, 'AGENTS.md'), neutral + '\n');
    await writeFile(path.join(directory, 'CONTRIBUTING.md'), obligation + '\n');
    for (let extra = 0; extra < (options.extra ?? 0); extra++)
      await writeFile(
        path.join(directory, `policy-${extra}.md`),
        `Write a clear summary ${extra}.\n`,
      );
    concrete.set(String(index), await openRepositoryWorkspace(directory));
  }
  const statePath = path.join(root, 'state.json');
  const calls: { config: AuditModel; prompt: Prompt }[] = [];
  const active = new Set<AbortSignal>();
  let fg = false;
  let stamp = 1_000_000;
  let phase = 'review';
  let block: Promise<void> | undefined;
  let omit: 'none' | 'manual' | 'automatic' = 'none';
  let dismiss = false;
  let endpoint = 'https://fixture.invalid/api';
  let requireFailure = false;
  let workspaceAvailable = true;
  let sharedAuthorized = true;
  let foregroundRead: ((allowed: boolean) => Promise<boolean>) | undefined;
  let service: InstructionAuditService;
  function start() {
    service = new InstructionAuditService({
      state: new InstructionAuditState(statePath),
      now: () => stamp,
      continuous: { cooldownMs: 0, ...continuous },
      foregroundAllowed: async () => (foregroundRead ? foregroundRead(!fg) : !fg),
      observeFiles: options.watch ?? false,
      debounceMs: 10,
      environment: {
        LTCOOK_MODEL_MEDIUM: 'openai-codex/gpt-6.1-terra',
        LTCOOK_MODEL_SMOL: 'openai-codex/gpt-6-luna',
      },
      async workspace(id) {
        const workspace = concrete.get(id);
        if (!workspace || !workspaceAvailable) return;
        return {
          id,
          identity: workspace.cacheIdentity,
          roots: [
            { id: 'workspace', kind: 'workspace', workspace },
            ...(sharedAuthorized
              ? [{ id: 'shared', kind: 'global' as const, workspace: global }]
              : []),
          ],
          seeds: [
            {
              rootId: 'workspace',
              path: 'AGENTS.md',
              applicability: 'applies',
              scope: { phases: [phase] },
            },
            {
              rootId: 'workspace',
              path: 'CONTRIBUTING.md',
              applicability: 'applies',
              scope: { phases: ['review'] },
            },
            ...(sharedAuthorized
              ? [
                  {
                    rootId: 'shared',
                    path: 'INSTRUCTIONS.md',
                    applicability: 'applies' as const,
                  },
                ]
              : []),
            ...Array.from({ length: options.extra ?? 0 }, (_, index) => ({
              rootId: 'workspace',
              path: `policy-${index}.md`,
              applicability: 'applies' as const,
            })),
          ],
        };
      },
      async model(config): Promise<PreparedAuditModel> {
        return {
          identity: `${endpoint}/${config.model}/${config.reasoning}`,
          label: `fixture/${config.model} · ${config.reasoning}`,
          local: false,
          boundary: { provider: 'fixture', endpoint, dataHandling: 'Hosted fixture' },
          async complete({ userPrompt }, signal, limits) {
            expect(limits.inputTokens).toBeLessThanOrEqual(16_384);
            expect(limits.outputTokens).toBeLessThanOrEqual(4_096);
            const prompt = JSON.parse(userPrompt) as Prompt;
            calls.push({ config, prompt });
            active.add(signal);
            await block;
            active.delete(signal);
            if (requireFailure) throw new Error('Simulated provider failure.');
            if (omit === (config.model === 'mid' ? 'manual' : 'automatic'))
              return { output: { results: [] } };
            return {
              output: {
                results: prompt.cases.map(({ caseId, parts, prior }) => {
                  const match = (text: string) =>
                    prompt.sources.find(
                      (source) =>
                        parts.includes(source.partId) &&
                        source.lines.some((line) => line.text === text),
                    );
                  const positive =
                    dismiss && config.model === 'smol' ? undefined : match(obligation);
                  const negative = match(conflicting);
                  return {
                    caseId,
                    findings:
                      positive && negative
                        ? [
                            {
                              category: 'contradiction',
                              explanation: 'The two instructions disagree about the blue marker.',
                              evidence: [
                                {
                                  sourceId: positive.sourceId,
                                  startLine: 1,
                                  endLine: 1,
                                  quote: obligation,
                                },
                                {
                                  sourceId: negative.sourceId,
                                  startLine: 1,
                                  endLine: 1,
                                  quote: conflicting,
                                },
                              ],
                            },
                          ]
                        : [],
                    ...(prior && (!positive || !negative) ? { resolved: true } : {}),
                  };
                }),
              },
              usage: { inputTokens: 400, outputTokens: 120 },
            };
          },
        };
      },
    });
    service.start();
  }
  start();
  return {
    get service() {
      return service;
    },
    persisted: () => new InstructionAuditState(statePath),
    calls,
    active,
    async edit(id: string, filename: string, text: string | null, announce = true) {
      const directory = id === 'shared' ? shared : concrete.get(id)!.root;
      const file = path.join(directory, filename);
      if (text === null) await rm(file);
      else await writeFile(file, text + '\n');
      if (announce) service.workspaceChanged(id === 'shared' ? undefined : id);
    },
    setPhase(value: string) {
      phase = value;
      service.workspaceChanged();
    },
    foreground(value: boolean) {
      fg = value;
      service.foregroundChanged();
    },
    interceptForegroundRead(value: (allowed: boolean) => Promise<boolean>) {
      foregroundRead = value;
    },
    setWorkspaceAvailable(value: boolean) {
      workspaceAvailable = value;
      service.workspaceChanged('1');
    },
    removeSharedScope() {
      sharedAuthorized = false;
      service.workspaceChanged();
    },
    advance(ms: number) {
      stamp += ms;
      service.foregroundChanged();
    },
    disagree() {
      dismiss = true;
    },
    setEndpoint() {
      endpoint = 'https://changed.invalid/api';
    },
    setFailure(value: boolean) {
      requireFailure = value;
    },
    setOmitted(value: typeof omit) {
      omit = value;
    },
    hold(value?: Promise<void>) {
      block = value;
    },
    status(id = '1') {
      return service.command({ action: 'status', workspaceId: id });
    },
    async enable(id = '1') {
      const status = await service.command({
        action: 'continuous',
        enabled: true,
        workspaceId: id,
      });
      if (!status.approval) return status;
      return service.command({
        action: 'continuous',
        enabled: true,
        workspaceId: id,
        boundaryRevision: status.approval.boundary.revision,
      });
    },
    async restart(whileStopped?: () => Promise<void>) {
      await service.close();
      await whileStopped?.();
      start();
    },
    async close() {
      await service.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('an actual file event compares the single edit with unchanged evidence and resolves the same finding after correction', async () => {
  const f = await fixture({}, { watch: true });
  try {
    await f.enable();
    await until(f.status, (status) => status.phase === 'monitoring' && status.conflictCount === 0);
    expect(f.calls).toHaveLength(1);
    await f.edit('1', 'AGENTS.md', conflicting, false);
    const found = await until(
      f.status,
      (status) => status.phase === 'monitoring' && status.conflictCount === 1,
    );
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]!.prompt.cases).toHaveLength(3);
    expect(f.calls[0]!.prompt.cases).toHaveLength(6);
    const id = found.conflicts[0]!.id;
    expect(found.conflicts[0]?.sources).toHaveLength(2);
    await f.edit('1', 'AGENTS.md', neutral, false);
    await until(f.status, (status) => status.phase === 'monitoring' && status.conflictCount === 0);
    const stored = f.persisted();
    const identity = stored.identities()[0]!.identity;
    expect(
      stored.workspace('1', identity).findings.find((finding) => finding.id === id)?.status,
    ).toBe('resolved');
    expect(f.calls.at(-1)?.prompt.cases.some(({ prior }) => prior?.id === id)).toBe(true);
  } finally {
    await f.close();
  }
});

test('shared edits and activation changes invalidate all enabled scopes, and restart recovers missed writes', async () => {
  const f = await fixture({}, { count: 2, watch: true });
  try {
    await f.enable('1');
    await f.enable('2');
    await until(
      () => Promise.all([f.status('1'), f.status('2')]),
      (statuses) =>
        statuses.every((status) => status.phase === 'monitoring' && status.conflictCount === 0),
    );
    await f.edit('shared', 'INSTRUCTIONS.md', conflicting, false);
    await until(
      () => Promise.all([f.status('1'), f.status('2')]),
      (statuses) =>
        statuses.every((status) => status.phase === 'monitoring' && status.conflictCount === 1),
    );
    await f.edit('shared', 'INSTRUCTIONS.md', neutral);
    await f.edit('1', 'AGENTS.md', conflicting);
    await until(f.status, (status) => status.phase === 'monitoring' && status.conflictCount === 1);
    f.setPhase('deploy');
    await until(f.status, (status) => status.phase === 'monitoring' && status.conflictCount === 0);
    await f.restart(() => f.edit('shared', 'INSTRUCTIONS.md', conflicting, false));
    await until(
      () => Promise.all([f.status('1'), f.status('2')]),
      (statuses) =>
        statuses.every((status) => status.phase === 'monitoring' && status.conflictCount === 1),
    );
  } finally {
    await f.close();
  }
});

test('foreground and Manual outrank automatic requests, and disabling fences a late response', async () => {
  const f = await fixture();
  const late = Promise.withResolvers<void>();
  try {
    f.foreground(true);
    await f.enable();
    await until(f.status, (status) => status.phase === 'paused');
    expect(f.calls).toHaveLength(0);
    await f.edit('1', 'AGENTS.md', conflicting);
    f.hold(late.promise);
    f.foreground(false);
    await until(
      () => f.calls.length,
      (calls) => calls === 1,
    );
    const charged = f.persisted().dispatches();
    expect(charged).toHaveLength(1);
    f.foreground(true);
    await until(() => [...f.active][0]?.aborted, Boolean);
    const status = await f.service.command({
      action: 'continuous',
      enabled: false,
      workspaceId: '1',
    });
    expect(status.settings.enabled).toBe(false);
    late.resolve();
    await until(f.status, (status) => status.phase !== 'auditing');
    expect((await f.status()).conflictCount).toBeNull();
    await f.service.command({ action: 'run', workspaceId: '1', consent: 'static' });
    await until(f.status, (status) => !status.manualRunning && status.latestReport);
    await f.edit('1', 'AGENTS.md', neutral);
    f.foreground(false);
    await Bun.sleep(40);
    expect(f.calls).toHaveLength(1);
  } finally {
    late.resolve();
    await f.close();
  }
});

test('budget pauses preserve dirty scopes and a verified checkpoint resumes after restart', async () => {
  const f = await fixture({ cooldownMs: 60_000, workspaceRequestsPerHour: 1 }, { extra: 6 });
  try {
    await f.enable();
    await until(f.status, (status) => status.phase === 'budget-limited');
    expect(f.calls).toHaveLength(1);
    const first = f.calls[0]!.prompt.cases;
    const initial = f.persisted();
    expect(initial.dispatches()[0]?.usage).toEqual({ input: 400, output: 120 });
    expect(initial.workspace('1', initial.identities()[0]!.identity).automatic.dirty).toBe(true);
    await f.restart();
    await until(f.status, (status) => status.phase === 'budget-limited');
    expect(f.calls).toHaveLength(1);
    f.advance(60 * 60_000);
    await until(f.status, (status) => status.phase === 'monitoring');
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]!.prompt.cases).not.toEqual(first);
  } finally {
    await f.close();
  }
});

test('recurring approval is independent, reusable inside its boundary, and renewed after redirection', async () => {
  const f = await fixture();
  try {
    const manual = await f.service.command({ action: 'run', workspaceId: '1' });
    await f.service.command({
      action: 'run',
      consent: 'remember',
      workspaceId: '1',
      boundaryRevision: manual.approval?.boundary.revision,
    });
    await until(f.status, (status) => !status.manualRunning && status.lastAudit);
    const pending = await f.service.command({
      action: 'continuous',
      enabled: true,
      workspaceId: '1',
      boundaryRevision: manual.approval?.boundary.revision,
    });
    expect(pending.settings.enabled).toBe(false);
    expect(pending.approval?.mode).toBe('continuous');
    await f.enable();
    await until(f.status, (status) => status.phase === 'monitoring');
    await f.service.command({
      action: 'configure',
      mode: 'continuous',
      workspaceId: '1',
      model: { model: 'smol', reasoning: 'low' },
    });
    await until(f.status, (status) => status.phase === 'monitoring');
    expect(f.calls.at(-1)?.config.reasoning).toBe('low');
    const requests = f.calls.length;
    f.setEndpoint();
    f.service.workspaceChanged();
    await until(f.status, (status) => !status.settings.enabled && status.phase === 'paused');
    expect(f.calls).toHaveLength(requests);
    const newScope = await f.service.command({
      action: 'continuous',
      enabled: true,
      workspaceId: '1',
    });
    expect(newScope.approval?.boundary.endpoint).toBe('https://changed.invalid/api');
  } finally {
    await f.close();
  }
});

test('partial and failed runs keep evidence unresolved and conclusive removal resolves its finding', async () => {
  const f = await fixture();
  try {
    await f.edit('1', 'AGENTS.md', conflicting);
    await f.enable();
    await until(f.status, (status) => status.conflictCount === 1 && status.phase === 'monitoring');
    f.setOmitted('automatic');
    await f.edit('1', 'AGENTS.md', neutral);
    await until(
      f.status,
      (status) => status.phase === 'incomplete' && status.conflicts[0]?.status === 'stale',
    );
    f.setOmitted('none');
    f.setFailure(true);
    await f.edit('1', 'AGENTS.md', 'Use strict headings.');
    await until(f.status, (status) => status.phase === 'paused');
    expect((await f.status()).conflictCount).toBe(1);
    f.setFailure(false);
    await f.edit('1', 'AGENTS.md', null);
    f.advance(60_000);
    await until(f.status, (status) => status.phase === 'monitoring' && status.conflictCount === 0);
  } finally {
    await f.close();
  }
});

test('removing a hosted source scope preserves its finding as stale after an audit of the narrower scope', async () => {
  const f = await fixture();
  try {
    await f.edit('shared', 'INSTRUCTIONS.md', conflicting);
    await f.enable();
    const baseline = await until(
      f.status,
      (status) => status.phase === 'monitoring' && status.conflictCount === 1,
    );
    const requests = f.calls.length;
    f.removeSharedScope();
    await until(f.status, (status) => !status.settings.enabled && status.phase === 'paused');
    expect(f.calls).toHaveLength(requests);

    const review = await f.service.command({ action: 'run', workspaceId: '1' });
    await f.service.command({
      action: 'run',
      workspaceId: '1',
      consent: 'once',
      boundaryRevision: review.approval?.boundary.revision,
    });
    const narrowed = await until(f.status, (status) => !status.manualRunning && status.lastAudit);
    expect(narrowed.conflicts[0]?.id).toBe(baseline.conflicts[0]?.id);
    expect(narrowed.conflicts[0]?.status).toBe('stale');
    expect(f.calls.at(-1)?.prompt.cases.some(({ prior }) => prior !== undefined)).toBe(false);
  } finally {
    await f.close();
  }
});

test('the same enabled Paseo workspace recovers after a transient availability loss', async () => {
  const f = await fixture();
  try {
    await f.enable();
    await until(f.status, (status) => status.phase === 'monitoring');
    f.setWorkspaceAvailable(false);
    await until(() => {
      const state = f.persisted();
      const [identity] = state.identities();
      return identity && state.workspace('1', identity.identity).automatic.pause;
    }, Boolean);
    await f.edit('1', 'AGENTS.md', conflicting, false);
    expect(f.calls).toHaveLength(1);
    f.setWorkspaceAvailable(true);
    await until(f.status, (status) => status.phase === 'monitoring' && status.conflictCount === 1);
    expect(f.calls).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('foreground lifecycle invalidates a still-pending request admission', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  f.interceptForegroundRead(async (allowed) => {
    if (++reads === 2) {
      entered.resolve();
      await release.promise;
    }
    return allowed;
  });
  try {
    await f.enable();
    await entered.promise;
    f.foreground(true);
    release.resolve();
    await until(f.status, (status) => status.phase === 'paused');
    expect(f.calls).toHaveLength(0);
    expect(f.persisted().dispatches()).toHaveLength(0);
    f.foreground(false);
    await until(f.status, (status) => status.phase === 'monitoring');
    expect(f.calls).toHaveLength(1);
  } finally {
    release.resolve();
    await f.close();
  }
});

test('Continuous Audit retains deterministic scoped contradictions alongside model results', async () => {
  const f = await fixture();
  try {
    await f.edit('1', 'AGENTS.md', 'Always write a plain status line.');
    await f.edit('1', 'CONTRIBUTING.md', 'Never write a plain status line.');
    await f.enable();
    const status = await until(f.status, (value) => value.phase === 'monitoring');
    expect(status.conflictCount).toBe(1);
    expect(status.conflicts[0]?.confidence).toBe('confirmed');
  } finally {
    await f.close();
  }
});

test('multiple enabled workspaces run fairly and sustained edits remain dirty at the workspace budget', async () => {
  const f = await fixture({ workspaceRequestsPerHour: 2, runtimeRequestsPerHour: 8 }, { count: 3 });
  try {
    f.foreground(true);
    for (const id of ['1', '2', '3']) await f.enable(id);
    await until(f.status, (status) => status.phase === 'paused');
    f.foreground(false);
    await until(
      () => Promise.all(['1', '2', '3'].map(f.status)),
      (statuses) => statuses.every(({ phase }) => phase === 'monitoring'),
    );
    expect(
      f
        .persisted()
        .dispatches()
        .map(({ workspaceId }) => workspaceId),
    ).toEqual(['1', '2', '3']);
    await f.edit('1', 'AGENTS.md', conflicting);
    await until(f.status, (status) => status.phase === 'monitoring' && status.conflictCount === 1);
    for (let i = 0; i < 15; i++) await f.edit('1', 'AGENTS.md', `Write a precise heading ${i}.`);
    await f.edit('1', 'AGENTS.md', neutral);
    await until(f.status, (status) => status.phase === 'budget-limited');
    expect(f.calls).toHaveLength(4);
    const ledger = f.persisted();
    const identity = ledger.identities().find(({ id }) => id === '1')!.identity;
    expect(ledger.workspace('1', identity).automatic.dirty).toBe(true);
    f.advance(60 * 60_000);
    await until(f.status, (status) => status.phase === 'monitoring' && status.conflictCount === 0);
    expect(f.calls).toHaveLength(5);
  } finally {
    await f.close();
  }
});

test('an explicit disagreement between models preserves the finding on unchanged evidence', async () => {
  const f = await fixture();
  try {
    await f.edit('1', 'AGENTS.md', conflicting);
    const first = await f.service.command({ action: 'run', workspaceId: '1' });
    await f.service.command({
      action: 'run',
      workspaceId: '1',
      consent: 'once',
      boundaryRevision: first.approval?.boundary.revision,
    });
    const manual = await until(
      f.status,
      (status) => !status.manualRunning && status.conflictCount === 1,
    );
    f.disagree();
    await f.enable();
    const continuous = await until(
      f.status,
      (status) => status.phase === 'monitoring' && status.conflicts[0]?.status === 'disputed',
    );
    expect(continuous.conflicts[0]?.id).toBe(manual.conflicts[0]?.id);
    expect(f.calls.map(({ config }) => config.model)).toEqual(['mid', 'smol']);
  } finally {
    await f.close();
  }
});

test('an explicit Manual request overtakes a queued baseline', async () => {
  const f = await fixture();
  const receipt = Promise.withResolvers<void>();
  try {
    f.foreground(true);
    await f.enable();
    await until(f.status, (status) => status.phase === 'paused');
    const auth = await f.service.command({ action: 'run', workspaceId: '1' });
    f.hold(receipt.promise);
    await f.service.command({
      action: 'run',
      workspaceId: '1',
      consent: 'once',
      boundaryRevision: auth.approval?.boundary.revision,
    });
    f.foreground(false);
    await until(
      () => f.calls.length,
      (value) => value === 1,
    );
    expect(f.calls[0]?.config.model).toBe('mid');
    expect((await f.status()).manualRunning).toBe(true);
    receipt.resolve();
    await until(f.status, (status) => status.phase === 'monitoring');
    expect(f.calls.map(({ config }) => config.model)).toEqual(['mid', 'smol']);
  } finally {
    receipt.resolve();
    await f.close();
  }
});

test('Paseo Audit detaches startup observers and releases a late workspace subscription', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-audit-owner-'));
  const detachAgents = mock(() => {});
  const detachWorkspaces = mock(() => {});
  const release = mock(async () => {});
  let finishList!: (value: { subscription: { release: typeof release } }) => void;
  const workspaceList = new Promise<{ subscription: { release: typeof release } }>((resolve) => {
    finishList = resolve;
  });
  const input = {
    api: {
      workspaces: {
        subscribe: () => detachWorkspaces,
        list: () => workspaceList,
      },
    },
    backend: { subscribeLifecycle: () => detachAgents },
    stateDirectory: directory,
    environment: {},
    telemetry: { record: async () => {}, log: async () => {} },
    tools: { definitions: [] },
  } as unknown as Parameters<typeof startPaseoInstructionAudit>[0];
  try {
    const audit = await startPaseoInstructionAudit(input);
    await audit.close();
    finishList({ subscription: { release } });
    await until(
      () => release.mock.calls.length,
      (count) => count === 1,
    );
    expect(detachAgents).toHaveBeenCalledTimes(1);
    expect(detachWorkspaces).toHaveBeenCalledTimes(1);
    await audit.close();

    await expect(
      startPaseoInstructionAudit({
        ...input,
        api: {
          ...input.api,
          workspaces: {
            ...input.api.workspaces,
            subscribe() {
              throw new Error('Workspace observer failed');
            },
          },
        },
      }),
    ).rejects.toThrow('Workspace observer failed');
    expect(detachAgents).toHaveBeenCalledTimes(2);
    expect(detachWorkspaces).toHaveBeenCalledTimes(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
