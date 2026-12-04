import { z } from 'zod';

const mode = z.enum(['auto', 'on', 'off']);
const policySchema = z.strictObject({
  requested: mode,
  enabled: z.boolean(),
  source: z.string(),
  reason: z.string(),
});

export type LocalInferencePolicy = z.infer<typeof policySchema>;
type Environment = Record<string, string | undefined>;

export function localInferencePolicy(environment: Environment = process.env): LocalInferencePolicy {
  const serialized = environment.LTCOOK_INTERNAL_LOCAL_INFERENCE;
  if (serialized) return policySchema.parse(JSON.parse(serialized));

  const requested = mode.parse(environment.LTCOOK_LOCAL_INFERENCE ?? 'auto');
  return {
    requested,
    enabled: requested === 'on',
    source: 'environment',
    reason: requested === 'auto' ? 'No host policy was resolved.' : 'Explicit environment setting.',
  };
}

export function requireLocalInference(policy = localInferencePolicy()): void {
  if (!policy.enabled)
    throw new Error(
      'Local LLM inference is disabled. Set LTCOOK_LOCAL_INFERENCE=on and restart LTCook to enable it.',
    );
}
