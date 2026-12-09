import { localInferencePolicy } from '../../../runtime/src/integrations/local-inference.js';
import { expect, test } from 'bun:test';
import { codexTest } from '../codex.js';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { WorkspaceMcp } from '../../../runtime/src/integrations/mcp.js';
import { readInspectGuidance } from '../../../runtime/src/integrations/native-guidance.js';
import { SessionWorktrees } from '../../../runtime/src/integrations/session-worktrees.js';
import { WORKSPACE_MCP_SERVER } from '../../../runtime/src/paseo-plugin/shared/workspace-tools.js';
import {
  LFM3_SUMMARIZER_MODEL,
  ollamaChat,
  OllamaSummaryError,
  releaseOllamaModel,
  type OllamaChatProgress,
  type OllamaUsage,
} from '../../../runtime/src/integrations/ollama.js';
import { createTools, ToolCatalog } from '../../../runtime/src/tools/catalog.js';
import { RiedService } from '../../../runtime/src/repository/discovery.js';
import { createInspectTool } from '../../../runtime/src/tools/inspect.js';
import { createSessionWorktreeTool } from '../../../runtime/src/tools/session-worktree.js';
import { createSummarizeTool } from '../../../runtime/src/tools/summarize.js';

async function localAuthority(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('No fixture port.');
  return `127.0.0.1:${address.port}`;
}

test('requests a named GPU and streams Ollama progress before returning complete content', async () => {
  const model = 'fixture:latest';
  const content = { findings: [{ detail: 'Stored summary' }] };
  const text = JSON.stringify(content);
  const encoder = new TextEncoder();
  const parts = [text.slice(0, 14), text.slice(14)];
  const progress: Array<OllamaChatProgress | undefined> = [];
  let usage: OllamaUsage | undefined;
  let finish: (() => void) | undefined;
  const ollama = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      expect(await request.json()).toMatchObject({
        stream: true,
        format: 'json',
        model,
        options: { main_gpu: 0 },
      });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (record: object) =>
            controller.enqueue(encoder.encode(JSON.stringify(record) + '\n'));
          for (const content of parts) send({ model, message: { content }, done: false });
          finish = () => {
            send({
              model,
              message: { content: '' },
              done: true,
              done_reason: 'stop',
              eval_count: 12,
              eval_duration: 1_200_000_000,
              prompt_eval_count: 20,
            });
            controller.close();
          };
        },
      });
      return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
    },
  });
  const abort = new AbortController();
  const summary = ollamaChat(
    { endpoint: `http://127.0.0.1:${ollama.port}`, model, mainGpu: 0, keepAlive: 0 },
    [{ role: 'user', content: 'Summarize this fixture.' }],
    AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]),
    (tokens) => {
      usage = tokens;
    },
    'json',
    undefined,
    false,
    (event) => progress.push(event),
  );
  void summary.catch(() => {});
  try {
    for (let attempt = 0; attempt < 100 && !progress.length; attempt++) await Bun.sleep(25);
    expect(progress[0]).toMatchObject({ estimated: true });
    expect(progress[0]!.uncountedText.length).toBeGreaterThan(0);
    finish?.();
    expect(await summary).toMatchObject({
      summary: text,
      incomplete: false,
    });
    expect(usage).toMatchObject({ inputTokens: 20, outputTokens: 12 });
    expect(progress.at(-1)).toBeUndefined();
  } finally {
    abort.abort();
    await summary.catch(() => {});
    await ollama.stop(true);
  }
});

test('reports and redacts a terminal Ollama stream error', async () => {
  const model = 'fixture:latest';
  const ollama = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(
        [
          JSON.stringify({ model, message: { content: '{}' }, done: false }),
          JSON.stringify({ error: 'Private runner detail', status: 503 }),
          '',
        ].join('\n'),
        { headers: { 'content-type': 'application/x-ndjson' } },
      );
    },
  });
  try {
    const summary = ollamaChat(
      { endpoint: `http://127.0.0.1:${ollama.port}`, model, keepAlive: 0 },
      [{ role: 'user', content: 'Summarize this fixture.' }],
      AbortSignal.timeout(3000),
      undefined,
      'json',
      undefined,
      false,
      () => {},
    );
    await expect(summary).rejects.toBeInstanceOf(OllamaSummaryError);
    await expect(summary).rejects.toThrow(/^Ollama reported a summarization error \(HTTP 503\)\.$/);
  } finally {
    await ollama.stop(true);
  }
});

test('waits for the unloaded Ollama runner to disappear before reusing the model', async () => {
  const model = LFM3_SUMMARIZER_MODEL;
  const other = { name: 'other:latest' };
  let unloading = false;
  let observed = 0;
  const ollama = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const route = new URL(request.url).pathname;
      if (route === '/api/generate') {
        const payload = await request.json();
        if (request.method !== 'POST' || payload.model !== model || payload.keep_alive !== 0)
          return new Response(null, { status: 400 });
        unloading = true;
        return Response.json({ done: true, done_reason: 'unload' });
      }
      if (route === '/api/ps' && unloading) {
        return Response.json({ models: ++observed === 1 ? [{ name: model }, other] : [other] });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    await releaseOllamaModel(
      { endpoint: ollama.url.origin, model, keepAlive: -1 },
      AbortSignal.timeout(2_000),
    );
    expect(observed).toBe(2);
  } finally {
    await ollama.stop(true);
  }
});

test('authenticated workspace grants persist across reconnect and enforce workspace boundaries', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-mcp-'));
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const optOutWorkspace = path.join(root, 'opt-out');
  await Promise.all([mkdir(first), mkdir(second), mkdir(optOutWorkspace)]);
  const canonicalOptOut = await realpath(optOutWorkspace);
  let inspectOptedOut = false;
  let inspectSettingUnavailable = false;
  await writeFile(path.join(first, 'source.ts'), 'export const firstWorkspace = true;\n');
  await writeFile(path.join(second, 'other.ts'), 'export const otherWorkspace = true;\n');
  await writeFile(path.join(second, 'guide.md'), '# Setup\n\nUse the workspace fixture.\n');
  await writeFile(path.join(optOutWorkspace, 'other.ts'), 'export const otherWorkspace = true;\n');
  await writeFile(path.join(second, '.env'), 'otherWorkspace=fixture\n');
  await writeFile(path.join(second, 'private.pem'), 'otherWorkspace fixture\n');
  await symlink(path.join(first, 'source.ts'), path.join(second, 'escape.ts'), 'file');
  const clients: Client[] = [];
  const authority = await localAuthority();
  const base = `http://${authority}`;
  const secret = 'fixture-runtime-authority';
  const worktrees = new SessionWorktrees(process.env.PATH ?? '');
  let mcp: WorkspaceMcp;
  const createApi = async () => {
    const api = new RuntimeApi(undefined, secret, authority, new SessionActivation());
    const ried = new RiedService(path.join(root, 'cache'), undefined, () => ({ PATH: '' }));
    const tools = new ToolCatalog([
      ...createTools(ried).definitions,
      createSessionWorktreeTool(worktrees),
      createInspectTool(),
    ]);
    mcp = new WorkspaceMcp(
      tools,
      authority,
      undefined,
      undefined,
      undefined,
      async (workspace) => {
        if (workspace !== canonicalOptOut) return true;
        if (inspectSettingUnavailable) throw new Error('Fixture setting unavailable.');
        return !inspectOptedOut;
      },
      undefined,
      () => readInspectGuidance(path.resolve(import.meta.dir, '../../../runtime/resources')),
    );
    api.setWorkspaceMcp(mcp);
    await api.listen();
    return api;
  };
  let api = await createApi();
  const admin = (action: 'grant' | 'revoke', body: Record<string, unknown>, token = secret) =>
    fetch(`${base}/v1/mcp/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const activity = (route: string, body: object, token = secret) =>
    fetch(`${base}/v1/activity/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  async function grant(agentId: string, workspaceRoot: string, provider?: 'pi' | 'codex') {
    const scoped = provider !== undefined;
    return mcp.grant(agentId, workspaceRoot, scoped, scoped);
  }
  async function client(token: string) {
    const sdk = new Client({ name: 'ordinary-fixture', version: '1.0.0' });
    clients.push(sdk);
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await sdk.connect(transport);
    return { sdk, transport };
  }
  try {
    expect((await fetch(`${base}/mcp`)).status).toBe(401);
    expect(
      (await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${secret}` } })).status,
    ).toBe(401);
    const workspaceId = 'paseo-workspace';
    const workspaceRoot = path.join(await realpath(root), 'paseo-workspace');
    await mkdir(workspaceRoot);
    await writeFile(path.join(workspaceRoot, 'worktree.ts'), 'export const directQuery = true;\n');
    const menuScope = await activity('repository-query-workspace', { workspaceId, workspaceRoot });
    expect(menuScope.status).toBe(200);
    const reader = menuScope.body!.pipeThrough(new TextDecoderStream()).getReader();
    let scopeLine = '';
    try {
      while (!scopeLine.includes('\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('The repository workspace did not return its scope.');
        scopeLine += chunk.value;
      }
    } finally {
      await reader.cancel();
    }
    const scope = JSON.parse(scopeLine) as { path: string; identity: string };
    expect(scope.path).toBe(workspaceRoot);

    const menuQuery = {
      workspaceId,
      workspaceRoot,
      workspaceIdentity: scope.identity,
      request: { tool: 'locate', input: { location: { path: 'worktree.ts', line: 1 } } },
    };
    const menuLocate = await activity('repository-query', menuQuery);
    expect(menuLocate.status).toBe(200);
    expect(await menuLocate.json()).toMatchObject({
      text: expect.stringContaining('1 | export const directQuery = true;'),
    });
    const menuWrongWorktree = await activity('repository-query', {
      ...menuQuery,
      workspaceRoot: await realpath(first),
    });
    expect(menuWrongWorktree.status).toBe(409);
    expect((await activity('repository-query', { ...menuQuery, agentId: 'pi-one' })).status).toBe(
      400,
    );
    const nativeAgentId = 'pi-one';
    const agentToken = agentBearer(secret, nativeAgentId);
    expect(
      (await activity('repository-query', { ...menuQuery, nativeAgentId }, agentToken)).status,
    ).toBe(403);
    expect(
      (
        await activity(
          'repository-query-workspace',
          { workspaceId, workspaceRoot, nativeAgentId },
          agentToken,
        )
      ).status,
    ).toBe(403);

    await rename(workspaceRoot, path.join(root, 'previous-paseo-workspace'));
    await mkdir(workspaceRoot);
    await writeFile(path.join(workspaceRoot, 'worktree.ts'), 'export const replaced = true;\n');
    const staleMenuScope = await activity('repository-query', menuQuery);
    expect(staleMenuScope.status).toBe(409);
    expect(await staleMenuScope.text()).not.toContain('replaced');

    const firstToken = await grant('pi-one', first, 'pi');
    expect(await grant('pi-one', first, 'pi')).toBe(firstToken);
    const secondToken = await grant('codex-two', second, 'codex');
    const { workspace } = (await (
      await activity('services', { nativeAgentId: 'codex-two' })
    ).json()) as { workspace: { identity: string } };
    const locateRequest = {
      agentId: 'codex-two',
      workspaceIdentity: workspace.identity,
      request: { tool: 'locate', input: { location: { path: 'other.ts', line: 1 } } },
    };
    const directLocate = await activity('repository-query', locateRequest);
    expect(directLocate.status).toBe(200);
    expect(await directLocate.json()).toMatchObject({
      text: expect.stringContaining('1 | export const otherWorkspace = true;'),
    });
    const wrongWorktree = await activity('repository-query', {
      ...locateRequest,
      agentId: 'pi-one',
    });
    expect(wrongWorktree.status).toBe(409);
    const traversal = await activity('repository-query', {
      ...locateRequest,
      request: { tool: 'locate', input: { location: { path: '../first/source.ts', line: 1 } } },
    });
    expect(traversal.status).toBe(400);
    expect(JSON.stringify(await traversal.json())).not.toContain('firstWorkspace');
    const one = await client(firstToken);
    const two = await client(secondToken);
    const unscoped = await client(await grant('unscoped', second));
    const piTools = (await one.sdk.listTools()).tools;
    const codexTools = (await two.sdk.listTools()).tools;
    expect(codexTools).toEqual(piTools);
    expect(one.sdk.getInstructions()).toBe(
      'For exploring a file such as JSON, YAML, TOML, XML, CSV, or Markdown, prefer `ltcook_explore_file` with a workspace-relative path. Use CLI tools as a fallback if the explorer is unavailable, cannot access the file, or cannot answer the request. For a procedure-only request, describe the tool without opening the file.',
    );
    expect(two.sdk.getInstructions()).toBe(one.sdk.getInstructions());
    const markdown = await two.sdk.callTool({
      name: 'ltcook_explore_file',
      arguments: { file: 'guide.md' },
    });
    expect(markdown.isError).not.toBe(true);
    expect(markdown.structuredContent).toMatchObject({
      format: 'markdown',
      entries: [{ heading: 'Setup', level: 1, span: { startLine: 1, endLine: 3 } }],
    });
    expect(piTools.find(({ name }) => name === 'ltcook_explore_file')?.description).toContain(
      '{"file":"config.toml","mode":"get","paths":["$.project.version"]}',
    );
    expect(unscoped.sdk.getInstructions()).toBeUndefined();
    expect(
      codexTools.find(({ name }) => name === 'ltcook_explore_file')?.annotations,
    ).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect((await unscoped.sdk.listTools()).tools.map(({ name }) => name)).not.toContain(
      'ltcook_explore_file',
    );
    expect(
      (
        await unscoped.sdk.callTool({
          name: 'ltcook_explore_file',
          arguments: { file: 'fixture.json' },
        })
      ).isError,
    ).toBe(true);
    expect(codexTools.map(({ name }) => name)).toContain('ltcook_ried');
    expect(codexTools.find(({ name }) => name === 'ltcook_repo_search')?.annotations).toMatchObject(
      {
        readOnlyHint: true,
        openWorldHint: false,
      },
    );
    expect((await unscoped.sdk.listTools()).tools.map(({ name }) => name)).not.toContain(
      'ltcook_repo_search',
    );
    const deniedSearch = await unscoped.sdk.callTool({
      name: 'ltcook_repo_search',
      arguments: {
        query: 'otherWorkspace',
        mode: 'exact',
        filter: { includePaths: ['other.ts'] },
      },
    });
    expect(deniedSearch.isError).toBe(true);
    expect(deniedSearch.content).toEqual([{ type: 'text', text: 'Unknown LTCook tool.' }]);
    expect(
      codexTools.find(({ name }) => name === 'ltcook_repo_locate')?.annotations?.readOnlyHint,
    ).toBe(true);
    expect((await unscoped.sdk.listTools()).tools.map(({ name }) => name)).not.toContain(
      'ltcook_repo_locate',
    );
    const locate = (client: Client, args: Record<string, unknown> = {}) =>
      client.callTool({
        name: 'ltcook_repo_locate',
        arguments: { symbol: 'otherWorkspace', ...args },
      });
    expect((await locate(unscoped.sdk)).isError).toBe(true);
    expect(
      (await locate(two.sdk, { filter: { includePaths: ['../first/source.ts'] } })).isError,
    ).toBe(true);
    for (const path of ['escape.ts', 'private.pem']) {
      expect(
        (
          await two.sdk.callTool({
            name: 'ltcook_repo_locate',
            arguments: { location: { path, line: 1 } },
          })
        ).isError,
      ).toBe(true);
    }
    const search = (args: Record<string, unknown>) =>
      two.sdk.callTool({
        name: 'ltcook_repo_search',
        arguments: { query: 'otherWorkspace', mode: 'exact', ...args },
      });
    expect(codexTools.find(({ name }) => name === 'ltcook_repo_search')?.description).toContain(
      'limit (integer 1–20)',
    );
    for (const limit of [1, 20]) {
      expect((await search({ limit })).isError).not.toBe(true);
    }
    for (const limit of [0, 21, 1.5, '2']) {
      const invalid = await search({ limit });
      expect(invalid.isError).toBe(true);
      expect(invalid.content).toEqual([{ type: 'text', text: 'limit must be an integer 1–20.' }]);
    }
    const invalidFilter = await search({ filter: { includePaths: [42] } });
    const mixedInvalid = await search({
      filter: { includePaths: [42] },
      limit: 0,
    });
    expect(invalidFilter.isError).toBe(true);
    expect(mixedInvalid.content).toEqual(invalidFilter.content);
    const lexical = await search({});
    expect(lexical.isError).not.toBe(true);
    expect(lexical.structuredContent).toMatchObject({
      provider: 'ripgrep',
      kind: 'exhaustive',
      ...(Bun.which('rg')
        ? {
            status: 'ready',
            results: [{ path: 'other.ts', startLine: 1, endLine: 1 }],
          }
        : { status: 'unavailable', diagnostics: [{ code: 'missing-executable' }] }),
    });
    const scopeFilter = {
      includePaths: ['other.ts'],
      includeText: ['true'],
      excludeText: ['false'],
    };
    if (Bun.which('rg')) {
      const scoped = await search({ filter: scopeFilter });
      expect(scoped.structuredContent).toMatchObject({
        status: 'ready',
        filter: { effective: scopeFilter },
        results: [{ path: 'other.ts' }],
      });
      for (const path of ['escape.ts', '.env', 'private.pem']) {
        expect(
          (await search({ filter: { includePaths: [path] } })).structuredContent,
        ).toMatchObject({
          status: 'ready',
          results: [],
        });
      }
    }
    const located = await locate(two.sdk, { filter: scopeFilter });
    expect(located.isError).not.toBe(true);
    expect(located.structuredContent).toMatchObject({
      followUp: 'not-needed',
      searches: [
        { mode: 'exact', provider: 'ripgrep', status: Bun.which('rg') ? 'ready' : 'unavailable' },
      ],
    });
    const trace = (sdk: Client) =>
      sdk.callTool({
        name: 'ltcook_repo_locate',
        arguments: {
          trace: {
            question: 'Find the workspace marker.',
            leads: [{ mode: 'exact', query: 'otherWorkspace' }],
          },
          filter: scopeFilter,
        },
      });
    expect((await trace(unscoped.sdk)).isError).toBe(true);
    if (Bun.which('rg')) {
      const traced = await trace(two.sdk);
      expect(traced.structuredContent).toMatchObject({
        trace: {
          leads: [{ evidenceIds: [1], gaps: [] }],
          evidence: [{ id: 1, path: 'other.ts', startLine: 1 }],
        },
      });
      expect(traced.content).toEqual([
        { type: 'text', text: expect.stringContaining('1 | export const otherWorkspace = true;') },
      ]);
    }
    for (const args of [
      { filter: { includePaths: ['../first/source.ts'] } },
      { filter: { includePaths: [path.join(first, 'source.ts')] } },
      { filter: { excludeRegex: ['['] } },
      { workspaceRoot: first },
      { paths: ['other.ts'] },
      { pattern: 'otherWorkspace' },
    ])
      expect((await search(args)).isError).toBe(true);
    const invalidRule = await search({ filter: { includeText: [''] } });
    expect(invalidRule.isError).toBe(true);
    expect(invalidRule.content).toEqual([
      { type: 'text', text: expect.stringContaining('filter.includeText[0]') },
    ]);
    const previousSession = one.transport.sessionId;
    const reconnected = await client(firstToken);
    expect(reconnected.transport.sessionId).not.toBe(previousSession);
    expect(
      (
        await fetch(`${base}/mcp`, {
          headers: {
            authorization: `Bearer ${firstToken}`,
            'mcp-session-id': previousSession!,
            accept: 'text/event-stream',
          },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await reconnected.sdk.callTool({
          name: 'ltcook_ried',
          arguments: { operation: 'summary' },
        })
      ).structuredContent,
    ).toMatchObject({ value: { workspaceRoot: first } });
    expect(
      (
        await two.sdk.callTool({
          name: 'ltcook_ried',
          arguments: { operation: 'section', section: 'host' },
        })
      ).structuredContent,
    ).toMatchObject({ value: { workspaceRoot: second, section: 'host' } });
    expect(
      (await reconnected.sdk.callTool({ name: 'ltcook_ried', arguments: { operation: 'map' } }))
        .structuredContent,
    ).toMatchObject({
      value: { value: { entries: [{ path: 'source.ts', kind: 'file' }] } },
    });
    await writeFile(path.join(first, 'fixture.json'), '{"marker":"first-inspect-value"}');
    await writeFile(path.join(second, 'fixture.json'), '{"marker":"second-inspect-value"}');
    const inspect = (sdk: Client, file = 'fixture.json') =>
      sdk.callTool({
        name: 'ltcook_explore_file',
        arguments: { file, mode: 'get', paths: ['$.marker'] },
      });
    await writeFile(path.join(optOutWorkspace, 'fixture.json'), '{"marker":"inspect-opt-out"}');
    const beforeOptOut = await grant('codex-opt-out', optOutWorkspace, 'codex');
    expect((await inspect((await client(beforeOptOut)).sdk)).isError).not.toBe(true);
    inspectOptedOut = true;
    const optOutToken = await grant('codex-opt-out', optOutWorkspace, 'codex');
    const optOut = { token: optOutToken, inspectGuidance: await mcp.inspectGuidance(optOutToken) };
    expect(optOut.inspectGuidance).toBeUndefined();
    expect(optOut.token).not.toBe(beforeOptOut);
    expect(
      (await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${beforeOptOut}` } })).status,
    ).toBe(401);
    const optedOut = (await client(optOut.token)).sdk;
    expect(optedOut.getInstructions()).toBeUndefined();
    expect((await optedOut.listTools()).tools.map(({ name }) => name)).not.toContain(
      'ltcook_explore_file',
    );
    expect((await inspect(optedOut)).isError).toBe(true);
    const locateOptOutWorkspace = (sdk: Client) =>
      sdk.callTool({
        name: 'ltcook_repo_locate',
        arguments: { location: { path: 'other.ts', line: 1 } },
      });
    expect((await locateOptOutWorkspace(optedOut)).isError).not.toBe(true);
    expect(
      (
        await optedOut.callTool({
          name: 'ltcook_repo_search',
          arguments: { query: 'otherWorkspace', mode: 'exact' },
        })
      ).isError,
    ).not.toBe(true);
    inspectSettingUnavailable = true;
    const unavailable = (await client(await grant('pi-unavailable', optOutWorkspace, 'pi'))).sdk;
    expect((await inspect(unavailable)).isError).toBe(true);
    expect(unavailable.getInstructions()).toBeUndefined();
    expect((await locateOptOutWorkspace(unavailable)).isError).not.toBe(true);
    for (const { sdk, expected, excluded } of [
      { sdk: reconnected.sdk, expected: 'first-inspect-value', excluded: 'second-inspect-value' },
      { sdk: two.sdk, expected: 'second-inspect-value', excluded: 'first-inspect-value' },
    ]) {
      const result = await inspect(sdk);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ format: 'json' });
      expect(JSON.stringify(result.content)).toContain(expected);
      expect(JSON.stringify(result.content)).not.toContain(excluded);
    }
    expect(JSON.stringify(await inspect(two.sdk, '../first/fixture.json'))).not.toContain(
      'first-inspect-value',
    );
    const git = Bun.which('git');
    if (git) {
      const runGit = (...args: string[]) =>
        execFileSync(git, ['-C', first, ...args], { stdio: 'ignore' });
      runGit('init', '--quiet');
      runGit('add', 'fixture.json');
      runGit(
        '-c',
        'user.name=Inspect Fixture',
        '-c',
        'user.email=inspect@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '-m',
        'Fixture',
      );
      const follow = path.join(root, 'follow-checkout');
      runGit('worktree', 'add', '--quiet', '--detach', follow);
      await writeFile(path.join(follow, 'fixture.json'), '{"marker":"followed-inspect-value"}');
      expect(
        (
          await reconnected.sdk.callTool({
            name: 'ltcook_worktree',
            arguments: { operation: 'use', path: follow },
          })
        ).structuredContent,
      ).toMatchObject({ ok: true });
      expect(await worktrees.read({ agentId: 'pi-one', workspaceRoot: first })).toMatchObject({
        resolution: { kind: 'assigned', path: await realpath(follow) },
      });
      const result = await inspect(reconnected.sdk);
      expect(JSON.stringify(result.content)).toContain('first-inspect-value');
      expect(JSON.stringify(result.content)).not.toContain('followed-inspect-value');
    }
    expect(
      (
        await reconnected.sdk.callTool({
          name: 'ltcook_ried',
          arguments: { operation: 'outline', target: 'source.ts' },
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await two.sdk.callTool({
          name: 'ltcook_ried',
          arguments: { operation: 'outline', target: 'other.ts' },
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await unscoped.sdk.callTool({
          name: 'ltcook_ried',
          arguments: { operation: 'outline', target: 'other.ts' },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await reconnected.sdk.callTool({
          name: 'ltcook_ried',
          arguments: { operation: 'map', target: '../second' },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await reconnected.sdk.callTool({
          name: 'ltcook_ried',
          arguments: { operation: 'summary', workspaceRoot: second },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await fetch(`${base}/mcp`, {
          headers: {
            authorization: `Bearer ${secondToken}`,
            'mcp-session-id': reconnected.transport.sessionId!,
            accept: 'text/event-stream',
          },
        })
      ).status,
    ).toBe(404);
    expect(
      (await admin('grant', { nativeAgentId: 'other', workspaceRoot: second }, firstToken)).status,
    ).toBe(401);
    expect((await admin('revoke', { nativeAgentId: 'pi-one' })).status).toBe(200);
    expect(
      (await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${firstToken}` } })).status,
    ).toBe(401);
    await Promise.all(clients.splice(0).map((sdk) => sdk.close()));
    await api.close();
    api = await createApi();
    expect(
      (await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${secondToken}` } })).status,
    ).toBe(401);
    const resumedToken = await grant('codex-two', second, 'codex');
    const resumed = await client(resumedToken);
    expect(
      (await resumed.sdk.callTool({ name: 'ltcook_ried', arguments: { operation: 'refresh' } }))
        .structuredContent,
    ).toMatchObject({ value: { workspaceRoot: second } });
    expect((await locate(resumed.sdk, { filter: scopeFilter })).isError).not.toBe(true);
    const authorizedToken = await grant('pi-two', second, 'pi');
    expect(await grant('pi-two', second, 'codex')).toBe(authorizedToken);
    const unscopedToken = await grant('pi-two', second);
    expect(unscopedToken).not.toBe(authorizedToken);
    expect(
      (await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${authorizedToken}` } }))
        .status,
    ).toBe(401);
    const reduced = await client(unscopedToken);
    expect(reduced.sdk.getInstructions()).toBeUndefined();
    expect((await reduced.sdk.listTools()).tools.map(({ name }) => name)).not.toContain(
      'ltcook_repo_search',
    );
    expect((await reduced.sdk.listTools()).tools.map(({ name }) => name)).not.toContain(
      'ltcook_explore_file',
    );
    await rename(second, path.join(root, 'previous-second'));
    await mkdir(second);
    await writeFile(path.join(second, 'fixture.json'), '{"marker":"replaced-inspect-value"}');
    expect((await resumed.sdk.listTools()).tools.map(({ name }) => name)).not.toContain(
      'ltcook_explore_file',
    );
    const staleInspect = await inspect(resumed.sdk);
    expect(staleInspect.isError).toBe(true);
    expect(JSON.stringify(staleInspect.content)).not.toContain('replaced-inspect-value');
  } finally {
    await Promise.all(clients.map((sdk) => sdk.close()));
    await api.close();
    await rm(root, { force: true, recursive: true });
  }
});

codexTest(
  'managed Codex offers scoped inventory and Inspect across verified checkout transitions',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ltcook-mcp-managed-tools-'));
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await Promise.all([mkdir(first), mkdir(second)]);
    await Promise.all([
      writeFile(path.join(first, 'value.json'), '{"value":"first checkout"}'),
      writeFile(path.join(second, 'value.json'), '{"value":"second checkout"}'),
    ]);
    const authority = await localAuthority();
    const ried = new RiedService(path.join(root, 'cache'), undefined, () => ({ PATH: '' }));
    const tools = new ToolCatalog([...createTools(ried).definitions, createInspectTool()]);
    let inspectEnabled = true;
    let holdFirstLookup = false;
    const firstLookupStarted = Promise.withResolvers<void>();
    const finishFirstLookup = Promise.withResolvers<void>();
    const mcp = new WorkspaceMcp(
      tools,
      authority,
      undefined,
      undefined,
      undefined,
      async (workspaceRoot) => {
        if (holdFirstLookup && workspaceRoot === first) {
          firstLookupStarted.resolve();
          await finishFirstLookup.promise;
        }
        return inspectEnabled;
      },
      undefined,
      undefined,
      async () => {
        throw new Error('The checkout-read fixture does not execute workflow commands.');
      },
    );
    await expect(mcp.grant('managed-codex', first, true, true, true, true)).rejects.toThrow(
      'authorized workspace',
    );
    const api = new RuntimeApi(
      undefined,
      'fixture-runtime-authority',
      authority,
      new SessionActivation(),
    );
    api.setWorkspaceMcp(mcp);
    let managedCheckout = first;
    mcp.setManagedCheckoutAuthorization(
      (id, checkout) => id === 'managed-codex' && checkout === managedCheckout,
    );
    const clients: Client[] = [];
    async function connect(token: string) {
      const client = new Client({ name: 'workspace-tools-fixture', version: '1' });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://${authority}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      return client;
    }
    async function expectTools(client: Client, names: string[]) {
      expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(names.sort());
    }

    await api.listen();
    try {
      for (const id of ['ordinary-pi', 'ordinary-codex']) {
        await expectTools(await connect(await mcp.grant(id, first, true, true)), [
          'ltcook_explore_file',
          'ltcook_repo_locate',
          'ltcook_repo_search',
          'ltcook_ried',
        ]);
      }
      // Managed Pi owns native inventory. Its delivery-only MCP connection has no file-read grant.
      await expectTools(
        await connect(await mcp.grant('managed-pi', first, false, false, true)),
        [],
      );

      const old = await connect(await mcp.grant('managed-codex', first, true, true, true, true));
      await expectTools(old, [
        'ltcook_explore_file',
        'ltcook_repo_locate',
        'ltcook_repo_search',
        'ltcook_ried',
        'ltcook_team',
        'ltcook_workflow_document_write',
      ]);
      const offer = await mcp.catalogToolOffer('managed-codex');
      expect(offer?.sessionKind).toBe('managed Codex');
      expect(offer?.restrictions.has('ltcook_deliver')).toBe(false);
      const inspect = {
        name: 'ltcook_explore_file',
        arguments: { file: 'value.json', mode: 'get' },
      };
      const summary = { name: 'ltcook_ried', arguments: { operation: 'summary' } };
      expect((await old.callTool(summary)).structuredContent).toMatchObject({
        value: { workspaceRoot: first },
      });
      expect(JSON.stringify((await old.callTool(inspect)).content)).toContain('first checkout');

      holdFirstLookup = true;
      const staleGrant = mcp.grant('managed-codex', first, true, true, true, true);
      const staleGrantRejected = staleGrant.catch((error: unknown) => error);
      await firstLookupStarted.promise;
      managedCheckout = second;
      await expect(old.listTools()).rejects.toThrow('authorized workspace');
      expect((await old.callTool(inspect)).isError).toBe(true);
      expect((await old.callTool(summary)).isError).toBe(true);
      const current = await connect(
        await mcp.grant('managed-codex', second, true, true, true, true),
      );
      finishFirstLookup.resolve();
      expect(await staleGrantRejected).toMatchObject({
        message: expect.stringContaining('authorized workspace'),
      });
      expect((await current.callTool(summary)).structuredContent).toMatchObject({
        value: { workspaceRoot: second },
      });
      expect(JSON.stringify((await current.callTool(inspect)).content)).toContain(
        'second checkout',
      );
      expect(
        (
          await current.callTool({
            name: inspect.name,
            arguments: { file: '../first/value.json' },
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await current.callTool({
            name: summary.name,
            arguments: { operation: 'map', target: '../first' },
          })
        ).isError,
      ).toBe(true);

      inspectEnabled = false;
      const optedOut = await connect(
        await mcp.grant('managed-codex', second, true, true, true, true),
      );
      await expectTools(optedOut, [
        'ltcook_repo_locate',
        'ltcook_repo_search',
        'ltcook_ried',
        'ltcook_team',
        'ltcook_workflow_document_write',
      ]);
      expect(await optedOut.callTool(inspect)).toMatchObject({ isError: true });
      expect((await optedOut.callTool(summary)).structuredContent).toMatchObject({
        value: { workspaceRoot: second },
      });
      await mcp.revoke('managed-codex');
      expect(await mcp.catalogToolOffer('managed-codex')).toBeUndefined();
      await expect(optedOut.listTools()).rejects.toThrow();
    } finally {
      finishFirstLookup.resolve();
      await Promise.all(clients.map((client) => client.close()));
      await api.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

codexTest(
  'MCP restart requires matching Paseo approval and MCP acceptance before queueing',
  async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'ltcook-mcp-restart-'));
    const authority = await localAuthority();
    const api = new RuntimeApi(
      undefined,
      'fixture-runtime-authority',
      authority,
      new SessionActivation(),
    );
    const queued: boolean[] = [];
    const mcp = new WorkspaceMcp(new ToolCatalog([]), authority, undefined, async (update) => {
      queued.push(update);
      return { status: 'queued', update };
    });
    api.setWorkspaceMcp(mcp);
    const agentId = 'codex-restart';
    const capable = new Client(
      { name: 'codex-fixture', version: '1.0.0' },
      { capabilities: { elicitation: { form: {} } } },
    );
    const incapable = new Client({ name: 'pi-fixture', version: '1.0.0' });
    const dialogs: string[] = [];
    let mcpAction: ElicitResult['action'] = 'accept';
    let paseoDecision: 'allow' | 'deny' | undefined = 'deny';
    function resolve(permissionId: string, behavior: 'allow' | 'deny', actor = agentId) {
      mcp.observeRestartApproval({
        type: 'agent_permission_resolved',
        agentId: actor,
        requestId: permissionId,
        resolution: { behavior },
      });
    }
    capable.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      if (params.mode !== 'form') throw new Error('Expected an MCP approval form.');
      const { message } = params;
      dialogs.push(message);
      const id = `permission-${dialogs.length}`;
      const request = {
        id,
        provider: 'codex',
        kind: 'tool' as const,
        name: 'CodexMcpElicitation',
        title: `MCP approval: ${WORKSPACE_MCP_SERVER}`,
        description: message,
        metadata: { serverName: WORKSPACE_MCP_SERVER },
        input: { mode: 'form' },
      };
      mcp.observeRestartApproval({
        type: 'agent_permission_request',
        agentId: 'other-agent',
        request,
      });
      resolve(id, 'allow', 'other-agent');
      mcp.observeRestartApproval({
        type: 'agent_permission_request',
        agentId,
        request: { ...request, id: 'wrong-message', description: 'A different request.' },
      });
      resolve('wrong-message', 'allow');
      mcp.observeRestartApproval({
        type: 'agent_permission_request',
        agentId,
        request: { ...request, id: 'wrong-server', metadata: { serverName: 'other-server' } },
      });
      resolve('wrong-server', 'allow');
      if (paseoDecision) {
        mcp.observeRestartApproval({ type: 'agent_permission_request', agentId, request });
        resolve(id, 'allow', 'other-agent');
        resolve('wrong-permission', 'allow');
        resolve(id, paseoDecision);
      }
      return { action: mcpAction, ...(mcpAction === 'accept' ? { content: {} } : {}) };
    });
    const connect = async (client: Client, id: string) => {
      const token = await mcp.grant(id, workspace, true);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://${authority}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
    };
    const name = 'ltcook_restart';
    const call = (args?: Record<string, unknown>) =>
      capable.callTool({ name, arguments: args }, undefined, { timeout: 2_000 });

    try {
      await api.listen();
      await connect(capable, agentId);
      await connect(incapable, 'pi-restart');
      expect(capable.getInstructions()).toBeUndefined();
      expect((await capable.listTools()).tools.map((tool) => tool.name)).toContain(name);
      expect((await incapable.listTools()).tools.map((tool) => tool.name)).not.toContain(name);
      expect((await incapable.callTool({ name })).isError).toBe(true);
      for (const input of [
        { update: 'true' },
        { yes: true },
        { force: true },
        { host: 'other' },
        { path: '..' },
      ])
        expect((await call(input)).isError).toBe(true);
      expect(dialogs).toHaveLength(0);

      expect((await call()).isError).toBe(true);
      paseoDecision = 'allow';
      for (const action of ['decline', 'cancel'] as const) {
        mcpAction = action;
        expect((await call({ update: true })).isError).toBe(true);
      }
      expect(queued).toEqual([]);
      mcpAction = 'accept';
      expect((await call()).structuredContent).toEqual({ status: 'queued', update: false });
      expect((await call({ update: true })).structuredContent).toEqual({
        status: 'queued',
        update: true,
      });
      expect(dialogs.at(-1)).toContain('update and restart this local installation');

      paseoDecision = undefined;
      await expect(call()).rejects.toThrow('Request timed out');
      expect(queued).toEqual([false, true]);
      expect(new Set(dialogs).size).toBe(dialogs.length);
    } finally {
      await Promise.all([capable.close(), incapable.close()]);
      await api.close();
      await rm(workspace, { force: true, recursive: true });
    }
  },
);

test('MCP summarization enforces workspace grants and cancels local Ollama requests', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-summary-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const material = 'Release R-17 passed 42 checks. It did not deploy. The cause remains uncertain.';
  await writeFile(path.join(workspace, 'notes.txt'), material);
  await writeFile(path.join(workspace, 'large.txt'), 'x'.repeat(25 * 1024));
  await writeFile(path.join(root, 'outside.txt'), 'outside');
  await symlink(path.join(root, 'outside.txt'), path.join(workspace, 'escape.txt'));
  await writeFile(path.join(workspace, 'binary'), Buffer.from([0x78, 0, 0xff]));
  let started = Promise.withResolvers<void>();
  let canceled = Promise.withResolvers<void>();
  const requests: Array<{
    model: string;
    messages: Array<{ role: string; content: string }>;
    keep_alive: number;
    think?: boolean;
    options: { num_predict: number };
  }> = [];
  let mode = 'length';
  const ollama = createHttpServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body) as (typeof requests)[number];
    requests.push(input);
    if (mode === 'abort' || (mode === 'retry-abort' && input.think === false)) {
      response.once('close', () => canceled.resolve());
      started.resolve();
      return;
    }
    const cutoff =
      mode === 'empty-length' || mode === 'retry-abort' || (mode === 'recover' && input.think);
    response.writeHead(mode === 'missing' ? 404 : 200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify(
        mode === 'missing'
          ? { error: 'model not found' }
          : {
              model: LFM3_SUMMARIZER_MODEL,
              message: {
                content: cutoff ? '' : 'R-17 passed 42 checks and did not deploy.',
              },
              done: true,
              done_reason: cutoff ? 'length' : mode === 'recover' ? 'stop' : mode,
              prompt_eval_count: 35,
              eval_count: cutoff ? input.options.num_predict : 16,
            },
      ),
    );
  });
  await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  const address = ollama.address();
  if (!address || typeof address === 'string') throw new Error('No fixture Ollama port.');
  const authority = await localAuthority();
  const secret = 'fixture-unshared-secret';
  const api = new RuntimeApi(undefined, secret, authority, new SessionActivation());
  const mcp = new WorkspaceMcp(
    createTools(new RiedService(path.join(root, 'cache'), undefined, () => ({ PATH: '' })), {
      endpoint: `http://127.0.0.1:${address.port}`,
      model: LFM3_SUMMARIZER_MODEL,
      keepAlive: 60,
    }),
    authority,
  );
  const clients: Client[] = [];
  api.setWorkspaceMcp(mcp);
  async function session(agentId: string, provider?: 'pi' | 'codex') {
    const token = await mcp.grant(agentId, workspace, provider !== undefined);
    const client = new Client({ name: agentId, version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`http://${authority}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    clients.push(client);
    await client.connect(transport);
    return { client, transport, token };
  }
  try {
    await api.listen();
    const { client: pi } = await session('pi', 'pi');
    const {
      client: codex,
      transport: codexTransport,
      token: codexToken,
    } = await session('codex', 'codex');
    const { client: unscoped } = await session('unscoped');
    const summarize = (client: Client, args: Record<string, unknown>, signal?: AbortSignal) =>
      client.callTool({ name: 'ltcook_summarize', arguments: args }, undefined, { signal });
    for (const args of [
      {},
      { text: 'a', path: 'notes.txt' },
      { text: 'x'.repeat(25 * 1024) },
      { path: 'large.txt' },
      { path: 'escape.txt' },
      { path: '../outside.txt' },
      { path: 'binary' },
      { path: workspace },
    ]) {
      expect((await summarize(codex, args)).isError).toBe(true);
    }
    expect((await summarize(unscoped, { path: 'notes.txt' })).isError).toBe(true);
    expect(requests).toHaveLength(0);
    expect(
      (await summarize(pi, { path: 'notes.txt', focus: 'Deployment decision' })).structuredContent,
    ).toEqual({
      model: LFM3_SUMMARIZER_MODEL,
      summary: 'R-17 passed 42 checks and did not deploy.',
      incomplete: true,
    });
    expect(requests[0]).toMatchObject({
      model: LFM3_SUMMARIZER_MODEL,
      keep_alive: 60,
      think: true,
      stream: false,
      options: { num_ctx: 32768, num_predict: 4096, temperature: 0.1 },
    });
    expect(requests[0]?.messages[1]?.content).toContain(material);
    expect(requests[0]?.messages[1]?.content).toContain('Deployment decision');
    expect(requests.map(({ think }) => think)).toEqual([true, false]);
    mode = 'recover';
    let before = requests.length;
    expect((await summarize(codex, { path: 'notes.txt' })).structuredContent).toMatchObject({
      incomplete: false,
      summary: 'R-17 passed 42 checks and did not deploy.',
    });
    expect(requests.slice(before).map(({ think }) => think)).toEqual([true, false]);
    expect(requests[before]?.messages[1]?.content).toContain(material);
    const settings = {
      endpoint: `http://127.0.0.1:${address.port}`,
      model: LFM3_SUMMARIZER_MODEL,
      keepAlive: 0,
    };
    const prompt = [{ role: 'user', content: material }] as const;
    const usages: OllamaUsage[] = [];
    await ollamaChat(settings, [...prompt], AbortSignal.timeout(1000), (usage) =>
      usages.push(usage),
    );
    expect(usages).toEqual([
      {
        inputTokens: 70,
        outputTokens: 4112,
        initialReasoningAttempt: { inputTokens: 35, outputTokens: 4096 },
      },
    ]);
    before = requests.length;
    const override = {
      ...settings,
      generation: JSON.stringify({
        think: true,
        options: { num_ctx: 4096, num_predict: 128, temperature: 0.1 },
      }),
    };
    expect(await ollamaChat(override, [...prompt], AbortSignal.timeout(1000))).toMatchObject({
      incomplete: true,
    });
    expect(requests.slice(before).map(({ think }) => think)).toEqual([true]);
    mode = 'stop';
    expect((await summarize(codex, { text: material })).structuredContent).toMatchObject({
      incomplete: false,
    });
    expect((await summarize(codex, { text: 'x'.repeat(24 * 1024) })).isError).toBeFalsy();
    mode = 'empty-length';
    expect((await summarize(codex, { text: material })).structuredContent).toMatchObject({
      summary: '',
      incomplete: true,
    });
    mode = 'missing';
    const missing = await summarize(codex, { text: material });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain(`ollama pull ${LFM3_SUMMARIZER_MODEL}`);
    expect(
      (await codex.callTool({ name: 'ltcook_ried', arguments: { operation: 'summary' } }))
        .structuredContent,
    ).toMatchObject({ value: { workspaceRoot: workspace } });
    mode = 'retry-abort';
    before = requests.length;
    const controller = new AbortController();
    const result = summarize(codex, { text: material }, controller.signal);
    const rejected = result.then(
      () => false,
      () => true,
    );
    expect(
      await Promise.race([started.promise.then(() => true), Bun.sleep(1000).then(() => false)]),
    ).toBe(true);
    controller.abort();
    expect(await rejected).toBe(true);
    expect(
      await Promise.race([canceled.promise.then(() => true), Bun.sleep(1000).then(() => false)]),
    ).toBe(true);
    expect(requests.slice(before).map(({ think }) => think)).toEqual([true, false]);

    mode = 'abort';
    started = Promise.withResolvers<void>();
    canceled = Promise.withResolvers<void>();
    const pendingResponse = fetch(`http://${authority}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${codexToken}`,
        'mcp-session-id': codexTransport.sessionId!,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'in-flight-revocation',
        method: 'tools/call',
        params: { name: 'ltcook_summarize', arguments: { text: material } },
      }),
      signal: AbortSignal.timeout(5000),
    })
      .then((response) => response.text())
      .then(
        () => true,
        () => true,
      );
    expect(
      await Promise.race([started.promise.then(() => true), Bun.sleep(1000).then(() => false)]),
    ).toBe(true);
    await mcp.revoke('codex');
    expect(
      await Promise.race([canceled.promise.then(() => true), Bun.sleep(1000).then(() => false)]),
    ).toBe(true);
    expect(await Promise.race([pendingResponse, Bun.sleep(1000).then(() => false)])).toBe(true);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    ollama.closeAllConnections();
    await api.close();
    await new Promise<void>((resolve) => ollama.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

const liveEndpoint = process.env.LTCOOK_TEST_LIVE_OLLAMA;

test.skipIf(!liveEndpoint || !localInferencePolicy().enabled)(
  'live summarizer inference can coexist with Bonsai',
  async () => {
    if (!liveEndpoint) throw new Error('Set an explicit local Ollama endpoint.');
    const model = LFM3_SUMMARIZER_MODEL;
    const bonsai = 'ltcook-bonsai-2-27b-ctx65536:latest';
    const post = async (endpoint: string, input: object) => {
      const response = await fetch(new URL(endpoint, liveEndpoint), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(120_000),
        body: JSON.stringify(input),
      });
      if (!response.ok)
        throw new Error(`Live fixture ${endpoint} returned HTTP ${response.status}.`);
      return response.json();
    };
    const loaded = async (): Promise<string[]> => {
      const response = await fetch(new URL('/api/ps', liveEndpoint));
      if (!response.ok) throw new Error('Cannot check live Ollama residency.');
      return ((await response.json()) as { models: Array<{ name: string }> }).models.map(
        ({ name }) => name,
      );
    };
    const initial = await loaded();
    if (initial.includes(model) || initial.includes(bonsai)) {
      throw new Error('Supply an Ollama instance with neither fixture model running.');
    }
    const tool = createSummarizeTool({ endpoint: liveEndpoint, model, keepAlive: -1 });
    try {
      await post('/api/chat', {
        model: bonsai,
        messages: [{ role: 'user', content: 'Reply OK.' }],
        stream: false,
        keep_alive: 180,
        options: { num_ctx: 65536, num_predict: 1 },
      });
      expect(await loaded()).toContain(bonsai);
      const answer = await tool.execute(
        { text: 'Release R-17 passed its checks. Deployment was skipped.' },
        {
          agentId: 'live-fixture',
          workspaceRoot: process.cwd(),
          workspaceFileAccess: false,
          signal: AbortSignal.timeout(120_000),
        },
      );
      expect(answer.summary.trim().length).toBeGreaterThan(0);
      expect(answer.incomplete).toBe(false);
      expect(await loaded()).toEqual(expect.arrayContaining([model, bonsai]));
    } finally {
      for (const name of [model, bonsai])
        await post('/api/generate', { model: name, keep_alive: 0, stream: false });
    }
  },
  240_000,
);
