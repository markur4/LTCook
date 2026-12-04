import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createPiRpcRuntime } from '../../../runtime/src/integrations/pi-rpc.js';
import { RiedService } from '../../../runtime/src/repository/discovery.js';
import { WorkspaceMcp } from '../../../runtime/src/integrations/mcp.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';
import { ToolCatalog } from '../../../runtime/src/tools/catalog.js';
import { createInspectTool } from '../../../runtime/src/tools/inspect.js';
import type { RuntimeController } from '../../../runtime/src/workflow-api/index.js';
import { freePort } from './native-boundary-fixtures.js';

const environment = { ...process.env };
const originalCwd = process.cwd();
const directories: string[] = [];
afterEach(() => {
  process.chdir(originalCwd);
  process.env = { ...environment };
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ltcook-standalone-ried-'));
  directories.push(root);
  const workspace = join(root, 'workspace');
  const other = join(root, 'other');
  const agent = join(root, 'agent');
  const auth = join(root, 'auth');
  const cache = join(root, 'cache');
  for (const directory of [workspace, other, agent, auth]) mkdirSync(directory);
  const count = join(root, 'scan-count');
  const brief = join(root, 'brief');
  writeFileSync(
    brief,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'brief 0.16.0'; exit 0; fi\necho scan >> '${count}'\nprintf '%s\\n' '{"languages":[{"name":"TypeScript"}],"manifests":[],"dependencies":[],"stats":{}}'\n`,
  );
  chmodSync(brief, 0o700);
  Object.assign(process.env, {
    HOME: auth,
    PI_CODING_AGENT_DIR: agent,
    LTCOOK_PI_AUTH_DIR: auth,
    LTCOOK_RIED_CACHE_DIR: cache,
    LTCOOK_BRIEF_EXECUTABLE: brief,
    PI_OFFLINE: '1',
    LTCOOK_NATIVE_AGENT_ID: '',
    LTCOOK_SESSION_ID: '',
    LTCOOK_WORKSPACE_MCP: '',
    LTCOOK_AGENT_API_TOKEN: '',
  });
  process.chdir(workspace);
  return { root, workspace, other, agent, cache, brief, count };
}

test('standalone native Pi exposes RIED with the shared cache and rebinds inventory on session changes', async () => {
  const f = fixture();
  const service = new RiedService(f.cache, f.brief, () => ({ PATH: process.env.PATH ?? '' }));
  await service.get({ id: 'managed', workspaceRoot: f.workspace }, { operation: 'summary' });
  mkdirSync(join(f.workspace, 'src'));
  writeFileSync(join(f.workspace, 'src', 'included.ts'), 'export const included = true;');
  writeFileSync(join(f.workspace, 'excluded.ts'), 'export const excluded = true;');
  const runtime = await createPiRpcRuntime(['--offline']);
  try {
    const read = async () => {
      expect(runtime.session.getActiveToolNames()).toContain('ltcook_ried');
      expect(runtime.session.getAllTools().map((tool) => tool.name)).not.toContain('ltcook_team');
      const tool = runtime.session.getToolDefinition('ltcook_ried');
      if (!tool) throw new Error('RIED was not registered in native Pi');
      const result = await tool.execute(
        'read-inventory',
        { operation: 'summary' },
        undefined,
        undefined,
        {} as never,
      );
      return result.details as { value: { workspaceRoot: string; languages: string[] } };
    };
    expect((await read()).value).toMatchObject({
      workspaceRoot: f.workspace,
      provider: 'ried',
      freshness: 'cached',
      partial: true,
      diagnosticDetails: expect.arrayContaining([
        expect.objectContaining({ source: 'git', code: expect.any(String) }),
      ]),
      languages: ['TypeScript'],
    });
    expect(readFileSync(f.count, 'utf8').trim().split('\n')).toHaveLength(1);
    const tool = runtime.session.getToolDefinition('ltcook_ried');
    if (!tool) throw new Error('RIED was not registered in native Pi');
    const map = await tool.execute(
      'read-filtered-map',
      {
        operation: 'map',
        filter: { includePaths: ['src/**'] },
      },
      undefined,
      undefined,
      {} as never,
    );
    expect(map.details).toMatchObject({
      value: {
        filter: {
          effective: { includePaths: ['src/**'] },
          budgetExhausted: false,
        },
        value: {
          entries: [{ path: 'src' }, { path: 'src/included.ts' }],
        },
      },
    });
    await runtime.newSession();
    expect((await read()).value.workspaceRoot).toBe(f.workspace);
    const messageId = runtime.session.sessionManager.appendMessage({
      role: 'user',
      content: 'fixture',
      timestamp: Date.now(),
    });
    await runtime.fork(messageId);
    expect((await read()).value.workspaceRoot).toBe(f.workspace);
    const other = SessionManager.create(f.other, join(f.root, 'sessions'));
    other.appendMessage({ role: 'user', content: 'other fixture', timestamp: Date.now() });
    await runtime.switchSession(other.getSessionFile()!);
    expect((await read()).value.workspaceRoot).toBe(f.other);
    expect(readFileSync(f.count, 'utf8').trim().split('\n')).toHaveLength(2);
  } finally {
    await runtime.dispose();
  }
});

test('standalone Pi without resolved AppRC inventory configuration exposes no RIED tool', async () => {
  fixture();
  delete process.env.LTCOOK_RIED_CACHE_DIR;
  const runtime = await createPiRpcRuntime(['--offline', '--no-session']);
  try {
    expect(runtime.session.getAllTools().map((tool) => tool.name)).not.toContain('ltcook_ried');
  } finally {
    await runtime.dispose();
  }
});

test('standalone Pi leaves chat available when the managed repository search assets are missing', async () => {
  const f = fixture();
  process.env.LTCOOK_COLGREP_DEPLOYMENT = join(f.root, 'missing-colgrep');
  process.env.LTCOOK_COLGREP_CACHE_DIR = join(f.root, 'search-cache');
  const runtime = await createPiRpcRuntime(['--offline', '--no-session']);
  try {
    expect(runtime.session.getActiveToolNames()).toContain('ltcook_ried');
    const search = runtime.session.getToolDefinition('ltcook_repo_search');
    if (!search) throw new Error('Repository search was not registered');
    const result = await search.execute(
      'search',
      { query: 'state handling' },
      undefined,
      undefined,
      {} as never,
    );
    expect(result.details).toMatchObject({
      status: 'unavailable',
      provider: 'colgrep',
      hint: expect.stringMatching(/ColGREP.*(repair|setup)/i),
    });
    const locate = runtime.session.getToolDefinition('ltcook_repo_locate');
    if (!locate) throw new Error('Repository Locate was not registered');
    const found = await locate.execute(
      'locate',
      { query: 'state handling' },
      undefined,
      undefined,
      {} as never,
    );
    expect(found.details).toMatchObject({
      followUp: 'initial-unavailable',
      searches: [{ status: 'unavailable', provider: 'colgrep' }],
    });
  } finally {
    await runtime.dispose();
  }
});

test('standalone Pi exposes Inspect and its guidance for eligible trusted sessions', async () => {
  const cue =
    'For exploring a file such as JSON, YAML, TOML, XML, CSV, or Markdown, prefer `ltcook_explore_file` with a workspace-relative path. Use CLI tools as a fallback if the explorer is unavailable, cannot access the file, or cannot answer the request. For a procedure-only request, describe the tool without opening the file.';
  const f = fixture();
  delete process.env.LTCOOK_COLGREP_DEPLOYMENT;
  delete process.env.LTCOOK_COLGREP_CACHE_DIR;
  process.env.LTCOOK_JS_ROOT = resolve(import.meta.dir, '../../..');
  process.env.LTCOOK_INSPECT_ENABLED = 'false';
  const disabled = await createPiRpcRuntime(['--offline', '--no-session']);
  try {
    expect(disabled.session.getToolDefinition('ltcook_explore_file')).toBeUndefined();
    expect(disabled.session.systemPrompt).not.toContain(cue);
  } finally {
    await disabled.dispose();
  }
  delete process.env.LTCOOK_INSPECT_ENABLED;
  const untrusted = await createPiRpcRuntime(['--offline', '--no-session', '--no-approve']);
  try {
    expect(untrusted.session.getToolDefinition('ltcook_explore_file')).toBeUndefined();
    expect(untrusted.session.systemPrompt).not.toContain(cue);
  } finally {
    await untrusted.dispose();
  }
  writeFileSync(join(f.workspace, 'fixture.json'), '{"marker":"authorized-inspect-value"}');
  const trusted = await createPiRpcRuntime(['--offline', '--no-session', '--approve']);
  try {
    expect(trusted.session.getActiveToolNames()).toContain('ltcook_explore_file');
    expect(trusted.session.systemPrompt).toContain(cue);
    const tool = trusted.session.getToolDefinition('ltcook_explore_file');
    if (!tool) throw new Error('Inspect was not registered in native Pi');
    const result = await tool.execute(
      'inspect-file',
      { file: 'fixture.json', mode: 'get', paths: ['$.marker'] },
      undefined,
      undefined,
      {} as never,
    );
    expect(result.details).toMatchObject({ format: 'json' });
    expect(JSON.stringify(result.content)).toContain('authorized-inspect-value');
  } finally {
    await trusted.dispose();
  }
});

test.skipIf(process.platform !== 'linux')(
  'managed native Pi offers Inspect only for the current enabled checkout',
  async () => {
    const f = fixture();
    const agentId = 'inspect-pi';
    const sessionId = 'inspect-session';
    const master = 'inspect-fixture';
    const toolName = 'ltcook_explore_file';
    const workspace = await openRepositoryWorkspace(f.workspace);
    mkdirSync(join(f.root, 'guidance'));
    writeFileSync(
      join(workspace.root, 'fixture.json'),
      '{\n  "nested": { "values": [42, 43] }\n}\n',
    );
    mkdirSync(join(workspace.root, '.git'));
    writeFileSync(join(workspace.root, '.git', 'fixture.json'), '{"nested":{"values":[99]}}');
    writeFileSync(join(f.other, 'private.json'), '{"value":"outside"}');
    const policy = {
      managed: true,
      sessionId,
      mode: 'chat',
      revision: 1,
      workspaceRoot: workspace.root,
      workspaceIdentity: workspace.identity,
      access: { kind: 'read-only' },
      accessKey: 'read-only',
      reason: 'Read-only fixture checkout',
      guidance: 'Investigate the fixture.',
    } as const;
    let enabled = true;
    let granted = true;
    let authorizedRevision = policy.revision as number;
    const controller = {
      isAgentBound: (id, nativeId) => id === sessionId && nativeId === agentId,
      managedSessionForAgent: (id) => (id === agentId ? sessionId : undefined),
      nativeWorkflowPolicy: () => policy,
      execute: async () => undefined,
      authorizeTool: (id, nativeId, name, _input, context) => {
        const current =
          id === sessionId &&
          nativeId === agentId &&
          context?.cwd === workspace.root &&
          context.workspaceIdentity === workspace.identity &&
          context.policyRevision === authorizedRevision;
        return name === 'read' || (name === toolName && granted && current)
          ? { allowed: true, reason: 'Read fixture', workspaceRoot: workspace.root }
          : { allowed: false, reason: 'Fixture grant is no longer current' };
      },
    } satisfies Partial<RuntimeController>;
    const authority = `127.0.0.1:${await freePort()}`;
    const api = new RuntimeApi(
      controller as RuntimeController,
      master,
      authority,
      new SessionActivation(),
    );
    api.setWorkspaceMcp(
      new WorkspaceMcp(
        new ToolCatalog([createInspectTool()]),
        authority,
        undefined,
        undefined,
        undefined,
        async (root) => enabled && root === workspace.root,
      ),
    );
    try {
      Object.assign(process.env, {
        LTCOOK_JS_ROOT: resolve(import.meta.dir, '../../..'),
        LTCOOK_GUIDANCE_DIR: join(f.root, 'guidance'),
        LTCOOK_SHARED_SKILLS_DIR: '',
        LTCOOK_NATIVE_AGENT_ID: agentId,
        LTCOOK_SESSION_ID: sessionId,
        LTCOOK_MEMBER_KEY: 'session-owner',
        LTCOOK_TEAM_INSTANCE_ID: '',
        LTCOOK_TEAM_ID: '',
        LTCOOK_TEAM: '',
        LTCOOK_RUNTIME_API_URL: await api.listen(),
        LTCOOK_AGENT_API_TOKEN: agentBearer(master, agentId),
      });
      const native = await createPiRpcRuntime(['--offline', '--no-session']);
      try {
        const { session } = native;
        const startTurn = () =>
          session.extensionRunner.emitBeforeAgentStart(
            { messageType: 'user', prompt: 'Read the fixture.' },
            { cwd: workspace.root, customPrompt: 'Fixture prompt.' },
          );
        const context = session.extensionRunner.createContext();
        const tool = session.getToolDefinition(toolName);
        if (!tool) throw new Error('Inspect schema was not registered in managed Pi');
        const inspect = (file: string) =>
          tool.execute(
            'inspect-fixture',
            { file, mode: 'get', paths: ['$.nested.values[*]'], limit: 1 },
            undefined,
            undefined,
            context,
          );
        const turn = await startTurn();
        expect(session.getActiveToolNames()).toContain(toolName);
        expect(turn.systemPromptOptions.forceSystemPrompt).toContain(toolName);
        expect((await inspect('fixture.json')).details).toMatchObject({
          file: 'fixture.json',
          format: 'json',
          outputOmitted: true,
          entries: [{ value: 42, span: { startLine: 2, endLine: 2 } }],
        });
        await expect(inspect('../other/private.json')).rejects.toThrow('authorized workspace');
        await expect(inspect('.git/fixture.json')).rejects.toThrow('authorized workspace');
        authorizedRevision++;
        await expect(inspect('fixture.json')).rejects.toThrow('unavailable for this checkout');
        authorizedRevision--;
        granted = false;
        await expect(inspect('fixture.json')).rejects.toThrow('unavailable for this checkout');
        granted = true;
        enabled = false;
        await expect(inspect('fixture.json')).rejects.toThrow('unavailable for this checkout');
        const disabled = await startTurn();
        expect(session.getActiveToolNames()).not.toContain(toolName);
        expect(disabled.systemPromptOptions.forceSystemPrompt).not.toContain(toolName);
        const read = session.getToolDefinition('read');
        if (!read) throw new Error('Native read was not registered');
        const result = await read.execute(
          'ordinary-read',
          { path: 'fixture.json' },
          undefined,
          undefined,
          context,
        );
        expect(JSON.stringify(result.content)).toContain('values');
      } finally {
        await native.dispose();
      }
    } finally {
      await api.close();
    }
  },
);
