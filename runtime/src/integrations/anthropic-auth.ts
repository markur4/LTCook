/** Anthropic API credentials for LTCook's own model requests. */

// > Claude subscription OAuth tokens are for Anthropic's own applications. LTCook's Pi
// > requests use an Anthropic Console API key instead.
const subscriptionToken = /^sk-ant-oat/;

export function anthropicApiKey(environment: NodeJS.ProcessEnv = process.env): string {
  const key = environment.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new Error('Set ANTHROPIC_API_KEY in AppRC to use Anthropic models in LTCook.');
  if (subscriptionToken.test(key))
    throw new Error(
      'ANTHROPIC_API_KEY holds a Claude subscription token. Use an Anthropic Console API key.',
    );
  return key;
}
