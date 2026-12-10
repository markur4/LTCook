import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { anthropicApiKey } from '../integrations/anthropic-auth.js';
import type { ResolvedModel } from '../models/aliases.js';
import type { PaseoComparisonArm } from './contracts.js';
import { HOSTED_EVALUATION } from './setup.js';

const provider = HOSTED_EVALUATION.provider;
const api = 'anthropic-messages';
const baseUrl = 'https://api.anthropic.com';
const messagesPath = '/v1/messages';
const defaultApiVersion = '2023-06-01';
const maxRequestBytes = 2 * 1024 * 1024;
const maxResponseBytes = 16 * 1024 * 1024;
const maxRequestsPerArm = 64;
const maxActiveRequests = 8;

const selectionSchema = z.object({
  provider: z.literal(provider),
  model: z.literal(HOSTED_EVALUATION.model),
  reasoning: z.literal(HOSTED_EVALUATION.reasoning),
});
const relayModelSchema = selectionSchema.extend({
  endpoint: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{1,5}$/),
  capability: z.string().regex(/^[0-9a-f]{64}$/),
});
export type PaseoHostedModel = z.infer<typeof relayModelSchema>;

// > Request fields that would reach beyond the pinned model, its price tier, or local tools.
const forbiddenFields = [
  'fallbacks',
  'speed',
  'service_tier',
  'inference_geo',
  'mcp_servers',
  'container',
  'context_management',
] as const;
// > Anthropic server tools and MCP toolsets carry dated or named types; Pi's own tools do not.
const serverToolType = /(?:_\d{8}$|^mcp_toolset$)/;
const headerValue = /^[A-Za-z0-9._,-]{1,512}$/;

const payloadSchema = z
  .looseObject({
    model: selectionSchema.shape.model,
    stream: z.literal(true),
    max_tokens: z.number().int().positive(),
    messages: z.array(z.looseObject({ role: z.string() })).min(1),
    thinking: z.looseObject({ type: z.literal('adaptive') }),
    tools: z.array(z.looseObject({ name: z.string(), type: z.string().optional() })).optional(),
  })
  .superRefine((payload, context) => {
    for (const field of forbiddenFields)
      if (field in payload)
        context.addIssue({ code: 'custom', message: `${field} is not allowed` });
    if (containsServerTool(payload))
      context.addIssue({ code: 'custom', message: 'Server tools are not allowed' });
    if (anthropicRequestEffort(payload) !== HOSTED_EVALUATION.reasoning)
      context.addIssue({ code: 'custom', message: 'Unexpected reasoning effort' });
  });

function containsServerTool(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsServerTool);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, entry]) =>
    key === 'type' && typeof entry === 'string'
      ? serverToolType.test(entry)
      : containsServerTool(entry),
  );
}

function effortOf(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('output_config' in value)) return;
  const config = value.output_config;
  if (!config || typeof config !== 'object' || !('effort' in config)) return;
  return typeof config.effort === 'string' ? config.effort : undefined;
}

/**
 * Read the effort an Anthropic Messages request asks for.
 *
 * Pi's current Claude models carry effort as empty system messages before each reply; the last
 * one sets the level for this request. Otherwise the top-level output configuration applies.
 */
export function anthropicRequestEffort(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return;
  if (
    'thinking' in payload &&
    payload.thinking &&
    typeof payload.thinking === 'object' &&
    'type' in payload.thinking &&
    payload.thinking.type === 'disabled'
  )
    return 'none';
  const messages = 'messages' in payload && Array.isArray(payload.messages) ? payload.messages : [];
  const marker = messages.findLast(
    (message: unknown) =>
      !!message &&
      typeof message === 'object' &&
      'role' in message &&
      message.role === 'system' &&
      effortOf(message) !== undefined,
  );
  return effortOf(marker) ?? effortOf(payload);
}

// > Pi needs a credential to build an Anthropic request. This marker never leaves the process:
// > the fetch adapter replaces it with the relay capability.
const localPiAuthMarker = 'ltcook-evaluation-relay';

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

/** Pi observes Anthropic's message_start event before it normalizes the assistant message. */
export function matchesPaseoHostedResponse(
  event: unknown,
  selected: Pick<PaseoHostedModel, 'model'>,
): boolean | undefined {
  if (!event || typeof event !== 'object' || !('type' in event) || !('message' in event)) return;
  if (event.type !== 'message_start') return;
  const { message } = event;
  if (
    message &&
    typeof message === 'object' &&
    'model' in message &&
    typeof message.model === 'string' &&
    message.model
  )
    return message.model === selected.model;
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
    const target = new URL(String(url instanceof Request ? url.url : url));
    if (
      target.origin !== baseUrl ||
      target.pathname !== messagesPath ||
      (request?.method ?? 'GET') !== 'POST'
    )
      throw new Error('Hosted evaluation transport pin violation.');
    const original = new Headers(request?.headers);
    if (original.get('content-encoding'))
      throw new Error('Unsupported hosted evaluation request encoding.');
    const headers = new Headers({
      'x-api-key': model.capability,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    });
    for (const name of ['anthropic-version', 'anthropic-beta']) {
      const value = original.get(name);
      if (value) headers.set(name, value);
    }
    return fetch(`${model.endpoint}${messagesPath}${target.search}`, {
      method: 'POST',
      headers,
      body: request?.body ?? null,
      ...(request?.signal ? { signal: request.signal } : {}),
      redirect: 'error',
    });
  }) satisfies (url: unknown, request?: RequestInit) => Promise<Response>;

  const transport = {
    cacheRetention: 'none',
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
    return stream(requested, context, {
      ...options,
      ...transport,
      onProviderStreamEvent: checkResponse(options?.onProviderStreamEvent),
    } as typeof options);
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
  apiKey?: () => string;
  request?: (url: string, init: RequestInit) => Promise<Response>;
};

/** Verify catalog and credential without inference and reserve each authorized arm at most once. */
export async function preparePaseoHostedModel(
  selection: ResolvedModel,
  signal: AbortSignal,
  dependencies: HostedDependencies = {},
): Promise<PreparedPaseoHostedModel> {
  const parsed = selectionSchema.safeParse(selection);
  if (selection.alias !== 'smol' || !parsed.success)
    throw new Error(
      `Hosted comparison requires @smol configured as ${provider}/${HOSTED_EVALUATION.model} at ${HOSTED_EVALUATION.reasoning} reasoning.`,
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
  const selected = HOSTED_EVALUATION;
  signal.throwIfAborted();
  const runtime = await (dependencies.createRuntime ?? ModelRuntime.create)({
    modelsPath: null,
    refreshOnCreate: false,
  });
  const catalog = runtime.getModel(selected.provider, selected.model);
  if (
    !catalog?.reasoning ||
    catalog.thinkingLevelMap?.high === null ||
    !matchesPaseoHostedModel(catalog, selected)
  )
    throw new Error(
      'The pinned native Pi catalog cannot run the selected hosted model at high reasoning.',
    );
  const key = (dependencies.apiKey ?? anthropicApiKey)();
  const credentials = { 'x-api-key': key };

  return (attemptSignal, timeoutMs) => {
    const deadline = AbortSignal.any([
      signal,
      attemptSignal,
      AbortSignal.timeout(Math.ceil(timeoutMs)),
    ]);
    deadline.throwIfAborted();
    return startRelay(selected, credentials, deadline, dependencies.request ?? fetch);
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
  credentials: { 'x-api-key': string },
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
    const target = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (
      request.method !== 'POST' ||
      target.pathname !== messagesPath ||
      (target.search !== '' && target.search !== '?beta=true') ||
      request.headers['x-api-key'] !== capability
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
      const version = request.headers['anthropic-version'];
      const beta = request.headers['anthropic-beta'];
      if (
        (version !== undefined && (typeof version !== 'string' || !headerValue.test(version))) ||
        (beta !== undefined && (typeof beta !== 'string' || !headerValue.test(beta)))
      ) {
        failure = 'Hosted evaluation relay rejected the request headers.';
        response.writeHead(400).end('Hosted evaluation payload rejected.');
        return;
      }
      signal.throwIfAborted();
      const provider = await send(`${baseUrl}${messagesPath}${target.search}`, {
        method: 'POST',
        headers: {
          ...credentials,
          'anthropic-version': typeof version === 'string' ? version : defaultApiVersion,
          ...(typeof beta === 'string' ? { 'anthropic-beta': beta } : {}),
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal: signal as NonNullable<Parameters<typeof fetch>[1]>['signal'],
        redirect: 'error',
      });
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
