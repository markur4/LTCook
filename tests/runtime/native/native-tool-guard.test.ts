import { Value } from 'typebox/value';
import { afterEach, expect, test } from 'bun:test';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BashOperations, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { Model } from '@earendil-works/pi-ai';
import activate from '../../../runtime/src/integrations/pi-extension.js';
import {
  guardBugHunterModelRuntime,
  guardEvaluationModelRuntime,
} from '../../../runtime/src/integrations/pi-rpc.js';
import {
  managedProjectContext,
  workspaceDiscoveryGuidance,
} from '../../../runtime/src/integrations/native-guidance.js';
import { managedPiShell } from '../../../runtime/src/integrations/native-policy.js';
import { bugHunterTeamId } from '../../../runtime/src/services/bughunter-team.js';
import {
  EVAL_CONTEXT_WINDOW,
  EVAL_MODEL,
  EVALUATION_EXECUTION_CONTEXT,
} from '../../../runtime/src/evals/setup.js';
const original = { ...process.env };
afterEach(() => {
  process.env = { ...original };
});

test('BugScan sanitizes native source reads and drops binary data before returning output', async () => {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const pi = {
    on(name: string, handler: (event: unknown) => unknown) {
      handlers.set(name, handler);
    },
    registerTool() {},
  } as unknown as ExtensionAPI;
  Object.assign(process.env, {
    LTCOOK_NATIVE_AGENT_ID: 'native',
    LTCOOK_SESSION_ID: 'session',
    LTCOOK_TEAM_INSTANCE_ID: 'team-instance',
    LTCOOK_TEAM_ID: bugHunterTeamId,
    LTCOOK_MEMBER_KEY: 'leader',
    LTCOOK_RUNTIME_API_URL: 'http://127.0.0.1:1',
    LTCOOK_AGENT_API_TOKEN: 'fixture',
    LTCOOK_TEAM: bugHunterTeamId,
  });
  await activate(pi);
  const sanitize = handlers.get('tool_result');
  expect(
    sanitize?.({
      toolName: 'read',
      content: [
        { type: 'text', text: 'password=seeded-private-password\nexport const status = 200;' },
        { type: 'image', data: 'seeded-private-image', mimeType: 'image/png' },
      ],
      details: { private: 'seeded-private-details' },
    }),
  ).toEqual({
    content: [{ type: 'text', text: 'password=<redacted>\nexport const status = 200;' }],
    details: null,
  });
  expect(
    sanitize?.({
      toolName: 'read',
      content: [{ type: 'image', data: 'seeded-private-image', mimeType: 'image/png' }],
    }),
  ).toMatchObject({ isError: true });
  expect(sanitize?.({ toolName: 'ltcook_team' })).toBeUndefined();
});

test('evaluation stream guard rejects wrong model/provider/endpoint before SDK provider invocation', () => {
  let providerInvocations = 0;
  const invokeProvider = () => {
    providerInvocations++;
    throw new Error('provider invoked');
  };
  const runtime: Pick<ModelRuntime, 'stream' | 'streamSimple'> = {
    stream: invokeProvider,
    streamSimple: invokeProvider,
  };
  const endpoint = 'http://127.0.0.1:11434';
  const model: Model<'openai-completions'> = {
    id: EVAL_MODEL,
    name: 'Evaluation fixture',
    api: 'openai-completions',
    provider: 'ollama',
    baseUrl: `${endpoint}/v1`,
    input: ['text'],
    reasoning: false,
    contextWindow: EVAL_CONTEXT_WINDOW,
    maxTokens: 2048,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const context = { messages: [] };
  expect(() => guardEvaluationModelRuntime(runtime, undefined)).toThrow('endpoint is missing');
  guardEvaluationModelRuntime(runtime, endpoint);
  for (const mismatch of [
    { id: 'another-model' },
    { provider: 'another-provider' },
    { baseUrl: 'http://127.0.0.1:1/v1' },
  ]) {
    const selected = { ...model, ...mismatch };
    expect(() => runtime.stream(selected, context)).toThrow('Evaluation model pin violation');
    expect(() => runtime.streamSimple(selected, context)).toThrow('Evaluation model pin violation');
    expect(() =>
      ModelRuntime.prototype.complete.call(runtime as ModelRuntime, selected, context),
    ).toThrow('Evaluation model pin violation');
    expect(() =>
      ModelRuntime.prototype.completeSimple.call(runtime as ModelRuntime, selected, context),
    ).toThrow('Evaluation model pin violation');
  }
  expect(providerInvocations).toBe(0);
  expect(() => runtime.stream(model, context)).toThrow('provider invoked');
  expect(() => runtime.streamSimple(model, context)).toThrow('provider invoked');
  expect(() =>
    ModelRuntime.prototype.completeSimple.call(runtime as ModelRuntime, model, context),
  ).toThrow('provider invoked');
  expect(providerInvocations).toBe(3);
});

test('BugHunter budget refusal and gate failure prevent Pi from contacting the provider', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-native-budget-'));
  let gateStatus = 403;
  const admissions: unknown[] = [];
  const providerHeaders: Array<string | null> = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/v1/activity/bughunter-model-request') {
        admissions.push({
          token: request.headers.get('authorization'),
          body: await request.json(),
        });
        return new Response(null, { status: gateStatus });
      }
      if (pathname === '/model/chat/completions') {
        providerHeaders.push(request.headers.get('x-fixture-provider'));
        return new Response('data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const endpoint = `http://127.0.0.1:${server.port}`;
    const modelsPath = path.join(directory, 'models.json');
    const authPath = path.join(directory, 'auth.json');
    await writeFile(
      authPath,
      JSON.stringify({ fixture: { type: 'api_key', key: 'provider-fixture' } }),
    );
    await writeFile(
      modelsPath,
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: `${endpoint}/model`,
            api: 'openai-completions',
            models: [{ id: 'fixture-budget', name: 'Budget fixture' }],
          },
        },
      }),
    );
    const runtime = await ModelRuntime.create({
      authPath,
      modelsPath,
      modelsStorePath: path.join(directory, 'models-store.json'),
      refreshOnCreate: false,
    });
    const model = runtime.getModel('fixture', 'fixture-budget')!;
    const context = { messages: [{ role: 'user' as const, content: 'fixture', timestamp: 0 }] };
    const gateIdentity = {
      endpoint,
      token: 'runtime-fixture',
      nativeAgentId: 'native',
      sessionId: 'session',
    };
    guardBugHunterModelRuntime(runtime, gateIdentity);
    for (const status of [403, 503]) {
      gateStatus = status;
      const denied = await runtime.completeSimple(model, context);
      expect(denied.stopReason).toBe('error');
      expect(denied.errorMessage).toContain('no model request capacity');
    }
    expect(providerHeaders).toEqual([]);
    gateStatus = 204;
    await runtime.complete(model, context, {
      transformHeaders: (headers) => ({ ...headers, 'x-fixture-provider': 'preserved' }),
    });
    expect(providerHeaders).toEqual(['preserved']);
    expect(admissions).toEqual(
      Array.from({ length: 3 }, () => ({
        token: 'Bearer runtime-fixture',
        body: { sessionId: 'session', nativeAgentId: 'native' },
      })),
    );
  } finally {
    server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== 'linux')(
  'managed Pi refreshes Mode per turn and blocks stale or unavailable authority',
  async () => {
    const cwd = await realpath(process.cwd());
    const requests: {
      toolName: string;
      input: { path?: string };
      cwd: string;
      policyRevision: number;
    }[] = [];
    let allowed = false;
    let failure = false;
    let revision = 1;
    let mode = 'design';
    let aborted = 0;
    let workspaceRoot = cwd;
    let access: 'read-only' | 'full-access' = 'read-only';
    const admissions: { action: string; id: string; purpose?: string; accessKey?: string }[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        expect(request.headers.get('authorization')).toBe('Bearer fixture');
        const resource = new URL(request.url).pathname;
        if (resource === '/v1/command') {
          expect(await request.json()).toMatchObject({
            command: { type: 'guidance.loaded', waitUntilReady: true },
          });
          return Response.json({});
        }
        if (resource === '/v1/inspect') return new Response(null, { status: 403 });
        if (resource === '/v1/workflow/native-policy') {
          const requestBody = (await request.json()) as { admission?: (typeof admissions)[number] };
          expect(requestBody).toMatchObject({
            operation: 'turn',
            nativeAgentId: 'native',
            workspaceRoot: cwd,
          });
          if (requestBody.admission) admissions.push(requestBody.admission);
          return failure
            ? new Response('Unavailable', { status: 503 })
            : Response.json({
                managed: true,
                sessionId: 'session',
                workspaceRoot,
                revision,
                mode,
                workspaceIdentity: 'fixture',
                access: { kind: access },
                accessKey: access,
                reason: 'Fixture permits bounded investigation.',
                guidance: `Current Mode is ${mode}.`,
              });
        }
        const body = (await request.json()) as (typeof requests)[number];
        requests.push(body);
        return Response.json({ allowed, reason: 'Planning approval required', workspaceRoot: cwd });
      },
    });
    try {
      Object.assign(process.env, {
        LTCOOK_NATIVE_AGENT_ID: 'native',
        LTCOOK_SESSION_ID: 'session',
        LTCOOK_TEAM_INSTANCE_ID: 'team-instance',
        LTCOOK_TEAM_ID: '@ltcook/team-default-minimal',
        LTCOOK_MEMBER_KEY: 'leader',
        LTCOOK_RUNTIME_API_URL: `http://127.0.0.1:${server.port}`,
        LTCOOK_AGENT_API_TOKEN: 'fixture',
        LTCOOK_TEAM: 'default-minimal',
        LTCOOK_BROWSER_ENABLED: 'false',
        LTCOOK_INSPECT_ENABLED: 'true',
      });
      const ctx = { cwd, abort: () => aborted++, ui: { notify() {} } };
      type Handler = (event: unknown, context: typeof ctx) => Promise<unknown>;
      const handlers = new Map<string, Handler[]>();
      const registeredTools = new Map<string, Parameters<ExtensionAPI['registerTool']>[0]>();
      const pi = {
        on(name: string, handler: Handler) {
          handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        },
        registerTool(tool: Parameters<ExtensionAPI['registerTool']>[0]) {
          registeredTools.set(tool.name, tool);
        },
        getActiveTools: () => [],
        setActiveTools() {},
      } as unknown as ExtensionAPI;
      await activate(pi, () => ({ resources: [], diagnostics: [] }));
      const guard = handlers.get('tool_call')![0]!;
      const call = (toolName: string, input: Record<string, unknown>) =>
        guard({ toolName, input }, ctx);
      const startTurn = () =>
        handlers.get('before_agent_start')![0]!({ systemPrompt: 'Standing guidance.' }, ctx);
      const settleTurn = () => handlers.get('agent_settled')![0]!({}, ctx);
      const registered = registeredTools.get('ltcook_team');
      if (!registered) throw new Error('Coordination tool was not registered');
      expect(registeredTools.has('ltcook_ried')).toBe(true);
      expect(registeredTools.get('ltcook_explore_file')?.defaultActive).toBe(false);
      expect(
        Value.Check(registered.parameters, {
          command: {
            type: 'decision.answer',
            planId: 'Plan',
            decisionId: 'decision',
            answer: 'Forged',
          },
        }),
      ).toBe(false);
      expect(
        Value.Check(registered.parameters, {
          command: { type: 'planning.approve', planId: 'Plan' },
        }),
      ).toBe(false);
      expect(
        Value.Check(registered.parameters, {
          command: {
            type: 'decision.create',
            planId: 'Plan',
            category: 'intent',
            prompt: 'Which result?',
            blocking: true,
          },
        }),
      ).toBe(true);
      expect(
        Value.Check(registered.parameters, {
          command: {
            type: 'planning.submit',
            planId: 'Plan',
            assignmentId: 'assignment',
            summary: 'Ready',
            evidence: 'Document exists',
          },
        }),
      ).toBe(true);
      expect(await startTurn()).toEqual({
        systemPrompt: `Standing guidance.\n\n${workspaceDiscoveryGuidance}\n\nCurrent Mode is design.`,
      });
      expect(await call('write', { path: 'Plan.md' })).toMatchObject({
        block: true,
        reason: 'Planning approval required',
      });
      allowed = true;
      expect(await call('write', { path: './plans/../Plan.md' })).toBeUndefined();
      expect(requests.at(-1)).toMatchObject({
        toolName: 'write',
        input: { path: path.join(cwd, 'Plan.md') },
        cwd,
        policyRevision: 1,
      });
      for (const [tool, input] of [
        ['write', { path: '@/documents/Plan.md' }],
        ['read', { path: '../private-token' }],
        ['read', { path: '.git/config' }],
        ['bash', { command: 'anything' }],
        ['ltcook_worktree', {}],
        ['powershell', { command: 'anything' }],
      ] as const)
        expect(await call(tool, input)).toMatchObject({ block: true });
      // > Read-only Modes run user Bash in a read-only mount after Core authorizes it.
      const shell = (await handlers.get('user_bash')![0]!({ command: 'anything' }, ctx)) as {
        operations: BashOperations;
      };
      allowed = false;
      await expect(shell.operations.exec('anything', cwd, { onData() {} })).rejects.toThrow(
        'Planning approval required',
      );
      expect(requests.at(-1)).toMatchObject({ toolName: 'bash', cwd });
      allowed = true;
      revision++;
      mode = 'plan';
      expect(await call('read', { path: 'Plan.md' })).toMatchObject({ block: true });
      await settleTurn();
      expect(await startTurn()).toEqual({
        systemPrompt: `Standing guidance.\n\n${workspaceDiscoveryGuidance}\n\nCurrent Mode is plan.`,
      });
      expect(await call('read', { path: 'Plan.md' })).toBeUndefined();
      workspaceRoot = path.dirname(cwd);
      expect(await call('read', { path: 'Plan.md' })).toMatchObject({ block: true });
      workspaceRoot = cwd;
      failure = true;
      expect(await startTurn()).toBeUndefined();
      expect(aborted).toBe(1);
      expect(await call('read', { path: 'Plan.md' })).toMatchObject({ block: true });
      await settleTurn();
      failure = false;
      allowed = true;
      access = 'full-access';
      mode = 'chat';
      revision++;
      let output = '';
      await expect(
        shell.operations.exec('test -z "${LTCOOK_AGENT_API_TOKEN+x}" && printf user-shell', cwd, {
          onData: (data) => {
            output += data.toString();
          },
        }),
      ).resolves.toEqual({ exitCode: 0 });
      expect(output).toBe('user-shell');
      expect(admissions).toMatchObject([
        { action: 'admit', purpose: 'prompt', accessKey: 'read-only' },
        { action: 'settle', id: admissions[0]!.id },
        { action: 'admit', purpose: 'prompt', accessKey: 'read-only' },
        { action: 'settle', id: admissions[2]!.id },
        { action: 'settle', id: admissions[2]!.id },
        { action: 'admit', accessKey: 'full-access' },
        { action: 'settle', id: admissions[5]!.id },
      ]);
      const cancellation = new AbortController();
      await expect(
        shell.operations.exec('printf running; sleep 40', cwd, {
          onData: () => cancellation.abort(),
          signal: cancellation.signal,
        }),
      ).rejects.toThrow('aborted');
      expect(admissions.slice(7)).toMatchObject([
        { action: 'admit', accessKey: 'full-access' },
        { action: 'settle', id: admissions[7]!.id },
      ]);
    } finally {
      server.stop(true);
    }
  },
);

test.skipIf(process.platform !== 'linux')(
  'managed native file execution rejects replaced links and uses only the exact authorized path',
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-managed-native-'));
    const cwd = await realpath(directory);
    const project = path.join(cwd, 'project');
    const documents = path.join(cwd, 'plans');
    const planFile = path.join(documents, 'Plan.md');
    const privateFile = path.join(cwd, 'private');
    await Promise.all([mkdir(project), mkdir(documents)]);
    await Promise.all([writeFile(planFile, 'Draft'), writeFile(privateFile, 'private canary')]);
    await symlink(privateFile, path.join(project, 'symlink'));
    await link(privateFile, path.join(project, 'hardlink'));
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === '/v1/workflow/native-policy')
          return Response.json({
            managed: true,
            sessionId: 'session',
            workspaceRoot: project,
            revision: 1,
            mode: 'plan',
            workspaceIdentity: 'fixture',
            access: { kind: 'read-only' },
            accessKey: 'read-only',
            reason: 'Fixture permits bounded investigation.',
            guidance: 'Prepare the Plan.',
          });
        const { toolName, input } = (await request.json()) as {
          toolName: string;
          input: { path: string };
        };
        if (toolName === 'read') return Response.json({ allowed: true, workspaceRoot: project });
        return Response.json({
          allowed: input.path === planFile,
          workspaceRoot: documents,
          reason: 'Only the registered Plan may be edited.',
        });
      },
    });
    try {
      Object.assign(process.env, {
        LTCOOK_NATIVE_AGENT_ID: 'native',
        LTCOOK_SESSION_ID: 'session',
        LTCOOK_TEAM_INSTANCE_ID: 'team-instance',
        LTCOOK_TEAM_ID: '@ltcook/team-default-minimal',
        LTCOOK_MEMBER_KEY: 'leader',
        LTCOOK_RUNTIME_API_URL: `http://127.0.0.1:${server.port}`,
        LTCOOK_AGENT_API_TOKEN: 'fixture',
        LTCOOK_TEAM: 'default-minimal',
        LTCOOK_BROWSER_ENABLED: 'false',
      });
      const tools = new Map<string, Parameters<ExtensionAPI['registerTool']>[0]>();
      await activate({
        on() {},
        registerTool(tool: Parameters<ExtensionAPI['registerTool']>[0]) {
          tools.set(tool.name, tool);
        },
      } as unknown as ExtensionAPI);
      const execute = (name: string, input: Record<string, unknown>) =>
        tools
          .get(name)!
          .execute('managed-file', input, undefined, undefined, { cwd: project } as never);
      await execute('write', { path: '../plans/Plan.md', content: 'Updated Plan' });
      await execute('edit', {
        path: planFile,
        edits: [{ oldText: 'Updated Plan', newText: 'Ready to present' }],
      });
      expect(await readFile(planFile, 'utf8')).toBe('Ready to present');
      await expect(execute('write', { path: 'other.md', content: 'denied' })).rejects.toThrow(
        'Only the registered Plan may be edited.',
      );
      for (const file of ['symlink', 'hardlink', '../private'])
        await expect(execute('read', { path: file })).rejects.toThrow();
      expect(await readFile(privateFile, 'utf8')).toBe('private canary');
    } finally {
      server.stop(true);
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== 'linux' || !Bun.which('bwrap'))(
  'approved native shell reaches the checkout through Bubblewrap with an isolated control plane',
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-managed-shell-'));
    const cwd = await realpath(directory);
    const workspaceRoot = path.join(cwd, 'checkout');
    const privateFile = path.join(cwd, 'private');
    const scratch = path.join(workspaceRoot, 'output');
    const workspaceFile = path.join(workspaceRoot, 'fixture');
    await mkdir(workspaceRoot);
    try {
      await Promise.all([
        writeFile(privateFile, 'owner credential canary'),
        writeFile(path.join(workspaceRoot, '.git'), 'gitdir: ../private-git-directory'),
        writeFile(workspaceFile, 'checkout canary'),
      ]);
      await symlink(privateFile, path.join(workspaceRoot, 'private-alias'));
      const shell = managedPiShell(async () => ({
        managed: true,
        sessionId: 'session',
        workspaceRoot,
        revision: 1,
        mode: 'goal',
        workspaceIdentity: 'fixture',
        access: { kind: 'checkout-write', assignmentId: 'assignment', taskId: 'task', attempt: 1 },
        accessKey: 'checkout-write',
        reason: 'Current approved Task',
        guidance: 'Execute the approved Pass.',
      }));
      process.env.LTCOOK_RUNTIME_USER_TOKEN = 'owner environment canary';
      const command = [
        'set -eu',
        'test -z "${LTCOOK_RUNTIME_USER_TOKEN-}"',
        'test ! -r private-alias',
        'test ! -s .git',
        'test ! -e /proc/$$/fd/3',
        'test ! -e /proc/1/fd/3',
        `test ! -r ${JSON.stringify(privateFile)}`,
        `test ! -e /proc/${process.pid}/environ`,
        'cat fixture > output',
      ].join('\n');
      let output = '';
      const result = await shell.exec(command, workspaceRoot, {
        onData(data) {
          output += data.toString();
        },
        timeout: 5,
      });
      expect({ exitCode: result.exitCode, output }).toEqual({ exitCode: 0, output: '' });
      expect(await readFile(scratch, 'utf8')).toBe('checkout canary');
      expect(await readFile(privateFile, 'utf8')).toBe('owner credential canary');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== 'linux' || !Bun.which('bwrap') || !Bun.which('git'))(
  'read-only native shell runs inspection and Git commands without writing the checkout',
  async () => {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'ltcook-read-only-shell-')));
    const main = path.join(cwd, 'main');
    const linked = path.join(cwd, 'linked');
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', '-C', main, ...args], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    };
    try {
      await mkdir(main);
      await writeFile(path.join(main, 'notes.txt'), 'beta canary\nalpha canary\n');
      git('init', '-q', '-b', 'main');
      git('add', 'notes.txt');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Add');
      git('worktree', 'add', '-q', linked, '-b', 'linked');
      const command = [
        'set -eu',
        '(echo gamma canary >> notes.txt) 2>/dev/null && exit 9',
        'grep -h canary notes.txt | sort | head -1',
        'git log --oneline | wc -l',
        'git diff --quiet && echo clean',
        '(touch created) 2>/dev/null && exit 8',
        'echo done',
      ].join('\n');
      for (const workspaceRoot of [linked, main]) {
        const shell = managedPiShell(async () => ({
          managed: true,
          sessionId: 'session',
          workspaceRoot,
          revision: 1,
          mode: 'ltcook-design',
          workspaceIdentity: 'fixture',
          access: { kind: 'read-only' },
          accessKey: 'read-only',
          reason: 'Design is read-only',
          guidance: 'Investigate.',
        }));
        let output = '';
        const result = await shell.exec(command, workspaceRoot, {
          onData(data) {
            output += data.toString();
          },
          timeout: 10,
        });
        expect({ exitCode: result.exitCode, output }).toEqual({
          exitCode: 0,
          output: 'alpha canary\n1\nclean\ndone\n',
        });
        expect(await readFile(path.join(workspaceRoot, 'notes.txt'), 'utf8')).toBe(
          'beta canary\nalpha canary\n',
        );
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== 'linux')(
  'managed project context skips source links to files outside the workspace',
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-managed-context-'));
    const cwd = await realpath(directory);
    const workspace = path.join(cwd, 'checkout');
    const privateFile = path.join(cwd, 'private');
    const safeFile = path.join(workspace, 'AGENTS.md');
    try {
      await mkdir(workspace);
      await writeFile(privateFile, 'outside canary');
      await symlink(privateFile, path.join(workspace, 'AGENTS.override.md'));
      await writeFile(safeFile, 'Project guidance');
      expect(await managedProjectContext(workspace)).toEqual([
        { path: safeFile, content: 'Project guidance' },
      ]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.each(['explorer', 'explorer-tmp'])(
  'managed Pi lets %s use Session Memory when the runtime authorizes it',
  async (memberKey) => {
    const cwd = await realpath(process.cwd());
    let precheckAllowed = false;
    let invocationAllowed = false;
    const calls: { path: string; toolName: string }[] = [];
    const reason = 'Session native bindings have not been reconciled';
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { toolName: string };
        const path = new URL(request.url).pathname;
        if (path === '/v1/workflow/native-policy')
          return Response.json({
            managed: true,
            sessionId: 'session',
            workspaceRoot: cwd,
            revision: 1,
            mode: 'chat',
            workspaceIdentity: 'fixture',
            access: { kind: 'read-only' },
            accessKey: 'read-only',
            reason: 'Fixture permits bounded investigation.',
            guidance: 'Chat',
          });
        calls.push({ path, toolName: body.toolName });
        if (path === '/v1/tool/authorize')
          return Response.json({ allowed: precheckAllowed, reason });
        return invocationAllowed
          ? Response.json({ matches: [] })
          : Response.json({ error: reason }, { status: 403 });
      },
    });
    try {
      Object.assign(process.env, {
        LTCOOK_NATIVE_AGENT_ID: 'native',
        LTCOOK_SESSION_ID: 'session',
        LTCOOK_TEAM_INSTANCE_ID: 'team-instance',
        LTCOOK_TEAM_ID: '@ltcook/team-default',
        LTCOOK_MEMBER_KEY: memberKey,
        LTCOOK_RUNTIME_API_URL: `http://127.0.0.1:${server.port}`,
        LTCOOK_AGENT_API_TOKEN: 'fixture',
        LTCOOK_TEAM: 'default',
        LTCOOK_BROWSER_ENABLED: 'false',
      });
      delete process.env.LTCOOK_EVAL_ARM;
      let guard!: (
        event: { toolName: string; input: Record<string, unknown> },
        context: { cwd: string },
      ) => Promise<{ block: boolean; reason: string } | undefined>;
      const tools = new Map<string, Parameters<ExtensionAPI['registerTool']>[0]>();
      const pi = {
        on(name: string, handler: unknown) {
          if (name === 'tool_call') guard = handler as typeof guard;
        },
        registerTool(tool: Parameters<ExtensionAPI['registerTool']>[0]) {
          tools.set(tool.name, tool);
        },
      } as unknown as ExtensionAPI;
      await activate(pi);

      const tool = tools.get('ltcook_conversation_history');
      if (!tool) throw new Error('Session Memory was not registered');
      const input = { query: 'prior decisions' };
      expect(await guard({ toolName: tool.name, input }, { cwd })).toEqual({ block: true, reason });
      expect(
        (await guard({ toolName: 'write', input: { path: 'project.ts' } }, { cwd }))?.block,
      ).toBe(true);
      expect(calls).toEqual([
        { path: '/v1/tool/authorize', toolName: 'ltcook_conversation_history' },
      ]);

      precheckAllowed = true;
      expect(await guard({ toolName: tool.name, input }, { cwd })).toBeUndefined();
      const execute = () => tool.execute('memory-1', input, undefined, undefined, {} as never);
      await expect(execute()).rejects.toThrow(reason);
      invocationAllowed = true;
      expect((await execute()).details).toEqual({ matches: [] });
      expect(calls).toEqual([
        { path: '/v1/tool/authorize', toolName: 'ltcook_conversation_history' },
        { path: '/v1/tool/authorize', toolName: 'ltcook_conversation_history' },
        { path: '/v1/workspace-tool', toolName: 'ltcook_conversation_history' },
        { path: '/v1/workspace-tool', toolName: 'ltcook_conversation_history' },
      ]);
    } finally {
      server.stop(true);
    }
  },
);

test.skipIf(process.platform !== 'linux')(
  'managed Pi offers the packaged browser only in Full Access Chat',
  async () => {
    const cwd = await realpath(process.cwd());
    let access: 'read-only' | 'full-access' = 'full-access';
    let revision = 1;
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const resource = new URL(request.url).pathname;
        if (resource === '/v1/command') return Response.json({});
        if (resource === '/v1/inspect') return new Response(null, { status: 403 });
        if (resource === '/v1/workflow/native-policy')
          return Response.json({
            managed: true,
            sessionId: 'session',
            workspaceRoot: cwd,
            revision,
            mode: access === 'full-access' ? 'no-mode' : 'ltcook-design',
            workspaceIdentity: 'fixture',
            access: { kind: access },
            accessKey: access,
            reason: 'Fixture grant.',
            guidance: 'Fixture guidance.',
          });
        return Response.json({ allowed: true, reason: 'Fixture grant.', workspaceRoot: cwd });
      },
    });
    try {
      Object.assign(process.env, {
        LTCOOK_NATIVE_AGENT_ID: 'native',
        LTCOOK_SESSION_ID: 'session',
        LTCOOK_TEAM_INSTANCE_ID: 'team-instance',
        LTCOOK_TEAM_ID: '@ltcook/team-default-minimal',
        LTCOOK_MEMBER_KEY: 'leader',
        LTCOOK_RUNTIME_API_URL: `http://127.0.0.1:${server.port}`,
        LTCOOK_AGENT_API_TOKEN: 'fixture',
        LTCOOK_TEAM: 'default-minimal',
        LTCOOK_BROWSER_ENABLED: 'true',
        LTCOOK_INSPECT_ENABLED: 'false',
      });
      const ctx = { cwd, abort() {}, ui: { notify() {} } };
      type Handler = (event: unknown, context: typeof ctx) => Promise<unknown>;
      const handlers = new Map<string, Handler[]>();
      const registered: string[] = [];
      let active: string[] = [];
      const base: Record<string, unknown> = {
        on(name: string, handler: Handler) {
          handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        },
        registerTool(tool: { name: string; defaultActive?: boolean }) {
          registered.push(tool.name);
          if (tool.defaultActive !== false) active.push(tool.name);
        },
        getActiveTools: () => [...active],
        setActiveTools(names: string[]) {
          active = [...names];
        },
      };
      // > The browser extension may use other API methods; they are inert here.
      const pi = new Proxy(base, {
        get: (target, key) => (key in target ? target[key as string] : () => undefined),
      }) as unknown as ExtensionAPI;
      await activate(pi, () => ({ resources: [], diagnostics: [] }));
      const browser = registered.filter(
        (name) => name === 'browser' || name.startsWith('agent_browser'),
      );
      expect(browser.length).toBeGreaterThan(0);
      const start = () =>
        handlers.get('before_agent_start')![0]!({ systemPrompt: 'Standing guidance.' }, ctx);
      const settle = () => handlers.get('agent_settled')![0]!({}, ctx);
      const guard = (toolName: string) =>
        handlers.get('tool_call')![0]!({ toolName, input: {} }, ctx);
      await start();
      expect(active).toEqual(expect.arrayContaining(browser));
      expect(await guard(browser[0]!)).toBeUndefined();
      await settle();
      access = 'read-only';
      revision++;
      await start();
      expect(active.filter((name) => browser.includes(name))).toEqual([]);
      expect(await guard(browser[0]!)).toMatchObject({
        block: true,
        reason: 'The browser is available in Full Access Chat.',
      });
    } finally {
      server.stop(true);
    }
  },
);

test('managed Pi exposes search sources and response IDs in its model-facing tool content', async () => {
  const search = {
    content: 'Search result',
    responseId: 'search-result',
    fetchId: 'fetched-sources',
    queries: [
      {
        query: 'release evidence',
        sources: [{ title: 'Release notes', url: 'https://example.org/release', snippet: 'Notes' }],
      },
      { query: 'startup logs', error: 'Search service unavailable' },
    ],
  };
  const server = Bun.serve({ port: 0, fetch: () => Response.json(search) });
  try {
    Object.assign(process.env, {
      LTCOOK_NATIVE_AGENT_ID: 'native',
      LTCOOK_SESSION_ID: 'session',
      LTCOOK_TEAM_INSTANCE_ID: 'team-instance',
      LTCOOK_TEAM_ID: '@ltcook/team-default-minimal',
      LTCOOK_MEMBER_KEY: 'leader',
      LTCOOK_RUNTIME_API_URL: `http://127.0.0.1:${server.port}`,
      LTCOOK_AGENT_API_TOKEN: 'fixture',
      LTCOOK_TEAM: 'default-minimal',
      LTCOOK_BROWSER_ENABLED: 'false',
    });
    const tools = new Map<string, Parameters<ExtensionAPI['registerTool']>[0]>();
    await activate({
      on() {},
      registerTool(tool: Parameters<ExtensionAPI['registerTool']>[0]) {
        tools.set(tool.name, tool);
      },
    } as unknown as ExtensionAPI);
    const tool = tools.get('ltcook_web_search');
    if (!tool) throw new Error('Web search tool was not registered');
    const result = await tool.execute(
      'search-1',
      { queries: ['release evidence', 'startup logs'], includeContent: true },
      undefined,
      undefined,
      {} as never,
    );
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(search) }]);
    expect(result.details).toEqual(search);
  } finally {
    server.stop(true);
  }
});

test('managed RPC rejects flags which would remove required guidance or guards', async () => {
  const { createPiRpcRuntime } = await import('../../../runtime/src/integrations/pi-rpc.js');
  process.env.LTCOOK_NATIVE_AGENT_ID = 'managed-fixture';
  for (const flag of ['--no-extensions', '--no-skills', '--no-context-files']) {
    await expect(createPiRpcRuntime(['--mode', 'rpc', flag])).rejects.toThrow(
      'Managed LTCook sessions require',
    );
  }
});

test('evaluation standing context requires matching authenticated runtime scope and preserves full guidance', async () => {
  const observed: Array<Record<string, unknown>> = [];
  const cwd = await realpath(process.cwd());
  let confirmation: unknown = { evaluationScope: { sessionId: 'session', passId: 'runtime-pass' } };
  let status = 200;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      expect(request.headers.get('authorization')).toBe('Bearer fixture-agent-token');
      const body = (await request.json()) as Record<string, unknown>;
      if (new URL(request.url).pathname === '/v1/command') return Response.json({});
      if (new URL(request.url).pathname === '/v1/workflow/native-policy')
        return Response.json({
          managed: true,
          sessionId: 'session',
          workspaceRoot: cwd,
          revision: 1,
          mode: 'chat',
          workspaceIdentity: 'fixture',
          access: { kind: 'read-only' },
          accessKey: 'read-only',
          reason: 'Fixture permits bounded investigation.',
          guidance: 'Chat',
        });
      if (['/v1/tool/authorize', '/v1/inspect'].includes(new URL(request.url).pathname))
        return Response.json({ allowed: false }, { status: 403 });
      observed.push(body);
      return body.kind === 'scope.request'
        ? Response.json(confirmation, { status })
        : Response.json({});
    },
  });
  try {
    Object.assign(process.env, {
      LTCOOK_NATIVE_AGENT_ID: 'native',
      LTCOOK_SESSION_ID: 'session',
      LTCOOK_TEAM_INSTANCE_ID: 'team-instance',
      LTCOOK_TEAM_ID: '@ltcook/team-default-minimal',
      LTCOOK_MEMBER_KEY: 'leader',
      LTCOOK_RUNTIME_API_URL: `http://127.0.0.1:${server.port}`,
      LTCOOK_AGENT_API_TOKEN: 'fixture-agent-token',
      LTCOOK_TEAM: 'default-minimal',
      LTCOOK_BROWSER_ENABLED: 'false',
    });
    const originalPrompt = 'Full Core, Team, User and Project standing guidance.';
    for (const evaluation of [false, true]) {
      if (evaluation) process.env.LTCOOK_EVAL_ARM = 'complete';
      else delete process.env.LTCOOK_EVAL_ARM;
      type Handler = (event: unknown, context?: unknown) => Promise<unknown>;
      const handlers = new Map<string, Handler[]>();
      await activate(
        {
          on(name: string, handler: unknown) {
            handlers.set(name, [...(handlers.get(name) ?? []), handler as Handler]);
          },
          registerTool() {},
          getActiveTools: () => [],
          setActiveTools() {},
        } as unknown as ExtensionAPI,
        () => ({ resources: [], diagnostics: [] }),
      );
      const beforeStart = async () => {
        let result: unknown;
        for (const handler of handlers.get('before_agent_start') ?? [])
          result = (await handler({ systemPrompt: originalPrompt }, { cwd })) ?? result;
        return result;
      };
      const result = await beforeStart();
      if (!evaluation) {
        expect(result).toEqual({
          systemPrompt: `${originalPrompt}\n\n${workspaceDiscoveryGuidance}\n\nChat`,
        });
        expect(observed).toEqual([]);
        continue;
      }
      const prompt = (result as { systemPrompt: string }).systemPrompt;
      expect(prompt).toBe(
        `${originalPrompt}\n\n${EVALUATION_EXECUTION_CONTEXT}\nSession: session. Pass: runtime-pass.`,
      );
      expect(observed[0]).toMatchObject({
        kind: 'scope.request',
        sessionId: 'session',
        nativeAgentId: 'native',
      });
      expect(observed[0]).not.toHaveProperty('passId');
      for (const handler of handlers.get('agent_start') ?? [])
        await handler({}, { getSystemPrompt: () => prompt });
      expect(observed.find((item) => item.kind === 'prompt')?.prompt).toBe(prompt);
      for (const invalid of [
        {},
        { evaluationScope: { sessionId: 'another-session', passId: 'runtime-pass' } },
        { evaluationScope: { sessionId: 'session', passId: '' } },
        { error: 'private response body' },
      ]) {
        confirmation = invalid;
        status = 'error' in invalid ? 403 : 200;
        await expect(beforeStart()).rejects.toThrow(
          'Authenticated evaluation execution scope confirmation failed',
        );
        expect(observed.at(-1)).toMatchObject({
          kind: 'runtime.error',
          operation: 'evaluation.scope',
          error: 'Authenticated evaluation execution scope confirmation failed',
        });
        expect(JSON.stringify(observed.at(-1))).not.toContain('private response body');
      }
    }
  } finally {
    server.stop(true);
  }
});

test('failed managed activation publishes a source diagnostic after binding retry and still exits failed', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = mkdtempSync(path.join(tmpdir(), 'ltcook-native-failure-'));
  const publications: Array<{
    sessionId: string;
    nativeAgentId: string;
    command: {
      type: string;
      inspection: { resources: unknown[]; diagnostics: Array<{ source: string; reason: string }> };
    };
  }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      expect(request.headers.get('authorization')).toBe('Bearer fixture-agent-token');
      publications.push((await request.json()) as (typeof publications)[number]);
      return new Response('{}', { status: publications.length === 1 ? 403 : 200 });
    },
  });
  try {
    mkdirSync(path.join(root, 'runtime/resources'), { recursive: true });
    writeFileSync(
      path.join(root, 'runtime/resources/catalog.json'),
      JSON.stringify([{ path: 'rules/missing.md', kind: 'rule', required: true }]),
    );
    const child = spawn(
      process.execPath,
      [
        path.resolve(import.meta.dir, '../../../runtime/src/integrations/pi-rpc.ts'),
        '--mode',
        'rpc',
        '--offline',
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          LTCOOK_PI_AUTH_DIR: path.join(root, 'auth'),
          PI_CODING_AGENT_DIR: path.join(root, 'agent'),
          PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'),
          LTCOOK_JS_ROOT: root,
          LTCOOK_GUIDANCE_DIR: path.join(root, 'user'),
          LTCOOK_NATIVE_AGENT_ID: 'native-failure',
          LTCOOK_SESSION_ID: 'session-failure',
          LTCOOK_MEMBER_KEY: 'leader',
          LTCOOK_TEAM: 'default-minimal',
          LTCOOK_RUNTIME_API_URL: `http://127.0.0.1:${server.port}`,
          LTCOOK_AGENT_API_TOKEN: 'fixture-agent-token',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill(), 10000);
    let status: number | null;
    try {
      status = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    expect(status).toBe(1);
    expect(publications).toHaveLength(2);
    expect(publications[1]?.sessionId).toBe('session-failure');
    expect(publications[1]?.nativeAgentId).toBe('native-failure');
    expect(publications[1]?.command.type).toBe('guidance.loaded');
    expect(publications[1]?.command.inspection.resources).toEqual([]);
    expect(publications[1]?.command.inspection.diagnostics[0]?.reason).toContain(
      path.join(root, 'runtime/resources/rules/missing.md'),
    );
    expect(stderr).toContain('Required guidance is missing');
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('native BugHunter loads applicable Core, user, project, and shared skill guidance', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-bughunter-guidance-'));
  const project = path.join(directory, 'project');
  const user = path.join(directory, 'user');
  const shared = path.join(directory, 'shared');
  try {
    await Promise.all([
      mkdir(project),
      mkdir(path.join(user, 'rules'), { recursive: true }),
      mkdir(path.join(shared, 'audit-fixture'), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(project, 'AGENTS.md'), '# Project scope\nKeep observed tests local.\n'),
      writeFile(
        path.join(user, 'rules/audit.md'),
        '# User scope\nPreserve the original evidence.\n',
      ),
      writeFile(
        path.join(shared, 'audit-fixture/SKILL.md'),
        '---\nname: audit-fixture\ndescription: Fixture guidance for the native audit.\n---\nRecord test evidence.\n',
      ),
    ]);
    const entry = path.resolve(import.meta.dir, '../../../runtime/src/integrations/pi-rpc.ts');
    const script = `const { createPiRpcRuntime } = await import(${JSON.stringify(entry)});
const runtime = await createPiRpcRuntime(['--offline', '--no-session']);
process.stdout.write(runtime.session.systemPrompt);
runtime.session.dispose();`;
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: project,
      env: {
        ...process.env,
        LTCOOK_JS_ROOT: path.resolve(import.meta.dir, '../../..'),
        LTCOOK_GUIDANCE_DIR: user,
        LTCOOK_SHARED_SKILLS_DIR: shared,
        LTCOOK_PI_AUTH_DIR: path.join(directory, 'auth'),
        PI_CODING_AGENT_DIR: path.join(directory, 'pi'),
        LTCOOK_NATIVE_AGENT_ID: 'fixture-native',
        LTCOOK_SESSION_ID: 'fixture-session',
        LTCOOK_TEAM_INSTANCE_ID: 'fixture-team',
        LTCOOK_TEAM: bugHunterTeamId,
        LTCOOK_TEAM_ID: bugHunterTeamId,
        LTCOOK_MEMBER_KEY: 'leader',
        LTCOOK_RUNTIME_API_URL: 'http://127.0.0.1:1',
        LTCOOK_AGENT_API_TOKEN: 'audit-fixture',
        PI_OFFLINE: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const kill = setTimeout(() => child.kill(), 5000);
    try {
      const [prompt, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ status, stderr }).toMatchObject({ status: 0 });
      expect(prompt.includes('Keep observed tests local.')).toBe(true);
      expect(prompt.includes('Preserve the original evidence.')).toBe(true);
      expect(prompt.includes('Fixture guidance for the native audit.')).toBe(true);
      expect(prompt.includes('Use component-qualified names')).toBe(true);
    } finally {
      clearTimeout(kill);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Pi preserves saved and uncertain Core command outcomes as tool errors', async () => {
  const saved = {
    code: 'committed-follow-up-failed',
    error: 'The command was saved, but follow-up work failed.',
    receipt: { command: 'report.create', reportId: 'report', assignmentId: 'assignment' },
  };
  const uncertain = {
    code: 'external-outcome-uncertain',
    error: 'Native delivery may have happened. Check before retrying.',
    command: 'team.message',
  };
  let reply = saved as typeof saved | typeof uncertain;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json(reply, { status: 409 }),
  });
  const tools = new Map<string, Parameters<ExtensionAPI['registerTool']>[0]>();
  const pi = {
    on() {},
    registerTool(tool: Parameters<ExtensionAPI['registerTool']>[0]) {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI;
  Object.assign(process.env, {
    LTCOOK_NATIVE_AGENT_ID: 'native',
    LTCOOK_SESSION_ID: 'session',
    LTCOOK_TEAM_INSTANCE_ID: 'team-instance',
    LTCOOK_TEAM_ID: '@ltcook/team-default',
    LTCOOK_MEMBER_KEY: 'leader',
    LTCOOK_RUNTIME_API_URL: `http://127.0.0.1:${server.port}`,
    LTCOOK_AGENT_API_TOKEN: 'fixture',
    LTCOOK_TEAM: '@ltcook/team-default',
  });
  try {
    await activate(pi);
    const tool = tools.get('ltcook_team');
    if (!tool) throw new Error('Pi did not register the managed coordination tool');
    const run = (command: object) =>
      tool.execute('tool-call', { command }, undefined, undefined, {} as never);
    expect(
      await run({ type: 'report.create', assignmentId: 'assignment', summary: 'Complete' }),
    ).toEqual({ content: [{ type: 'text', text: saved.error }], details: saved, isError: true });
    reply = uncertain;
    expect(await run({ type: 'team.message', memberKey: 'peer', message: 'Continue' })).toEqual({
      content: [{ type: 'text', text: uncertain.error }],
      details: uncertain,
      isError: true,
    });
  } finally {
    server.stop(true);
  }
});
