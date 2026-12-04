import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'libsql';
import { CoordinationStore } from '../../../runtime/src/storage/coordination.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'ltcook-runtime-'));
  directories.push(directory);
  return join(directory, 'coordination.sqlite');
}

function schema4(path: string): void {
  new CoordinationStore(path).close();
  const database = new Database(path);
  database.exec(`
    PRAGMA foreign_keys=OFF;
    BEGIN;
    DROP TABLE bindings;
    DROP TABLE passes;
    DROP TABLE sessions;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, workspace_root TEXT NOT NULL, created_at TEXT NOT NULL, team_instance_id TEXT REFERENCES team_instances(id));
    CREATE TABLE passes (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), title TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', revision INTEGER NOT NULL DEFAULT 1, plan_ref TEXT);
    CREATE TABLE bindings (session_id TEXT NOT NULL REFERENCES sessions(id), team_id TEXT NOT NULL, member_key TEXT NOT NULL, native_agent_id TEXT, workspace_root TEXT NOT NULL, state TEXT NOT NULL, blocker TEXT, PRIMARY KEY(session_id, member_key));
    PRAGMA user_version=4;
    COMMIT;
  `);
  database.close();
}

describe('CoordinationStore', () => {
  test('migrates schema 4 and preserves existing coordination data', () => {
    const path = databasePath();
    schema4(path);
    const old = new Database(path);
    old.exec(`
      INSERT INTO team_instances VALUES ('team-instance','team','/workspace','now');
      INSERT INTO sessions VALUES ('session','team','/workspace','now','team-instance');
      INSERT INTO passes VALUES ('pass','session','Existing','now','running',1,NULL);
      INSERT INTO bindings VALUES ('session','team','leader','native','/workspace','bound',NULL);
      INSERT INTO tasks (id,session_id,pass_id,title,description,acceptance,status,revision,work_type,metadata) VALUES ('task','session','pass','Task','Details','Done','pending',1,'task.execute','{}');
      INSERT INTO approvals VALUES ('approval','session','plan.execute','plan','revision','approved','user','now');
    `);
    old.close();
    const store = new CoordinationStore(path);
    expect(store.getSession('session')).toMatchObject({
      teamId: 'team',
      teamInstanceId: 'team-instance',
    });
    expect(store.getPass('session', 'pass')).toMatchObject({
      title: 'Existing',
      status: 'running',
    });
    expect(store.listBindings('session')).toHaveLength(1);
    expect(store.getTask('session', 'task')).toMatchObject({ passId: 'pass', title: 'Task' });
    expect(store.listApprovals('session')).toHaveLength(1);
    expect(store.createSession({ teamId: null, workspaceRoot: '/other' }).teamId).toBeNull();
    store.close();
    const migrated = new Database(path);
    expect(migrated.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 5 });
    expect(migrated.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    migrated.close();
  });

  test('rolls back a schema 4 migration when existing data violates the new constraints', () => {
    const path = databasePath();
    schema4(path);
    const old = new Database(path);
    old.exec("INSERT INTO sessions VALUES ('session','team','/workspace','now',NULL)");
    old.close();
    expect(() => new CoordinationStore(path)).toThrow();
    const preserved = new Database(path);
    expect(preserved.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 4 });
    expect(preserved.prepare('SELECT team_id, team_instance_id FROM sessions').get()).toMatchObject(
      { team_id: 'team', team_instance_id: null },
    );
    expect(preserved.prepare('SELECT * FROM owner').all()).toEqual([]);
    preserved.close();
  });

  test('does not migrate a schema 4 database held by a live owner', () => {
    const path = databasePath();
    schema4(path);
    const old = new Database(path);
    old.prepare('INSERT INTO owner VALUES (1, ?, ?)').run(process.pid, 'live-owner');
    old.close();
    expect(() => new CoordinationStore(path)).toThrow(/owned by live PID/);
    const preserved = new Database(path);
    expect(preserved.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 4 });
    preserved.close();
  });
  test('creates tasks and preserves identity and data through status updates and restart', () => {
    const path = databasePath();
    const first = new CoordinationStore(path);
    const session = first.createSession({ teamId: 'test-team', workspaceRoot: '/workspace' });
    const task = first.createTask(session.id, {
      title: 'Task',
      description: 'Details',
      acceptance: 'Done',
    });
    first.updateTask(session.id, { taskId: task.id, status: 'running' });
    first.close();

    const reopened = new CoordinationStore(path);
    const restored = reopened.getTask(session.id, task.id);
    expect(restored).toMatchObject({
      id: task.id,
      title: 'Task',
      description: 'Details',
      acceptance: 'Done',
      status: 'running',
      revision: 2,
    });
    expect(restored).not.toHaveProperty('passId');
    expect(reopened.getSession(session.id)).toMatchObject({
      teamId: 'test-team',
      workspaceRoot: '/workspace',
    });
    reopened.close();
  });

  test('registers several Passes under one exact revision with idempotent approval', () => {
    const path = databasePath();
    const store = new CoordinationStore(path);
    const session = store.createSession({ teamId: 'test-team', workspaceRoot: '/workspace' });
    const revision = 'a'.repeat(64);
    const reference = { id: 'doc', path: '/workspace/doc', createdAt: '', timezone: 'UTC' };
    const plan = store.putRecord(session.id, 'planning', {
      id: 'plan',
      sessionId: session.id,
      title: 'Workflow',
      stage: 'awaiting-approval' as const,
      design: { ...reference, kind: 'design' as const },
      plan: { ...reference, kind: 'plan' as const },
      coverage: [],
      revision,
      passSpecs: [
        { key: 'first', title: 'First', repositories: [] },
        { key: 'second', title: 'Second', repositories: [], dependsOn: ['first'] },
      ],
    });
    expect(() => store.approvePlan({ ...plan, revision: 'b'.repeat(64) })).toThrow(
      'Only the current registered Plan revision can be approved',
    );
    expect(store.listPasses(session.id)).toHaveLength(0);
    expect(() =>
      store.approvePlan(plan, () => {
        store.putRecord(session.id, 'goal', { id: 'goal', status: 'pursuing' });
        throw new Error('Goal revision changed');
      }),
    ).toThrow('Goal revision changed');
    expect(store.listPasses(session.id)).toHaveLength(0);
    expect(store.listApprovals(session.id)).toHaveLength(0);
    expect(store.record(session.id, 'goal', 'goal')).toBeUndefined();
    const approved = store.approvePlan(plan, (record) => {
      store.putRecord(session.id, 'goal', {
        id: 'goal',
        status: 'pursuing',
        plan: record.id,
      });
    });
    expect(approved.passIds).toHaveLength(2);
    expect(store.getPass(session.id, approved.passIds![0]!).status).toBe('running');
    expect(store.getPass(session.id, approved.passIds![1]!).status).toBe('pending');
    expect(store.listApprovals(session.id).map(({ scope }) => scope)).toEqual([
      { action: 'plan.execute', resourceId: plan.id, revision },
    ]);
    store.close();

    const reopened = new CoordinationStore(path);
    expect(reopened.approvePlan(plan)).toEqual(approved);
    expect(reopened.listPasses(session.id)).toHaveLength(2);
    expect(reopened.listApprovals(session.id)).toHaveLength(1);
    expect(reopened.record(session.id, 'goal', 'goal')).toEqual({
      id: 'goal',
      status: 'pursuing',
      plan: approved.id,
    });
    reopened.close();
  });

  test('refuses a second owner while the current process holds the database', () => {
    const path = databasePath();
    const first = new CoordinationStore(path);
    expect(() => new CoordinationStore(path)).toThrow(/owned by live PID/);
    first.close();
  });

  test('recovers only a recorded owner PID proven absent', () => {
    const path = databasePath();
    const first = new CoordinationStore(path);
    first.close();
    const database = new Database(path);
    database
      .prepare('INSERT INTO owner (singleton, pid, token) VALUES (1, ?, ?)')
      .run(2147483647, 'dead-owner');
    database.close();
    const recovered = new CoordinationStore(path);
    expect(recovered.listSessions()).toEqual([]);
    recovered.close();
  });
  test('reuses a canonical TeamInstance while keeping Session IDs and bindings separate', () => {
    const store = new CoordinationStore(databasePath());
    const first = store.createSession({
      teamId: 'test-team',
      workspaceRoot: '/workspace/../workspace',
    });
    const second = store.createSession({ teamId: 'test-team', workspaceRoot: '/workspace' });
    expect(second.id).not.toBe(first.id);
    expect(second.teamInstanceId).toBe(first.teamInstanceId);
    store.putBinding({
      sessionId: first.id,
      teamId: first.teamId,
      memberKey: 'leader',
      nativeAgentId: 'native-one',
      workspaceRoot: first.workspaceRoot,
      state: 'bound',
    });
    store.putBinding({
      sessionId: second.id,
      teamId: second.teamId,
      memberKey: 'leader',
      nativeAgentId: 'native-two',
      workspaceRoot: second.workspaceRoot,
      state: 'bound',
    });
    expect(store.listBindings(first.id)[0]?.nativeAgentId).toBe('native-one');
    expect(store.listBindings(second.id)[0]?.nativeAgentId).toBe('native-two');
    store.close();
  });

  test('keeps Pass creation explicit, orders Steps, and invalidates reviews on mutations', () => {
    const store = new CoordinationStore(databasePath());
    const session = store.createSession({ teamId: 'test-team', workspaceRoot: '/workspace' });
    const withoutPass = store.createTask(session.id, {
      title: 'Unplanned',
      description: 'Details',
      acceptance: 'Done',
    });
    expect(withoutPass).not.toHaveProperty('passId');
    expect(store.listPasses(session.id)).toEqual([]);
    const pass = store.createPass(session.id, { title: 'Release', planRef: 'plans/release.md' });
    const task = store.createTask(session.id, {
      passId: pass.id,
      title: 'Ship',
      description: 'Details',
      acceptance: 'Done',
    });
    const first = store.createStep(session.id, { taskId: task.id, title: 'Build' });
    const second = store.createStep(session.id, { taskId: task.id, title: 'Review', position: 8 });
    expect(store.listSteps(session.id).map((step) => step.id)).toEqual([first.id, second.id]);
    const initialRevision = store.getPass(session.id, pass.id).revision;
    store.updateStep(session.id, { stepId: first.id, status: 'completed' });
    expect(store.getPass(session.id, pass.id).revision).toBe(initialRevision + 1);
    expect(() => store.getStep('another-session', first.id)).toThrow();
    store.close();
  });
  for (const version of [0, 1, 2, 4]) {
    test(`rejects incompatible schema ${version} without modifying any bytes`, () => {
      const path = databasePath();
      const legacy = new Database(path);
      legacy.exec(
        `CREATE TABLE preserved (value TEXT); INSERT INTO preserved VALUES ('keep'); PRAGMA user_version=${version}`,
      );
      legacy.close();
      const original = readFileSync(path);
      expect(() => new CoordinationStore(path)).toThrow(
        /Incompatible coordination database schema/,
      );
      expect(readFileSync(path)).toEqual(original);
      const probe = new Database(path);
      expect(probe.prepare('SELECT value FROM preserved').get()).toMatchObject({ value: 'keep' });
      expect(
        probe.prepare("SELECT name FROM sqlite_master WHERE name='owner'").get(),
      ).toBeUndefined();
      probe.close();
    });
  }
  test('rejects an incomplete current schema before creating an owner', () => {
    const path = databasePath();
    new CoordinationStore(path).close();
    const invalid = new Database(path);
    invalid.exec('DROP TABLE owner');
    invalid.close();
    const original = readFileSync(path);
    expect(() => new CoordinationStore(path)).toThrow(/missing required tables/);
    expect(readFileSync(path)).toEqual(original);
  });
});

describe('scheduled Task persistence', () => {
  test('rejects cross-Pass dependencies and cycles; locks dependencies after assignee selection', () => {
    const store = new CoordinationStore(databasePath());
    const session = store.createSession({ teamId: 'team', workspaceRoot: '/workspace' });
    const pass = store.createPass(session.id, { title: 'Pass' });
    const other = store.createPass(session.id, { title: 'Other' });
    const create = (passId: string, requestId: string, dependencyIds: string[] = []) =>
      store.createTask(session.id, {
        passId,
        requestId,
        title: requestId,
        description: '',
        acceptance: '',
        dependencyIds,
      });
    const first = create(pass.id, 'first');
    const second = create(pass.id, 'second', [first.id]);
    const foreign = create(other.id, 'foreign');
    expect(() => create(pass.id, 'cross', [foreign.id])).toThrow(/same Pass/);
    expect(() =>
      store.updateTask(session.id, { taskId: first.id, dependencyIds: [second.id] }),
    ).toThrow(/Cyclic/);
    expect(() =>
      store.updateTask(session.id, { taskId: first.id, dependencyIds: [first.id] }),
    ).toThrow(/itself/);
    store.setTaskAssignee(session.id, second.id, 'worker');
    expect(() => store.updateTask(session.id, { taskId: second.id, dependencyIds: [] })).toThrow(
      /pending and unassigned/,
    );
    store.close();
  });

  test('deduplicates Task requests without changing revision and rejects conflicting repeats', () => {
    const path = databasePath();
    const store = new CoordinationStore(path);
    const session = store.createSession({ teamId: 'team', workspaceRoot: '/workspace' });
    const pass = store.createPass(session.id, { title: 'Pass' });
    const input = {
      passId: pass.id,
      requestId: 'user-task:execution-handoff',
      title: 'Task',
      description: '',
      acceptance: '',
      approvalScopes: [{ action: 'deploy', resourceId: 'artifact', revision: 'one' }],
    };
    const task = store.createTask(session.id, input);
    expect(task.scheduled).toBe(true);
    const revision = store.getPass(session.id, pass.id).revision;
    expect(store.createTask(session.id, input)).toEqual(task);
    expect(store.getPass(session.id, pass.id).revision).toBe(revision);
    expect(() => store.createTask(session.id, { ...input, title: 'Changed' })).toThrow(
      /Conflicting/,
    );
    store.close();
    const reopened = new CoordinationStore(path);
    expect(reopened.getTask(session.id, task.id).approvalScopes).toEqual(input.approvalScopes);
    expect(reopened.createTask(session.id, input).id).toBe(task.id);
    reopened.close();
  });

  test('records failed results, validates evidence, and retries after a linked correction', () => {
    const store = new CoordinationStore(databasePath());
    const session = store.createSession({ teamId: 'team', workspaceRoot: '/workspace' });
    const pass = store.createPass(session.id, { title: 'Pass' });
    const task = store.createTask(session.id, {
      passId: pass.id,
      requestId: 'request',
      title: 'Task',
      description: '',
      acceptance: '',
      verificationRequirements: ['tests'],
    });
    const assignment = store.createAssignment(session.id, {
      taskId: task.id,
      memberKey: 'worker',
      nativeAgentId: 'native',
      message: 'Work',
    });
    expect(task.id).toMatch(/^T-[a-f0-9]{8}$/);
    expect(assignment.id).toMatch(/^A-[a-f0-9]{8}$/);
    const result = {
      assignmentId: assignment.id,
      nativeAgentId: 'native',
      summary: 'Failed',
      evidence: 'Command output',
      outcome: 'failure' as const,
      verification: [{ requirement: 'tests', result: 'failed' as const, evidence: 'Exit 1' }],
    };
    expect(() => store.createReport(session.id, { ...result, verification: [] })).toThrow(
      /Missing verification/,
    );
    const report = store.createReport(session.id, result);
    expect(store.createReport(session.id, result)).toEqual(report);
    expect(() => store.createReport(session.id, { ...result, summary: 'Changed' })).toThrow(
      /Conflicting/,
    );
    expect(store.getTask(session.id, task.id).status).toBe('failed');
    const correction = store.createTask(session.id, {
      passId: pass.id,
      requestId: 'fix',
      correctionOfTaskId: task.id,
      title: 'Fix',
      description: '',
      acceptance: '',
    });
    const retry = { taskId: task.id, requestId: 'retry', correctionTaskId: correction.id };
    expect(() => store.retryTask(session.id, retry)).toThrow(/linked and completed/);
    store.updateTask(session.id, { taskId: correction.id, status: 'completed' });
    store.retryTask(session.id, retry);
    expect(store.retryTask(session.id, retry).status).toBe('pending');
    const next = store.createAssignment(session.id, {
      taskId: task.id,
      memberKey: 'worker',
      nativeAgentId: 'native',
      message: 'Retry',
    });
    expect(next.attempt).toBe(2);
    expect(() => store.retryTask(session.id, { ...retry, taskId: correction.id })).toThrow(
      /Conflicting/,
    );
    store.close();
  });
});
