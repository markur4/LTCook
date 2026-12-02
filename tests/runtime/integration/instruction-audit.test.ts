import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PreparedAuditModel } from '../../../runtime/src/services/instruction-audit/authorization.js';
import type { InstructionApplicability } from '../../../runtime/src/services/instruction-audit/inventory.js';
import { InstructionAuditService } from '../../../runtime/src/services/instruction-audit/service.js';
import { resolveInstructionSources } from '../../../runtime/src/services/instruction-audit/sources.js';
import { InstructionAuditState } from '../../../runtime/src/services/instruction-audit/state.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';

const workspaceId = 'fixture-workspace';

async function withService(
  testBody: (fixture: {
    service: InstructionAuditService;
    stateFile: string;
    directory: string;
    requests: () => number;
    replaceEndpoint: () => void;
    changeApplicability: (value: InstructionApplicability) => void;
    advanceTime: (milliseconds: number) => void;
    requestEntered: Promise<void>;
    releaseRequest: () => void;
    settled: () => Promise<void>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-instruction-audit-'));
  const directory = path.join(root, 'checkout');
  await mkdir(directory);
  await writeFile(path.join(directory, 'AGENTS.md'), '# Fixture\nRead the instructions.\n');
  const workspace = await openRepositoryWorkspace(directory);
  const stateFile = path.join(root, 'state.json');
  let endpoint = 'https://fixture.invalid/api';
  let requests = 0;
  let now = Date.now();
  let applicability: InstructionApplicability = 'applies';
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const service = new InstructionAuditService({
    state: new InstructionAuditState(stateFile),
    now: () => now,
    environment: {
      LTCOOK_MODEL_MEDIUM: 'openai-codex/gpt-6.1-terra',
      LTCOOK_MODEL_SMOL: 'openai-codex/gpt-6-luna',
    },
    async workspace(id) {
      if (id !== workspaceId) return undefined;
      return {
        id,
        identity: workspace.identity,
        roots: [{ id: 'workspace', kind: 'workspace', workspace }],
        seeds: [{ rootId: 'workspace', path: 'AGENTS.md', applicability }],
      };
    },
    async model(): Promise<PreparedAuditModel> {
      return {
        identity: endpoint,
        label: 'fixture/model · high',
        local: false,
        boundary: { provider: 'fixture', endpoint, dataHandling: 'Hosted fixture' },
        async complete({ userPrompt }) {
          requests++;
          entered.resolve();
          await release.promise;
          const { cases } = JSON.parse(userPrompt) as { cases: { caseId: string }[] };
          return { output: { results: cases.map(({ caseId }) => ({ caseId, findings: [] })) } };
        },
      };
    },
  });
  async function settled() {
    const timeout = AbortSignal.timeout(3_000);
    while ((await service.command({ action: 'status', workspaceId })).manualRunning) {
      timeout.throwIfAborted();
      await Bun.sleep(5);
    }
  }
  try {
    await testBody({
      service,
      stateFile,
      directory,
      requests: () => requests,
      replaceEndpoint: () => {
        endpoint = 'https://new-fixture.invalid/api';
      },
      changeApplicability(value) {
        applicability = value;
      },
      advanceTime(milliseconds) {
        now += milliseconds;
      },
      requestEntered: entered.promise,
      releaseRequest: release.resolve,
      settled,
    });
  } finally {
    release.resolve();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('global static audit reports installation findings without consulting workspaces or models', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-global-instruction-audit-'));
  const guidance = path.join(root, 'guidance');
  const checkout = path.join(root, 'checkout');
  const stateFile = path.join(root, 'state.json');
  const core = path.join(root, 'runtime', 'resources');
  const globalInstruction = path.join(guidance, 'rules', 'standing.md');
  await Promise.all([
    mkdir(core, { recursive: true }),
    mkdir(path.dirname(globalInstruction), { recursive: true }),
    mkdir(path.join(guidance, 'skills', 'example'), { recursive: true }),
    mkdir(checkout),
  ]);
  await Promise.all([
    writeFile(path.join(core, 'catalog.json'), '[]'),
    writeFile(globalInstruction, 'Always run the global check.\nNever run the global check.\n'),
    writeFile(
      path.join(guidance, 'rules', 'uppercase.MD'),
      'Always run the uppercase check.\nNever run the uppercase check.\n',
    ),
    writeFile(
      path.join(guidance, 'skills', 'example', 'SKILL.md'),
      'Always run the skill check.\nNever run the skill check.\n',
    ),
    writeFile(
      path.join(checkout, 'AGENTS.md'),
      'Always run the workspace check.\nNever run the workspace check.\n',
    ),
  ]);
  const service = new InstructionAuditService({
    state: new InstructionAuditState(stateFile),
    environment: {},
    async workspace() {
      throw new Error('Global Instruction Audit consulted a Paseo workspace.');
    },
    async model() {
      throw new Error('Global Instruction Audit prepared a model.');
    },
    async globalSources() {
      const sources = await resolveInstructionSources({
        appRoot: root,
        environment: { LTCOOK_GUIDANCE_DIR: guidance },
        teams: {
          catalog: () => [],
          resolve() {
            throw new Error('Global Instruction Audit resolved a Team.');
          },
        },
        selectTeam: () => false,
        roots: [
          {
            id: 'workspace',
            kind: 'workspace',
            workspace: await openRepositoryWorkspace(checkout),
          },
        ],
      });
      return {
        ...sources,
        seeds: [
          ...sources.seeds,
          { rootId: 'workspace', path: 'AGENTS.md', applicability: 'applies' },
        ],
      };
    },
  });
  try {
    const result = await service.checkGlobal();
    expect(result.status).toBe('complete');
    expect(result.findings).toEqual([
      expect.objectContaining({
        category: 'contradiction',
        confidence: 'confirmed',
        sources: expect.arrayContaining([
          expect.objectContaining({ label: 'global-guidance/rules/standing.md:1–1' }),
          expect.objectContaining({ label: 'global-guidance/rules/standing.md:2–2' }),
        ]),
      }),
    ]);
    expect(result.coverage).toContainEqual(
      expect.objectContaining({ category: 'verbosity', status: 'not-assessed' }),
    );
    expect(JSON.stringify(result)).not.toContain('Always run the global check.');
    await writeFile(globalInstruction, 'Always run the global check.\n');
    expect((await service.checkGlobal()).findings).toEqual([]);
    await expect(readFile(stateFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('manual static coverage and model choices persist without a hosted grant', async () => {
  await withService(async ({ service, stateFile, requests, settled }) => {
    const before = await service.command({ action: 'status', workspaceId });
    expect(before.settings.enabled).toBe(false);
    expect(before.settings.manual).toEqual({ model: 'mid', reasoning: 'high' });
    expect(before.settings.continuous).toEqual({ model: 'smol', reasoning: 'high' });
    expect(before.conflictCount).toBeNull();
    await service.command({
      action: 'configure',
      workspaceId,
      mode: 'continuous',
      model: { model: 'smol', reasoning: 'low' },
    });
    await service.command({ action: 'run', workspaceId, consent: 'static' });
    await settled();
    const status = await service.command({ action: 'status', workspaceId });
    expect(status.conflictCount).toBeNull();
    expect(status.lastAudit).toBeNull();
    expect(status.latestReport).not.toBeNull();
    expect((await service.report(workspaceId, status.latestReport!.id))?.status).toBe('incomplete');
    expect(requests()).toBe(0);
    const persisted = new InstructionAuditState(stateFile);
    const identity = persisted.identities()[0]!;
    expect(persisted.workspace(workspaceId, identity.identity).settings.continuous.reasoning).toBe(
      'low',
    );
    await expect(service.report('another-workspace', status.latestReport!.id)).rejects.toThrow(
      'unavailable',
    );
  });
});

test('changed endpoints require a new grant and revocation fences an in-flight result', async () => {
  await withService(
    async ({ service, replaceEndpoint, requests, requestEntered, releaseRequest, settled }) => {
      const first = await service.command({ action: 'run', workspaceId });
      expect(first.approval?.mode).toBe('manual');
      replaceEndpoint();
      const changed = await service.command({
        action: 'run',
        workspaceId,
        consent: 'remember',
        boundaryRevision: first.approval?.boundary.revision,
      });
      expect(changed.approval?.boundary.endpoint).toBe('https://new-fixture.invalid/api');
      expect(requests()).toBe(0);
      const started = await service.command({
        action: 'run',
        workspaceId,
        consent: 'remember',
        boundaryRevision: changed.approval?.boundary.revision,
      });
      expect(started.grant).toEqual({ manual: true, continuous: false });
      await requestEntered;
      await service.command({ action: 'revoke', workspaceId, mode: 'manual' });
      releaseRequest();
      await settled();
      const status = await service.command({ action: 'status', workspaceId });
      expect(status.grant.manual).toBe(false);
      expect(status.lastAudit).toBeNull();
      expect(status.conflictCount).toBeNull();
      expect((await service.report(workspaceId, status.latestReport!.id))?.status).toBe(
        'cancelled',
      );
      expect(requests()).toBe(1);
    },
  );
});

test('a source edit during inference records history without replacing current findings', async () => {
  await withService(
    async ({ service, directory, requests, requestEntered, releaseRequest, settled }) => {
      const status = await service.command({ action: 'run', workspaceId });
      await service.command({
        action: 'run',
        workspaceId,
        consent: 'once',
        boundaryRevision: status.approval?.boundary.revision,
      });
      await requestEntered;
      await writeFile(
        path.join(directory, 'AGENTS.md'),
        '# Fixture\nRead the updated instructions.\n',
      );
      releaseRequest();
      await settled();
      const latest = await service.command({ action: 'status', workspaceId });
      expect(latest.lastAudit).toBeNull();
      expect(latest.grant.manual).toBe(false);
      expect(latest.conflictCount).toBeNull();
      expect((await service.report(workspaceId, latest.latestReport!.id))?.status).toBe('outdated');
      expect(requests()).toBe(1);
    },
  );
});

test('revocation invalidates a previously issued hosted confirmation', async () => {
  await withService(async ({ service, requests }) => {
    const first = await service.command({ action: 'run', workspaceId });
    const confirmation = first.approval?.boundary.revision;
    expect(confirmation).toBeDefined();
    await service.command({ action: 'revoke', workspaceId, mode: 'manual' });
    const replay = await service.command({
      action: 'run',
      workspaceId,
      consent: 'remember',
      boundaryRevision: confirmation,
    });
    expect(replay.approval?.boundary.revision).toBeDefined();
    expect(replay.approval?.boundary.revision).not.toBe(confirmation);
    expect(replay.grant.manual).toBe(false);
    expect(replay.manualRunning).toBe(false);
    expect(requests()).toBe(0);
  });
});

test('expired and consumed one-time confirmations cannot dispatch additional inference', async () => {
  await withService(async ({ service, advanceTime, requests, releaseRequest, settled }) => {
    const initial = await service.command({ action: 'run', workspaceId });
    const expired = initial.approval?.boundary.revision;
    expect(expired).toBeDefined();
    advanceTime(10 * 60_000);
    const renewed = await service.command({
      action: 'run',
      workspaceId,
      consent: 'once',
      boundaryRevision: expired,
    });
    const fresh = renewed.approval?.boundary.revision;
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(expired);
    expect(requests()).toBe(0);

    await service.command({ action: 'run', workspaceId, consent: 'once', boundaryRevision: fresh });
    releaseRequest();
    await settled();
    expect(requests()).toBe(1);
    const replay = await service.command({
      action: 'run',
      workspaceId,
      consent: 'once',
      boundaryRevision: fresh,
    });
    expect(replay.approval?.boundary.revision).toBeDefined();
    expect(replay.approval?.boundary.revision).not.toBe(fresh);
    expect(replay.manualRunning).toBe(false);
    expect(requests()).toBe(1);
  });
});

test('manual static reanalysis marks unchanged bytes stale after an applicability change', async () => {
  await withService(async ({ service, directory, changeApplicability, settled, requests }) => {
    await writeFile(path.join(directory, 'AGENTS.md'), 'Always run a check.\nNever run a check.\n');
    await service.command({ action: 'run', workspaceId, consent: 'static' });
    await settled();
    const initial = await service.command({ action: 'status', workspaceId });
    expect(initial.conflicts).toHaveLength(1);
    expect(initial.conflicts[0]?.status).toBe('active');

    changeApplicability('unknown');
    await service.command({ action: 'run', workspaceId, consent: 'static' });
    await settled();
    const updated = await service.command({ action: 'status', workspaceId });
    expect(updated.conflicts).toHaveLength(1);
    expect(updated.conflicts[0]?.id).toBe(initial.conflicts[0]?.id);
    expect(updated.conflicts[0]?.status).toBe('stale');
    expect(requests()).toBe(0);
  });
});

test('file movement keeps finding identity and updates independently navigable report evidence', async () => {
  await withService(async ({ service, directory, settled }) => {
    const file = path.join(directory, 'AGENTS.md');
    const conflict = 'Always run a check.\nNever run a check.\n';
    await writeFile(file, conflict);
    await service.command({ action: 'run', workspaceId, consent: 'static' });
    await settled();
    const first = await service.command({ action: 'status', workspaceId });
    expect(first.conflicts).toHaveLength(1);
    const before = first.conflicts[0]!;
    const originalAnchor = before.sources.find(({ label }) => label.endsWith(':1–1'))!;

    await writeFile(file, `# Updated\n${conflict}`);
    await service.command({ action: 'run', workspaceId, consent: 'static' });
    await settled();
    const second = await service.command({ action: 'status', workspaceId });
    const after = second.conflicts[0]!;
    expect(after.id).toBe(before.id);
    const updatedAnchor = after.sources.find(({ label }) => label.endsWith(':2–2'))!;
    expect(updatedAnchor.id).not.toBe(originalAnchor.id);

    const priorReport = await service.report(workspaceId, first.latestReport!.id);
    expect(priorReport?.findings[0]?.sources).toEqual(before.sources);
    const relocated = await service.source(workspaceId, originalAnchor.id);
    const current = await service.source(workspaceId, updatedAnchor.id);
    expect(relocated).toEqual(current);
    expect(current?.lineStart).toBe(2);
  });
});

test('the last full report remains accessible after partial runs rotate history', async () => {
  await withService(async ({ service, requestEntered, releaseRequest, settled }) => {
    const challenge = await service.command({ action: 'run', workspaceId });
    await service.command({
      action: 'run',
      workspaceId,
      consent: 'once',
      boundaryRevision: challenge.approval?.boundary.revision,
    });
    await requestEntered;
    releaseRequest();
    await settled();
    const full = (await service.command({ action: 'status', workspaceId })).lastAudit;
    expect(full).not.toBeNull();
    for (let index = 0; index < 21; index++) {
      await service.command({ action: 'run', workspaceId, consent: 'static' });
      await settled();
    }
    const status = await service.command({ action: 'status', workspaceId });
    expect(status.lastAudit).toEqual(full);
    expect((await service.report(workspaceId, full!.id))?.status).toBe('complete');
    expect((await service.report(workspaceId, status.latestReport!.id))?.status).toBe('incomplete');
  });
});

test('session Audit binds consent and report provenance to the exact native checkout', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-instruction-audit-session-'));
  const directory = path.join(root, 'checkout');
  await mkdir(directory);
  await writeFile(
    path.join(directory, 'AGENTS.md'),
    [
      'Always run the local check.',
      'Never run the local check.',
      'Use `tool:disabled-tool`.',
      'Use skill `missing-skill`.',
      '[Private log](conversation-history.md)',
    ].join('\n'),
  );
  await writeFile(
    path.join(directory, 'conversation-history.md'),
    'private-session-payload-marker',
  );
  const workspace = await openRepositoryWorkspace(directory);
  const scope = { workspaceId, agentId: 'native-agent-xyz' };
  const stateFile = path.join(root, 'state.json');
  const roots = [{ id: 'workspace', kind: 'workspace' as const, workspace }];
  const seeds = [{ rootId: 'workspace', path: 'AGENTS.md', applicability: 'applies' as const }];
  let nativeSessionId = 'exact-runtime-binding-xyz';
  let captureIndex = 0;
  let captureUnavailable = false;
  let observedPolicyCandidate = 'forbidden-tool';
  let delayProvider = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: string[] = [];
  const service = new InstructionAuditService({
    state: new InstructionAuditState(stateFile),
    environment: {},
    async workspace(id) {
      return id === workspaceId ? { id, identity: 'workspace-identity', roots, seeds } : undefined;
    },
    async session(id, agentId) {
      if (id !== workspaceId || agentId !== scope.agentId) return undefined;
      return {
        id,
        identity: 'session-roots',
        roots,
        seeds,
        session: { agentId, nativeSessionId, checkoutId: workspace.cacheIdentity },
        sourceWorkspaceIds: new Map([['workspace', 'verified-checkout-target']]),
        policy: [
          {
            category: 'tools',
            claim: 'exposed',
            name: 'missing-tool',
            expectation: 'required',
            provenance: 'Authoritative role requirement',
          },
          {
            category: 'tools',
            claim: 'exposed',
            name: 'disabled-tool',
            source: 'harness-pi',
            expectation: 'required',
            provenance: 'Authoritative role requirement',
          },
        ],
        policyRevision: 'stable read-only role policy',
        capturedPolicy: () => [
          {
            category: 'tools',
            claim: 'exposed',
            name: observedPolicyCandidate,
            expectation: 'forbidden',
            provenance: 'Authoritative role restriction',
          },
        ],
      };
    },
    async captureCatalog(selector, { inventory }) {
      if (captureUnavailable) throw new Error('Fixture capture unavailable');
      const session =
        selector.kind === 'agent'
          ? {
              agentId: selector.agentId,
              nativeSessionId,
              checkoutId: workspace.cacheIdentity,
              harness: 'pi' as const,
            }
          : undefined;
      const files = inventory.sources.map((source) => ({
        entryId: source.id,
        rootIdentity: workspace.cacheIdentity,
        rootPath: workspace.root,
        relative: source.path,
        hash: source.hash,
      }));
      return {
        files,
        snapshot: {
          id: `captured-inventory-${++captureIndex}`,
          scope: selector,
          capturedAt: captureIndex,
          session,
          coverage: [
            {
              source: 'harness-pi',
              category: 'tools',
              claim: 'exposed',
              domain: 'Partially observed tools',
              state: 'partial',
            },
          ],
          entries: [
            ...files.map(({ entryId, relative }) => ({
              id: entryId,
              name: relative,
              category: 'instructions' as const,
              source: 'repository' as const,
              scopes: [selector],
              observations: [],
              provenance: [{ origin: 'Fixture guidance', path: relative }],
            })),
            ...['disabled-tool', 'forbidden-tool'].map((name) => ({
              id: name,
              name,
              category: 'tools' as const,
              source: 'harness-pi' as const,
              scopes: [selector],
              provenance: [{ origin: 'Fixture runtime' }],
              observations: session
                ? [
                    {
                      claim: 'exposed' as const,
                      state:
                        name === 'disabled-tool' ? ('excluded' as const) : ('confirmed' as const),
                      freshness: 'current' as const,
                      observedAt: 1,
                      provenance: 'Fixture runtime',
                      agentId: session.agentId,
                      nativeSessionId: session.nativeSessionId,
                      checkoutId: session.checkoutId,
                    },
                  ]
                : [],
            })),
          ],
        },
      };
    },
    async model(): Promise<PreparedAuditModel> {
      return {
        local: false,
        identity: 'fixture-provider',
        label: 'Fixture hosted model',
        boundary: {
          provider: 'fixture',
          endpoint: 'https://fixture.invalid',
          dataHandling: 'Hosted fixture',
        },
        async complete({ userPrompt }) {
          requests.push(userPrompt);
          if (delayProvider) {
            entered.resolve();
            await release.promise;
          }
          const { cases } = JSON.parse(userPrompt) as { cases: { caseId: string }[] };
          return { output: { results: cases.map(({ caseId }) => ({ caseId, findings: [] })) } };
        },
      };
    },
  });
  const sessionStatus = () => service.command({ action: 'status', ...scope });
  async function settled(agentId?: string) {
    const timeout = AbortSignal.timeout(3_000);
    while ((await service.command({ action: 'status', workspaceId, agentId })).manualRunning) {
      timeout.throwIfAborted();
      await Bun.sleep(5);
    }
  }

  try {
    const workspaceConsent = await service.command({ action: 'run', workspaceId });
    const workspaceGrant = workspaceConsent.approval!.boundary.revision;
    await service.command({
      action: 'run',
      workspaceId,
      consent: 'remember',
      boundaryRevision: workspaceGrant,
    });
    await settled();
    const workspaceStatus = await service.command({ action: 'status', workspaceId });
    expect(workspaceStatus.grant.manual).toBe(true);
    expect(workspaceStatus.latestReport?.catalog?.scope).toEqual({
      kind: 'workspace',
      workspaceId,
    });
    requests.length = 0;

    const pending = await service.command({
      action: 'run',
      ...scope,
      consent: 'once',
      boundaryRevision: workspaceGrant,
    });
    expect(pending.manualRunning).toBe(false);
    expect(pending.grant.manual).toBe(false);
    expect(pending.continuousAvailable).toBe(false);
    expect(pending.approval?.boundary.session).toEqual({
      agentId: scope.agentId,
      nativeSessionId,
      checkoutId: workspace.cacheIdentity,
    });
    expect(pending.approval?.boundary.revision).not.toBe(workspaceGrant);
    expect(requests).toEqual([]);
    await expect(
      service.command({ action: 'continuous', ...scope, enabled: true }),
    ).rejects.toThrow('only for a workspace');

    await service.command({ action: 'run', ...scope, consent: 'static' });
    await settled(scope.agentId);
    expect(requests).toEqual([]);
    const current = await sessionStatus();
    const runId = current.latestReport!.id;
    const report = await service.report(workspaceId, runId, scope.agentId);
    expect(report?.catalog?.scope).toEqual({ kind: 'agent', agentId: scope.agentId });
    expect(report?.catalog?.session).toMatchObject({
      nativeSessionId,
      checkoutId: workspace.cacheIdentity,
    });
    expect(await service.report(workspaceId, runId)).toBeNull();
    expect(report?.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'contradiction', confidence: 'confirmed' }),
        expect.objectContaining({ category: 'unavailable-tools', confidence: 'potential' }),
        expect.objectContaining({ category: 'unavailable-skills', confidence: 'potential' }),
        expect.objectContaining({ category: 'missing-capability', confidence: 'potential' }),
        expect.objectContaining({ category: 'missing-capability', confidence: 'confirmed' }),
        expect.objectContaining({ category: 'unexpected-exposure', confidence: 'confirmed' }),
      ]),
    );
    const finding = report?.findings.find(({ category }) => category === 'contradiction');
    expect(finding?.sources[0]?.catalogEntryId).toBeDefined();
    expect(finding?.catalog?.id).toBe(report?.catalog?.id);
    observedPolicyCandidate = 'no-longer-observed';
    expect((await sessionStatus()).latestReport?.id).toBe(runId);
    captureUnavailable = true;
    await service.command({ action: 'run', ...scope, consent: 'static' });
    await settled(scope.agentId);
    const afterFailedCapture = await sessionStatus();
    expect(afterFailedCapture.latestReport?.id).not.toBe(runId);
    expect(afterFailedCapture.latestReport?.catalog).toBeUndefined();
    expect(afterFailedCapture.conflicts.find(({ id }) => id === finding?.id)?.catalog?.id).toBe(
      report?.catalog?.id,
    );
    captureUnavailable = false;
    expect(await service.source(workspaceId, finding!.sources[0]!.id, scope.agentId)).toMatchObject(
      {
        workspaceId: 'verified-checkout-target',
        path: path.join(workspace.root, 'AGENTS.md'),
      },
    );

    const approval = await service.command({ action: 'run', ...scope });
    const approvedNative = nativeSessionId;
    delayProvider = true;
    await service.command({
      action: 'run',
      ...scope,
      consent: 'remember',
      boundaryRevision: approval.approval!.boundary.revision,
    });
    await entered.promise;
    expect(requests.join('\n')).toContain('Always run the local check.');
    expect(requests.join('\n')).not.toContain('private-session-payload-marker');
    expect(requests.join('\n')).not.toContain(approvedNative);
    nativeSessionId = 'replacement-runtime-binding-xyz';
    release.resolve();
    await settled(scope.agentId);
    const replaced = await sessionStatus();
    expect(replaced.grant.manual).toBe(false);
    expect(replaced.latestReport).toBeNull();
    expect(await service.report(workspaceId, runId, scope.agentId)).toBeNull();
    await service.close();
    expect(requests).toHaveLength(1);
    expect(await readFile(stateFile, 'utf8')).not.toContain('private-session-payload-marker');
  } finally {
    release.resolve();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
