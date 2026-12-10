import { expect, test } from 'bun:test';
import { providerInferenceFailure } from '../../../runtime/src/services/inference-recovery.js';

const correction = { authentication: 'Fix authentication.', model: 'Fix the model.' };

test('an empty Anthropic credit balance blocks inference instead of retrying', () => {
  const failure = providerInferenceFailure(
    correction,
    400,
    'Your credit balance is too low to access the Anthropic API.',
  );
  expect(failure.kind).toBe('authentication');
  expect(failure.message).toContain('no credits left');
});

test('an unrecognized 400 stays transient', () => {
  expect(providerInferenceFailure(correction, 400, 'Overloaded.').kind).toBe('transient');
});
