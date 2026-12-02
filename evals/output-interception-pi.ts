import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open as openFile, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { z } from 'zod';
import { hostedFixtures, type NativeRecordedOutput } from './output-interception-fixtures.js';

// Offline evidence fixture. The provider plays fixed tool calls and records the actual HTTP body.
const rawHead = 'PI_WITNESS_NATIVE_HEAD_2A7C';
const rawVisible = 'PI_WITNESS_NATIVE_VISIBLE_C19D';
const compact = 'PI_WITNESS_PROJECTED_CE46';
const command = 'bash ./output.sh';
const failedCommand = 'bash ./failure.sh';
const deniedCommand = 'bash ./denied.sh';
const timeoutCommand = 'bash ./timeout.sh';
const model = 'output-interception-fixture';
const modeList = ['native', 'tool_result', 'context', 'context_edit'] as const;
type Mode = (typeof modeList)[number];

type PlannedCall = { name: string; args: object };
let planned: PlannedCall | PlannedCall[] | undefined;
let responseId = 0;
const requests: string[] = [];
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    assert.equal(new URL(request.url).pathname, '/v1/chat/completions');
    const body = await request.text();
    requests.push(body);
    const next = planned;
    planned = undefined;
    const id = `fixture-${++responseId}`;
    const chunk = (delta: object, finish_reason: 'tool_calls' | 'stop' | null = null) =>
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    const tool = next && {
      tool_calls: (Array.isArray(next) ? next : [next]).map((call, index) => ({
        index,
        type: 'function',
        id: `${id}-call-${index}`,
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    };
    return new Response(
      chunk({ role: 'assistant' }) +
        chunk(tool ?? { content: 'Fixture response.' }) +
        chunk({}, next ? 'tool_calls' : 'stop') +
        'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  },
});

function markers(text: string) {
  return {
    nativeHead: text.includes(rawHead),
    nativeVisible: text.includes(rawVisible),
    projected: text.includes(compact),
  };
}

const tempPaths = new Set<string>();
const recordedOutputs: NativeRecordedOutput[] = [];

async function readableFile(file: string) {
  const handle = await openFile(file, 'r').catch(() => undefined);
  if (!handle) return false;
  try {
    return (await handle.stat()).isFile();
  } finally {
    await handle.close();
  }
}
const wireRequest = z.object({
  messages: z.array(
    z.object({
      role: z.string(),
      tool_call_id: z.string().optional(),
      content: z.unknown().optional(),
    }),
  ),
});
async function probe(parent: string, mode: Mode) {
  const root = path.join(parent, mode);
  await mkdir(root, { mode: 0o700 });
  await writeFile(
    path.join(root, 'output.sh'),
    `printf 'ran\\n' >> witness\nprintf '%s\\n' '${rawHead}'\nfor ((i=0;i<2200;i++)); do\n  printf 'synthetic compiler diagnostic padding %04d\\n' "$i"\n  if ((i % 20 == 0)); then printf '%s\\n' '${rawVisible}'; fi\ndone\n`,
  );
  await writeFile(path.join(root, 'failure.sh'), 'printf "synthetic failure\\n" >&2\nexit 23\n');
  await writeFile(path.join(root, 'denied.sh'), 'touch denied-ran\n');
  await writeFile(path.join(root, 'timeout.sh'), 'printf "before timeout\\n"\nsleep 8\n');
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1024 },
    retry: { enabled: false },
  });
  const modelsPath = path.join(root, 'models.json');
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        witness: {
          baseUrl: `${server.url.origin}/v1`,
          api: 'openai-completions',
          apiKey: 'fixture-key',
          models: [{ id: model, name: model, contextWindow: 65_536, maxTokens: 1024 }],
        },
      },
    }),
  );
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(root, 'auth.json'),
    modelsPath,
    modelsStorePath: path.join(root, 'models-store.json'),
    refreshOnCreate: false,
  });
  const selected = modelRuntime.getModel('witness', model);
  assert(selected);
  const approvals: string[] = [];
  const recordedCommands = new Set<string>();
  const originals: { structured: unknown; content: string; isError: boolean; path?: string }[] = [];
  const endResults: { structured: unknown; content: string; isError: boolean }[] = [];
  let nestedStructured: unknown;
  let streamVisible = false;
  const uncompressed = new Set<string>();
  const retainedOutputs = new Map<string, { session: string; file: string }>();
  const callEvents: ('start' | 'finish')[] = [];
  const extension: ExtensionFactory = (pi) => {
    pi.on('tool_call', (event) => {
      if (event.toolName !== 'bash') return;
      const args = event.input as { command?: string; nativeOutput?: boolean };
      if (
        args.command !== command &&
        args.command !== failedCommand &&
        args.command !== timeoutCommand &&
        !recordedCommands.has(args.command ?? '')
      ) {
        approvals.push(`deny:${args.command}`);
        return { block: true, reason: 'Fixture command denied by the native tool gate.' };
      }
      approvals.push(`allow:${args.command}`);
      if (args.nativeOutput === true) uncompressed.add(event.toolCallId);
    });
    pi.on('tool_result', async (event, ctx) => {
      if (event.toolName !== 'bash') return;
      const details = event.details as { fullOutputPath?: string } | undefined;
      if (details?.fullOutputPath) tempPaths.add(details.fullOutputPath);
      if (event.parentToolCallId) return;
      const content = JSON.stringify(event.content);
      if (
        mode === 'context_edit' &&
        details?.fullOutputPath &&
        (await readableFile(details.fullOutputPath))
      )
        retainedOutputs.set(event.toolCallId, {
          session: ctx.sessionManager.getSessionId(),
          file: details.fullOutputPath,
        });
      originals.push({
        structured: event.structuredContent,
        content,
        isError: event.isError,
        path: details?.fullOutputPath,
      });
      if (mode === 'tool_result' && content.includes(rawVisible)) {
        return {
          content: [{ type: 'text', text: compact }],
          structuredContent: event.structuredContent,
        };
      }
    });
    pi.on('tool_execution_start', (event) => {
      if (event.toolName === 'bash') callEvents.push('start');
    });
    pi.on('tool_execution_end', (event) => {
      if (event.toolName === 'bash' && !event.parentToolCallId) {
        callEvents.push('finish');
        endResults.push({
          structured: event.result.structuredContent,
          content: JSON.stringify(event.result.content),
          isError: event.isError,
        });
      }
    });
    pi.on('tool_execution_update', (event) => {
      if (event.toolName === 'bash' && JSON.stringify(event.partialResult).includes(rawVisible))
        streamVisible = true;
    });
    if (mode === 'context') {
      pi.on('context', (event) => {
        const projected = event.messages.map((message) => {
          if (
            message.role === 'toolResult' &&
            message.toolName === 'bash' &&
            JSON.stringify(message.content).includes(rawVisible)
          ) {
            return { ...message, content: [{ type: 'text' as const, text: compact }] };
          }
          return message;
        });
        return { messages: projected };
      });
    }
    if (mode === 'context_edit') {
      const nativeBash = createBashToolDefinition(root);
      pi.registerTool({
        ...nativeBash,
        parameters: Type.Object({
          ...nativeBash.parameters.properties,
          nativeOutput: Type.Optional(
            Type.Boolean({ description: 'Keep this call’s native output.' }),
          ),
        }),
      });
      pi.registerTool({
        name: 'fixture_original_output',
        label: 'Fixture original output',
        description: 'Retrieve an original line for a retained output reference in this session.',
        parameters: Type.Object({ reference: Type.String(), line: Type.Integer({ minimum: 1 }) }),
        async execute(_id, input, _signal, _update, ctx) {
          const record = retainedOutputs.get(input.reference);
          let text = 'Original output unavailable for this reference.';
          if (record?.session === ctx.sessionManager.getSessionId()) {
            try {
              const retained = await readFile(record.file, 'utf8');
              text = retained.split('\n')[input.line - 1] ?? 'Requested line unavailable.';
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                text = 'Original output reference expired.';
            }
          }
          return {
            content: [{ type: 'text', text }],
            details: undefined,
          };
        },
      });
      pi.on('turn_end', (event, ctx) => {
        const edits = event.toolResultEntryIds.flatMap((id) => {
          const entry = ctx.sessionManager.getEntry(id);
          if (
            entry?.type !== 'message' ||
            entry.message.role !== 'toolResult' ||
            entry.message.toolName !== 'bash' ||
            uncompressed.has(entry.message.toolCallId) ||
            !JSON.stringify(entry.message.content).includes(rawVisible)
          )
            return [];
          const reference = retainedOutputs.has(entry.message.toolCallId)
            ? `\nOriginal reference: ${entry.message.toolCallId}`
            : '';
          return [
            {
              type: 'context_edit' as const,
              targetId: id,
              replacement: { content: [{ type: 'text' as const, text: compact + reference }] },
            },
          ];
        });
        if (edits.length) return { entries: [...event.entries, ...edits] };
      });
    }
    pi.registerTool({
      name: 'fixture_nested',
      label: 'Fixture nested call',
      description: 'Exercise a programmatic Bash consumer.',
      parameters: Type.Object({}),
      reachesTools: () => ['bash'],
      async execute(_id, _input, signal, _onUpdate, ctx) {
        const outcome = await ctx.executeTool('bash', { command }, { signal });
        assert(!outcome.isError, JSON.stringify(outcome.result.content));
        nestedStructured = outcome.result.structuredContent;
        return {
          content: [{ type: 'text', text: 'Nested fixture completed.' }],
          details: undefined,
        };
      },
    });
  };
  const open = async (manager: SessionManager) => {
    const resources = new DefaultResourceLoader({
      cwd: root,
      agentDir: root,
      settingsManager: settings,
      extensionFactories: [extension],
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPrompt: 'Offline output transport witness.',
    });
    await resources.reload();
    return (
      await createAgentSession({
        cwd: root,
        agentDir: root,
        modelRuntime,
        model: selected,
        thinkingLevel: 'off',
        resourceLoader: resources,
        sessionManager: manager,
        settingsManager: settings,
        tools: [
          'bash',
          'fixture_nested',
          ...(mode === 'context_edit' ? ['fixture_original_output'] : []),
        ],
      })
    ).session;
  };
  let session = await open(SessionManager.create(root, root));
  const act = async (label: string, call?: { name: string; args: object }) => {
    const start = requests.length;
    planned = call;
    await session.prompt(label);
    const sent = requests.slice(start);
    assert.equal(sent.length, call ? 2 : 1, label);
    return markers(sent.at(-1)!);
  };
  try {
    const first = await act('Run the fixture command.', { name: 'bash', args: { command } });
    const later = await act('Later turn.');
    const beforeResume = session.sessionManager.getSessionFile();
    assert(beforeResume);
    const tape = await readFile(beforeResume, 'utf8');
    const persistedEntries = parseSessionEntries(tape);
    const entry = persistedEntries.find(
      (row) => row.type === 'message' && row.message.role === 'toolResult',
    );
    assert(entry?.type === 'message' && entry.message.role === 'toolResult');
    const persisted = markers(JSON.stringify(entry.message.content));
    const persistedRawEntryTypes = persistedEntries
      .filter((candidate) => JSON.stringify(candidate).includes(rawVisible))
      .map(({ type }) => type);
    const contextEditEntries = persistedEntries.filter(
      ({ type }) => type === 'context_edit',
    ).length;
    session.dispose();
    session = await open(SessionManager.open(beforeResume, root));
    const resumed = await act('Resumed turn.');
    const start = requests.length;
    await session.compact();
    const compaction = requests.slice(start).map(markers);
    assert(compaction.length > 0);
    const afterCompaction = await act('Turn after compaction.');
    const denied = await act('Denied command.', {
      name: 'bash',
      args: { command: deniedCommand, ...(mode === 'context_edit' && { nativeOutput: true }) },
    });
    await assert.rejects(readFile(path.join(root, 'denied-ran')), { code: 'ENOENT' });
    await act('Failed command.', { name: 'bash', args: { command: failedCommand } });
    await act('Nested command.', { name: 'fixture_nested', args: {} });
    const original = originals[0];
    assert(original?.path);
    const retained = markers(await readFile(original.path, 'utf8'));
    assert(retained.nativeHead && retained.nativeVisible);
    assert.deepEqual(endResults[0]?.structured, original.structured);
    const nested = nestedStructured as { output?: string; exit_code?: number } | undefined;
    assert(nested !== undefined);
    assert(nested.output?.includes(rawHead) && nested.output.includes(rawVisible));
    assert.equal(nested.exit_code, 0);
    assert.equal((original.structured as { exit_code?: number }).exit_code, 0);
    const failed = originals.at(-1);
    assert.equal((failed?.structured as { exit_code?: number }).exit_code, 23);
    assert(failed?.isError && endResults.at(-1)?.isError);
    assert.deepEqual(approvals, [
      `allow:${command}`,
      `deny:${deniedCommand}`,
      `allow:${failedCommand}`,
      `allow:${command}`,
    ]);
    assert.equal(await readFile(path.join(root, 'witness'), 'utf8'), 'ran\nran\n');
    for (const observed of [first, later, resumed]) {
      assert.equal(observed.nativeVisible, mode === 'native');
      assert.equal(observed.projected, mode !== 'native');
      assert.equal(observed.nativeHead, false);
    }
    assert.equal(persisted.nativeVisible, mode !== 'tool_result');
    assert.equal(persisted.projected, mode === 'tool_result');
    assert.equal(
      compaction.some((entry) => entry.nativeVisible),
      mode === 'native' || mode === 'context',
    );
    assert.equal(contextEditEntries, mode === 'context_edit' ? 1 : 0);
    assert.equal(
      compaction.some((entry) => entry.projected),
      mode === 'context_edit' || mode === 'tool_result',
    );
    assert(!afterCompaction.nativeHead && !afterCompaction.nativeVisible);
    let nativeOptOut: boolean | undefined;
    let parallelExecutionObserved: boolean | undefined;
    let originalOutputRetrieval: boolean | undefined;
    let foreignReferenceRejected: boolean | undefined;
    let timeoutPassThrough: boolean | undefined;
    let cancellationPassThrough: boolean | undefined;
    if (mode === 'context_edit') {
      const beforeBatch = requests.length;
      const beforeEvents = callEvents.length;
      planned = [
        { name: 'bash', args: { command, nativeOutput: true } },
        { name: 'bash', args: { command } },
      ];
      await session.prompt('Run the two native Bash calls in the same model response.');
      assert.equal(requests.length, beforeBatch + 2);
      const toolMessages = () =>
        wireRequest
          .parse(JSON.parse(requests.at(-1)!))
          .messages.filter((message) => message.role === 'tool');
      const batch = toolMessages().slice(-2);
      const exact = batch.find((message) => uncompressed.has(message.tool_call_id ?? ''));
      const compressed = batch.find((message) => !uncompressed.has(message.tool_call_id ?? ''));
      assert(exact && compressed && exact.tool_call_id !== compressed.tool_call_id);
      assert(markers(JSON.stringify(exact.content)).nativeVisible);
      assert(!markers(JSON.stringify(exact.content)).projected);
      assert(!markers(JSON.stringify(compressed.content)).nativeVisible);
      assert(markers(JSON.stringify(compressed.content)).projected);
      const reference = compressed.tool_call_id;
      assert(
        reference &&
          JSON.stringify(compressed.content).includes(`Original reference: ${reference}`),
      );
      const retainedOutput = retainedOutputs.get(reference);
      assert(retainedOutput);
      assert.deepEqual(approvals.slice(-2), [`allow:${command}`, `allow:${command}`]);
      assert.equal(await readFile(path.join(root, 'witness'), 'utf8'), 'ran\nran\nran\nran\n');
      nativeOptOut = true;
      const lifecycle = callEvents.slice(beforeEvents);
      assert.equal(lifecycle.length, 4);
      parallelExecutionObserved = lifecycle.slice(0, 2).every((event) => event === 'start');
      const retrieve = { name: 'fixture_original_output', args: { reference, line: 1 } };
      await act('Retrieve the first retained line of the projected call.', retrieve);
      assert.equal(toolMessages().at(-1)?.content, rawHead);
      const ownedSession = session;
      session = await open(SessionManager.create(root, root));
      try {
        await act('Try a supplied reference from another session.', retrieve);
        assert.equal(
          toolMessages().at(-1)?.content,
          'Original output unavailable for this reference.',
        );
        foreignReferenceRejected = true;
      } finally {
        session.dispose();
        session = ownedSession;
      }
      await rm(retainedOutput.file);
      await act('Try the expired native output reference.', retrieve);
      assert.equal(toolMessages().at(-1)?.content, 'Original output reference expired.');
      assert.equal(await readFile(path.join(root, 'witness'), 'utf8'), 'ran\nran\nran\nran\n');
      originalOutputRetrieval = true;
      // Separate native exception paths should keep their original result and status.
      await act('Run the native timeout witness.', {
        name: 'bash',
        args: { command: timeoutCommand, timeout: 1 },
      });
      const timeout = endResults.at(-1);
      assert(timeout?.isError && timeout.content.includes('Command timed out'));
      assert.equal(timeout.structured, undefined);
      timeoutPassThrough = true;
      const priorEnd = endResults.length;
      const priorApproval = approvals.length;
      planned = { name: 'bash', args: { command: timeoutCommand } };
      const inFlight = session.prompt('Run the native cancellation witness.');
      for (let count = 0; count < 60 && approvals.length === priorApproval; count++)
        await delay(15);
      assert.equal(approvals.length, priorApproval + 1);
      await delay(50);
      await session.abort();
      await inFlight;
      const canceled = endResults.at(-1);
      assert(endResults.length === priorEnd + 1 && canceled?.isError);
      assert.match(canceled.content, /Command aborted|Aborted/i);
      assert.equal(canceled.structured, undefined);
      cancellationPassThrough = true;
    }
    if (mode === 'native' && process.argv.includes('--recorded-output')) {
      for (const fixture of hostedFixtures) {
        const file = `recorded-${fixture.name}`;
        const cmd = `bash ./${file}.sh`;
        recordedCommands.add(cmd);
        await writeFile(path.join(root, `${file}.txt`), fixture.lines.join('\n'));
        await writeFile(
          path.join(root, `${file}.sh`),
          `cat ./${file}.txt\nexit ${fixture.status}\n`,
        );
        await act('Run the recorded output fixture.', { name: 'bash', args: { command: cmd } });
        const request = wireRequest.parse(JSON.parse(requests.at(-1)!));
        const content = request.messages.findLast((message) => message.role === 'tool')?.content;
        const modelFacing = z.string().parse(content);
        const original = originals.at(-1);
        const structured = z
          .object({ output: z.string(), exit_code: z.number() })
          .parse(original?.structured);
        assert.equal(structured.exit_code, fixture.status);
        const retained = original?.path ? await readFile(original.path, 'utf8') : structured.output;
        recordedOutputs.push({
          name: fixture.name,
          status: structured.exit_code,
          modelFacing,
          retained,
        });
      }
    }
    return {
      mode,
      first,
      later,
      resumed,
      compaction,
      afterCompaction,
      denied,
      persisted,
      persistedRawEntryTypes,
      contextEditEntries,
      retained,
      streamVisible,
      endEvent: markers(endResults[0]!.content),
      structuredUnchanged: true,
      nestedStructuredPreserved: true,
      nativeExitCode: 0,
      failedExitCode: 23,
      approvalAndEffectsMatch: true,
      nativeOptOut,
      parallelExecutionObserved,
      originalOutputRetrieval,
      foreignReferenceRejected,
      timeoutPassThrough,
      cancellationPassThrough,
    };
  } finally {
    session.dispose();
  }
}

const root = await mkdtemp(path.join(tmpdir(), 'ltcook-pi-output-'));
try {
  const results = [];
  for (const mode of modeList) results.push(await probe(root, mode));
  process.stdout.write(
    `${JSON.stringify(
      {
        harness: 'Pi 1.5.2',
        results,
        ...(recordedOutputs.length && { recordedOutputs }),
      },
      null,
      2,
    )}\n`,
  );
} finally {
  server.stop(true);
  await Promise.all([...tempPaths].map((file) => rm(file, { force: true })));
  await rm(root, { recursive: true, force: true });
}
