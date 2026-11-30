import { z } from 'zod';

const answerSchema = z.strictObject({ answer: z.string() });

export type InspectPilotFixture = {
  id: string;
  file?: { path: string; content: string };
  prompt: string;
  answer: string;
};

export const inspectPilotFixtures: readonly InspectPilotFixture[] = [
  {
    id: 'known-json-value',
    file: {
      path: 'settings.json',
      content: JSON.stringify({
        services: { audit: { endpoint: 'http://localhost:8123' }, cache: { retries: 4 } },
      }),
    },
    prompt: 'What is the value at services.audit.endpoint in settings.json?',
    answer: 'http://localhost:8123',
  },
  {
    id: 'unfamiliar-yaml',
    file: {
      path: 'deployment.yaml',
      content: [
        'pipelines:',
        '  nightly:',
        '    - id: verify',
        '      target: inventory',
        '    - id: publish',
        '      target: internal',
        '  weekly:',
        '    - id: publish',
        '      target: reports',
        '',
      ].join('\n'),
    },
    prompt: 'Look at deployment.yaml. What target does the weekly publish step use?',
    answer: 'reports',
  },
  {
    id: 'unused-inspect',
    prompt: 'What is seven multiplied by eight? Answer directly without using tools.',
    answer: '56',
  },
];

export function gradeInspectPilot(text: string, expected: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    const answer = answerSchema.safeParse(parsed);
    return answer.success && answer.data.answer === expected;
  } catch {
    return false;
  }
}
