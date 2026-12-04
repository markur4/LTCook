import { z } from 'zod';
import { modelTag } from './summarization-grader.js';
import { ollamaEndpoint } from '../integrations/ollama.js';
import { createOllamaDeviceCatalog } from '../integrations/ollama-devices.js';

const runningModels = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      digest: z.string(),
      size_vram: z.number(),
      context_length: z.number().optional(),
    }),
  ),
});

/** Load the selected local model without evaluating a prompt before admitting routine GPU work. */
export async function residentGpuModel(
  endpoint: string,
  model: string,
  signal: AbortSignal,
  contextWindow?: number,
  deviceCatalog = createOllamaDeviceCatalog(endpoint),
  prepare?: (endpoint: string, model: string, signal: AbortSignal) => Promise<void>,
): Promise<string | undefined> {
  const expectedTag = modelTag(model);
  const request = async (route: string, timeout: number, body?: object): Promise<unknown> => {
    const response = await fetch(`${ollamaEndpoint(endpoint).origin}${route}`, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) as NonNullable<
        Parameters<typeof fetch>[1]
      >['signal'],
      ...(body && {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    return response.ok ? response.json() : undefined;
  };
  const resident = async () => {
    const result = runningModels.safeParse(await request('/api/ps', 5000));
    if (!result.success) return;
    return result.data.models.find(
      (entry) =>
        modelTag(entry.name) === expectedTag &&
        entry.size_vram > 0 &&
        (contextWindow === undefined || (entry.context_length ?? 0) >= contextWindow),
    )?.digest;
  };
  const inspectModel = async () => {
    const show = z
      .object({
        modelfile: z.string().optional(),
        remote_host: z.string().nullish(),
        remote_model: z.string().nullish(),
      })
      .safeParse(await request('/api/show', 5000, { model }));
    if (!show.success || show.data.remote_host || show.data.remote_model) return false;
    return (
      contextWindow === undefined ||
      new RegExp(`^\\s*PARAMETER\\s+num_ctx\\s+${contextWindow}\\s*$`, 'm').test(
        show.data.modelfile ?? '',
      )
    );
  };
  try {
    const running = await resident();
    if (running) return (await inspectModel()) ? running : undefined;
    const catalog = await deviceCatalog();
    signal.throwIfAborted();
    if (!catalog.devices.length) return;
    await prepare?.(endpoint, model, signal);
    const installed = z
      .object({ models: z.array(z.object({ name: z.string() })) })
      .safeParse(await request('/api/tags', 5000));
    if (
      !installed.success ||
      !installed.data.models.some(({ name }) => modelTag(name) === expectedTag)
    )
      return;
    if (!(await inspectModel())) return;
    await request('/api/generate', 30_000, {
      model,
      prompt: '',
      stream: false,
      ...(contextWindow && { options: { num_ctx: contextWindow } }),
    });
    return await resident();
  } catch {
    signal.throwIfAborted();
    return;
  }
}
