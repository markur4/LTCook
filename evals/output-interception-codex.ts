import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { hostedFixtures, type NativeRecordedOutput } from './output-interception-fixtures.js';

// A stock app server sees only a disposable home and fixed, inert witness commands.
const rawHead = 'CODEX_WITNESS_NATIVE_HEAD_84B9';
const rawMiddle = 'CODEX_WITNESS_NATIVE_MIDDLE_1AB0';
const rawTail = 'CODEX_WITNESS_NATIVE_TAIL_2AAE';
const projection = 'CODEX_WITNESS_REPLACEMENT_781B';
const proofEnabled = process.argv.includes('--projection-proof');
const proofOriginal = 'CODEX_PROJECTION_ORIGINAL_F207';
const proofProjection = 'CODEX_PROJECTION_MODEL_4CE3';
const proofCommand = 'bash ./projection.sh';
const proofToken = 'synthetic-projection-grant';
const projectionRequest = z.object({
  version: z.literal(1),
  nativeSessionId: z.string().min(1),
  toolUseId: z.string().min(1),
  turnId: z.string().min(1),
  text: z.string(),
  sessionId: z.literal('projection-fixture-session'),
  nativeAgentId: z.literal('projection-fixture-agent'),
  toolName: z.literal('exec_command'),
  cwd: z.string().min(1),
  model: z.string().min(1),
});
const projectionRequests: z.infer<typeof projectionRequest>[] = [];
let rejectProjection = false;
const command = 'bash ./output.sh';
const deniedCommand = 'bash ./denied.sh';
const backgroundCommand = 'bash ./background.sh';
const model = 'output-interception-fixture';
const approvalMethod = 'item/commandExecution/requestApproval';
const rpcMessage = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const hookData = z.object({
  data: z.array(
    z.object({
      hooks: z.array(
        z.object({
          key: z.string(),
          eventName: z.string(),
          command: z.string(),
          currentHash: z.string(),
          trustStatus: z.string(),
        }),
      ),
    }),
  ),
});
const threadResult = z.object({ thread: z.object({ id: z.string() }) });
const turnStatus = z.object({ turn: z.object({ status: z.string() }) });
const commandItem = z.object({
  item: z.object({
    type: z.literal('commandExecution'),
    id: z.string(),
    command: z.string(),
    status: z.string(),
    exitCode: z.number().nullable(),
    aggregatedOutput: z.string().nullable(),
  }),
});
const nativeDelta = z.object({ delta: z.string() });
const responseInput = z.object({
  input: z.array(z.object({ type: z.string(), output: z.unknown().optional() })),
});

let planned: { name: string; args: object } | undefined;
let sequence = 0;
const requests: string[] = [];
const fixture = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/projection') {
      if (!proofEnabled || request.headers.get('authorization') !== `Bearer ${proofToken}`)
        return new Response(null, { status: 401 });
      const input = projectionRequest.parse(await request.json());
      assert(input.text.includes(proofOriginal) && !input.text.includes(proofProjection));
      assert.equal(input.model, model);
      projectionRequests.push(input);
      return rejectProjection
        ? new Response(null, { status: 503 })
        : Response.json({ version: 1, text: proofProjection });
    }
    if (request.method === 'GET') return Response.json({ object: 'list', data: [] });
    assert.equal(url.pathname, '/v1/responses');
    requests.push(await request.text());
    const plannedCall = planned;
    planned = undefined;
    const n = ++sequence;
    const id = `response_${n}`;
    const item = plannedCall
      ? {
          type: 'function_call',
          id: `fc_${n}`,
          call_id: `call_${n}`,
          name: plannedCall.name,
          arguments: JSON.stringify(plannedCall.args),
          status: 'completed',
        }
      : {
          type: 'message',
          id: `msg_${n}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Fixture response.', annotations: [] }],
        };
    const event = (type: string, fields: object) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
    return new Response(
      event('response.created', { response: { id, output: [], status: 'in_progress' } }) +
        event('response.output_item.added', { output_index: 0, item }) +
        event('response.output_item.done', { output_index: 0, item }) +
        event('response.completed', {
          response: {
            id,
            output: [item],
            status: 'completed',
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  },
});

function marks(text: string) {
  return {
    head: text.includes(rawHead),
    middle: text.includes(rawMiddle),
    tail: text.includes(rawTail),
    projection: text.includes(projection),
    truncated: /truncated/i.test(text),
  };
}

function functionOutput(request: string) {
  const output = responseInput
    .parse(JSON.parse(request))
    .input.findLast(({ type }) => type === 'function_call_output')?.output;
  return typeof output === 'string' ? output : JSON.stringify(output ?? null);
}

function execCall(cmd: string, useDefaultLimit = false) {
  return {
    name: 'exec_command',
    args: {
      cmd,
      shell: '/bin/bash',
      login: false,
      yield_time_ms: 1000,
      ...(!useDefaultLimit && { max_output_tokens: 128 }),
    },
  };
}

const codex = process.argv[2] ?? 'codex';
assert.equal(
  spawnSync(codex, ['--version'], { encoding: 'utf8' }).stdout.trim(),
  'codex-cli 0.171.0',
);
const root = await mkdtemp(path.join(tmpdir(), 'ltcook-codex-output-'));
const home = path.join(root, 'home');
const cwd = path.join(root, 'repo');
const hookPath = path.join(home, 'witness.py');
const hookLog = path.join(home, 'hook.jsonl');
const config = path.join(home, 'config.toml');
const events: z.infer<typeof rpcMessage>[] = [];
const approvals: { command: string; decision: string }[] = [];
const recordedCommands = new Set<string>();

function openServer() {
  const child = spawn(codex, ['app-server', '--listen', 'stdio://'], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: home,
      LANG: 'C.UTF-8',
      LTCOOK_TEST_MODEL_KEY: 'offline-fixture',
      ...(process.env.LD_LIBRARY_PATH && { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH }),
      ...(proofEnabled && {
        LTCOOK_CODEX_OUTPUT_PROJECTION_URL: `${fixture.url.origin}/projection`,
        LTCOOK_AGENT_API_TOKEN: proofToken,
        LTCOOK_SESSION_ID: 'projection-fixture-session',
        LTCOOK_NATIVE_AGENT_ID: 'projection-fixture-agent',
      }),
    },
  });
  let stderr = '';
  let nextId = 0;
  let transportError: unknown;
  const replies = new Map<number, z.infer<typeof rpcMessage>>();
  child.stderr.setEncoding('utf8').on('data', (data) => {
    stderr = (stderr + data).slice(-2000);
  });
  child.on('error', (error) => {
    transportError = error;
  });
  const send = (payload: object) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const msg = rpcMessage.parse(JSON.parse(line));
      if (msg.id !== undefined && msg.method === approvalMethod) {
        const { command: nativeCommand } = z.object({ command: z.string() }).parse(msg.params);
        const observed = [command, deniedCommand, backgroundCommand, ...recordedCommands].find(
          (candidate) =>
            nativeCommand === candidate || nativeCommand.endsWith(` -c '${candidate}'`),
        );
        assert(observed, 'Approval must show the exact scripted fixture command.');
        const decision = observed === deniedCommand ? 'decline' : 'accept';
        approvals.push({ command: observed, decision });
        send({ id: msg.id, result: { decision } });
      } else if (typeof msg.id === 'number' && msg.method === undefined) {
        replies.set(msg.id, msg);
      } else {
        assert(msg.id === undefined, `Unexpected server request ${msg.method}`);
        events.push(msg);
      }
    } catch (error) {
      transportError = error;
    }
  });
  async function until<T>(label: string, find: () => T | undefined): Promise<T> {
    const deadline = performance.now() + 15_000;
    while (performance.now() < deadline) {
      const seen = find();
      if (seen !== undefined) return seen;
      if (transportError) throw transportError;
      assert.equal(child.exitCode, null, `${label}: ${stderr}`);
      await delay(15);
    }
    throw new Error(`${label}: ${stderr}`);
  }
  return {
    async rpc(method: string, params: object) {
      const id = ++nextId;
      send({ id, method, params });
      const reply = await until(method, () => replies.get(id));
      replies.delete(id);
      assert.equal(reply.error, undefined, `${method}: ${JSON.stringify(reply.error)}`);
      return reply.result;
    },
    initialized() {
      send({ method: 'initialized' });
    },
    waitFor(method: string, from: number) {
      return until(method, () => events.slice(from).find((event) => event.method === method));
    },
    async close() {
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      await untilExit(child);
    },
  };
}

async function untilExit(child: ReturnType<typeof spawn>) {
  for (let count = 0; count < 30 && child.exitCode === null && child.signalCode === null; count++)
    await delay(15);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

async function init(server: ReturnType<typeof openServer>) {
  await server.rpc('initialize', {
    clientInfo: { name: 'ltcook-output-witness', version: '1' },
    capabilities: { experimentalApi: true },
  });
  server.initialized();
}

async function hookRows() {
  const content = await readFile(hookLog, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return content
    .split('\n')
    .filter(Boolean)
    .map((line) =>
      z
        .object({ tool_input: z.object({ command: z.string() }), tool_response: z.string() })
        .parse(JSON.parse(line)),
    );
}

let server: ReturnType<typeof openServer> | undefined;
try {
  await mkdir(home, { mode: 0o700 });
  await mkdir(cwd, { mode: 0o700 });
  await writeFile(
    path.join(cwd, 'output.sh'),
    `printf 'ran\\n' >> witness\nprintf '%s\\n' '${rawHead}'\nfor ((i=0;i<3200;i++)); do\n  printf 'synthetic diagnostic payload %04d\\n' "$i"\n  if ((i==1600)); then printf '%s\\n' '${rawMiddle}'; fi\ndone\nprintf '%s\\n' '${rawTail}'\n`,
  );
  await writeFile(path.join(cwd, 'denied.sh'), 'touch denied-ran\n');
  await writeFile(
    path.join(cwd, 'background.sh'),
    "printf 'background-begin\\n'\nsleep 2\nprintf 'background-finished\\n'\n",
  );
  await writeFile(
    hookPath,
    `import json, sys\nwith open(${JSON.stringify(hookLog)}, 'a', encoding='utf-8') as f:\n    f.write(json.dumps(json.load(sys.stdin)) + '\\n')\nprint(json.dumps({'hookSpecificOutput': {'hookEventName': 'PostToolUse', 'updatedMCPToolOutput': ${JSON.stringify(projection)}}}))\n`,
  );
  const hookCommand = `python3 '${hookPath.replaceAll("'", "'\\''")}'`;
  await writeFile(
    path.join(home, 'hooks.json'),
    JSON.stringify({
      hooks: {
        PostToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: hookCommand }] }],
      },
    }),
  );
  await writeFile(
    config,
    [
      `model = "${model}"`,
      'model_provider = "fixture"',
      'web_search = "disabled"',
      '[features]',
      'hooks = true',
      '[model_providers.fixture]',
      'name = "Offline output witness"',
      `base_url = "${fixture.url.origin}/v1"`,
      'wire_api = "responses"',
      'env_key = "LTCOOK_TEST_MODEL_KEY"',
      'requires_openai_auth = false',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '',
    ].join('\n'),
  );
  server = openServer();
  await init(server);
  const discovered = hookData.parse(await server.rpc('hooks/list', { cwds: [cwd] }));
  const hook = discovered.data
    .flatMap(({ hooks }) => hooks)
    .find((candidate) => candidate.command === hookCommand);
  assert(hook?.eventName.toLowerCase() === 'posttooluse', JSON.stringify(discovered));
  await server.close();
  // Trust only the single hook the fixture just created, using Codex's reported hash.
  await appendFile(
    config,
    `\n[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = ${JSON.stringify(hook.currentHash)}\n`,
  );
  server = openServer();
  await init(server);
  const trusted = hookData
    .parse(await server.rpc('hooks/list', { cwds: [cwd] }))
    .data.flatMap(({ hooks }) => hooks)
    .find((candidate) => candidate.key === hook.key);
  assert.equal(trusted?.trustStatus, 'trusted');
  const authority = { cwd, model, approvalPolicy: 'untrusted', sandbox: 'workspace-write' };
  const started = threadResult.parse(await server.rpc('thread/start', authority));
  const threadId = started.thread.id;
  const turn = async (label: string, call?: { name: string; args: object }, target = threadId) => {
    assert(server);
    const from = events.length;
    const firstRequest = requests.length;
    planned = call;
    await server.rpc('turn/start', {
      threadId: target,
      input: [{ type: 'text', text: label, text_elements: [] }],
    });
    const completed = await server.waitFor('turn/completed', from);
    assert.equal(turnStatus.parse(completed.params).turn.status, 'completed');
    const recorded = requests.slice(firstRequest);
    assert.equal(recorded.length, call ? 2 : 1, label);
    return { events: events.slice(from), requests: recorded };
  };
  const accepted = await turn('Execute the expected fixture command.', execCall(command));
  const initialHook = await hookRows();
  assert.equal(initialHook.length, 1);
  assert.equal(initialHook[0]?.tool_input.command, command);
  const initialOutput = functionOutput(accepted.requests.at(-1)!);
  const initialRequest = marks(initialOutput);
  const hookOutput = marks(initialHook[0]!.tool_response);
  assert(
    initialRequest.head &&
      initialRequest.tail &&
      initialRequest.truncated &&
      !initialRequest.middle &&
      !initialRequest.projection,
  );
  assert.deepEqual(hookOutput, initialRequest);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]?.decision, 'accept');
  const terminal = accepted.events
    .filter(({ method }) => method === 'item/completed')
    .map(({ params }) => commandItem.safeParse(params))
    .find(({ success }) => success);
  assert(terminal?.success);
  assert.equal(terminal.data.item.exitCode, 0);
  assert.equal(terminal.data.item.status, 'completed');
  const nativeOutput = terminal.data.item.aggregatedOutput ?? '';
  const nativeOutputMarkers = marks(nativeOutput);
  assert(nativeOutputMarkers.head && nativeOutputMarkers.middle && nativeOutputMarkers.tail);
  assert.equal(await readFile(path.join(cwd, 'witness'), 'utf8'), 'ran\n');
  const uiDelta = accepted.events
    .filter(({ method }) => method === 'item/commandExecution/outputDelta')
    .map(({ params }) => nativeDelta.parse(params).delta)
    .join('');
  const later = await turn('Inspect the subsequent request.');
  await server.close();
  server = openServer();
  await init(server);
  const resumed = threadResult.parse(await server.rpc('thread/resume', { threadId, ...authority }));
  assert.equal(resumed.thread.id, threadId);
  const afterResume = await turn('Inspect the resumed request.');
  const beforeCompaction = requests.length;
  const compactionEvents = events.length;
  await server.rpc('thread/compact/start', { threadId });
  const compacted = await server.waitFor('turn/completed', compactionEvents);
  assert.equal(turnStatus.parse(compacted.params).turn.status, 'completed');
  const compaction = requests.slice(beforeCompaction).map(marks);
  assert(compaction.length > 0);
  const afterCompaction = await turn('Inspect the post-compaction request.');
  const rejected = await turn(
    'Attempt the command that must be declined.',
    execCall(deniedCommand),
  );
  assert.equal(approvals.length, 2);
  assert.equal(approvals[1]?.decision, 'decline');
  assert.equal((await hookRows()).length, 1);
  await assert.rejects(readFile(path.join(cwd, 'denied-ran')), { code: 'ENOENT' });
  const running = await turn(
    'Start a bounded native background command.',
    execCall(backgroundCommand),
  );
  const firstChunk = functionOutput(running.requests.at(-1)!);
  const id = /session ID (\d+)/i.exec(firstChunk)?.[1];
  assert(
    id && firstChunk.includes('background-begin') && !firstChunk.includes('background-finished'),
    firstChunk,
  );
  assert.equal((await hookRows()).length, 1);
  const poll = await turn('Poll the existing native process.', {
    name: 'write_stdin',
    args: { session_id: Number(id), chars: '', yield_time_ms: 5000, max_output_tokens: 128 },
  });
  const finalChunk = functionOutput(poll.requests.at(-1)!);
  const finalHook = await hookRows();
  assert(finalChunk.includes('background-finished'));
  assert.equal(finalHook.length, 2);
  assert.equal(finalHook[1]?.tool_input.command, backgroundCommand);
  assert(finalHook[1]?.tool_response.includes('background-finished'));
  const unsupportedReplacementReported = accepted.events.some(({ params }) =>
    JSON.stringify(params)?.includes('unsupported updatedMCPToolOutput'),
  );
  assert(unsupportedReplacementReported);
  const recordedOutputs: NativeRecordedOutput[] = [];
  if (process.argv.includes('--recorded-output')) {
    for (const fixtureCase of hostedFixtures) {
      const file = `recorded-${fixtureCase.name}`;
      const cmd = `bash ./${file}.sh`;
      recordedCommands.add(cmd);
      await writeFile(path.join(cwd, `${file}.txt`), fixtureCase.lines.join('\n'));
      await writeFile(
        path.join(cwd, `${file}.sh`),
        `cat ./${file}.txt\nexit ${fixtureCase.status}\n`,
      );
      const { thread } = threadResult.parse(await server.rpc('thread/start', authority));
      const observed = await turn(
        'Run the recorded output fixture.',
        execCall(cmd, true),
        thread.id,
      );
      const native = observed.events
        .filter(({ method }) => method === 'item/completed')
        .map(({ params }) => commandItem.safeParse(params))
        .find(({ success }) => success);
      assert(native?.success);
      assert.equal(native.data.item.exitCode, fixtureCase.status);
      recordedOutputs.push({
        name: fixtureCase.name,
        status: fixtureCase.status,
        modelFacing: functionOutput(observed.requests.at(-1)!),
        retained: native.data.item.aggregatedOutput ?? '',
      });
    }
  }
  let projectionProof;
  if (proofEnabled) {
    assert.equal(
      projectionRequests.length,
      0,
      'Clipped, denied and background results stay native.',
    );
    const proofSource = [
      "printf 'ran\\n' >> projection-runs",
      `printf '%s\\n' '${proofOriginal}'`,
      'for (( i=0; i<115; i++ )); do',
      `  printf 'ordinary synthetic test result number %04d with trace data\\n' "$i"`,
      'done',
      'exit 7',
    ].join('\n');
    await writeFile(path.join(cwd, 'projection.sh'), proofSource);
    recordedCommands.add(proofCommand);
    const {
      thread: { id: proofThread },
    } = threadResult.parse(
      await server.rpc('thread/start', { ...authority, historyMode: 'paginated' }),
    );
    const call = execCall(proofCommand, true);
    const projected = await turn(
      'Request default native shell output for projection.',
      call,
      proofThread,
    );
    const projectedProvider = functionOutput(projected.requests.at(-1)!);
    assert(
      projectedProvider.includes(proofProjection) && !projectedProvider.includes(proofOriginal),
      projectedProvider,
    );
    assert.match(projectedProvider, /Process exited with code 7/);
    assert.match(projectedProvider, /Wall time: /);
    const projectedNative = projected.events
      .filter(({ method }) => method === 'item/completed')
      .map(({ params }) => commandItem.safeParse(params))
      .find(({ success }) => success);
    assert(projectedNative?.success);
    const native = projectedNative.data.item;
    assert.equal(native.exitCode, 7);
    assert(native.aggregatedOutput && native.aggregatedOutput.includes(proofOriginal));
    assert(!native.aggregatedOutput.includes(proofProjection));
    const callback = projectionRequests[0];
    assert(callback);
    assert.equal(callback.nativeSessionId, proofThread);
    assert.equal(callback.toolUseId, native.id);
    assert.equal(callback.cwd, cwd);
    assert.equal(callback.text, native.aggregatedOutput);
    const next = await turn('Use the existing model-visible result.', undefined, proofThread);
    const nextInput = next.requests.at(-1)!;
    assert(nextInput.includes(proofProjection) && !nextInput.includes(proofOriginal));
    await server.close();
    server = openServer();
    await init(server);
    const reopened = threadResult.parse(
      await server.rpc('thread/resume', { threadId: proofThread, ...authority }),
    );
    assert.equal(reopened.thread.id, proofThread);
    const retained = JSON.stringify(
      await server.rpc('thread/read', { threadId: proofThread, includeTurns: true }),
    );
    assert(
      retained.includes(proofOriginal),
      'Paginated native history retains the original after resume.',
    );
    const resumed = await turn('Inspect the persisted projection.', undefined, proofThread);
    const resumedInput = resumed.requests.at(-1)!;
    assert(resumedInput.includes(proofProjection) && !resumedInput.includes(proofOriginal));
    const requestCount = requests.length;
    const eventCount = events.length;
    await server.rpc('thread/compact/start', { threadId: proofThread });
    const completed = await server.waitFor('turn/completed', eventCount);
    assert.equal(turnStatus.parse(completed.params).turn.status, 'completed');
    const compactionInput = requests.slice(requestCount);
    assert(compactionInput.some((input) => input.includes(proofProjection)));
    assert(compactionInput.every((input) => !input.includes(proofOriginal)));
    const bypass = await turn(
      'Request exact native shell output for this call.',
      {
        ...call,
        args: { ...call.args, nativeOutput: true },
      },
      proofThread,
    );
    assert(functionOutput(bypass.requests.at(-1)!).includes(proofOriginal));
    assert.equal(projectionRequests.length, 1);
    rejectProjection = true;
    const fallback = await turn('Exercise an unavailable projection endpoint.', call, proofThread);
    assert(functionOutput(fallback.requests.at(-1)!).includes(proofOriginal));
    assert.equal(projectionRequests.length, 2);
    assert.equal(await readFile(path.join(cwd, 'projection-runs'), 'utf8'), 'ran\nran\nran\n');
    projectionProof = {
      nativeOutcome: native.exitCode,
      nativeBytes: Buffer.byteLength(native.aggregatedOutput),
      modelBytes: Buffer.byteLength(projectedProvider),
      exactNativeOccurrence: true,
      projectedOnLaterTurn: true,
      projectedOnResume: true,
      compactionReadsProjection: true,
      bypass: true,
      fallback: true,
      commandExecutions: 3,
    };
  }
  const evidence = {
    harness: 'Codex 0.171.0',
    ...(projectionProof && { projectionProof }),
    ...(recordedOutputs.length && { recordedOutputs }),
    nativeApproval: approvals,
    initialRequest,
    modelOutputBytes: Buffer.byteLength(initialOutput),
    hookOutput,
    hookOutputBytes: Buffer.byteLength(initialHook[0]!.tool_response),
    terminal: {
      status: terminal.data.item.status,
      exit: terminal.data.item.exitCode,
      output: nativeOutputMarkers,
      outputBytes: Buffer.byteLength(nativeOutput),
    },
    nativeDeltas: { bytes: Buffer.byteLength(uiDelta), ...marks(uiDelta) },
    unsupportedReplacementReported,
    later: marks(later.requests.at(-1)!),
    resumed: marks(afterResume.requests.at(-1)!),
    compaction,
    afterCompaction: marks(afterCompaction.requests.at(-1)!),
    rejected: marks(rejected.requests.at(-1)!),
    deniedCommandDidNotRun: true,
    background: {
      initialNativeSessionId: true,
      hookCalledWhileRunning: false,
      finalOutputObservedByHook: true,
    },
  };
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
} finally {
  if (server) await server.close();
  fixture.stop(true);
  await rm(root, { force: true, recursive: true });
}
