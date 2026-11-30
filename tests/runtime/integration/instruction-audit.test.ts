import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PreparedAuditModel } from '../../../runtime/src/services/instruction-audit/authorization.js';
import { InstructionAuditService } from '../../../runtime/src/services/instruction-audit/service.js';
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
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const service = new InstructionAuditService({
    state: new InstructionAuditState(stateFile),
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
