import path from 'node:path';
import { spawn } from 'node:child_process';
import { localInferencePolicy, requireLocalInference } from './local-inference.js';
import { ollamaEndpoint } from './ollama.js';

type Acquisition = {
  controller: AbortController;
  completion: Promise<void>;
  callers: number;
};

async function runPreparation(endpoint: string, model: string, signal: AbortSignal): Promise<void> {
  const resolved = process.env.LTCOOK_INTERNAL_LOCAL_INFERENCE;
  if (resolved || process.env.LTCOOK_LOCAL_INFERENCE === 'off')
    requireLocalInference(localInferencePolicy());
  const deployment = process.env.LTCOOK_DEPLOYMENT_DIR ?? '';
  const python =
    process.env.LTCOOK_PYTHON ??
    (process.env.VIRTUAL_ENV
      ? path.join(
          process.env.VIRTUAL_ENV,
          process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
        )
      : 'python3');
  signal.throwIfAborted();

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      python,
      ['-m', 'ltcook_distr.payload.app_lifecycle.prepare_ollama', deployment, endpoint, model],
      {
        env: process.env,
        signal: signal as NonNullable<Parameters<typeof spawn>[2]>['signal'],
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    child.stdout.on('data', (data: Buffer) => process.stderr.write(data));
    let error = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data: string) => {
      error = (error + data).slice(-2000);
    });
    child.once('error', reject);
    child.once('close', (status) => {
      if (status === 0) resolve();
      else reject(new Error(error.trim() || 'Ollama model preparation failed.'));
    });
  });
}

/** Share an in-flight preparation without binding it to one caller's lifetime. */
export function createOllamaModelPreparation(prepare = runPreparation) {
  const acquisitions = new Map<string, Acquisition>();
  return async (endpoint: string, model: string, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    const url = ollamaEndpoint(endpoint);
    const origin = url.protocol + '//' + url.hostname + ':' + (url.port || '80');
    const tag = model.trim();
    const canonical = tag.split('/').at(-1)?.includes(':') ? tag : tag + ':latest';
    const key = JSON.stringify([origin, canonical]);
    let acquisition = acquisitions.get(key);
    if (!acquisition) {
      const controller = new AbortController();
      const completion = prepare(origin, canonical, controller.signal).finally(() => {
        if (acquisitions.get(key)?.controller === controller) acquisitions.delete(key);
      });
      acquisition = { controller, completion, callers: 0 };
      acquisitions.set(key, acquisition);
    }
    const current = acquisition;
    current.callers++;
    let abort: (() => void) | undefined;
    try {
      await Promise.race([
        current.completion,
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
      current.callers--;
      if (current.callers === 0 && signal.aborted) {
        if (acquisitions.get(key) === current) acquisitions.delete(key);
        current.controller.abort(signal.reason);
      }
    }
  };
}

export const prepareOllamaModel = createOllamaModelPreparation();
