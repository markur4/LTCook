import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  configurePaseoHostedPiRuntime,
  matchesPaseoHostedResponse,
  preparePaseoHostedModel,
} from '../../../runtime/src/evals/paseo-hosted.js';
import { resolveModel } from '../../../runtime/src/models/aliases.js';

const selection = resolveModel(
  'smol',
  { LTCOOK_MODEL_SMOL: 'openai-codex/gpt-6-luna' },
  { sessionReasoning: 'high' },
);
const accountClaim = 'https://api.openai.com/auth';
const fixtureToken = `fixture.${Buffer.from(
  JSON.stringify({ [accountClaim]: { chatgpt_account_id: 'fixture-account' } }),
).toString('base64url')}.token`;
const authorize = async () => ({ auth: { apiKey: fixtureToken }, source: 'test sign-in' });

const payload = {
  model: 'gpt-6-luna',
  reasoning: { effort: 'high' },
  instructions: 'Use the fixture instructions.',
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'Read the fixture.' }] }],
  store: false,
  stream: true,
  text: { verbosity: 'low' },
  include: ['reasoning.encrypted_content'],
  tool_choice: 'auto',
  parallel_tool_calls: true,
};

function fixtureStream(reportedModel: string | null) {
  const item = {
    type: 'message',
    id: 'msg_fixture',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'Fixture reply', annotations: [] }],
  };
  const events = [
    { type: 'response.created', response: { id: 'fixture', output: [], status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'fixture',
        ...(reportedModel === null ? {} : { model: reportedModel }),
        output: [item],
        status: 'completed',
        usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 },
      },
    },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function relayRuntime(directory: string) {
  return ModelRuntime.create({
    authPath: path.join(directory, 'auth.json'),
    modelsPath: null,
    modelsStorePath: path.join(directory, 'models.json'),
    refreshOnCreate: false,
  });
}

test('pinned Pi serializes the approved hosted model and tools without seeing the subscription token', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-hosted-eval-'));
  const signal = AbortSignal.timeout(5000);
  const requests: Array<{ url: string; init: RequestInit }> = [];
  try {
    const prepared = await preparePaseoHostedModel(selection, signal, {
      createRuntime: () => relayRuntime(directory),
      authorize,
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
      expect(auth?.auth.apiKey).not.toBe(fixtureToken);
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
      expect(request.url).toBe('https://chatgpt.com/backend-api/codex/responses');
      expect(request.init.redirect).toBe('error');
      const headers = new Headers(request.init.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${fixtureToken}`);
      expect(headers.get('chatgpt-account-id')).toBe('fixture-account');
      expect(headers.get('session-id')).toBeNull();
      const body = JSON.parse(String(request.init.body));
      expect(body).toMatchObject({
        model: selection.model,
        reasoning: { effort: 'high' },
        instructions: payload.instructions,
        store: false,
        stream: true,
        input: [
          {
            type: 'additional_tools',
            role: 'developer',
            tools: [
              {
                type: 'function',
                name: tool.name,
                description: tool.description,
                parameters: { type: 'object', properties: { key: { type: 'string' } } },
              },
            ],
          },
          { role: 'user' },
        ],
      });
      expect(body).not.toHaveProperty('prompt_cache_key');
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
      authorize,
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
      const post = (
        value: unknown,
        capability = relay.model.capability,
        route = '/codex/responses',
      ) =>
        fetch(`${relay.model.endpoint}${route}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${capability}` },
          body: JSON.stringify(value),
          signal,
        });
      expect((await post(payload, 'other-job')).status).toBe(404);
      expect((await post(payload, relay.model.capability, '/other')).status).toBe(404);
      expect((await post({ ...payload, store: true })).status).toBe(400);
      expect((await post({ ...payload, reasoning: { effort: 'low' } })).status).toBe(400);
      expect((await post({ ...payload, model: 'another-model' })).status).toBe(400);
      expect((await post({ ...payload, url: 'https://example.test' })).status).toBe(400);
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
