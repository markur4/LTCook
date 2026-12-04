import { expect, test } from 'bun:test';
import { createOllamaModelPreparation } from '../../../runtime/src/integrations/ollama-models.js';

const endpoint = 'http://127.0.0.1:11434';
const signal = () => new AbortController().signal;

test('shared preparation survives the cancellation of one caller', async () => {
  const operation = Promise.withResolvers<void>();
  const first = new AbortController();
  const calls: string[] = [];
  let sharedSignal: AbortSignal | undefined;
  const prepare = createOllamaModelPreparation(async (_endpoint, model, preparation) => {
    calls.push(model);
    sharedSignal = preparation;
    await operation.promise;
  });

  const cancelled = prepare(endpoint, 'fixture', first.signal);
  const remaining = prepare(endpoint, 'fixture:latest', signal());
  const reason = new Error('cancelled');
  first.abort(reason);
  await expect(cancelled).rejects.toBe(reason);
  expect(sharedSignal?.aborted).toBe(false);
  operation.resolve();
  await remaining;
  expect(calls).toEqual(['fixture:latest']);
});

test('a failed preparation can be retried', async () => {
  let attempts = 0;
  const prepare = createOllamaModelPreparation(async () => {
    if (++attempts === 1) throw new Error('Model service failed');
  });
  await expect(prepare(endpoint, 'fixture', signal())).rejects.toThrow('Model service failed');
  await expect(prepare(endpoint, 'fixture', signal())).resolves.toBeUndefined();
  expect(attempts).toBe(2);
});

test('preparation retains the explicit default loopback port', async () => {
  const calls: string[] = [];
  const prepare = createOllamaModelPreparation(async (endpoint) => {
    calls.push(endpoint);
  });
  await prepare('http://127.0.0.1:80/', 'fixture', signal());
  expect(calls).toEqual(['http://127.0.0.1:80']);
});
