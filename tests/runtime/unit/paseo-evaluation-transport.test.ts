import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  anthropicRequestEffort,
  configurePaseoHostedPiRuntime,
  matchesPaseoHostedResponse,
  preparePaseoHostedModel,
} from '../../../runtime/src/evals/paseo-hosted.js';
import { resolveModel } from '../../../runtime/src/models/aliases.js';

const selection = resolveModel(
  'smol',
  { LTCOOK_MODEL_SMOL: 'anthropic/claude-haiku-5-5' },
  { sessionReasoning: 'high' },
);
const fixtureKey = 'sk-ant-api-fixture-key';
const apiKey = () => fixtureKey;

const payload = {
  model: 'claude-haiku-5-5',
  max_tokens: 1024,
  stream: true,
  thinking: { type: 'adaptive' },
  output_config: { effort: 'low' },
  system: [{ type: 'text', text: 'Use the fixture instructions.' }],
  messages: [
    { role: 'user', content: 'Read the fixture.' },
    { role: 'system', content: [], output_config: { effort: 'high' } },
  ],
};

function fixtureStream(reportedModel: string | null) {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        content: [],
        ...(reportedModel === null ? {} : { model: reportedModel }),
        stop_reason: null,
        usage: { input_tokens: 20, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Fixture reply' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 3 },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function relayRuntime(directory: string) {
  return ModelRuntime.create({
    authPath: path.join(directory, 'auth.json'),
    modelsPath: null,
    modelsStorePath: path.join(directory, 'models.json'),
    refreshOnCreate: false,
  });
}

test('pinned Pi serializes the approved hosted model and tools without seeing the API key', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-hosted-eval-'));
  const signal = AbortSignal.timeout(5000);
  const requests: Array<{ url: string; init: RequestInit }> = [];
  try {
    const prepared = await preparePaseoHostedModel(selection, signal, {
      createRuntime: () => relayRuntime(directory),
      apiKey,
      request: async (url, init) => {
        requests.push({ url, init });
        const models = [selection.model, 'another-model', null] as const;
        return fixtureStream(models[requests.length - 1] ?? null);
      },
    });
    expect(requests).toHaveLength(0);
    const [relay] = await Promise.all([
      prepared.start('A', signal, 5000),
      expect(prepared.start('A', signal, 5000)).rejects.toThrow('already attempted'),
    ]);
    try {
      const pi = await relayRuntime(directory);
      configurePaseoHostedPiRuntime(pi, relay.model);
      const model = pi.getModel(selection.provider, selection.model)!;
      const auth = await pi.getAuth(model);
      expect(auth?.auth.apiKey).toBeDefined();
      expect(auth?.auth.apiKey).not.toBe(fixtureKey);
      const tool = {
        name: 'paseo_read_fixture',
        description: 'Read a fixture value.',
        parameters: Type.Object({ key: Type.String() }),
      };
      const invoke = (observed: boolean[]) =>
        pi
          .streamSimple(
            model,
            {
              systemPrompt: payload.instructions,
              messages: [{ role: 'user', content: 'Read the fixture.', timestamp: 1 }],
              tools: [tool],
            },
            {
              signal,
              sessionId: 'private-cache-id',
              reasoning: 'off',
              onProviderStreamEvent(event) {
                const matches = matchesPaseoHostedResponse(event, relay.model);
                if (matches !== undefined) observed.push(matches);
              },
            },
          )
          .result();
      const observed: boolean[] = [];
      const response = await invoke(observed);
      expect(response.stopReason).toBe('stop');
      expect(observed).toEqual([true]);
      expect(response.content.flatMap((item) => (item.type === 'text' ? [item.text] : []))).toEqual(
        ['Fixture reply'],
      );
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(new URL(request.url).origin + new URL(request.url).pathname).toBe(
        'https://api.anthropic.com/v1/messages',
      );
      expect(request.init.redirect).toBe('error');
      const headers = new Headers(request.init.headers);
      expect(headers.get('x-api-key')).toBe(fixtureKey);
      expect(headers.get('anthropic-version')).toBeTruthy();
      expect(headers.get('authorization')).toBeNull();
      const body = JSON.parse(String(request.init.body));
      expect(body).toMatchObject({
        model: selection.model,
        stream: true,
        thinking: { type: 'adaptive' },
      });
      expect(body.tools).toContainEqual(
        expect.objectContaining({
          name: tool.name,
          description: tool.description,
          input_schema: expect.objectContaining({ properties: { key: { type: 'string' } } }),
        }),
      );
      expect(anthropicRequestEffort(body)).toBe('high');
      expect(body).not.toHaveProperty('fallbacks');
      expect(body).not.toHaveProperty('service_tier');

      const mismatch: boolean[] = [];
      expect((await invoke(mismatch)).stopReason).toBe('error');
      expect(mismatch).toEqual([false]);
      expect(requests).toHaveLength(2);

      const unreported: boolean[] = [];
      expect((await invoke(unreported)).stopReason).toBe('stop');
      expect(unreported).toEqual([]);
      expect(requests).toHaveLength(3);

      await expect(prepared.start('A', signal, 5000)).rejects.toThrow('already attempted');
    } finally {
      await relay.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('relay rejects unscoped requests, contains errors, and closes the listener on abort', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-hosted-eval-'));
  const signal = AbortSignal.timeout(5000);
  const requestStarted = Promise.withResolvers<void>();
  const requestAborted = Promise.withResolvers<void>();
  let forwarded = 0;
  try {
    const prepared = await preparePaseoHostedModel(selection, signal, {
      createRuntime: () => relayRuntime(directory),
      apiKey,
      request: async (_url, init) => {
        forwarded++;
        if (forwarded === 1)
          return new Response('untrusted upstream private error', { status: 401 });
        requestStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => {
            requestAborted.resolve();
            reject(init.signal!.reason);
          });
        });
      },
    });
    const attempt = new AbortController();
    const relay = await prepared.start('B', attempt.signal, 5000);
    try {
      const post = (value: unknown, capability = relay.model.capability, route = '/v1/messages') =>
        fetch(`${relay.model.endpoint}${route}`, {
          method: 'POST',
          headers: { 'x-api-key': capability, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify(value),
          signal,
        });
      expect((await post(payload, 'other-job')).status).toBe(404);
      expect((await post(payload, relay.model.capability, '/other')).status).toBe(404);
      expect((await post({ ...payload, fallbacks: 'default' })).status).toBe(400);
      expect((await post({ ...payload, speed: 'fast' })).status).toBe(400);
      expect(
        (await post({ ...payload, mcp_servers: [{ type: 'url', url: 'https://example.test' }] }))
          .status,
      ).toBe(400);
      expect(
        (
          await post({
            ...payload,
            tools: [{ type: 'web_fetch_20260318', name: 'web_fetch' }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await post({
            ...payload,
            messages: [
              payload.messages[0],
              { role: 'system', content: [], output_config: { effort: 'max' } },
            ],
          })
        ).status,
      ).toBe(400);
      expect((await post({ ...payload, model: 'claude-opus-5-5' })).status).toBe(400);
      expect((await post({ ...payload, thinking: { type: 'disabled' } })).status).toBe(400);
      expect(forwarded).toBe(0);
      const denial = await post(payload);
      expect(denial.status).toBe(502);
      expect(await denial.text()).toBe(
        'Hosted provider did not return an evaluation stream (401).',
      );
      const pending = post(payload).catch(() => undefined);
      await requestStarted.promise;
      attempt.abort();
      await requestAborted.promise;
      await pending;
      await expect(post(payload)).rejects.toThrow();
      expect(forwarded).toBe(2);
    } finally {
      await relay.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
