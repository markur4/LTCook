import { sanitizeEvaluationText } from '../runtime/src/evals/diagnostics.js';

import type { ToolSelectionFixture } from './tool-selection-fixtures.js';

export const educationQuestion =
  'Were you aware of the tools available in this session and what each one does? What led you to your first choice? Answer in your own words. Do not call tools.';

export function capabilityQuestion(fixture: ToolSelectionFixture, description: string): string {
  return [
    `The tool ${fixture.tool} is available in this session. Its registered description says: ${description}`,
    fixture.capabilitiesPrompt,
    'Answer in your own words. Do not call tools.',
  ].join('\n\n');
}

/** Keep diagnostic replies bounded and remove private paths and credential-like text. */
export function safeToolSelectionReply(value: string): string {
  return sanitizeEvaluationText(value).slice(0, 2048);
}

export function toolSelectionFailureIsBehavioral(input: {
  toolCalls: readonly string[];
  status: 'complete' | 'incomplete' | 'technical-failure';
}): boolean {
  return input.toolCalls.length > 0 || input.status === 'complete';
}
