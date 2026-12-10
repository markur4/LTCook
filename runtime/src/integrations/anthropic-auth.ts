/** Anthropic API credentials for LTCook's own model requests. */
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

export const ANTHROPIC_KEY_SETTING = 'LTCOOK_ANTHROPIC_API_KEY';

// > Claude subscription OAuth tokens are for Anthropic's own applications. LTCook's Pi
// > requests use an Anthropic Console API key instead.
const subscriptionToken = /^sk-ant-oat/;

export function anthropicApiKey(environment: NodeJS.ProcessEnv = process.env): string {
  const key = environment[ANTHROPIC_KEY_SETTING]?.trim();
  if (!key)
    throw new Error(`Set ${ANTHROPIC_KEY_SETTING} in AppRC to use Anthropic models in LTCook.`);
  if (subscriptionToken.test(key))
    throw new Error(
      `${ANTHROPIC_KEY_SETTING} holds a Claude subscription token. Use an Anthropic Console API key.`,
    );
  return key;
}

/** Serve the AppRC Anthropic key to Pi and leave its other providers unchanged. */
export function useAnthropicApiKey(
  runtime: ModelRuntime,
  key: () => string = anthropicApiKey,
): ModelRuntime {
  const source = `AppRC ${ANTHROPIC_KEY_SETTING}`;
  const checkAuth = runtime.checkAuth.bind(runtime);
  runtime.checkAuth = async (provider, options) => {
    if (provider !== 'anthropic') return checkAuth(provider, options);
    key();
    return { source, type: 'api_key' };
  };
  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = (model, options) => {
    const provider = typeof model === 'string' ? model : model.provider;
    if (provider !== 'anthropic')
      return typeof model === 'string' ? getAuth(model, options) : getAuth(model, options);
    return Promise.resolve({ auth: { apiKey: key() }, source });
  };
  return runtime;
}
