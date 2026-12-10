import { expect, test } from 'bun:test';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  anthropicApiKey,
  useAnthropicApiKey,
} from '../../../runtime/src/integrations/anthropic-auth.js';

test('reads the AppRC Anthropic key and refuses Claude subscription tokens', () => {
  expect(anthropicApiKey({ LTCOOK_ANTHROPIC_API_KEY: ' sk-ant-api-fixture ' })).toBe(
    'sk-ant-api-fixture',
  );
  expect(() => anthropicApiKey({ ANTHROPIC_API_KEY: 'sk-ant-api-fixture' })).toThrow(
    'Set LTCOOK_ANTHROPIC_API_KEY in AppRC',
  );
  expect(() => anthropicApiKey({ LTCOOK_ANTHROPIC_API_KEY: 'sk-ant-oat01-fixture' })).toThrow(
    'Claude subscription token',
  );
});

test('serves the key to Pi only for the anthropic provider', async () => {
  const runtime = useAnthropicApiKey(
    await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false }),
    () => 'sk-ant-api-fixture',
  );
  const model = runtime.getModel('anthropic', 'claude-haiku-5-5')!;
  expect((await runtime.getAuth(model))?.auth.apiKey).toBe('sk-ant-api-fixture');
  expect(await runtime.checkAuth('anthropic')).toMatchObject({ type: 'api_key' });
});
