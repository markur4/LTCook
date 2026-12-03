import path from 'node:path';
import { assertOfficialEndpoint, isOpenAiProvider } from '../../integrations/codex-auth.js';
import { resolveModel } from '../../models/aliases.js';
import type {
  AuditMode,
  AuditModel,
  AuditProviderBoundary,
  AuditSessionIdentity,
} from '@ltcook/inspection-contracts/instruction-audit';
import { openServiceModelRuntime } from '../workspace-metadata-inference.js';
import { instructionHash } from './inventory.js';

export interface AuditInferenceLimits {
  inputTokens: number;
  outputTokens: number;
}

export interface AuditCompletion {
  systemPrompt: string;
  userPrompt: string;
}

export interface AuditUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface PreparedAuditModel {
  identity: string;
  label: string;
  local: boolean;
  inputCeiling?: number;
  boundary: Omit<AuditProviderBoundary, 'revision' | 'sources' | 'session'>;
  complete(
    request: AuditCompletion,
    signal: AbortSignal,
    limits: AuditInferenceLimits,
  ): Promise<{ output: unknown; usage?: AuditUsage }>;
}

export function auditProviderBoundary(
  model: PreparedAuditModel,
  workspaceId: string,
  workspaceIdentity: string,
  mode: AuditMode,
  sources: string[],
  session?: AuditSessionIdentity,
): AuditProviderBoundary {
  const basis = [workspaceId, workspaceIdentity, mode, model.boundary, [...sources].sort()];
  const revision = instructionHash(JSON.stringify(session ? [...basis, session] : basis));
  return { revision, ...model.boundary, sources, ...(session && { session }) };
}

function endpointBoundary(value: string) {
  const endpoint = new URL(value);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw new Error(
      'Audit inference requires an endpoint without credentials or query parameters.',
    );
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:'))
    throw new Error('Remote audit inference requires an HTTPS endpoint.');
  return { local, endpoint: endpoint.href.replace(/\/$/, '') };
}

export async function prepareAuditModel(
  preference: AuditModel,
  environment: NodeJS.ProcessEnv,
): Promise<PreparedAuditModel> {
  const selection = resolveModel(preference.model, environment, {
    sessionReasoning: preference.reasoning,
  });
  const authDir = environment.LTCOOK_PI_AUTH_DIR;
  if (!authDir || !path.isAbsolute(authDir))
    throw new Error('The shared Pi auth directory is unavailable.');
  const nativePath = path.join(authDir, 'models.json');
  const pi = await openServiceModelRuntime({
    authPath: path.join(authDir, 'auth.json'),
    nativePath,
    modelsPath: environment.LTCOOK_PI_MODELS_PATH || nativePath,
    selection,
  });
  const model = pi.getModel(selection.provider, selection.model);
  if (!model) throw new Error('The selected audit model is unavailable in Pi.');
  if (isOpenAiProvider(selection.provider))
    assertOfficialEndpoint(selection.provider, model.baseUrl);
  const { local, endpoint } = endpointBoundary(model.baseUrl);
  const authorized = new URL(endpoint);
  const fetchOnBoundary = ((
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const destination = new URL(
      typeof input === 'string' || input instanceof URL ? input : input.url,
    );
    const prefix = authorized.pathname.replace(/\/$/, '');
    if (
      destination.origin !== authorized.origin ||
      (destination.pathname !== prefix && !destination.pathname.startsWith(prefix + '/'))
    )
      throw new Error('The audit provider attempted a request outside its authorized endpoint.');
    return fetch(input, { ...init, redirect: 'error' });
  }) as typeof fetch;
  const boundary = {
    provider: selection.provider,
    endpoint,
    dataHandling: local ? 'Loopback provider' : 'Hosted provider',
  };
  return {
    identity: instructionHash(JSON.stringify([selection, boundary])),
    label: `${selection.provider}/${selection.model} · ${preference.reasoning}`,
    boundary,
    local,
    inputCeiling: model.contextWindow,
    async complete({ systemPrompt, userPrompt }, signal, limits) {
      // > Count UTF-8 bytes conservatively and reserve space for the provider envelope.
      const inputBound = Math.min(limits.inputTokens, model.contextWindow);
      if (Buffer.byteLength(systemPrompt) + Buffer.byteLength(userPrompt) + 512 > inputBound)
        throw new Error('An audit comparison exceeded the selected model input limit.');
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      bounded.throwIfAborted();
      const result = await pi
        .complete(
          model,
          {
            systemPrompt,
            messages: [{ role: 'user', content: userPrompt, timestamp: Date.now() }],
            tools: [],
          },
          {
            signal: bounded,
            reasoningEffort: preference.reasoning,
            maxTokens: Math.min(limits.outputTokens, model.maxTokens),
            maxRetries: 0,
            cacheRetention: 'none',
            transport: 'sse',
            fetch: fetchOnBoundary,
            toolChoice: 'none',
          },
        )
        .catch(() => {
          bounded.throwIfAborted();
          throw new Error('The selected audit provider could not complete the request.');
        });
      bounded.throwIfAborted();
      if (result.stopReason !== 'stop')
        throw new Error('The selected audit provider returned an incomplete result.');
      const output = result.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('');
      return {
        output,
        usage: { inputTokens: result.usage.input, outputTokens: result.usage.output },
      };
    },
  };
}
