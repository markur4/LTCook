import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import type { Model, ModelsApiStreamOptions } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { assertOfficialEndpoint, codexModelAuth } from '../integrations/codex-auth.js';
import type { ResolvedModel } from '../models/aliases.js';
import type { PaseoComparisonArm } from './contracts.js';
import { LUNA_EVALUATION } from './setup.js';

const provider = 'openai-codex';
const api = 'openai-codex-responses';
const baseUrl = 'https://chatgpt.com/backend-api';
const responsesPath = '/codex/responses';
const accountClaim = 'https://api.openai.com/auth';
const maxRequestBytes = 2 * 1024 * 1024;
const maxResponseBytes = 16 * 1024 * 1024;
const maxRequestsPerArm = 64;
const maxActiveRequests = 8;

const selectionSchema = z.object({
  provider: z.literal(provider),
  model: z.literal(LUNA_EVALUATION.model),
  reasoning: z.literal(LUNA_EVALUATION.reasoning),
});
const relayModelSchema = selectionSchema.extend({
  endpoint: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{1,5}$/),
  capability: z.string().regex(/^[0-9a-f]{64}$/),
});
export type PaseoHostedModel = z.infer<typeof relayModelSchema>;

const payloadSchema = z.strictObject({
  model: selectionSchema.shape.model,
  reasoning: z.strictObject({
    effort: selectionSchema.shape.reasoning,
    summary: z.enum(['auto', 'concise', 'detailed', 'off', 'on']).optional(),
  }),
  instructions: z.string(),
  input: z.array(z.record(z.string(), z.unknown())),
  store: z.literal(false),
  stream: z.literal(true),
  text: z.strictObject({ verbosity: z.enum(['low', 'medium', 'high']) }),
  include: z.tuple([z.literal('reasoning.encrypted_content')]),
  tool_choice: z.literal('auto'),
  parallel_tool_calls: z.literal(true),
  tools: z
    .array(z.looseObject({ type: z.enum(['function', 'custom']), name: z.string() }))
    .optional(),
  temperature: z.number().min(0).max(2).optional(),
  service_tier: z.literal('default').optional(),
});

const accountSchema = z.object({
  [accountClaim]: z.object({ chatgpt_account_id: z.string().regex(/^[a-zA-Z0-9_-]+$/) }),
});

// > Pi builds Codex Responses requests with a JWT-shaped account marker. This dummy value
// > only lets Pi serialize the request. The fetch adapter discards its headers before forwarding.
const localPiAuthMarker = `evaluation.${Buffer.from(
  JSON.stringify({ [accountClaim]: { chatgpt_account_id: 'ltcook-evaluation' } }),
).toString('base64')}.local`;

export function readPaseoHostedModel(value: string | undefined): PaseoHostedModel | undefined {
  if (value === undefined) return undefined;
  try {
    return relayModelSchema.parse(JSON.parse(value));
  } catch {
    throw new Error('Invalid disposable hosted evaluation configuration.');
  }
}

export function matchesPaseoHostedModel(
  model: { id: string; provider: string; api: string; baseUrl: string } | undefined,
  selected: Pick<PaseoHostedModel, 'model'>,
): boolean {
  return (
    model?.id === selected.model &&
    model.provider === provider &&
    model.api === api &&
    model.baseUrl === baseUrl
  );
}

/** The pinned Pi adapter observes these provider events before normalizing the assistant message. */
export function matchesPaseoHostedResponse(
  event: unknown,
  selected: Pick<PaseoHostedModel, 'model'>,
): boolean | undefined {
  if (!event || typeof event !== 'object' || !('type' in event) || !('response' in event)) return;
  if (
    event.type !== 'response.created' &&
    event.type !== 'response.completed' &&
    event.type !== 'response.done' &&
    event.type !== 'response.incomplete' &&
    event.type !== 'response.failed'
  )
    return;
  const { response } = event;
  if (
    response &&
    typeof response === 'object' &&
    'model' in response &&
    typeof response.model === 'string' &&
    response.model
  )
    return response.model === selected.model;
}

/** Keep the native Pi catalog entry and force all its evaluation requests through the relay. */
export function configurePaseoHostedPiRuntime(runtime: ModelRuntime, model: PaseoHostedModel) {
  const selected = runtime.getModel(model.provider, model.model);
  if (!selected || !matchesPaseoHostedModel(selected, model))
    throw new Error('Hosted evaluation model is unavailable in the native Pi catalog.');

  runtime.hasConfiguredAuth = (requested) => requested === model.provider;
  runtime.getAuth = async (requested) => {
    const allowed =
      typeof requested === 'string'
        ? requested === model.provider
        : matchesPaseoHostedModel(requested, model);
    return allowed
      ? { auth: { apiKey: localPiAuthMarker }, source: 'LTCook evaluation relay' }
      : undefined;
  };

  const relayFetch = (async (url, request) => {
    if (url !== `${baseUrl}${responsesPath}` || request?.method !== 'POST')
      throw new Error('Hosted evaluation transport pin violation.');
    const encoding = new Headers(request.headers).get('content-encoding');
    let body = request.body;
    if (encoding) {
      if (encoding !== 'zstd' || !(body instanceof Uint8Array) || body.byteLength > maxRequestBytes)
        throw new Error('Unsupported hosted evaluation request encoding.');
      body = zlib.zstdDecompressSync(body, { maxOutputLength: maxRequestBytes }).toString();
    }
    return fetch(`${model.endpoint}${responsesPath}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${model.capability}`, 'content-type': 'application/json' },
      body,
      signal: request.signal,
      redirect: 'error',
    });
  }) satisfies (url: unknown, request?: RequestInit) => Promise<Response>;

  const transport = {
    cacheRetention: 'none',
    transport: 'sse',
    maxRetries: 0,
    apiKey: localPiAuthMarker,
    fetch: relayFetch as typeof fetch,
  } as const;
  type StreamOptions = NonNullable<Parameters<ModelRuntime['streamSimple']>[2]>;
  const checkResponse =
    (
      observe: StreamOptions['onProviderStreamEvent'],
    ): NonNullable<StreamOptions['onProviderStreamEvent']> =>
    async (event, requested) => {
      const matches = matchesPaseoHostedResponse(event, model);
      await observe?.(event, requested);
      if (matches === false)
        throw new Error('Hosted provider returned a different evaluation model.');
    };
  const stream = runtime.stream.bind(runtime);
  runtime.stream = (requested, context, options) => {
    if (!matchesPaseoHostedModel(requested, model))
      throw new Error('Hosted evaluation model pin violation.');
    const codexOptions = options as ModelsApiStreamOptions<typeof api> | undefined;
    return stream(requested as Model<typeof api>, context, {
      ...codexOptions,
      ...transport,
      onProviderStreamEvent: checkResponse(options?.onProviderStreamEvent),
    });
  };
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (requested, context, options) => {
    if (!matchesPaseoHostedModel(requested, model))
      throw new Error('Hosted evaluation model pin violation.');
    return streamSimple(requested, context, {
      ...options,
      ...transport,
      reasoning: model.reasoning,
      onProviderStreamEvent: checkResponse(options?.onProviderStreamEvent),
    });
  };
}

type Relay = { model: PaseoHostedModel; failure?(): string | undefined; close(): Promise<void> };
export type StartHostedEvaluationRelay = (signal: AbortSignal, timeoutMs: number) => Promise<Relay>;

/** Use the pinned routine transport for a single packaged Synthetic Setup audit request. */
export async function completeHostedInstructionAudit(
  start: StartHostedEvaluationRelay,
  prompt: { systemPrompt: string; userPrompt: string },
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  const relay = await start(signal, timeoutMs);
  try {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    configurePaseoHostedPiRuntime(runtime, relay.model);
    const model = runtime.getModel(relay.model.provider, relay.model.model);
    if (!model) throw new Error('Hosted Instruction Audit model is unavailable.');
    const answer = await runtime
      .streamSimple(
        model,
        {
          systemPrompt: prompt.systemPrompt,
          messages: [{ role: 'user', content: prompt.userPrompt, timestamp: Date.now() }],
        },
        { signal },
      )
      .result();
    if (answer.stopReason !== 'stop')
      throw new Error(
        relay.failure?.() ?? 'Hosted Instruction Audit did not return a complete answer.',
      );
    return answer.content.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('');
  } finally {
    await relay.close();
  }
}
type LiveArm = Exclude<PaseoComparisonArm, 'D'>;
export type PreparedPaseoHostedModel = z.infer<typeof selectionSchema> & {
  start(arm: LiveArm, signal: AbortSignal, timeoutMs: number): Promise<Relay>;
};

type HostedDependencies = {
  createRuntime?: typeof ModelRuntime.create;
  authorize?: typeof codexModelAuth;
  request?: (url: string, init: RequestInit) => Promise<Response>;
};

/** Verify catalog and sign-in without inference and reserve each authorized arm at most once. */
export async function preparePaseoHostedModel(
  selection: ResolvedModel,
  signal: AbortSignal,
  dependencies: HostedDependencies = {},
): Promise<PreparedPaseoHostedModel> {
  const parsed = selectionSchema.safeParse(selection);
  if (selection.alias !== 'smol' || !parsed.success)
    throw new Error(
      'Hosted comparison requires @smol configured as openai-codex/gpt-6-luna at high reasoning.',
    );
  const startRelay = await prepareRoutineHostedRelay(signal, dependencies);
  const started = new Set<LiveArm>();
  return {
    ...parsed.data,
    async start(arm, armSignal, timeoutMs) {
      if (!(['A', 'B', 'C'] as const).includes(arm) || started.has(arm))
        throw new Error('This hosted comparison arm is unavailable or already attempted.');
      AbortSignal.any([signal, armSignal]).throwIfAborted();
      started.add(arm);
      return startRelay(armSignal, timeoutMs);
    },
  };
}

/** Prepare the shared credential-isolated transport for the default hosted Agent Evals. */
export async function prepareRoutineHostedRelay(
  signal: AbortSignal,
  dependencies: HostedDependencies = {},
): Promise<StartHostedEvaluationRelay> {
  const selected = { provider, ...LUNA_EVALUATION } as const;
  signal.throwIfAborted();
  const runtime = await (dependencies.createRuntime ?? ModelRuntime.create)({
    modelsPath: null,
    refreshOnCreate: false,
  });
  const catalog = runtime.getModel(selected.provider, selected.model);
  if (
    !catalog?.reasoning ||
    catalog.thinkingLevelMap?.high !== 'high' ||
    !matchesPaseoHostedModel(catalog, selected)
  )
    throw new Error(
      'The pinned native Pi catalog cannot run the selected hosted model at high reasoning.',
    );
  assertOfficialEndpoint(provider, baseUrl);

  let headers: Headers;
  try {
    const { auth } = await (dependencies.authorize ?? codexModelAuth)(provider, signal);
    const token = auth.apiKey;
    if (!token) throw new Error('Hosted authorization was empty.');
    const jwtPayload = token.split('.')[1] ?? '';
    const account = accountSchema.parse(
      JSON.parse(Buffer.from(jwtPayload, 'base64url').toString()),
    );
    headers = new Headers({
      authorization: `Bearer ${token}`,
      'chatgpt-account-id': account[accountClaim].chatgpt_account_id,
      'content-type': 'application/json',
      'openai-beta': 'responses=experimental',
      originator: 'pi',
      accept: 'text/event-stream',
    });
  } catch {
    signal.throwIfAborted();
    throw new Error('Hosted evaluation requires a valid Codex ChatGPT subscription sign-in.');
  }

  return (attemptSignal, timeoutMs) => {
    const deadline = AbortSignal.any([
      signal,
      attemptSignal,
      AbortSignal.timeout(Math.ceil(timeoutMs)),
    ]);
    deadline.throwIfAborted();
    return startRelay(selected, headers, deadline, dependencies.request ?? fetch);
  };
}

async function readPayload(request: IncomingMessage) {
  if (request.headers['content-encoding'] !== undefined) throw new Error('Invalid encoding.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxRequestBytes) throw new Error('Evaluation request too large.');
    chunks.push(bytes);
  }
  return payloadSchema.parse(JSON.parse(Buffer.concat(chunks, size).toString()));
}

async function startRelay(
  selected: z.infer<typeof selectionSchema>,
  headers: Headers,
  deadline: AbortSignal,
  send: NonNullable<HostedDependencies['request']>,
): Promise<Relay> {
  const capability = randomBytes(32).toString('hex');
  const closing = new AbortController();
  const lifetime = AbortSignal.any([deadline, closing.signal]);
  let requests = 0;
  let active = 0;
  let failure: string | undefined;
  const server = createServer(async (request, response) => {
    if (
      request.method !== 'POST' ||
      request.url !== responsesPath ||
      request.headers.authorization !== `Bearer ${capability}`
    ) {
      response.writeHead(404).end();
      return;
    }
    if (lifetime.aborted || requests >= maxRequestsPerArm || active >= maxActiveRequests) {
      response.writeHead(429).end('Hosted evaluation budget unavailable.');
      return;
    }
    requests++;
    active++;
    const disconnected = new AbortController();
    response.once('close', () => {
      if (!response.writableFinished) disconnected.abort();
    });
    const signal = AbortSignal.any([lifetime, disconnected.signal]);
    try {
      let body: Awaited<ReturnType<typeof readPayload>>;
      try {
        body = await readPayload(request);
      } catch {
        failure = 'Hosted evaluation relay rejected the request format.';
        response.writeHead(400).end('Hosted evaluation payload rejected.');
        return;
      }
      signal.throwIfAborted();
      const provider = await send(`${baseUrl}${responsesPath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: signal as NonNullable<Parameters<typeof fetch>[1]>['signal'],
        redirect: 'error',
      });
      // > The pinned native Pi adapter validates the Responses event stream even
      // > when the successful provider response omits the standard SSE media type.
      if (!provider.ok || !provider.body) {
        failure = `Hosted provider did not return an evaluation stream (HTTP ${provider.status}).`;
        await provider.body?.cancel();
        response
          .writeHead(502)
          .end(`Hosted provider did not return an evaluation stream (${provider.status}).`);
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      let received = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          if (received > maxResponseBytes)
            callback(new Error('Hosted evaluation stream too large.'));
          else callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(provider.body), limit, response, { signal });
    } catch {
      if (!signal.aborted)
        failure = 'Hosted evaluation relay could not complete its provider request.';
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end('Hosted evaluation stream failed.');
    } finally {
      active--;
    }
  });
  const listening = once(server, 'listening', { signal: lifetime });
  let stopped: Promise<void> | undefined;
  const close = () => {
    if (stopped) return stopped;
    stopped = new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    closing.abort();
    return stopped;
  };
  // > Closing the listener also releases a client that stopped sending a request body.
  lifetime.addEventListener('abort', () => void close(), { once: true });
  server.listen(0, '127.0.0.1');
  try {
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing evaluation listener.');
    return {
      model: { ...selected, endpoint: `http://127.0.0.1:${address.port}`, capability },
      failure: () =>
        failure ?? (requests === 0 ? 'No model request entered the hosted relay.' : undefined),
      close,
    };
  } catch {
    await close();
    deadline.throwIfAborted();
    throw new Error('Could not start the disposable hosted evaluation relay.');
  }
}
