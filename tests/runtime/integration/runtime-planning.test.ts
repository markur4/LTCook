import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import defaultTeam from '@ltcook/team-default';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { codexTest } from '../codex.js';
import { Database } from 'bun:sqlite';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import { ModeRegistry } from '../../../runtime/src/integrations/mode-loader.js';
import { CoordinationStore } from '../../../runtime/src/storage/coordination.js';
import type { Decision, RuntimeEvent } from '../../../runtime/src/workflow-api/index.js';
import { PassScheduler } from '../../../runtime/src/core/pass-scheduler.js';
import {
  readWorkflowDocument,
  resolveWorkflow,
  workflowAnchorCheckout,
} from '../../../runtime/src/core/workflow-documents.js';
import { worktreeIncarnation } from '../../../runtime/src/integrations/pass-worktree-preparation.js';
import team from '@ltcook/team-default-minimal';
import {
  acceptFixtureScope,
  Gate,
  FakeAgents,
  LifecycleAgents,
  temporaryDirectories,
} from './runtime-fixtures.js';
import {
  answerMandatory,
  approval,
  finishFinalStage,
  finishStages,
  fixture,
} from './runtime-planning-fixture.js';

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function askLegacyDecision(f: Awaited<ReturnType<typeof fixture>>, prompt: string) {
  return f.runtime.execute(
    f.snapshot.session.id,
    { kind: 'user' },
    {
      type: 'decision.create',
      planId: f.plan.id,
      category: 'other',
      prompt,
      blocking: true,
    },
  ) as Promise<Decision>;
}

const reviewedFixturePlan =
  '# Plan\n\n**Expected file changes**\n\nNo file changes are proposed.\n';

describe('authoritative planning workflow', () => {
  test('a compatible queued Team change settles before the next approved Pass handoff', async () => {
    const agents = new LifecycleAgents();
    const backend = Object.assign(agents, {
      async inspectTeamOwner(agentId: string) {
        return { provider: 'pi', providerSessionId: `pi-${agentId}` };
      },
      teamTransitions: {
        async reserve() {
          return { status: 'reserved' as const };
        },
        async reload(requestId: string, agentId: string, providerSessionId: string) {
          const prepared = runtime.teamPreparation(id, agentId, requestId);
          if (!prepared) throw new Error('Missing staged configuration');
          runtime.teamLoaded(id, agentId, requestId, providerSessionId, prepared.teamId);
        },
        async archive(_requestId: string, agentId: string) {
          agents.archiveExternally(agentId);
          return { archivedAt: '2026-12-04T11:00:00Z' };
        },
        async release() {},
      },
    });
    const f = await fixture(team, false, true, false, false, 'direct', backend);
    const { runtime } = f;
    const { id } = f.snapshot.session;
    const user = { kind: 'user' } as const;
    try {
      await finishStages(f, 'Resolved', {
        passSpecs: [
          { key: 'first', title: 'First Pass', repositories: [] },
          { key: 'second', title: 'Second Pass', dependsOn: ['first'], repositories: [] },
        ],
      });
      await answerMandatory(f);
      const approvalRecord = (await runtime.execute(id, user, approval(f))) as typeof f.plan;
      const [first, second] = approvalRecord.passIds!;
      const handoff = runtime.snapshot(id).tasks.find(({ passId }) => passId === first)!;
      const assignment = runtime
        .snapshot(id)
        .assignments.find(({ taskId }) => taskId === handoff.id)!;
      const actor = { kind: 'agent', nativeAgentId: assignment.nativeAgentId } as const;
      await runtime.changeTeam({
        nativeAgentId: actor.nativeAgentId,
        requestId: 'between-passes',
        expectedRevision: 0,
        targetTeam: { kind: 'none' },
      });
      expect((await runtime.teamBinding(id)).change?.state).toBe('queued');

      const nextHandoff = new Gate();
      let nextHandoffTeam: string | null | undefined;
      const send = agents.send.bind(agents);
      agents.send = async (agentId, message) => {
        if (message.includes('Approved Plan execution handoff') && message.includes(second!)) {
          nextHandoffTeam = runtime.snapshot(id).session.teamId;
          await runtime.execute(
            id,
            { kind: 'agent', nativeAgentId: agentId },
            {
              type: 'guidance.loaded',
              inspection: { resources: [], diagnostics: [] },
              waitUntilReady: true,
            },
          );
          nextHandoff.resolve();
        }
        await send(agentId, message);
      };
      const evidence = (await runtime.execute(id, actor, {
        type: 'task.create',
        passId: first,
        phase: 'verification',
        title: 'Verify the first Pass',
        description: 'Record its evidence',
        acceptance: 'Record verified evidence',
      })) as { id: string };
      await runtime.execute(id, actor, {
        type: 'report.create',
        assignmentId: assignment.id,
        summary: 'Settled',
        evidence: 'The first Pass handoff outcome is recorded',
      });
      await runtime.execute(id, actor, {
        type: 'task.update',
        taskId: handoff.id,
        status: 'completed',
      });
      const verification = runtime
        .snapshot(id)
        .assignments.find(({ taskId }) => taskId === evidence.id)!;
      await runtime.execute(
        id,
        { kind: 'agent', nativeAgentId: verification.nativeAgentId },
        {
          type: 'report.create',
          assignmentId: verification.id,
          outcome: 'success',
          summary: 'Verified',
          evidence: 'The result satisfies the first Pass',
        },
      );
      await Promise.race([
        nextHandoff.wait(),
        Bun.sleep(2000).then(() => {
          throw new Error('The next handoff never reached native readiness');
        }),
      ]);
      expect(nextHandoffTeam).toBeNull();
      expect(runtime.snapshot(id).passes.find(({ id }) => id === first)?.status).toBe('completed');
      expect(runtime.snapshot(id).passes.find(({ id }) => id === second)?.status).toBe('running');
    } finally {
      await runtime.close();
    }
  });

  test('gates managed saves and delivers exact user edits across a restart without changing approval', async () => {
    const agents = new LifecycleAgents();
    const f = await fixture(team, false, false, true, false, 'direct', agents);
    const id = f.snapshot.session.id;
    const user = { kind: 'user' } as const;
    const digest = (markdown: string) => createHash('sha256').update(markdown).digest('hex');
    const exact = '# Plan\n';
    const firstExternal = `${exact}External text before the first save.\n`;
    const first = `${firstExternal}Keep the first user decision.\n`;
    const external = `${first}Unattributed external line.\n`;
    const second = `${first}User edit before external context.\nUnattributed external line.\nKeep the second user decision.\n`;
    const committedBeforeCrash = `${second}Saved immediately before interruption.\n`;
    let runtime = f.runtime;
    try {
      await answerMandatory(f);
      await finishStages(f);
      await runtime.execute(id, user, approval(f));
      const approvedMode = runtime.snapshot(id).sessionMode!;
      expect(approvedMode.mode).toBe('no-mode');
      await runtime.execute(id, user, {
        type: 'mode.set',
        mode: 'ltcook-plan',
        expectedRevision: approvedMode.revision,
      });
      const selection = { document: 'plan' as const, planId: f.plan.id };
      const working = runtime.workingWorkflowDocument(id, selection);
      expect(working).toMatchObject({ file: f.plan.plan.path, document: 'plan' });
      const file = working!.file;
      expect(runtime.workflowDocument(id, selection)).toEqual({
        kind: 'local',
        markdown: reviewedFixturePlan,
      });
      const leaderId = runtime.snapshot(id).members.find(({ member }) => member.key === 'leader')!
        .binding!.nativeAgentId!;
      expect(await runtime.userWorkflowFile({ action: 'status', file })).toMatchObject({
        kind: 'tracked',
        writable: true,
        digest: digest(exact),
        pending: 0,
      });
      const observed = statSync(file, { bigint: true });
      const nativeRevision = `${observed.dev}:${observed.ino}:${observed.size}:${observed.mtimeNs}`;
      const replacement = `${file}.outside`;
      writeFileSync(replacement, exact);
      renameSync(replacement, file);
      expect(
        await runtime.userWorkflowFile({
          action: 'write',
          file,
          expectedDigest: digest(exact),
          expectedNativeRevision: nativeRevision,
          markdown: first,
        }),
      ).toEqual({ kind: 'conflict' });
      expect(readFileSync(file, 'utf8')).toBe(exact);
      const leader = agents.observations.get(leaderId)!;
      if (leader.state !== 'present') throw new Error('Expected the managed Leader');
      agents.observations.set(leaderId, { ...leader, descendants: 'unknown' });
      expect(
        await runtime.userWorkflowFile({
          action: 'write',
          file,
          expectedDigest: digest(exact),
          markdown: first,
        }),
      ).toMatchObject({ kind: 'busy' });
      agents.observations.set(leaderId, leader);
      const request = {
        nativeAgentId: leaderId,
        workspaceRoot: f.original,
        operation: 'turn' as const,
      };
      const admitPrompt = () => {
        const policy = runtime.nativeWorkflowPolicy(request);
        if (!policy.managed) throw new Error('Expected the managed native Mode');
        const id = randomUUID();
        const result = runtime.nativeWorkflowPolicy({
          ...request,
          admission: {
            action: 'admit',
            purpose: 'prompt',
            id,
            pid: process.pid,
            revision: policy.revision,
            workspaceIdentity: policy.workspaceIdentity,
            accessKey: policy.accessKey,
          },
        });
        if (!result.managed || !result.documentEdits)
          throw new Error('Expected pending user edits');
        return { id, ...result.documentEdits };
      };
      const settlePrompt = (id: string) =>
        runtime.nativeWorkflowPolicy({ ...request, admission: { action: 'settle', id } });
      writeFileSync(file, firstExternal);
      expect(
        await runtime.userWorkflowFile({
          action: 'write',
          file,
          expectedDigest: digest(firstExternal),
          markdown: first,
        }),
      ).toEqual({ kind: 'written' });
      const firstOffer = admitPrompt();
      expect(firstOffer.text).toContain('unknown authorship');
      expect(firstOffer.text).not.toContain('+External text before the first save.');
      settlePrompt(firstOffer.id);
      writeFileSync(file, external);
      expect(
        await runtime.userWorkflowFile({
          action: 'write',
          file,
          expectedDigest: digest(first),
          markdown: 'Stale editor draft',
        }),
      ).toEqual({ kind: 'conflict' });
      expect(readFileSync(file, 'utf8')).toBe(external);
      expect(
        await runtime.userWorkflowFile({
          action: 'write',
          file,
          expectedDigest: digest(external),
          markdown: second,
        }),
      ).toEqual({ kind: 'written' });
      expect(await runtime.userWorkflowFile({ action: 'status', file })).toMatchObject({
        kind: 'tracked',
        external: true,
        pending: 2,
      });

      await runtime.close();
      // > Simulate interruption after the atomic file write and before the durable receipt.
      const database = new Database(f.databasePath);
      try {
        const row = database
          .query<{ value: string }, [string, string]>(
            "SELECT value FROM workflow_records WHERE session_id=? AND kind='working-document-edits' AND id=?",
          )
          .get(id, working!.id)!;
        const record = JSON.parse(row.value);
        database.run(
          "UPDATE workflow_records SET value=? WHERE session_id=? AND kind='working-document-edits' AND id=?",
          [
            JSON.stringify({
              ...record,
              writing: {
                before: { digest: digest(second), markdown: second },
                after: { digest: digest(committedBeforeCrash), markdown: committedBeforeCrash },
              },
            }),
            id,
            working!.id,
          ],
        );
      } finally {
        database.close();
      }
      writeFileSync(file, committedBeforeCrash);
      runtime = createRuntime({
        databasePath: f.databasePath,
        stateDirectory: f.stateDirectory,
        team,
        agents,
      });
      await runtime.openSession({ id, workspaceRoot: f.original });
      const offered = admitPrompt();
      expect(offered.text).toContain('+Keep the first user decision.');
      expect(offered.text).toContain('+Keep the second user decision.');
      expect(offered.text).not.toContain('+Unattributed external line.');
      expect(offered.text).toContain('unknown authorship');
      expect(offered.text).toContain('+Saved immediately before interruption.');
      settlePrompt(offered.id);
      expect(await runtime.userWorkflowFile({ action: 'status', file })).toMatchObject({
        kind: 'tracked',
        pending: 2,
      });
      const retry = admitPrompt();
      runtime.nativeWorkflowPolicy({
        ...request,
        admission: {
          action: 'acknowledge-documents',
          id: retry.id,
          receipt: retry.receipt,
        },
      });
      settlePrompt(retry.id);
      expect(
        await runtime.userWorkflowFile({
          action: 'review',
          file,
          expectedDigest: digest(committedBeforeCrash),
        }),
      ).toMatchObject({ kind: 'tracked', pending: 0, diff: '', external: false });
      expect(runtime.workflowDocument(id, selection)).toEqual({
        kind: 'local',
        markdown: reviewedFixturePlan,
      });
    } finally {
      await runtime.close();
    }
  });

  test('keeps No Team bound to its native owner and dispatches Plan preparation there', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-no-team-'));
    temporaryDirectories.push(directory);
    const agents = new FakeAgents();
    const id = 'standalone-owner';
    agents.agents.set(id, { id, status: 'ready', workspaceRoot: directory });
    const options = {
      databasePath: join(directory, 'coordination.sqlite'),
      stateDirectory: join(directory, 'state'),
      team: defaultTeam,
      agents,
    };
    const runtime = createRuntime(options);
    try {
      const session = await runtime.openSession({
        id,
        leaderAgentId: id,
        workspaceRoot: directory,
        teamSelection: { kind: 'none' },
      });
      expect(session.session.teamId).toBeNull();
      expect(session.session.teamInstanceId).toBeNull();
      expect(session.definition).toBeUndefined();
      expect(session.members.map(({ binding }) => binding?.nativeAgentId)).toEqual([id]);
      await runtime.openSession({ id, workspaceRoot: directory });
      await runtime.execute(id, { kind: 'user' }, { type: 'planning.start', title: 'Solo Plan' });
      const { assignments, sessionMode, members } = runtime.snapshot(id);
      expect(assignments.map(({ nativeAgentId }) => nativeAgentId)).toEqual([id]);
      expect(members).toHaveLength(1);
      expect(sessionMode?.mode).toBe('ltcook-plan');
    } finally {
      await runtime.close();
    }

    const recovered = createRuntime(options);
    try {
      const session = await recovered.openSession({ id, workspaceRoot: directory });
      expect(session.session.teamId).toBeNull();
      expect(session.members[0]?.binding?.nativeAgentId).toBe(id);
      expect(recovered.managedSessionForAgent(id)).toBe(id);
    } finally {
      await recovered.close();
    }
  });

  test('presents and pins review requirements for every approved Pass across reopen', async () => {
    const f = await fixture(defaultTeam);
    const id = f.snapshot.session.id;
    const user = { kind: 'user' } as const;
    const independent = { mode: 'independent', required: true } as const;
    const self = { mode: 'self', required: true } as const;
    try {
      await answerMandatory(f);
      await finishStages(f, 'Resolved', {
        passSpecs: [
          { key: 'first', title: 'Independent review', repositories: [] },
          { key: 'second', title: 'Self review', repositories: [], reviewRequirement: self },
        ],
      });
      const presentation = (await f.runtime.execute(id, user, {
        type: 'planning.show',
        planId: f.plan.id,
      })) as import('../../../runtime/src/workflow-api/index.js').PlanningRecord;
      expect(
        presentation?.presented?.passSpecs.map(({ reviewRequirement }) => reviewRequirement),
      ).toEqual([independent, self]);
      await f.runtime.execute(id, user, approval(f));
      expect(
        f.runtime.snapshot(id).passes.map(({ reviewRequirement }) => reviewRequirement),
      ).toEqual([independent, self]);
    } finally {
      await f.runtime.close();
    }

    const recovered = createRuntime({
      agents: f.agents,
      databasePath: f.databasePath,
      stateDirectory: f.stateDirectory,
      team: {
        ...defaultTeam,
        definition: { ...defaultTeam.definition, reviewPolicy: team.definition.reviewPolicy },
      },
    });
    try {
      const session = await recovered.openSession({ id, workspaceRoot: f.original });
      expect(session.passes.map(({ reviewRequirement }) => reviewRequirement)).toEqual([
        independent,
        self,
      ]);
      const leaderId = session.members.find(({ member }) => member.key === 'leader')?.binding
        ?.nativeAgentId;
      if (!leaderId) throw new Error('Native fixture did not bind the Session Leader');
      await expect(
        recovered.execute(
          id,
          { kind: 'agent', nativeAgentId: leaderId },
          {
            type: 'review.create',
            passId: session.passes[0]!.id,
            outcome: 'accepted',
            summary: 'Incorrect attempt to satisfy an independent gate by self-review',
          },
        ),
      ).rejects.toThrow('not an independent reviewer');
    } finally {
      await recovered.close();
    }
  });

  test('persists authenticated Session Mode and rejects stale or agent transitions', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-session-mode-'));
    temporaryDirectories.push(directory);
    const workspaceRoot = join(directory, 'repo');
    mkdirSync(workspaceRoot);
    const agents = new FakeAgents();
    const options = {
      databasePath: join(directory, 'mode.sqlite'),
      stateDirectory: join(directory, 'state'),
      team,
      agents,
    };
    const runtime = createRuntime(options);
    const sessionId = 'mode-session';
    try {
      const session = await runtime.openSession({ id: sessionId, workspaceRoot });
      expect(session.sessionMode).toEqual({ mode: 'no-mode', revision: 0 });
      const nativeAgentId = session.members.find((member) => member.binding)?.binding
        ?.nativeAgentId;
      if (!nativeAgentId) throw new Error('Native fixture did not bind the Session Leader');
      const request = { nativeAgentId, workspaceRoot, operation: 'turn' } as const;
      expect(runtime.nativeWorkflowPolicy(request)).toMatchObject({
        access: { kind: 'full-access' },
        modeGuidance: [],
      });
      for (const operation of ['create', 'resume'] as const) {
        expect(runtime.nativeWorkflowPolicy({ ...request, operation })).toMatchObject({
          access: { kind: 'read-only' },
          guidance: '',
          modeGuidance: [],
        });
      }
      expect(
        runtime.authorizeTool(
          sessionId,
          nativeAgentId,
          'edit',
          { path: join(directory, 'ordinary-file') },
          { cwd: workspaceRoot, policyRevision: 0 },
        ),
      ).toMatchObject({ allowed: true });
      const setDesign = { type: 'mode.set', mode: 'design', expectedRevision: 0 } as const;
      await expect(
        runtime.execute(sessionId, { kind: 'agent', nativeAgentId }, setDesign),
      ).rejects.toThrow('authenticated user');
      await expect(
        runtime.execute(
          sessionId,
          { kind: 'user' },
          { type: 'planning.continue', planId: 'missing' },
        ),
      ).rejects.toThrow('not registered');
      expect(runtime.snapshot(sessionId).sessionMode).toEqual({ mode: 'no-mode', revision: 0 });
      agents.agents.set(nativeAgentId, { id: nativeAgentId, status: 'running' });
      await expect(runtime.execute(sessionId, { kind: 'user' }, setDesign)).rejects.toThrow('idle');
      agents.agents.set(nativeAgentId, { id: nativeAgentId, status: 'ready' });
      await expect(runtime.execute(sessionId, { kind: 'user' }, setDesign)).resolves.toEqual({
        mode: 'ltcook-design',
        revision: 1,
      });
      await expect(runtime.execute(sessionId, { kind: 'user' }, setDesign)).rejects.toThrow(
        'changed',
      );
      expect(
        runtime.nativeWorkflowPolicy({ nativeAgentId, workspaceRoot, operation: 'turn' }),
      ).toMatchObject({
        managed: true,
        mode: 'ltcook-design',
        revision: 1,
        access: { kind: 'read-only' },
      });
      expect(runtime.nativeWorkflowPolicy({ ...request, operation: 'resume' })).toMatchObject({
        access: { kind: 'read-only' },
        guidance: '',
        modeGuidance: [],
      });
      expect(
        runtime.authorizeTool(
          sessionId,
          nativeAgentId,
          'bash',
          {},
          {
            cwd: workspaceRoot,
            policyRevision: 1,
          },
        ).allowed,
      ).toBe(false);
      expect(
        runtime.authorizeTool(
          sessionId,
          nativeAgentId,
          'read',
          { path: join(directory, 'owner') },
          {
            cwd: workspaceRoot,
            policyRevision: 1,
          },
        ).allowed,
      ).toBe(false);
      await expect(
        runtime.execute(
          sessionId,
          { kind: 'user' },
          {
            type: 'workflow.chat',
            requestId: 'return-to-no-mode',
            text: 'Return to No-Mode',
          },
        ),
      ).resolves.toEqual({ kind: 'applied' });
      expect(runtime.snapshot(sessionId).sessionMode).toEqual({ mode: 'no-mode', revision: 2 });
    } finally {
      await runtime.close();
    }
    const previousStore = new CoordinationStore(options.databasePath);
    try {
      previousStore.putRecord(sessionId, 'session-mode', {
        id: 'mode',
        mode: 'chat',
        revision: 1,
      });
    } finally {
      previousStore.close();
    }
    const recovered = createRuntime(options);
    try {
      const snapshot = await recovered.openSession({ id: sessionId, workspaceRoot });
      expect(snapshot.sessionMode).toEqual({ mode: 'no-mode', revision: 1 });
    } finally {
      await recovered.close();
    }
  });

  test('discovers and selects a Mode contributed by an installed package', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-mode-catalog-'));
    temporaryDirectories.push(directory);
    const app = join(directory, 'app');
    const modules = join(app, 'modules', 'modes');
    cpSync(resolve(import.meta.dir, '../../../modules/modes'), modules, { recursive: true });
    const installedFiles = new Set(
      readdirSync(modules, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(app, join(entry.parentPath, entry.name)).replaceAll('\\', '/')),
    );
    const scopePath = 'runtime/resources/modes/scope.md';
    mkdirSync(join(app, 'runtime/resources/modes'), { recursive: true });
    cpSync(resolve(import.meta.dir, '../../..', scopePath), join(app, scopePath));
    expect(() => ModeRegistry.load(app, installedFiles)).toThrow(scopePath);
    installedFiles.add(scopePath);
    const custom = join(modules, 'test-mode');
    mkdirSync(custom);
    const manifest = {
      apiVersion: 1,
      id: 'test-mode',
      name: 'Test Mode',
      guidance: 'guidance.md',
      skills: [],
      templates: [],
      actions: [],
    };
    const declare = (ltcookMode: typeof manifest) =>
      writeFileSync(join(custom, 'package.json'), JSON.stringify({ ltcookMode }));
    declare(manifest);
    writeFileSync(join(custom, 'guidance.md'), 'Use the installed Test Mode guidance.');
    const workspaceRoot = join(directory, 'workspace');
    mkdirSync(workspaceRoot);
    const sessionId = 'installed-mode';
    const agents = new FakeAgents();
    agents.agents.set(sessionId, { id: sessionId, status: 'ready', workspaceRoot });
    const options = {
      databasePath: join(directory, 'state.sqlite'),
      stateDirectory: join(directory, 'state'),
      agents,
    };
    const user = { kind: 'user' } as const;
    expect(ModeRegistry.load(app, installedFiles).get('test-mode')).toBeUndefined();
    installedFiles.add('modules/modes/test-mode/package.json');
    expect(() => ModeRegistry.load(app, installedFiles)).toThrow(
      'Mode resource is not part of the installed build: guidance.md',
    );
    installedFiles.add('modules/modes/test-mode/guidance.md');
    const runtime = createRuntime({ ...options, modes: ModeRegistry.load(app, installedFiles) });
    try {
      const opened = await runtime.openSession({
        id: sessionId,
        leaderAgentId: sessionId,
        workspaceRoot,
        teamSelection: { kind: 'none' },
      });
      expect(opened.modeCatalog).toContainEqual({ id: 'test-mode', name: 'Test Mode' });
      expect(opened.session.teamId).toBeNull();
      const leaderId = opened.members.find(({ binding }) => binding?.state === 'bound')?.binding
        ?.nativeAgentId;
      if (!leaderId) throw new Error('Missing fixture owner');
      await runtime.openSession({ id: sessionId, workspaceRoot });
      await runtime.execute(sessionId, user, {
        type: 'mode.set',
        mode: 'test-mode',
        expectedRevision: 0,
      });
      expect(
        runtime.nativeWorkflowPolicy({ nativeAgentId: leaderId, workspaceRoot, operation: 'turn' }),
      ).toMatchObject({
        mode: 'test-mode',
        guidance: expect.stringContaining('Use the installed Test Mode guidance.'),
        modeGuidance: [{ scope: 'mode', modeId: 'test-mode', path: 'guidance.md', kind: 'rule' }],
        access: { kind: 'read-only' },
      });
    } finally {
      await runtime.close();
    }

    declare({ ...manifest, id: 'ltcook-design' });
    expect(() => ModeRegistry.load(app)).toThrow('Duplicate Mode ID: ltcook-design');
    declare({ ...manifest, apiVersion: 2 });
    expect(() => ModeRegistry.load(app)).toThrow('apiVersion');
    declare({ ...manifest, guidance: 'missing.md' });
    expect(() => ModeRegistry.load(app)).toThrow('missing.md');
    rmSync(custom, { recursive: true });

    const recovered = createRuntime({ ...options, modes: ModeRegistry.load(app) });
    try {
      const reopened = await recovered.openSession({
        id: sessionId,
        workspaceRoot,
        teamSelection: { kind: 'none' },
      });
      expect(reopened.sessionMode).toEqual({ mode: 'test-mode', revision: 1 });
      expect(reopened.modeCatalog?.some(({ id }) => id === 'test-mode')).toBe(false);
      await expect(
        recovered.execute(sessionId, user, {
          type: 'mode.set',
          mode: 'no-mode',
          expectedRevision: 1,
        }),
      ).resolves.toEqual({ mode: 'no-mode', revision: 2 });
    } finally {
      await recovered.close();
    }
  });

  codexTest(
    'a fresh native Codex binding recovers and serializes Chat writes with workflow claims',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'ltcook-managed-chat-'));
      temporaryDirectories.push(directory);
      const repository = join(directory, 'repo');
      const workspaceRoot = join(directory, 'chat-worktree');
      mkdirSync(repository);
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
      git('init', '-b', 'main');
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        'commit',
        '--no-gpg-sign',
        '--allow-empty',
        '-m',
        'Fixture',
      );
      const startRevision = git('rev-parse', 'HEAD');
      git('worktree', 'add', '-b', 'chat-worktree', workspaceRoot, startRevision);
      const databasePath = join(directory, 'core.sqlite');
      const agents = new LifecycleAgents();
      const id = 'codex-new';
      const old = 'codex-existing';
      const options = { databasePath, stateDirectory: join(directory, 'state'), team, agents };
      const record = (nativeAgentId: string) => ({
        id: nativeAgentId,
        workspaceRoot,
        codex: { nativeAgentId },
      });
      const policy = { nativeAgentId: id, workspaceRoot, operation: 'turn' } as const;
      const turnId = 'chat-turn';
      let runtime = createRuntime(options);
      try {
        agents.observations.set(old, {
          id: old,
          state: 'closed',
          workspaceRoot,
          parentAgentId: null,
          pendingWork: false,
          descendants: 'clear',
        });
        await expect(runtime.openSession(record(old))).rejects.toThrow('fresh Paseo agent');
        expect(runtime.nativeWorkflowPolicy({ ...policy, nativeAgentId: old })).toEqual({
          managed: false,
        });
        await runtime.openSession(record(id));
        expect(agents.creates).toBe(0);
        const available = runtime.nativeWorkflowPolicy(policy);
        expect(available).toMatchObject({ managed: true, access: { kind: 'full-access' } });
        if (!available.managed) throw new Error('Expected a verified managed binding');
        const admit = {
          ...policy,
          admission: {
            action: 'admit',
            id: turnId,
            pid: process.pid,
            revision: available.revision,
            workspaceIdentity: available.workspaceIdentity,
            accessKey: available.accessKey,
          },
        } as const;
        const originalCheckout = join(directory, 'original-chat-checkout');
        renameSync(workspaceRoot, originalCheckout);
        try {
          mkdirSync(workspaceRoot);
          expect(() => runtime.nativeWorkflowPolicy(admit)).toThrow('checkout changed');
        } finally {
          rmSync(workspaceRoot, { recursive: true, force: true });
          renameSync(originalCheckout, workspaceRoot);
        }
        expect(runtime.nativeWorkflowPolicy(admit)).toEqual(available);
        agents.agents.set(id, { id, status: 'ready' });
        agents.observations.set(id, {
          id,
          state: 'present',
          workspaceRoot,
          parentAgentId: null,
          pendingWork: false,
          descendants: 'clear',
        });
        await runtime.close();
        runtime = createRuntime(options);
        await runtime.openSession(record(id));
        expect(agents.creates).toBe(0);
        await runtime.openSession({ id, workspaceRoot });
        const design = { type: 'mode.set', mode: 'design', expectedRevision: 0 } as const;
        await expect(runtime.execute(id, { kind: 'user' }, design)).rejects.toThrow(
          'managed native work to finish',
        );
        expect(() =>
          runtime.nativeWorkflowPolicy({
            ...admit,
            admission: { ...admit.admission, id: 'later' },
          }),
        ).toThrow('Previous managed native work');
        runtime.nativeWorkflowPolicy({ ...policy, admission: { action: 'settle', id: 'older' } });
        expect(() =>
          runtime.nativeWorkflowPolicy({
            ...admit,
            admission: { ...admit.admission, id: 'later' },
          }),
        ).toThrow('Previous managed native work');
        const prepare = {
          type: 'planning.design.start',
          title: 'Claim the active checkout',
          prepareOnly: true,
          checkout: {
            kind: 'adopt',
            path: workspaceRoot,
            branch: 'chat-worktree',
            startRevision,
            targetBranch: 'main',
          },
        } as const;
        const planner = 'claim-while-chat-running';
        await runtime.openSession({ id: planner, workspaceRoot: repository });
        await expect(runtime.execute(planner, { kind: 'user' }, prepare)).rejects.toThrow(
          'managed native work in this checkout',
        );
        expect(runtime.nativeWorkflowPolicy(policy)).toMatchObject({
          access: { kind: 'full-access' },
        });
        runtime.nativeWorkflowPolicy({ ...policy, admission: { action: 'settle', id: turnId } });
        const next = 'claim-after-chat-settled';
        await runtime.openSession({ id: next, workspaceRoot: repository });
        await expect(runtime.execute(next, { kind: 'user' }, prepare)).resolves.toMatchObject({
          documentCheckout: workspaceRoot,
        });
        expect(runtime.nativeWorkflowPolicy(policy)).toMatchObject({
          managed: true,
          access: { kind: 'read-only' },
          reason: 'A managed workflow has claimed this checkout',
        });
        expect(() => runtime.nativeWorkflowPolicy(admit)).toThrow('claimed this checkout');
        await expect(runtime.execute(id, { kind: 'user' }, design)).resolves.toEqual({
          mode: 'ltcook-design',
          revision: 1,
        });
        expect(runtime.nativeWorkflowPolicy(policy)).toMatchObject({
          access: { kind: 'read-only' },
        });
        expect(() => runtime.nativeWorkflowPolicy(admit)).toThrow('Mode changed');
      } finally {
        await runtime.close();
      }
    },
  );

  test('registers independent canonical documents for direct Plan entry', async () => {
    const f = await fixture(team, false, false, false, false, 'direct');
    const id = f.snapshot.session.id;
    try {
      expect(f.plan.plan.path).toBe(
        join(f.stateDirectory, 'documents/plans', f.plan.plan.id, 'PLAN.md'),
      );
      expect(f.plan.design.path).toBe(
        join(f.stateDirectory, 'documents/designs', f.plan.design.id, 'DESIGN.md'),
      );
      expect(f.plan.design.id).not.toBe(f.plan.plan.id);
      const prefill = f.runtime
        .snapshot(id)
        .tasks.find(({ requestId }) => requestId === `${f.plan.id}:prefill`);
      expect(prefill?.description).toContain(
        'Use ltcook_ried for sections or refresh when it is offered.',
      );
      expect(prefill?.description).toContain('Otherwise, use authorized native reads');
      expect(prefill?.description).not.toContain('call ltcook_ried for the inventory');
      await finishStages(f);
      await answerMandatory(f);
      const consent = approval(f);
      const stored = await f.runtime.execute(
        id,
        { kind: 'user' },
        { type: 'planning.show', planId: f.plan.id },
      );
      expect(stored).toMatchObject({
        presented: { id: consent.presentationId, markdown: '# Plan\n' },
      });
      const open = {
        type: 'mode.action',
        expectedRevision: f.runtime.snapshot(id).sessionMode!.revision,
        action: {
          name: 'present-plan',
          planId: f.plan.id,
          presentationId: consent.presentationId!,
        },
      } as const;
      await expect(f.runtime.execute(id, { kind: 'user' }, open)).resolves.toMatchObject({
        id: consent.presentationId,
        markdown: '# Plan\n',
      });
      await expect(
        f.runtime.execute(
          id,
          { kind: 'user' },
          {
            ...open,
            action: { ...open.action, presentationId: 'stale-presentation' },
          },
        ),
      ).rejects.toThrow('presentation changed');
      await expect(
        f.runtime.execute(
          id,
          { kind: 'user' },
          {
            ...consent,
            presentationId: 'different-presentation',
          },
        ),
      ).rejects.toThrow('stale');
      writeFileSync(f.plan.plan.path, '# Edited working Plan\n');
      await expect(f.runtime.execute(id, { kind: 'user' }, consent)).rejects.toThrow(
        'working Plan changed',
      );
      expect(f.runtime.snapshot(id).passes).toHaveLength(0);
      writeFileSync(f.plan.plan.path, '# Plan\n');
      await f.runtime.execute(
        id,
        { kind: 'user' },
        { type: 'planning.continue', planId: f.plan.id },
      );
      await finishFinalStage(f, 'Resolved', {});
      const currentConsent = approval(f);
      expect(currentConsent.revision).toBe(consent.revision);
      expect(currentConsent.presentationId).not.toBe(consent.presentationId);
      await expect(f.runtime.execute(id, { kind: 'user' }, consent)).rejects.toThrow('stale');
      const leaderId = f.snapshot.members[0]?.binding?.nativeAgentId;
      if (!leaderId) throw new Error('The fixture Leader is required for native approval.');
      expect(() =>
        f.runtime.bindDecisionPresentation({
          sessionId: id,
          planId: f.plan.id,
          decisionId: '',
          requestId: 'stale-native-dialog',
          nativeAgentId: leaderId,
          kind: 'approval',
          revision: consent.revision,
          presentationId: consent.presentationId,
        }),
      ).toThrow('not ready');
      await f.runtime.execute(
        id,
        { kind: 'user' },
        {
          type: 'mode.set',
          mode: 'design',
          expectedRevision: f.runtime.snapshot(id).sessionMode!.revision,
        },
      );
      const leader = f.agents.agents.get(leaderId)!;
      f.agents.agents.set(leaderId, { ...leader, status: 'running' });
      await expect(f.runtime.execute(id, { kind: 'user' }, currentConsent)).rejects.toThrow(
        'idle boundary',
      );
      expect(f.runtime.snapshot(id).passes).toHaveLength(0);
      f.agents.agents.set(leaderId, leader);
      const approved = await f.runtime.execute(id, { kind: 'user' }, currentConsent);
      expect(f.runtime.snapshot(id).sessionMode?.mode).toBe('no-mode');
      writeFileSync(f.plan.plan.path, '# Later working edits\n');
      expect(await f.runtime.execute(id, { kind: 'user' }, currentConsent)).toEqual(approved);
      expect(f.runtime.snapshot(id).passes).toHaveLength(1);
    } finally {
      await f.runtime.close();
    }
  });

  test.each([false, true])(
    'offers the linked preparation guidance during Goal admission (No Team: %s)',
    async (withoutTeam) => {
      const f = await fixture(
        team,
        false,
        false,
        true,
        false,
        'direct',
        undefined,
        true,
        withoutTeam,
      );
      const { runtime, original } = f;
      try {
        const sessionId = f.snapshot.session.id;
        const nativeAgentId = runtime
          .snapshot(sessionId)
          .members.find(({ binding }) => binding?.state === 'bound')?.binding?.nativeAgentId;
        if (!nativeAgentId) throw new Error('Missing fixture owner');
        const policy = runtime.nativeWorkflowPolicy({
          nativeAgentId,
          workspaceRoot: original,
          operation: 'turn',
        });
        expect(policy).toMatchObject({
          mode: 'ltcook-goal',
          modeGuidance: [
            { scope: 'mode', modeId: 'ltcook-goal', path: 'guidance.md', kind: 'rule' },
            { scope: 'mode', modeId: 'ltcook-goal', path: 'skills/goal.md', kind: 'skill' },
            { scope: 'mode', modeId: 'ltcook-plan', path: 'guidance.md', kind: 'rule' },
            { scope: 'mode', modeId: 'ltcook-plan', path: 'skills/plan.md', kind: 'skill' },
            {
              scope: 'mode',
              modeId: 'ltcook-plan',
              path: 'runtime/resources/modes/scope.md',
              kind: 'skill',
            },
          ],
          access: { kind: 'read-only' },
        });
        if (!policy.managed) throw new Error('Missing managed admission');
        expect(policy.guidance).toContain('Prepare the registered Plan');
        expect(policy.guidance).toContain('Follow the authorized Goal and Plan');
        expect(policy.guidance.match(/^# Agree on expected changes$/gm)).toHaveLength(1);
      } finally {
        await runtime.close();
      }
    },
  );

  test('settles the authored Design once through its declared Mode action', async () => {
    const f = await fixture(team, false, false, true, false, 'design');
    let runtime = f.runtime;
    const { plan } = f;
    const sessionId = f.snapshot.session.id;
    const nativeAgentId = f.snapshot.members.find(({ binding }) => binding?.state === 'bound')
      ?.binding?.nativeAgentId;
    if (!nativeAgentId) throw new Error('Missing fixture owner');
    const guidance = () => {
      const policy = runtime.nativeWorkflowPolicy({
        nativeAgentId,
        workspaceRoot: f.original,
        operation: 'turn',
      });
      if (!policy.managed) throw new Error('Missing managed admission');
      return policy.guidance;
    };
    const user = { kind: 'user' } as const;
    const before = runtime.snapshot(sessionId).sessionMode!;
    const markdown = '# Mode lifecycle Design\n';
    const expectedDigest = createHash('sha256').update(markdown).digest('hex');
    const finish = {
      type: 'mode.action',
      expectedRevision: before.revision,
      action: { name: 'finish-design', planId: plan.id, expectedDigest },
    } as const;
    try {
      expect(guidance()).toContain('# Design method');
      expect(guidance().match(/^# Agree on expected changes$/gm)).toHaveLength(1);
      expect(readFileSync(plan.design.path, 'utf8')).toContain('## Design Decisions');
      await expect(runtime.execute(sessionId, user, finish)).rejects.toThrow('Finish writing');
      writeFileSync(plan.design.path, markdown);
      const settled = await runtime.execute(sessionId, user, finish);
      expect(settled).toMatchObject({
        planId: plan.id,
        revision: expectedDigest,
      });
      writeFileSync(plan.design.path, '# Later working Design draft\n');
      expect(await runtime.execute(sessionId, user, finish)).toEqual(settled);
      const continuePlan = {
        ...finish,
        action: { name: 'continue-to-plan', planId: plan.id },
      } as const;
      const continued = await runtime.execute(sessionId, user, continuePlan);
      expect(runtime.snapshot(sessionId).sessionMode?.mode).toBe('ltcook-plan');
      expect(guidance()).toContain('# Plan method');
      expect(guidance()).not.toContain('# Design method');
      expect(guidance().match(/^# Agree on expected changes$/gm)).toHaveLength(1);
      expect(runtime.snapshot(sessionId).planning[0]?.design.path).toBe(plan.design.path);
      expect(readFileSync(plan.plan.path, 'utf8')).toContain('## Passes and timeline');
      expect(await runtime.execute(sessionId, user, finish)).toEqual(settled);
      await runtime.close();
      runtime = createRuntime({
        databasePath: f.databasePath,
        stateDirectory: f.stateDirectory,
        team,
        agents: f.agents,
      });
      await runtime.openSession({ id: sessionId, workspaceRoot: f.original });
      expect(await runtime.execute(sessionId, user, continuePlan)).toEqual(continued);
      expect(runtime.snapshot(sessionId).planning).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  });

  test('recovers the exact Mode continuation after preparation dispatch fails', async () => {
    const selected = {
      ...team,
      selectAssignee() {
        throw new Error('Fixture assignment dispatch failed');
      },
    };
    const f = await fixture(selected, false, false, false, false, 'design');
    let runtime = f.runtime;
    const { id } = f.snapshot.session;
    const command = {
      type: 'mode.action',
      expectedRevision: runtime.snapshot(id).sessionMode!.revision,
      action: { name: 'continue-to-plan', planId: f.plan.id },
    } as const;
    const user = { kind: 'user' } as const;
    try {
      await expect(runtime.execute(id, user, command)).rejects.toThrow('The command was saved');
      expect(runtime.snapshot(id).sessionMode?.mode).toBe('ltcook-plan');
      expect(runtime.snapshot(id).planning[0]?.preparationOnly).toBe(false);
      await runtime.close();
      runtime = createRuntime({
        databasePath: f.databasePath,
        stateDirectory: f.stateDirectory,
        team,
        agents: f.agents,
      });
      await runtime.openSession({ id, workspaceRoot: f.original });
      expect(await runtime.execute(id, user, command)).toMatchObject({
        id: f.plan.id,
        stage: 'prefill',
      });
      expect(runtime.snapshot(id).assignments).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  });

  test('an explicit Mode selection keeps one preparation across concurrent requests and restart', async () => {
    const f = await fixture(team, false, false, false, false, 'design');
    let runtime = f.runtime;
    const { id } = f.snapshot.session;
    const user = { kind: 'user' } as const;
    try {
      await runtime.execute(id, user, {
        type: 'mode.select',
        mode: 'design',
        expectedRevision: runtime.snapshot(id).sessionMode!.revision,
        planId: f.plan.id,
      });
      const alternative = (await runtime.execute(id, user, {
        type: 'planning.design.start',
        title: 'Alternative Design',
      })) as typeof f.plan;
      expect(runtime.snapshot(id).modeDocument?.planId).toBe(alternative.id);
      writeFileSync(alternative.design.path, Buffer.alloc(260 * 1024));
      expect(runtime.snapshot(id).modeActions?.some(({ name }) => name === 'finish-design')).toBe(
        false,
      );
      expect(
        runtime.snapshot(id).modeSelections?.find(({ id }) => id === 'no-mode')?.available,
      ).toBe(true);
      writeFileSync(alternative.design.path, '# Alternative Design\n');
      const expectedRevision = runtime.snapshot(id).sessionMode!.revision;
      const select = { type: 'mode.select', mode: 'plan', expectedRevision } as const;
      expect(
        runtime.snapshot(id).modeSelections?.find(({ id }) => id === 'ltcook-plan'),
      ).toMatchObject({
        preparation: [
          { id: f.plan.id, title: f.plan.title },
          { id: alternative.id, title: alternative.title },
        ],
      });
      await expect(runtime.execute(id, user, select)).rejects.toThrow('Choose which registered');
      expect(runtime.snapshot(id).sessionMode?.revision).toBe(expectedRevision);
      expect(
        await runtime.execute(id, user, {
          type: 'workflow.chat',
          requestId: 'ambiguous-mode',
          text: "Let's plan this",
        }),
      ).toMatchObject({ kind: 'choose' });
      const chosen = { ...select, planId: alternative.id };
      const [first, retry] = await Promise.all([
        runtime.execute(id, user, chosen),
        runtime.execute(id, user, chosen),
      ]);
      expect(retry).toEqual(first);
      expect(runtime.snapshot(id).modeDocument).toEqual({
        planId: alternative.id,
        document: 'plan',
        goalId: undefined,
      });
      await runtime.close();
      runtime = createRuntime({
        databasePath: f.databasePath,
        stateDirectory: f.stateDirectory,
        team,
        agents: f.agents,
      });
      await runtime.openSession({ id, workspaceRoot: f.original });
      expect(await runtime.execute(id, user, chosen)).toEqual(first);
      expect(runtime.snapshot(id).workflow?.planId).toBe(alternative.id);
      expect(runtime.snapshot(id).planning).toHaveLength(2);
      expect(
        runtime.snapshot(id).planning.find(({ id }) => id === f.plan.id)?.preparationOnly,
      ).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  test('only authenticated explicit chat can answer a frozen Question and retries keep the result', async () => {
    const f = await fixture();
    const { id } = f.snapshot.session;
    const actor = { kind: 'user' } as const;
    try {
      await finishStages(f);
      await answerMandatory(f);
      const presentation = f.runtime.snapshot(id).planning[0]!.presentationId;
      const questionId = f.runtime
        .snapshot(id)
        .questions?.find(
          ({ subject }) =>
            subject.kind === 'plan-approval' && subject.presentationId === presentation,
        )?.id;
      expect(questionId).toBeTruthy();
      const approve = {
        type: 'workflow.chat',
        requestId: 'exact-chat',
        text: `answer ${questionId}: approve plan`,
      } as const;
      const leaderId = f.runtime.snapshot(id).members.find(({ binding }) => binding?.nativeAgentId)
        ?.binding?.nativeAgentId;
      expect(leaderId).toBeTruthy();
      await expect(
        f.runtime.execute(id, { kind: 'agent', nativeAgentId: leaderId! }, approve),
      ).rejects.toThrow('authenticated user');
      expect(
        await f.runtime.execute(id, actor, {
          ...approve,
          requestId: 'ordinary-chat',
          text: 'I approve this Plan as a useful starting point for discussion',
        }),
      ).toEqual({ kind: 'ordinary' });
      expect(
        await f.runtime.execute(id, actor, {
          ...approve,
          requestId: 'ambiguous-addressed-answer',
          text: `answer ${questionId}: yes`,
        }),
      ).toMatchObject({ kind: 'choose' });
      expect(f.runtime.snapshot(id).planning[0]?.stage).toBe('awaiting-approval');
      expect(await f.runtime.execute(id, actor, approve)).toEqual({ kind: 'applied' });
      expect(await f.runtime.execute(id, actor, approve)).toEqual({ kind: 'applied' });
      expect(
        f.runtime
          .snapshot(id)
          .questions?.find(
            ({ subject }) =>
              subject.kind === 'plan-approval' && subject.presentationId === presentation,
          ),
      ).toMatchObject({ answer: { kind: 'option', optionId: 'approve-plan' } });
      expect(f.runtime.snapshot(id).approvals).toHaveLength(1);
    } finally {
      await f.runtime.close();
    }
  });

  test('a preparing Goal can switch between its own Plan and Goal documents without creating more drafts', async () => {
    const f = await fixture(team, false, false, false, false, 'design', undefined, true);
    const { id } = f.snapshot.session;
    const user = { kind: 'user' } as const;
    const select = (mode: string, planId?: string) =>
      f.runtime.execute(id, user, {
        type: 'mode.select',
        mode,
        planId,
        expectedRevision: f.runtime.snapshot(id).sessionMode!.revision,
      });
    try {
      await select('goal');
      const beforeContinue = f.runtime.snapshot(id);
      expect(beforeContinue.modeDocument?.document).toBe('goal');
      await f.runtime.execute(id, user, { type: 'planning.continue', planId: f.plan.id });
      expect(f.runtime.snapshot(id).modeDocument?.document).toBe('plan');
      expect(f.runtime.snapshot(id).sessionMode?.revision).toBe(
        beforeContinue.sessionMode!.revision + 1,
      );
      expect(
        f.runtime.snapshot(id).modeSelections?.find(({ id }) => id === 'ltcook-design'),
      ).toMatchObject({
        available: false,
        preparation: [],
      });
      await expect(select('design')).rejects.toThrow('Mode is unavailable');
      await select('goal');
      expect(f.runtime.snapshot(id).modeDocument?.document).toBe('goal');
      await select('plan', f.plan.id);
      expect(f.runtime.snapshot(id).modeDocument?.document).toBe('plan');
      await select('goal');
      expect(f.runtime.snapshot(id).modeDocument?.document).toBe('goal');
      await select('plan', f.plan.id);
      expect(f.runtime.snapshot(id).modeDocument?.document).toBe('plan');
      expect(f.runtime.snapshot(id).sessionMode?.mode).toBe('ltcook-goal');
      expect(f.runtime.snapshot(id).planning.map(({ id }) => id)).toEqual([f.plan.id]);
    } finally {
      await f.runtime.close();
    }
  });

  test('only final submission emits a presentation when prefill delivery is still settling', async () => {
    const agents = new FakeAgents();
    const started = new Gate();
    const settle = new Gate();
    const send = agents.send.bind(agents);
    agents.send = async (id, message) => {
      if (message.includes('Planning plan.finalize.')) {
        started.resolve();
        await settle.wait();
      }
      return send(id, message);
    };
    const events: RuntimeEvent[] = [];
    const f = await fixture(
      team,
      false,
      false,
      false,
      false,
      'legacy',
      agents,
      false,
      false,
      (event) => events.push(event),
    );
    const { id } = f.snapshot.session;
    const first = f.runtime.snapshot(id).assignments.find(({ id }) => id === f.plan.assignmentId)!;
    writeFileSync(f.plan.plan.path, '# Exact presentation\n');
    const prefill = f.runtime.execute(
      id,
      { kind: 'agent', nativeAgentId: first.nativeAgentId },
      {
        type: 'planning.submit',
        planId: f.plan.id,
        assignmentId: first.id,
        summary: 'Prefilled',
        evidence: 'Written working Plan',
      },
    );
    try {
      await Promise.race([
        started.wait(),
        prefill.then(() => {
          throw new Error('Finalization dispatch did not reach the held delivery');
        }),
      ]);
      await finishFinalStage(f, 'Resolved', {});
      const { presentationId, revision } = f.runtime.snapshot(id).planning[0]!;
      settle.resolve();
      await prefill;
      expect(events.filter(({ type }) => type === 'plan.presented')).toEqual([
        { type: 'plan.presented', sessionId: id, planId: f.plan.id, presentationId, revision },
      ]);
    } finally {
      settle.resolve();
      await prefill.catch(() => undefined);
      await f.runtime.close();
    }
  });

  test('a Design registration continues in place and cannot be selected by another Session', async () => {
    const f = await fixture(team, false, false, false, false, 'design');
    const user = { kind: 'user' as const };
    const first = f.snapshot.session.id;
    try {
      expect(f.plan.stage).toBe('preparing');
      expect(f.plan.assignmentId).toBeUndefined();
      const other = await f.runtime.openSession({
        id: 'foreign-design',
        workspaceRoot: f.original,
      });
      await expect(
        f.runtime.execute(other.session.id, user, {
          type: 'planning.start',
          title: 'Foreign Design',
          designPath: f.plan.design.path,
        }),
      ).rejects.toThrow('another Session');
      writeFileSync(f.plan.design.path, '# Prepared Design\n');
      const next = await f.runtime.execute(first, user, {
        type: 'planning.continue',
        planId: f.plan.id,
      });
      expect(next).toMatchObject({
        id: f.plan.id,
        design: f.plan.design,
        plan: f.plan.plan,
        stage: 'prefill',
      });
      expect(readFileSync(f.plan.design.path, 'utf8')).toBe('# Prepared Design\n');
    } finally {
      await f.runtime.close();
    }
  });

  test('adoption preserves a colliding destination and retries using the registered checkout', async () => {
    const f = await fixture(team, false, false, true, false, 'design');
    const id = f.snapshot.session.id;
    const user = { kind: 'user' as const };
    const checkoutPath = join(f.directory, 'adopted');
    const startRevision = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: f.original,
      encoding: 'utf8',
    }).trim();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.original });
    git('worktree', 'add', '-b', 'adopted', checkoutPath, startRevision);
    const destinationDirectory = join(checkoutPath, 'agents/draft-pr');
    mkdirSync(destinationDirectory, { recursive: true });
    const designTarget = join(destinationDirectory, 'DESIGN.md');
    const planTarget = join(destinationDirectory, 'PLAN.md');
    writeFileSync(f.plan.design.path, '# Registered Design\n');
    writeFileSync(planTarget, '# Unrelated working file\n');
    let runtime = f.runtime;
    try {
      await expect(
        f.runtime.execute(id, user, {
          type: 'planning.continue',
          planId: f.plan.id,
          checkout: {
            kind: 'adopt',
            path: checkoutPath,
            branch: 'adopted',
            startRevision,
            targetBranch: 'main',
          },
        }),
      ).rejects.toThrow('destination');
      expect(readFileSync(planTarget, 'utf8')).toBe('# Unrelated working file\n');
      expect(readFileSync(f.plan.design.path, 'utf8')).toBe('# Registered Design\n');
      expect(readFileSync(designTarget, 'utf8')).toBe('# Registered Design\n');
      expect(f.runtime.snapshot(id).planning[0]?.design.path).toBe(f.plan.design.path);
      rmSync(planTarget);
      await runtime.close();
      runtime = createRuntime({
        databasePath: f.databasePath,
        stateDirectory: f.stateDirectory,
        team,
        agents: f.agents,
        ried: f.ried,
      });
      await runtime.openSession({ id, workspaceRoot: f.original });
      const continued = await runtime.execute(id, user, {
        type: 'planning.continue',
        planId: f.plan.id,
      });
      expect(continued).toMatchObject({
        id: f.plan.id,
        documentCheckout: checkoutPath,
        design: { id: f.plan.design.id, path: designTarget },
      });
      expect(existsSync(f.plan.design.path)).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  test.each([false, true])(
    'publishes the full Plan only to its adopted preparation scope (Goal %s)',
    async (managedGoal) => {
      const f = await fixture(
        managedGoal ? team : defaultTeam,
        false,
        false,
        true,
        true,
        'design',
        undefined,
        managedGoal,
      );
      const id = f.snapshot.session.id;
      const leaderId = f.snapshot.members[0]!.binding!.nativeAgentId!;
      const siblingRoot = join(f.directory, 'sibling-repository');
      mkdirSync(siblingRoot);
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: siblingRoot, encoding: 'utf8' }).trim();
      git('clone', '--quiet', f.original, '.');
      const checkout = f.plan.preparationCheckout!;
      const sibling = {
        ...checkout,
        path: join(f.directory, 'sibling-pass'),
        branch: 'sibling-pass',
        startRevision: git('rev-parse', 'HEAD'),
      };
      const user = { kind: 'user' as const };
      try {
        const plan = (await f.runtime.execute(id, user, {
          type: 'planning.continue',
          planId: f.plan.id,
        })) as typeof f.plan;
        writeFileSync(plan.design.path, '# Design\n');
        const scope = await acceptFixtureScope(
          f.runtime,
          id,
          plan,
          [siblingRoot, f.original],
          [
            {
              repository: 'fixture-2',
              path: 'old.ts',
              purpose: 'Move the source file',
              estimate: { kind: 'move', destination: 'new.ts' },
            },
          ],
        );
        if (!scope) throw new Error('Expected the accepted preparation scope');
        await finishStages({ ...f, plan }, 'Resolved', {
          passSpecs: [
            {
              key: 'first',
              title: 'First',
              repositories: [
                { root: siblingRoot, checkout: sibling },
                { root: f.original, checkout },
              ],
            },
          ],
        });
        await answerMandatory(f);
        const preparing = f.runtime.delivery.deliverBinding(id, leaderId, 'status');
        const goal = f.runtime.snapshot(id).goal;
        const shown = (await f.runtime.execute(id, user, {
          type: 'planning.show',
          planId: plan.id,
        })) as typeof f.plan;
        const event = {
          type: 'plan.presented',
          id: shown.presentationId!,
          planId: shown.id,
          revision: shown.revision!,
        } as const;
        expect(f.runtime.workflowFollowUpSource(id, event)?.binding).toMatchObject({
          scopeId: preparing.scopeId,
          worktreeIncarnation: preparing.worktreeIncarnation,
          phase: 'preparation',
        });
        expect(f.runtime.workflowFollowUpSource(id, event)?.paths).toEqual(
          new Set(['old.ts', 'new.ts', 'agents/draft-pr/DESIGN.md']),
        );
        const approved = (await f.runtime.execute(id, user, {
          ...approval(f),
          ...(goal && {
            goal: {
              goalId: goal.id,
              revision: shown.presented!.goal!.revision,
              expectedVersion: goal.version,
            },
          }),
        })) as typeof f.plan;
        const passId = approved.passIds![0]!;
        await f.runtime.delivery.prepareDeliverCheckout({ ...preparing, passId });
        const bindings = f.runtime.delivery
          .deliveryScopes(id, leaderId)
          .map(({ deliveryScopeId }) =>
            f.runtime.delivery.deliverBinding(id, leaderId, 'status', undefined, deliveryScopeId),
          );
        const anchor = bindings.find(({ repositoryRoot }) => repositoryRoot === f.original);
        const secondary = bindings.find(({ repositoryRoot }) => repositoryRoot === siblingRoot);
        if (!anchor || !secondary) throw new Error('Expected both authorized delivery bindings');
        const readPlan = { action: 'publish-document', document: 'plan' } as const;
        const signal = AbortSignal.timeout(1000);
        expect(f.runtime.delivery.deliverPublicationDocument(anchor, readPlan, signal)).toEqual({
          markdown: `# Plan\n\n${scope.tree}\n`,
          revision: approved.revision,
          requirePrivateRepository: true,
        });
        expect(f.runtime.workflowFollowUpSource(id, event)?.binding).toMatchObject({
          scopeId: preparing.scopeId,
          worktreeIncarnation: preparing.worktreeIncarnation,
          phase: 'execution',
        });
        expect(
          f.runtime.delivery.deliverPublicationDocument(secondary, readPlan, signal),
        ).toBeUndefined();
        if (managedGoal) {
          const readGoal = { action: 'publish-document', document: 'goal' } as const;
          expect(f.runtime.delivery.deliverPublicationDocument(anchor, readGoal, signal)).toEqual({
            markdown: '# Approved objective\n',
            revision: shown.presented?.goal?.revision,
            requirePrivateRepository: true,
          });
          expect(
            f.runtime.delivery.deliverPublicationDocument(secondary, readGoal, signal),
          ).toBeUndefined();
        } else {
          const leader = { kind: 'agent' as const, nativeAgentId: leaderId };
          const handoff = f.runtime
            .snapshot(id)
            .tasks.find((task) => task.requestId?.endsWith(':execution-handoff'))!;
          const handoffAssignment = f.runtime
            .snapshot(id)
            .assignments.find(({ taskId }) => taskId === handoff.id)!;
          const registerDelivery = async (repositoryRoot: string) => {
            const integration = (await f.runtime.execute(id, leader, {
              type: 'task.create',
              passId,
              repositoryRoot,
              phase: 'integration',
              title: 'Integrate',
              description: 'Integrate reviewed head',
              acceptance: 'Merge verified',
            })) as { id: string };
            await f.runtime.execute(id, leader, {
              type: 'task.create',
              passId,
              repositoryRoot,
              phase: 'cleanup',
              dependencyIds: [integration.id],
              title: 'Clean up',
              description: 'Release the integrated checkout',
              acceptance: 'Release verified',
            });
            return integration.id;
          };
          const anchorIntegration = await registerDelivery(f.original);
          const siblingIntegration = await registerDelivery(siblingRoot);
          await f.runtime.execute(id, leader, {
            type: 'report.create',
            assignmentId: handoffAssignment.id,
            summary: 'Delivery registered',
            evidence: 'Integration and cleanup Tasks exist for each repository',
          });
          await f.runtime.execute(id, leader, {
            type: 'task.update',
            taskId: handoff.id,
            status: 'completed',
          });
          const snapshot = f.runtime.snapshot(id);
          const review = snapshot.tasks.find(
            ({ phase, repositoryRoot }) => phase === 'review' && repositoryRoot === siblingRoot,
          )!;
          const assignment = snapshot.assignments.find(({ taskId }) => taskId === review.id)!;
          const reviewer = { kind: 'agent' as const, nativeAgentId: assignment.nativeAgentId };
          const acceptance = {
            type: 'review.create',
            passId,
            assignmentId: assignment.id,
            revision: snapshot.passes.find(({ id }) => id === passId)!.revision,
            outcome: 'accepted',
            summary: 'Sibling repository reviewed',
          } as const;
          const receipt = await f.runtime.execute(id, reviewer, acceptance);
          const verifySibling = (head: string) =>
            f.runtime.delivery.deliverVerification(
              { ...secondary, taskId: siblingIntegration },
              head,
            );
          expect(verifySibling(sibling.startRevision).passed).toBe(true);
          expect(
            f.runtime.delivery.deliverVerification(
              { ...anchor, taskId: anchorIntegration },
              sibling.startRevision,
            ).checks.review,
          ).toBe('pending');
          git(
            '-C',
            sibling.path,
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.test',
            'commit',
            '--allow-empty',
            '--no-gpg-sign',
            '-m',
            'Advance after review',
          );
          expect(await f.runtime.execute(id, reviewer, acceptance)).toEqual(receipt);
          expect(verifySibling(sibling.startRevision).checks.candidate).toBe('passed');
          expect(verifySibling(git('-C', sibling.path, 'rev-parse', 'HEAD')).passed).toBe(false);
        }
      } finally {
        await f.runtime.close();
      }
    },
    15_000,
  );

  test('adopts scoped preparation and advances from verified cleanup under one approval', async () => {
    const f = await fixture(team, false, false, true, true);
    const id = f.snapshot.session.id;
    const leaderId = f.snapshot.members[0]!.binding!.nativeAgentId!;
    const leader = { kind: 'agent' as const, nativeAgentId: leaderId };
    const user = { kind: 'user' as const };
    const checkout = f.plan.preparationCheckout!;
    const nextPath = join(f.directory, 'next-pass');
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: f.original, encoding: 'utf8' });
    const fixtureIdentity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test'];
    const currentTask = (taskId: string) =>
      f.runtime.snapshot(id).tasks.find((task) => task.id === taskId)!;
    const report = async (taskId: string) => {
      const assignment = f.runtime
        .snapshot(id)
        .assignments.find((entry) => entry.taskId === taskId)!;
      await f.runtime.execute(
        id,
        { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
        {
          type: 'report.create',
          assignmentId: assignment.id,
          outcome: 'success',
          summary: 'Completed',
          evidence: 'Fixture evidence',
        },
      );
    };
    try {
      expect(f.plan.stage).toBe('preparing');
      expect(f.plan.design.path).toBe(join(checkout.path, 'agents/draft-pr/DESIGN.md'));
      expect(readFileSync(f.plan.design.path, 'utf8')).toBe('# Design\n');
      expect(f.runtime.snapshot(id).workflow).toMatchObject({
        planId: f.plan.id,
        mode: 'preparation',
        phase: 'design',
        documents: { design: { kind: 'local' }, tasks: { kind: 'unavailable' } },
      });
      expect(f.runtime.workflowDocument(id, { planId: f.plan.id, document: 'design' })).toEqual({
        kind: 'local',
        markdown: '# Design\n',
      });
      expect(await f.runtime.resolvePassWorktree(id, leaderId)).toMatchObject({
        kind: 'assigned',
        path: checkout.path,
        branch: checkout.branch,
      });
      expect(
        f.runtime.authorizeWorkspaceTool(id, leaderId, 'edit', { path: 'validation.txt' }),
      ).toMatchObject({ allowed: true, workspaceRoot: checkout.path });
      expect(
        f.runtime.authorizeTool(
          id,
          leaderId,
          'read',
          { path: join(checkout.path, 'validation.txt') },
          { cwd: f.original, policyRevision: f.runtime.snapshot(id).sessionMode.revision },
        ),
      ).toMatchObject({ allowed: true, workspaceRoot: checkout.path });
      expect(
        f.runtime.authorizeTool(id, leaderId, 'write', { path: 'unapproved.txt' }).allowed,
      ).toBe(false);
      expect(f.runtime.authorizeTool(id, leaderId, 'bash', { command: 'git add .' }).allowed).toBe(
        false,
      );
      const planning = (await f.runtime.execute(id, user, {
        type: 'planning.continue',
        planId: f.plan.id,
      })) as typeof f.plan;
      const prepared = git('worktree', 'list', '--porcelain');
      await finishStages({ ...f, plan: planning }, 'Resolved', {
        passSpecs: [
          { key: 'first', title: 'First', repositories: [{ root: f.original, checkout }] },
          {
            key: 'next',
            title: 'Next',
            dependsOn: ['first'],
            repositories: [
              {
                root: f.original,
                baseFromPass: 'first',
                checkout: { ...checkout, path: nextPath, branch: 'next-pass' },
              },
            ],
          },
        ],
      });
      expect(f.runtime.snapshot(id).workflow).toMatchObject({
        mode: 'preparation',
        phase: 'planning',
        approvalPending: true,
        documents: { plan: { kind: 'local' } },
      });
      await answerMandatory(f);
      const approved = (await f.runtime.execute(id, user, approval(f))) as typeof f.plan;
      const [first, next] = approved.passIds!;
      expect(f.runtime.snapshot(id).workflow).toMatchObject({
        mode: 'execution',
        approvalPending: false,
        pass: { id: first, index: 1, total: 2 },
      });
      writeFileSync(approved.plan.path, '# Different working Plan\n');
      expect(
        f.runtime.workflowDocument(id, { planId: f.plan.id, passId: first, document: 'plan' }),
      ).toEqual({ kind: 'local', markdown: reviewedFixturePlan });
      writeFileSync(approved.plan.path, '# Plan\n');
      writeFileSync(join(checkout.path, 'agents/draft-pr/TODO.md'), '# Selected Tasks\n');
      const tasksScopeId = f.runtime.snapshot(id).workflow?.tasksScopeId;
      expect(tasksScopeId).toMatch(/^[a-f0-9]{64}$/);
      const selection = { planId: f.plan.id, passId: first, document: 'tasks' } as const;
      expect(f.runtime.workflowDocument(id, { ...selection, tasksScopeId })).toEqual({
        kind: 'local',
        markdown: '# Selected Tasks\n',
      });
      expect(
        f.runtime.workflowDocument(id, { ...selection, tasksScopeId: '0'.repeat(64) }),
      ).toEqual({
        kind: 'unavailable',
      });
      await expect(
        f.runtime.execute(id, user, { type: 'pass.update', passId: next!, status: 'running' }),
      ).rejects.toThrow('Plan approval');
      expect(git('worktree', 'list', '--porcelain')).toBe(prepared);
      expect(existsSync(nextPath)).toBe(false);
      const handoff = f.runtime.snapshot(id).tasks.find((item) => item.passId === first)!;
      const register = (
        title: string,
        attrs: Partial<
          Extract<
            import('../../../runtime/src/workflow-api/index.js').RuntimeCommand,
            { type: 'task.create' }
          >
        >,
      ) =>
        f.runtime.execute(id, leader, {
          type: 'task.create',
          passId: first,
          title,
          description: title,
          acceptance: title,
          ...attrs,
        }) as Promise<{ id: string }>;
      const implementation = await register('Commit', { phase: 'implementation' });
      const integration = await register('Integrate', {
        phase: 'integration',
        dependencyIds: [implementation.id],
      });
      const cleanup = await register('Release worktree', {
        phase: 'cleanup',
        dependencyIds: [integration.id],
      });
      await report(handoff.id);
      await f.runtime.execute(id, leader, {
        type: 'task.update',
        taskId: handoff.id,
        status: 'completed',
      });
      const active = f.runtime
        .snapshot(id)
        .assignments.find(({ taskId }) => taskId === implementation.id);
      if (!active) throw new Error('Checkout-bound implementation assignment is required.');
      const nativeRequest = {
        nativeAgentId: active.nativeAgentId,
        workspaceRoot: checkout.path,
        operation: 'turn',
      } as const;
      const nativeExecution = () => f.runtime.nativeWorkflowPolicy(nativeRequest);
      const initialPolicy = nativeExecution();
      expect(initialPolicy).toMatchObject({
        managed: true,
        access: { kind: 'checkout-write' },
      });
      if (!initialPolicy.managed) throw new Error('Assigned native checkout policy is required');
      const inspect = (policy: typeof initialPolicy) =>
        f.runtime.authorizeTool(
          id,
          active.nativeAgentId,
          'ltcook_explore_file',
          {},
          {
            cwd: policy.workspaceRoot,
            policyRevision: policy.revision,
            accessKey: policy.accessKey,
            workspaceIdentity: policy.workspaceIdentity,
          },
        );
      expect(inspect(initialPolicy)).toMatchObject({ allowed: true, workspaceRoot: checkout.path });
      const records = new Database(f.databasePath);
      const assignmentStatus = records.query('UPDATE assignments SET status = ? WHERE id = ?');
      const assignmentAttempt = records.query('UPDATE assignments SET attempt = ? WHERE id = ?');
      const taskStatus = records.query('UPDATE tasks SET status = ? WHERE id = ?');
      try {
        assignmentStatus.run('uncertain', active.id);
        const downgraded = nativeExecution();
        expect(downgraded).toMatchObject({ managed: true, access: { kind: 'read-only' } });
        expect(inspect(initialPolicy).allowed).toBe(false);
        if (!downgraded.managed) throw new Error('Expected the remaining bounded read grant');
        expect(inspect(downgraded)).toMatchObject({ allowed: true, workspaceRoot: checkout.path });
        assignmentStatus.run(active.status, active.id);
        assignmentAttempt.run((active.attempt ?? 1) + 1, active.id);
        expect(nativeExecution()).toMatchObject({ managed: true, access: { kind: 'read-only' } });
        assignmentAttempt.run(active.attempt ?? 1, active.id);
        taskStatus.run('cancelled', implementation.id);
        expect(nativeExecution()).toMatchObject({ managed: true, access: { kind: 'read-only' } });
        expect(
          f.runtime.authorizeTool(
            id,
            active.nativeAgentId,
            'edit',
            { path: join(checkout.path, 'source.ts') },
            { cwd: checkout.path, policyRevision: f.runtime.snapshot(id).sessionMode.revision },
          ).allowed,
        ).toBe(false);
      } finally {
        assignmentStatus.run(active.status, active.id);
        assignmentAttempt.run(active.attempt ?? 1, active.id);
        taskStatus.run('running', implementation.id);
        records.close();
      }
      git(
        '-C',
        checkout.path,
        ...fixtureIdentity,
        'commit',
        '--allow-empty',
        '--no-gpg-sign',
        '-m',
        'First Pass',
      );
      await report(implementation.id);
      expect(currentTask(cleanup.id).status).toBe('pending');
      git(...fixtureIdentity, 'merge', '--no-gpg-sign', '--no-ff', '--no-edit', checkout.branch);
      const integrated = git('rev-parse', 'main').trim();
      await report(integration.id);
      expect(currentTask(cleanup.id).status).toBe('running');
      expect(f.runtime.snapshot(id).passes.find(({ id }) => id === first)?.status).toBe('running');
      expect(existsSync(nextPath)).toBe(false);
      await expect(report(cleanup.id)).rejects.toThrow('Confirm the checkout release');
      rmSync(join(checkout.path, 'agents'), { recursive: true });
      git('worktree', 'remove', checkout.path);
      await f.runtime.execute(id, leader, {
        type: 'pass.worktree.release',
        passId: first!,
        integratedRevision: integrated,
      });
      await report(cleanup.id);
      for (
        let attempt = 0;
        attempt < 100 &&
        !f.runtime
          .snapshot(id)
          .assignments.some(({ taskId }) => currentTask(taskId).passId === next);
        attempt++
      )
        await Bun.sleep(20);
      expect(f.runtime.snapshot(id).passes.find(({ id }) => id === first)?.status).toBe(
        'completed',
      );
      expect(f.runtime.snapshot(id).passes.find(({ id }) => id === next)?.status).toBe('running');
      expect(f.runtime.snapshot(id).workflow?.pass).toMatchObject({ id: next, index: 2, total: 2 });
      expect(
        f.runtime.workflowDocument(id, { planId: f.plan.id, passId: first, document: 'design' }),
      ).toEqual({ kind: 'unavailable' });
      expect(git('-C', nextPath, 'rev-parse', 'HEAD').trim()).toBe(integrated);
      expect(f.runtime.snapshot(id).planning[0]!.revision).toBe(approved.revision);
      const pullRequest = 'https://github.com/owner/fixture/pull/42';
      const publishedPlan = `${pullRequest}#issuecomment-99`;
      const laterPublication = `${pullRequest}#issuecomment-100`;
      const scopeId = `preparation:${approved.id}`;
      const retained = f.runtime.snapshot(id);
      const [firstSpec, ...laterSpecs] = approved.passSpecs!;
      const siblingRoot = join(f.directory, 'sibling-repository');
      const siblingIntent = { ...checkout, path: join(f.directory, 'sibling-checkout') };
      retained.planning = [
        {
          ...approved,
          passSpecs: [
            {
              ...firstSpec!,
              repositories: [
                { root: siblingRoot, checkout: siblingIntent },
                ...firstSpec!.repositories,
              ],
            },
            ...laterSpecs,
          ],
        },
      ];
      const retired = resolveWorkflow(retained, {
        preparationId: () => scopeId,
        presented: () => approved.presented,
        passAccepted: (passId) => passId === first,
        checkouts: [
          {
            id: 'sibling-checkout',
            passId: first,
            repositoryRoot: siblingRoot,
            repository: 'sibling-repository',
            remoteRepository: 'owner/sibling',
            intent: siblingIntent,
            state: 'released',
          },
          {
            id: first!,
            passId: first,
            repositoryRoot: f.original,
            repository: 'repository-identity',
            remoteRepository: 'owner/fixture',
            deliveryScopeId: scopeId,
            intent: checkout,
            state: 'released',
          },
        ],
        journal: () =>
          [
            { revision: approved.revision, commentId: 99, url: publishedPlan },
            { revision: '9'.repeat(64), commentId: 100, url: laterPublication },
          ].map(({ revision, commentId, url }) => ({
            id: `published-plan-${commentId}`,
            action: 'publish-document',
            passId: first!,
            taskId: integration.id,
            agentId: leaderId,
            repositoryIdentity: 'repository-identity',
            worktree: checkout.path,
            branch: checkout.branch,
            baseRevision: checkout.startRevision,
            targetBranch: checkout.targetBranch,
            startedAt: '2026-11-14T16:00:00Z',
            checkpoint: {
              step: 'published',
              publicationRequest: {
                kind: 'document',
                document: 'plan',
                revision,
                markdown: '# Plan\n',
              },
            },
            outcome: {
              status: 'success',
              publication: {
                pullRequest: 42,
                url: pullRequest,
                documents: {
                  plan: {
                    revision,
                    parts: [{ id: commentId, url, digest: 'observed' }],
                  },
                },
              },
            },
          })),
      });
      expect(retired?.snapshot).toMatchObject({
        pass: { id: next },
        planAnchorPullRequest: pullRequest,
        documents: { plan: { kind: 'published', url: publishedPlan } },
      });
      const laterCheckout = {
        id: next!,
        passId: next,
        repositoryRoot: f.original,
        repository: 'repository-identity',
        remoteRepository: 'owner/fixture',
        intent: { ...checkout, path: nextPath },
        state: 'released' as const,
      };
      expect(
        workflowAnchorCheckout(retained.planning[0]!, [laterCheckout], scopeId, [first!]),
      ).toBe(laterCheckout);
      expect(readWorkflowDocument(retired!.documents.plan)).toEqual({
        kind: 'published',
        url: publishedPlan,
      });
      const retainedSpecs = retained.planning[0]!.passSpecs!;
      const nextScope = retainedSpecs[1]!;
      retainedSpecs[1] = {
        ...nextScope,
        repositories: [...nextScope.repositories, { root: siblingRoot, checkout: siblingIntent }],
      };
      const task = retained.tasks.find(({ passId }) => passId === next)!;
      const leaderAssignment = retained.assignments.find(({ taskId }) => taskId === task.id)!;
      const scopedLeader = 'checkout-bound-leader';
      leaderAssignment.nativeAgentId = scopedLeader;
      task.repositoryRoot = siblingRoot;
      task.status = 'running';
      mkdirSync(join(siblingIntent.path, 'agents/draft-pr'), { recursive: true });
      writeFileSync(join(siblingIntent.path, 'agents/draft-pr/TODO.md'), '# Sibling Tasks\n');
      const combined = resolveWorkflow(retained, {
        leaderAgentIds: [leaderId, scopedLeader],
        leaderWorkspace: f.original,
        preparationId: () => scopeId,
        presented: () => approved.presented,
        passAccepted: (passId) => passId === first,
        checkouts: [
          {
            id: 'sibling-checkout-active',
            passId: next,
            repositoryRoot: siblingRoot,
            repository: 'sibling-repository',
            intent: siblingIntent,
            state: 'ready',
            incarnation: worktreeIncarnation(siblingIntent.path),
          },
        ],
        journal: () => [],
      });
      expect(readWorkflowDocument(combined!.documents.tasks)).toEqual({
        kind: 'local',
        markdown: '# Sibling Tasks\n',
      });
    } finally {
      await f.runtime.close();
    }
  }, 15_000);
  test.skipIf(process.platform === 'win32')(
    'keeps a checkout with rejected Git preparation blocked through a restart',
    async () => {
      const f = await fixture(team, false, false, true);
      const id = f.snapshot.session.id;
      const user = { kind: 'user' as const };
      const leader = f.snapshot.members.find(({ member }) => member.key === 'leader')!.binding!
        .nativeAgentId!;
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: f.original, encoding: 'utf8' });
      const checkout = join(f.directory, 'rejected-worktree');
      const hooks = join(f.directory, 'hooks');
      mkdirSync(hooks);
      writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      git('config', 'core.hooksPath', hooks);
      let runtime = f.runtime;
      try {
        await finishStages(f, 'Resolved', {
          checkout: {
            kind: 'create',
            path: checkout,
            branch: 'rejected',
            startRevision: git('rev-parse', 'HEAD').trim(),
            targetBranch: 'main',
          },
        });
        await answerMandatory(f);
        await runtime.execute(id, user, approval(f));
        expect(git('worktree', 'list', '--porcelain')).toContain(`worktree ${checkout}`);
        expect(await runtime.resolvePassWorktree(id, leader)).toMatchObject({
          kind: 'pending',
          reason: expect.stringContaining('Git did not confirm worktree creation'),
        });
        const sent = f.agents.sends.length;
        await runtime.close();
        runtime = createRuntime({
          databasePath: f.databasePath,
          stateDirectory: f.stateDirectory,
          team,
          agents: f.agents,
        });
        await runtime.openSession({ id, workspaceRoot: f.original });
        expect(await runtime.resolvePassWorktree(id, leader)).toMatchObject({
          kind: 'pending',
          reason: expect.stringContaining('without confirmed preparation'),
        });
        expect(f.agents.sends).toHaveLength(sent);
      } finally {
        await runtime.close();
      }
    },
  );
  test.each([false, true])(
    'retains the approved checkout across restart and reconciles removal (integrated=%p)',
    async (integrated) => {
      const f = await fixture(team, false, false, true);
      const id = f.snapshot.session.id;
      const main = f.snapshot.members[0]!.binding!.nativeAgentId!;
      const leader = { kind: 'agent' as const, nativeAgentId: main };
      const user = { kind: 'user' as const };
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: f.original, encoding: 'utf8' });
      const checkout = join(f.directory, 'pass-worktree');
      const startRevision = git('rev-parse', 'HEAD').trim();
      try {
        await finishStages(f, 'Resolved', {
          checkout: {
            kind: 'create',
            path: checkout,
            branch: 'pass',
            startRevision,
            targetBranch: 'main',
          },
        });
        await answerMandatory(f);
        expect(f.runtime.authorizeTool(id, main, 'bash', {}).allowed).toBe(false);
        const approved = (await f.runtime.execute(id, user, approval(f))) as { passId: string };
        const scheduled = f.runtime.snapshot(id);
        const handoff = scheduled.tasks.find((task) =>
          task.requestId?.endsWith(':execution-handoff'),
        )!;
        const assignment = scheduled.assignments.find(({ taskId }) => taskId === handoff.id)!;
        const implementation = (await f.runtime.execute(id, leader, {
          type: 'task.create',
          passId: approved.passId,
          title: 'Change fixture',
          description: 'Edit fixture source',
          acceptance: 'Edit recorded',
        })) as { id: string };
        let integration: { id: string } | undefined;
        let cleanup: { id: string } | undefined;
        if (integrated) {
          integration = (await f.runtime.execute(id, leader, {
            type: 'task.create',
            passId: approved.passId,
            phase: 'integration',
            dependencyIds: [implementation.id],
            title: 'Integrate fixture',
            description: 'Merge the reviewed checkout',
            acceptance: 'Target contains the reviewed head',
          })) as { id: string };
          cleanup = (await f.runtime.execute(id, leader, {
            type: 'task.create',
            passId: approved.passId,
            phase: 'cleanup',
            dependencyIds: [integration.id],
            title: 'Release fixture checkout',
            description: 'Confirm removal',
            acceptance: 'Released integrated checkout',
          })) as { id: string };
        }
        await f.runtime.execute(id, leader, {
          type: 'report.create',
          assignmentId: assignment.id,
          summary: 'Scheduled',
          evidence: 'Ready',
        });
        await f.runtime.execute(id, leader, {
          type: 'task.update',
          taskId: handoff.id,
          status: 'completed',
        });
        const dispatched = f.runtime
          .snapshot(id)
          .assignments.find(({ taskId }) => taskId === implementation.id)!;
        expect(dispatched.nativeAgentId).not.toBe(main);
        expect(f.agents.agents.get(dispatched.nativeAgentId)?.workspaceRoot).toBe(checkout);
        expect(
          await f.runtime.ried(id, { operation: 'map' }, dispatched.nativeAgentId),
        ).toMatchObject({
          workspaceRoot: checkout,
        });
        expect(await f.runtime.ried(id, { operation: 'map' })).toMatchObject({
          workspaceRoot: f.original,
        });
        expect(f.runtime.memoryContext(dispatched.nativeAgentId)?.scope).toMatchObject({
          sessionId: id,
          passId: approved.passId,
          taskId: implementation.id,
        });
        expect(await f.runtime.resolvePassWorktree(id, dispatched.nativeAgentId)).toMatchObject({
          kind: 'assigned',
          path: checkout,
          passId: approved.passId,
        });
        const policyRequest = {
          nativeAgentId: dispatched.nativeAgentId,
          workspaceRoot: checkout,
          operation: 'turn',
        } as const;
        expect(f.runtime.nativeWorkflowPolicy(policyRequest)).toMatchObject({
          managed: true,
          access: { kind: 'checkout-write' },
        });
        const worktrees = git('worktree', 'list', '--porcelain');
        await f.runtime.close();
        const reopened = createRuntime({
          databasePath: f.databasePath,
          stateDirectory: f.stateDirectory,
          team,
          agents: f.agents,
        });
        try {
          expect(reopened.nativeWorkflowPolicy(policyRequest)).toMatchObject({
            managed: true,
            access: { kind: 'read-only' },
          });
          await reopened.openSession({ id, workspaceRoot: f.original });
          expect(reopened.nativeWorkflowPolicy(policyRequest)).toMatchObject({
            managed: true,
            access: { kind: 'checkout-write' },
          });
          expect(await reopened.resolvePassWorktree(id, dispatched.nativeAgentId)).toMatchObject({
            kind: 'assigned',
            path: checkout,
            passId: approved.passId,
          });
          expect(git('worktree', 'list', '--porcelain')).toBe(worktrees);
          if (!integrated) {
            const next = (await reopened.execute(id, user, {
              type: 'planning.start',
              designPath: f.plan.design.path,
              title: 'Concurrent framework',
            })) as typeof f.plan;
            const nextFixture = { ...f, runtime: reopened, plan: next };
            await finishStages(nextFixture, 'Resolved', {
              checkout: {
                kind: 'create',
                path: join(f.directory, 'other-pass'),
                branch: 'other-pass',
                startRevision,
                targetBranch: 'main',
              },
            });
            await reopened.execute(id, user, approval(nextFixture));
            expect(await reopened.resolvePassWorktree(id, main)).toMatchObject({
              kind: 'ambiguous',
            });
            expect(await reopened.resolvePassWorktree(id, dispatched.nativeAgentId)).toMatchObject({
              kind: 'assigned',
              path: checkout,
            });
          } else {
            git(
              '-C',
              checkout,
              '-c',
              'user.name=Fixture',
              '-c',
              'user.email=fixture@example.test',
              'commit',
              '--allow-empty',
              '--no-gpg-sign',
              '-m',
              'Approved work',
            );
            await reopened.execute(
              id,
              { kind: 'agent', nativeAgentId: dispatched.nativeAgentId },
              {
                type: 'report.create',
                assignmentId: dispatched.id,
                summary: 'Implemented',
                evidence: 'Committed in the approved checkout',
                outcome: 'success',
              },
            );
            expect(
              reopened
                .snapshot(id)
                .passes.find(({ id: candidate }) => candidate === approved.passId)?.status,
            ).toBe('running');
            git(
              '-c',
              'user.name=Fixture',
              '-c',
              'user.email=fixture@example.test',
              'merge',
              '--no-gpg-sign',
              '--no-ff',
              '--no-edit',
              'pass',
            );
            const assigned = reopened
              .snapshot(id)
              .assignments.find(({ taskId }) => taskId === integration!.id)!;
            await reopened.execute(
              id,
              { kind: 'agent', nativeAgentId: assigned.nativeAgentId },
              {
                type: 'report.create',
                assignmentId: assigned.id,
                summary: 'Integrated',
                evidence: 'The target contains the reviewed checkout commit',
                outcome: 'success',
              },
            );
          }
          if (integrated) {
            const agents = f.agents as LifecycleAgents;
            const native = agents.observations.get(dispatched.nativeAgentId);
            if (native?.state !== 'present') throw new Error('Expected a native Pass agent');
            agents.observations.set(dispatched.nativeAgentId, { ...native, pendingWork: true });
            git('worktree', 'remove', checkout);
            expect(await reopened.resolvePassWorktree(id, dispatched.nativeAgentId)).toMatchObject({
              kind: 'invalid',
              passId: approved.passId,
            });
            await expect(
              reopened.execute(id, user, {
                type: 'pass.worktree.release',
                passId: approved.passId,
                integratedRevision: git('rev-parse', 'main').trim(),
              }),
            ).rejects.toThrow('idle native work');
            agents.observations.set(dispatched.nativeAgentId, native);
          } else {
            git('worktree', 'remove', checkout);
          }
          expect(await reopened.resolvePassWorktree(id, dispatched.nativeAgentId)).toMatchObject({
            kind: 'invalid',
            passId: approved.passId,
          });
          if (integrated) {
            await expect(
              reopened.execute(id, user, {
                type: 'pass.worktree.release',
                passId: approved.passId,
              }),
            ).resolves.toMatchObject({
              state: 'released',
              integratedRevision: git('rev-parse', 'main').trim(),
            });
            const assigned = reopened
              .snapshot(id)
              .assignments.find(({ taskId }) => taskId === cleanup!.id)!;
            await reopened.execute(
              id,
              { kind: 'agent', nativeAgentId: assigned.nativeAgentId },
              {
                type: 'report.create',
                assignmentId: assigned.id,
                summary: 'Released',
                evidence: 'Verified worktree release after accepted integration',
                outcome: 'success',
              },
            );
            expect(
              reopened
                .snapshot(id)
                .passes.find(({ id: candidate }) => candidate === approved.passId)?.status,
            ).toBe('completed');
          }
        } finally {
          await reopened.close();
        }
      } finally {
        await f.runtime.close();
      }
    },
    20_000,
  );

  test('pristine Session and generic approvals cannot bypass execution approval', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-no-plan-'));
    temporaryDirectories.push(directory);
    const runtime = createRuntime({
      databasePath: join(directory, 'db.sqlite'),
      stateDirectory: directory,
      team,
      agents: new FakeAgents(),
    });
    try {
      const snapshot = await runtime.openSession({ workspaceRoot: directory });
      const id = snapshot.session.id;
      const main = snapshot.members[0]!.binding!.nativeAgentId!;
      expect(runtime.authorizeTool(id, main, 'write', { path: 'project.ts' }).allowed).toBe(false);
      expect(runtime.authorizeTool(id, main, 'bash', { command: 'echo mutation' }).allowed).toBe(
        false,
      );
      await expect(
        runtime.execute(
          id,
          { kind: 'agent', nativeAgentId: main },
          { type: 'task.create', title: 'Unapproved', description: 'Execute', acceptance: 'Done' },
        ),
      ).rejects.toThrow(/approved Pass/);
      const pass = (await runtime.execute(
        id,
        { kind: 'user' },
        { type: 'pass.create', title: 'Metadata' },
      )) as { id: string };
      await runtime.execute(
        id,
        { kind: 'user' },
        {
          type: 'approval.create',
          scope: { action: 'plan.execute', resourceId: pass.id, revision: 'registered-plan' },
          decision: 'approved',
        },
      );
      await expect(
        runtime.execute(
          id,
          { kind: 'user' },
          { type: 'pass.update', passId: pass.id, status: 'running' },
        ),
      ).rejects.toThrow(/Plan approval/);
      const task = (await runtime.execute(
        id,
        { kind: 'user' },
        {
          type: 'task.create',
          passId: pass.id,
          title: 'Metadata task',
          description: 'Not authorized',
          acceptance: 'Done',
        },
      )) as { id: string };
      await expect(
        runtime.execute(
          id,
          { kind: 'user' },
          { type: 'assignment.create', taskId: task.id, memberKey: 'leader', message: 'Execute' },
        ),
      ).rejects.toThrow(/approved Pass/);
      await expect(
        runtime.execute(
          id,
          { kind: 'user' },
          { type: 'task.update', taskId: task.id, status: 'running' },
        ),
      ).rejects.toThrow(/approved Pass/);
      expect(runtime.authorizeTool(id, main, 'write', { path: 'project.ts' }).allowed).toBe(false);
    } finally {
      await runtime.close();
    }
  });
  test('planning finalization dispatch completes while inventory discovery is pending', async () => {
    const f = await fixture();
    const discovery = new Gate();
    let discovered = false;
    const inventory = spyOn(f.runtime, 'ried').mockImplementation(async () => {
      await discovery.wait();
      discovered = true;
      return { status: 'fresh' };
    });
    try {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(f.plan.plan.path, '# Plan\n');
      const first = f.runtime.snapshot(f.snapshot.session.id).assignments[0]!;
      const result = (await f.runtime.execute(
        first.sessionId,
        { kind: 'agent', nativeAgentId: first.nativeAgentId },
        {
          type: 'planning.submit',
          planId: f.plan.id,
          assignmentId: first.id,
          summary: 'Prefilled',
          evidence: f.plan.plan.path,
        },
      )) as import('../../../runtime/src/workflow-api/index.js').PlanningRecord;
      expect(result.stage).toBe('finalize');
      expect(discovered).toBe(false);
      const task = f.runtime
        .snapshot(first.sessionId)
        .tasks.find((item) => item.id === result.taskId);
      expect(task?.description).toContain('Repository inventory is still loading');
      expect(task?.description).not.toContain('call ltcook_ried for the inventory');
      discovery.resolve();
      await inventory.mock.results[0]!.value;
      expect(discovered).toBe(true);
    } finally {
      discovery.resolve();
      inventory.mockRestore();
      await f.runtime.close();
    }
  }, 2000);
  test('routes prefill/finalize, rejects forged approval, and enforces document and execution gates', async () => {
    const f = await fixture();
    const id = f.snapshot.session.id;
    try {
      const main = f.snapshot.members.find((item) => item.member.key === 'leader')!.binding!
        .nativeAgentId!;
      const adjutant = f.snapshot.members.find((item) => item.member.key === 'adjutant')!.binding!
        .nativeAgentId!;
      expect(f.runtime.snapshot(id).assignments[0]!.nativeAgentId).toBe(adjutant);
      for (const nativeAgentId of [main, adjutant]) {
        expect(
          f.runtime.authorizeTool(id, nativeAgentId, 'ltcook_ried', { operation: 'summary' })
            .allowed,
        ).toBe(true);
      }
      expect(f.runtime.authorizeTool(id, main, 'read', { path: 'package.json' }).allowed).toBe(
        true,
      );
      expect(
        f.runtime.authorizeTool(id, adjutant, 'write', { path: f.plan.plan.path }).allowed,
      ).toBe(true);
      expect(
        f.runtime.authorizeTool(id, main, 'write', { path: join(f.directory, 'project.ts') })
          .allowed,
      ).toBe(false);
      expect(f.runtime.authorizeTool(id, main, 'bash', { command: 'pwd' }).allowed).toBe(false);
      await expect(
        f.runtime.execute(
          id,
          { kind: 'agent', nativeAgentId: main },
          {
            type: 'decision.answer',
            planId: f.plan.id,
            decisionId: (await askLegacyDecision(f, 'Can this Plan change the existing command?'))
              .id,
            answer: 'forged',
          },
        ),
      ).rejects.toThrow(/authenticated user/);
      await expect(f.runtime.execute(id, { kind: 'user' }, approval(f))).rejects.toThrow(
        /finalization/,
      );
      await finishStages(f);
      expect(f.runtime.snapshot(id).assignments[1]!.nativeAgentId).toBe(main);
      await expect(f.runtime.execute(id, { kind: 'user' }, approval(f))).rejects.toThrow(
        /Blocking decisions/,
      );
      await answerMandatory(f);
      await expect(
        f.runtime.execute(id, { kind: 'agent', nativeAgentId: main }, approval(f)),
      ).rejects.toThrow(/authenticated user/);
      await f.runtime.execute(id, { kind: 'user' }, approval(f));
      expect(f.runtime.authorizeTool(id, main, 'bash', { command: 'build' }).allowed).toBe(true);
      expect(f.runtime.authorizeTool(id, main, 'edit', { path: 'project.ts' }).allowed).toBe(true);
      const decision = (await f.runtime.execute(
        id,
        { kind: 'agent', nativeAgentId: main },
        {
          type: 'decision.create',
          planId: f.plan.id,
          category: 'other',
          prompt: 'Scope expansion?',
          blocking: true,
        },
      )) as import('../../../runtime/src/workflow-api/index.js').Decision;
      expect(f.runtime.authorizeTool(id, main, 'bash', { command: 'build' }).allowed).toBe(false);
      await f.runtime.execute(
        id,
        { kind: 'user' },
        {
          type: 'decision.answer',
          planId: f.plan.id,
          decisionId: decision.id,
          answer: 'Approved specific expansion',
        },
      );
      expect(f.runtime.authorizeTool(id, main, 'bash', { command: 'build' }).allowed).toBe(true);
    } finally {
      await f.runtime.close();
    }
    expect(() => f.runtime.authorizeTool(id, 'native-1', 'write', {})).toThrow(/closed/);
  });
  test('uncertain planning delivery survives restart without replay and stages cannot duplicate', async () => {
    const f = await fixture(team, true);
    const sends = f.agents.sends.length;
    expect(f.runtime.snapshot(f.snapshot.session.id).assignments[0]!.status).toBe('uncertain');
    await f.runtime.close();
    const reopened = createRuntime({
      databasePath: f.databasePath,
      stateDirectory: f.stateDirectory,
      team,
      agents: f.agents,
    });
    try {
      const snapshot = await reopened.openSession({
        id: f.snapshot.session.id,
        workspaceRoot: f.directory,
      });
      expect(snapshot.planning[0]!.id).toBe(f.plan.id);
      expect(f.agents.sends).toHaveLength(sends);
      expect(snapshot.assignments).toHaveLength(1);
    } finally {
      await reopened.close();
    }
  });
  test('native responses are correlated, idempotent, cancel-safe and isolated by Session', async () => {
    const f = await fixture();
    const id = f.snapshot.session.id;
    try {
      const agent = f.snapshot.members[0]!.binding!.nativeAgentId!;
      const decision = await askLegacyDecision(f, 'Which target should remain compatible?');
      f.runtime.bindDecisionPresentation({
        sessionId: id,
        planId: f.plan.id,
        decisionId: decision.id,
        nativeAgentId: agent,
        requestId: 'native-question',
      });
      await f.runtime.resolveDecisionPresentation({
        sessionId: id,
        nativeAgentId: agent,
        requestId: 'native-question',
        cancelled: true,
      });
      expect(f.runtime.snapshot(id).decisions[0]!.answer).toBeUndefined();
      await expect(
        f.runtime.resolveDecisionPresentation({
          sessionId: id,
          nativeAgentId: 'other-agent',
          requestId: 'native-question',
          answer: 'forged',
        }),
      ).rejects.toThrow(/registered presentation/);
      await f.runtime.resolveDecisionPresentation({
        sessionId: id,
        nativeAgentId: agent,
        requestId: 'native-question',
        answer: 'User response',
      });
      await f.runtime.resolveDecisionPresentation({
        sessionId: id,
        nativeAgentId: agent,
        requestId: 'native-question',
        answer: 'User response',
      });
      expect(f.runtime.snapshot(id).decisions[0]!.answer).toBe('User response');
      await f.runtime.openSession({ id: 'other-session', workspaceRoot: f.directory });
      await expect(
        f.runtime.execute(
          'other-session',
          { kind: 'user' },
          {
            type: 'decision.answer',
            planId: f.plan.id,
            decisionId: decision.id,
            answer: 'cross-session',
          },
        ),
      ).rejects.toThrow(/not registered/);
    } finally {
      await f.runtime.close();
    }
  });
  test('unresolved coverage and rejected approval cannot start execution', async () => {
    const f = await fixture();
    try {
      await finishStages(f, 'Unresolved');
      await answerMandatory(f);
      await expect(
        f.runtime.execute(f.snapshot.session.id, { kind: 'user' }, approval(f)),
      ).rejects.toThrow(/coverage/);
      await f.runtime.execute(
        f.snapshot.session.id,
        { kind: 'user' },
        { ...approval(f), type: 'planning.reject' },
      );
      expect(f.runtime.snapshot(f.snapshot.session.id).passes).toHaveLength(0);
    } finally {
      await f.runtime.close();
    }
  });
  test('recovers a saved Plan approval after scheduling rejects without renewing consent', async () => {
    const f = await fixture();
    const sessionId = f.snapshot.session.id;
    const user = { kind: 'user' } as const;
    try {
      await finishStages(f);
      await answerMandatory(f);
      const consent = approval(f);
      await expect(
        f.runtime.execute(sessionId, user, { ...consent, revision: 'stale' }),
      ).rejects.toThrow('stale');
      expect(f.runtime.snapshot(sessionId).passes).toHaveLength(0);

      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      if (!address || typeof address === 'string') throw new Error('No local port available');
      const activation = new SessionActivation();
      activation.register(f.original, sessionId);
      const api = new RuntimeApi(
        f.runtime,
        'approval-recovery-secret',
        `127.0.0.1:${address.port}`,
        activation,
      );
      const endpoint = await api.listen();
      const sendsBefore = f.agents.sends.length;
      const scheduler = spyOn(PassScheduler.prototype, 'schedule').mockImplementationOnce(
        async () => {
          throw new Error('injected scheduling rejection');
        },
      );
      try {
        const response = await fetch(`${endpoint}/v1/command`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer approval-recovery-secret',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ sessionId, command: consent }),
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'committed-follow-up-failed',
          error: expect.stringContaining('The command was saved'),
          receipt: {
            command: 'planning.approve',
            planId: consent.planId,
            revision: consent.revision,
          },
        });
      } finally {
        scheduler.mockRestore();
        await api.close();
      }

      const committed = f.runtime.snapshot(sessionId);
      expect(committed.passes).toHaveLength(1);
      expect(
        committed.approvals.filter(({ scope }) => scope.action === 'plan.execute'),
      ).toHaveLength(1);
      expect(f.agents.sends).toHaveLength(sendsBefore);

      await f.runtime.close();
      const recovered = createRuntime({
        databasePath: f.databasePath,
        stateDirectory: f.stateDirectory,
        team,
        agents: f.agents,
      });
      try {
        await recovered.openSession({ id: sessionId, workspaceRoot: f.original });
        const resumed = recovered.snapshot(sessionId);
        expect(resumed.passes.map(({ id }) => id)).toEqual(committed.passes.map(({ id }) => id));
        expect(resumed.approvals).toEqual(committed.approvals);
        expect(
          resumed.tasks.filter(({ requestId }) => requestId?.endsWith(':execution-handoff')),
        ).toHaveLength(1);
        expect(f.agents.sends).toHaveLength(sendsBefore + 1);
      } finally {
        await recovered.close();
      }
    } finally {
      await f.runtime.close();
    }
  });

  for (const uncertain of [false, true]) {
    test(`CLI approval persists one Leader handoff without replay (uncertain=${uncertain})`, async () => {
      const f = await fixture();
      await finishStages(f);
      await answerMandatory(f);
      const before = f.agents.sends.length;
      f.agents.failSends = uncertain;
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing local test address');
      const port = address.port;
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      const activation = new SessionActivation();
      const api = new RuntimeApi(f.runtime, 'approval-cli-secret', `127.0.0.1:${port}`, activation);
      activation.register(f.directory, f.snapshot.session.id);
      const endpoint = await api.listen();
      const approve = () =>
        fetch(`${endpoint}/v1/command`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer approval-cli-secret',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sessionId: f.snapshot.session.id,
            command: approval(f),
          }),
        });
      try {
        const response = await approve();
        expect(response.status).toBe(200);
        const record = (
          (await response.json()) as {
            value: import('../../../runtime/src/workflow-api/index.js').PlanningRecord;
          }
        ).value;
        expect(record.stage).toBe('approved');
        expect(record.passId).toBeDefined();
        const snapshot = f.runtime.snapshot(f.snapshot.session.id);
        const scheduling = snapshot.tasks.find(
          (task) => task.requestId === `${record.id}:execution-handoff`,
        )!;
        const assignment = snapshot.assignments.find((item) => item.taskId === scheduling.id)!;
        const main = f.snapshot.members.find((member) => member.member.key === 'leader')!.binding!
          .nativeAgentId!;
        expect(assignment.nativeAgentId).toBe(main);
        expect(assignment.status).toBe(uncertain ? 'uncertain' : 'sent');
        expect(scheduling.passId).toBe(record.passId);
        expect(f.agents.sends).toHaveLength(before + 1);
        expect(f.agents.sends.at(-1)!.message).toContain(record.plan.path);
        expect(f.agents.sends.at(-1)!.message).toContain(record.passId!);
        expect(f.agents.sends.at(-1)!.message).toContain('Register execution Tasks');
        if (uncertain)
          expect(
            snapshot.blockers.some(
              (blocker) => blocker.includes('uncertain') || blocker.includes('unknown'),
            ),
          ).toBe(true);
        expect((await approve()).status).toBe(200);
        expect(f.agents.sends).toHaveLength(before + 1);
        expect(
          f.runtime
            .snapshot(f.snapshot.session.id)
            .approvals.filter((item) => item.scope.action === 'plan.execute'),
        ).toHaveLength(1);
      } finally {
        await api.close();
        await f.runtime.close();
      }
      const reopened = createRuntime({
        databasePath: f.databasePath,
        stateDirectory: f.stateDirectory,
        team,
        agents: f.agents,
      });
      try {
        const snapshot = await reopened.openSession({
          id: f.snapshot.session.id,
          workspaceRoot: f.directory,
        });
        expect(snapshot.planning[0]!.stage).toBe('approved');
        expect(
          snapshot.tasks.filter((task) => task.requestId === `${f.plan.id}:execution-handoff`),
        ).toHaveLength(1);
        expect(f.agents.sends).toHaveLength(before + 1);
        await reopened.execute(
          f.snapshot.session.id,
          { kind: 'user' },
          approval({ ...f, runtime: reopened }),
        );
        expect(f.agents.sends).toHaveLength(before + 1);
      } finally {
        await reopened.close();
      }
    });
  }
  test('genuine decision blockers remain without default category prompts', async () => {
    const f = await fixture();
    try {
      await finishStages(f);
      const id = f.snapshot.session.id;
      expect(f.runtime.snapshot(id).decisions).toEqual([]);
      for (const category of ['intent', 'breaking-changes', 'verification'] as const) {
        const question = (await f.runtime.execute(
          id,
          { kind: 'agent', nativeAgentId: f.snapshot.members[0]!.binding!.nativeAgentId! },
          {
            type: 'decision.create',
            planId: f.plan.id,
            category,
            prompt: `Specific ${category} decision for this implementation?`,
            blocking: true,
          },
        )) as import('../../../runtime/src/workflow-api/index.js').Decision;
        expect(question.prompt).toContain('Specific');
        await f.runtime.execute(
          id,
          { kind: 'user' },
          {
            type: 'decision.answer',
            planId: f.plan.id,
            decisionId: question.id,
            answer: 'Explicit specific answer',
          },
        );
      }
      expect(f.runtime.snapshot(id).decisions).toHaveLength(3);
      const extra = (await f.runtime.execute(
        id,
        { kind: 'user' },
        {
          type: 'decision.create',
          planId: f.plan.id,
          category: 'intent',
          prompt: 'A second genuine scope decision?',
          blocking: true,
        },
      )) as import('../../../runtime/src/workflow-api/index.js').Decision;
      expect(f.runtime.snapshot(id).decisions).toHaveLength(4);
      await expect(f.runtime.execute(id, { kind: 'user' }, approval(f))).rejects.toThrow(
        /Blocking decisions/,
      );
      await f.runtime.execute(
        id,
        { kind: 'user' },
        {
          type: 'decision.answer',
          planId: f.plan.id,
          decisionId: extra.id,
          answer: 'Explicit second answer',
        },
      );
      expect(
        ((await f.runtime.execute(id, { kind: 'user' }, approval(f))) as { stage: string }).stage,
      ).toBe('approved');
    } finally {
      await f.runtime.close();
    }
  });
  test('closed temporary reviewer identity cannot retain approved-Pass tool access', async () => {
    const f = await fixture(defaultTeam, false, true);
    try {
      await finishStages(f);
      await answerMandatory(f);
      await f.runtime.execute(f.snapshot.session.id, { kind: 'user' }, approval(f));
      await f.runtime.execute(
        f.snapshot.session.id,
        { kind: 'user' },
        { type: 'team.spawn', memberKey: 'reviewer-tmp' },
      );
      const reviewer = f.runtime
        .snapshot(f.snapshot.session.id)
        .members.find((item) => item.member.key === 'reviewer-tmp')!.binding!.nativeAgentId!;
      expect(
        f.runtime.authorizeTool(f.snapshot.session.id, reviewer, 'edit', { path: 'project.ts' })
          .allowed,
      ).toBe(true);
      await f.runtime.execute(
        f.snapshot.session.id,
        { kind: 'user' },
        { type: 'team.close', memberKey: 'reviewer-tmp' },
      );
      expect(
        f.runtime.authorizeTool(f.snapshot.session.id, reviewer, 'edit', { path: 'project.ts' })
          .allowed,
      ).toBe(false);
    } finally {
      await f.runtime.close();
      await f.memory?.close();
    }
  });
  test('authenticated CLI recovers pending decisions at idle restart without native replay', async () => {
    const f = await fixture(team, true);
    await askLegacyDecision(f, 'Should the work include the other repository?');
    await f.runtime.execute(
      f.snapshot.session.id,
      { kind: 'user' },
      {
        type: 'goal.register',
        title: 'Recovered Goal',
        markdown: '# Recovered Goal\n',
        planId: f.plan.id,
      },
    );
    await f.runtime.close();
    const creates = f.agents.creates;
    const sends = f.agents.sends.length;
    const reopened = createRuntime({
      databasePath: f.databasePath,
      stateDirectory: f.stateDirectory,
      team,
      agents: f.agents,
    });
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local test address');
    const port = address.port;
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    const api = new RuntimeApi(
      reopened,
      'cli-recovery-secret',
      `127.0.0.1:${port}`,
      new SessionActivation(),
    );
    const endpoint = await api.listen();
    const post = (command: unknown, token = 'cli-recovery-secret') =>
      fetch(`${endpoint}/v1/command`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: f.snapshot.session.id, command }),
      });
    const readDocument = (identity: object = {}, token = 'cli-recovery-secret') =>
      fetch(`${endpoint}/v1/session/workflow-document`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: f.snapshot.session.id,
          planId: f.plan.id,
          document: 'design',
          ...identity,
        }),
      });
    try {
      expect((await readDocument({}, 'wrong')).status).toBe(401);
      const needsIdentity = await readDocument();
      expect(needsIdentity.status).toBe(409);
      expect(await needsIdentity.json()).toMatchObject({ code: 'SESSION_IDENTITY_REQUIRED' });
      const savedIdentity = {
        leaderAgentId: f.snapshot.members.find(({ member }) => member.key === 'leader')!.binding!
          .nativeAgentId!,
        workspaceRoot: f.original,
        teamSelection: f.snapshot.session.teamId,
      };
      expect((await readDocument({ ...savedIdentity, leaderAgentId: 'other' })).status).toBe(403);
      expect(await (await readDocument(savedIdentity)).json()).toEqual({
        kind: 'local',
        markdown: '# Design\n',
      });
      expect(await (await readDocument({ ...savedIdentity, document: 'goal' })).json()).toEqual({
        kind: 'local',
        markdown: '# Recovered Goal\n',
      });
      expect(await (await readDocument({ ...savedIdentity, passId: 'stale' })).json()).toEqual({
        kind: 'unavailable',
      });
      expect((await post({ type: 'planning.show', planId: f.plan.id }, 'wrong')).status).toBe(401);
      const show = await post({ type: 'planning.show', planId: f.plan.id });
      expect(show.status).toBe(200);
      expect(((await show.json()) as { value: { id: string } }).value.id).toBe(f.plan.id);
      const questions = await post({ type: 'planning.questions', planId: f.plan.id });
      expect(questions.status).toBe(200);
      const decisions = ((await questions.json()) as { value: { id: string; answer?: string }[] })
        .value;
      expect(decisions).toHaveLength(1);
      expect(decisions[0]!.answer).toBeUndefined();
      expect(
        (
          await post({
            type: 'decision.answer',
            planId: f.plan.id,
            decisionId: decisions[0]!.id,
            answer: 'Recovered explicit user answer',
          })
        ).status,
      ).toBe(200);
      expect(reopened.snapshot(f.snapshot.session.id).decisions[0]!.answer).toBe(
        'Recovered explicit user answer',
      );
      const approve = await post(approval({ ...f, runtime: reopened }));
      expect(approve.status).toBe(409);
      expect(await approve.text()).toContain('reconciled');
      const native = f.snapshot.members[0]!.binding!.nativeAgentId!;
      expect(
        reopened.authorizeTool(f.snapshot.session.id, native, 'write', { path: 'project.ts' })
          .allowed,
      ).toBe(false);
      expect(f.agents.creates).toBe(creates);
      expect(f.agents.sends).toHaveLength(sends);
    } finally {
      await api.close();
      await reopened.close();
    }
  });
  test('generic reports cannot bypass planning output validation or recovery', async () => {
    const f = await fixture();
    try {
      const assignment = f.runtime
        .snapshot(f.snapshot.session.id)
        .assignments.find((item) => item.id === f.plan.assignmentId)!;
      await expect(
        f.runtime.execute(
          f.snapshot.session.id,
          { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
          {
            type: 'report.create',
            assignmentId: assignment.id,
            summary: 'Done',
            evidence: 'No Plan written',
          },
        ),
      ).rejects.toThrow('planning.submit');
      expect(
        f.runtime
          .snapshot(f.snapshot.session.id)
          .assignments.find((item) => item.id === assignment.id)?.status,
      ).toBe('sent');
      await finishStages(f);
      expect(f.runtime.snapshot(f.snapshot.session.id).planning[0]?.stage).toBe(
        'awaiting-approval',
      );
      const revised = (await f.runtime.execute(
        f.snapshot.session.id,
        { kind: 'user' },
        { type: 'planning.continue', planId: f.plan.id },
      )) as typeof f.plan;
      const revisionAssignment = f.runtime
        .snapshot(f.snapshot.session.id)
        .assignments.find((item) => item.id === revised.assignmentId)!;
      await expect(
        f.runtime.execute(
          f.snapshot.session.id,
          { kind: 'agent', nativeAgentId: revisionAssignment.nativeAgentId },
          {
            type: 'report.create',
            assignmentId: revisionAssignment.id,
            summary: 'Done',
            evidence: 'No revised Plan written',
          },
        ),
      ).rejects.toThrow('planning.submit');
    } finally {
      await f.runtime.close();
    }
  });
  test('Design assignments honor Design eligibility and routing in the full Team', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-design-routing-'));
    temporaryDirectories.push(directory);
    const runtime = createRuntime({
      databasePath: join(directory, 'db.sqlite'),
      stateDirectory: join(directory, 'runtime'),
      team: defaultTeam,
      agents: new FakeAgents(),
    });
    try {
      const snapshot = await runtime.openSession({ workspaceRoot: directory });
      const task = (await runtime.execute(
        snapshot.session.id,
        { kind: 'user' },
        {
          type: 'task.create',
          workType: 'design',
          title: 'Design',
          description: 'Investigate',
          acceptance: 'Design written',
        },
      )) as { id: string };
      await expect(
        runtime.execute(
          snapshot.session.id,
          { kind: 'user' },
          { type: 'assignment.create', taskId: task.id, memberKey: 'senior', message: 'Design' },
        ),
      ).rejects.toThrow('not eligible');
      const assignment = (await runtime.execute(
        snapshot.session.id,
        { kind: 'user' },
        { type: 'assignment.create', taskId: task.id, message: 'Design' },
      )) as { memberKey: string };
      expect(assignment.memberKey).toBe('leader');
    } finally {
      await runtime.close();
    }
  });
  test('rejects invalid routing-hook selections before dispatch', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ltcook-invalid-hook-'));
    temporaryDirectories.push(directory);
    const agents = new FakeAgents();
    const runtime = createRuntime({
      databasePath: join(directory, 'db.sqlite'),
      stateDirectory: join(directory, 'runtime'),
      team: { ...team, selectAssignee: () => 'undeclared' },
      agents,
    });
    try {
      const snapshot = await runtime.openSession({ workspaceRoot: directory });
      const { writeFileSync } = await import('node:fs');
      const designPath = join(
        directory,
        'runtime/documents/designs/Design-2026_11_14-16_00-test.md',
      );
      writeFileSync(designPath, '# Design');
      await expect(
        runtime.execute(
          snapshot.session.id,
          { kind: 'user' },
          { type: 'planning.start', designPath, title: 'Invalid Hook' },
        ),
      ).rejects.toThrow(/ineligible/);
      expect(agents.sends).toHaveLength(0);
    } finally {
      await runtime.close();
    }
  });
});
