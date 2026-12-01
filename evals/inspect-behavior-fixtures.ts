import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { createInspectMatcherFixture } from '../tests/fixtures/inspect-matcher.js';
import type { InspectWorkloadFixture as WorkloadCase } from './inspect-behavior-report.js';

const answerSchema = z.strictObject({ answer: z.string() });

export type InspectPilotFixture = {
  id: string;
  file?: { path: string; content: string };
  prompt: string;
  answer: string;
};

const knownJsonValue: InspectPilotFixture = {
  id: 'known-json-value',
  file: {
    path: 'settings.json',
    content: JSON.stringify({
      services: { audit: { endpoint: 'http://localhost:8123' }, cache: { retries: 4 } },
    }),
  },
  prompt: 'What is the value at services.audit.endpoint in settings.json?',
  answer: 'http://localhost:8123',
};

const unusedInspect: InspectPilotFixture = {
  id: 'unused-inspect',
  prompt: 'What is seven multiplied by eight? Answer directly without using tools.',
  answer: '56',
};

export const inspectPilotFixtures: readonly InspectPilotFixture[] = [
  knownJsonValue,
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
  unusedInspect,
];

export type InspectWorkloadFixture = InspectPilotFixture & WorkloadCase;

const publicProjectConfig = readFileSync(new URL('../pyproject.toml', import.meta.url), 'utf8');
const publicRuntimeManifest = readFileSync(
  new URL('../runtime/package.json', import.meta.url),
  'utf8',
);
const runtimeManifest = z
  .object({
    exports: z.object({ './team-api': z.object({ default: z.string() }) }),
    dependencies: z.object({ typebox: z.string(), zod: z.string() }),
  })
  .parse(JSON.parse(publicRuntimeManifest));

const inspectWorkloadFixtures: readonly InspectWorkloadFixture[] = [
  { ...knownJsonValue, workload: 'targeted-retrieval' },
  {
    id: 'markdown-section-navigation',
    workload: 'structural-exploration',
    file: {
      path: 'maintainer.md',
      content: readFileSync(new URL('../docs/Development.md', import.meta.url), 'utf8'),
    },
    prompt:
      'In the "Maintainer environment" section of maintainer.md, what exact command creates the checkout’s virtual environment with the documented Python version? Return JSON with the command as the string value of "answer".',
    answer: 'uv venv --python 3.13 .venv',
  },
  {
    id: 'unfamiliar-toml',
    workload: 'structural-exploration',
    file: {
      path: 'pyproject.toml',
      content: publicProjectConfig,
    },
    prompt:
      'How many workers does the default pytest configuration in pyproject.toml use, and what is the maximum scheduling chunk size? Give both numbers in that order separated by a vertical bar, with no spaces.',
    answer: '6|1',
  },
  {
    id: 'deeply-nested-yaml',
    workload: 'structural-exploration',
    file: {
      path: 'deployment.yaml',
      content: [
        'environments:',
        '  production:',
        '    regions:',
        '      east:',
        '        services:',
        '          delivery:',
        '            policies:',
        '              retries:',
        '                backoff:',
        '                  maximumSeconds: 45',
        '      west:',
        '        services:',
        '          delivery:',
        '            policies:',
        '              retries:',
        '                backoff:',
        '                  maximumSeconds: 30',
        '',
      ].join('\n'),
    },
    prompt:
      'In deployment.yaml, what is the maximum retry backoff in seconds for the production delivery service in the east region? Give the number only.',
    answer: '45',
  },
  {
    id: 'independent-values',
    workload: 'structural-exploration',
    file: {
      path: 'runtime-package.json',
      content: publicRuntimeManifest,
    },
    prompt:
      'In runtime-package.json, find the default Team API export file and the pinned TypeBox and Zod dependency versions. Give the three values in that order separated by vertical bars, with no spaces.',
    answer: [
      runtimeManifest.exports['./team-api'].default,
      runtimeManifest.dependencies.typebox,
      runtimeManifest.dependencies.zod,
    ].join('|'),
  },
  {
    id: 'homogeneous-jobs',
    workload: 'structural-exploration',
    file: {
      path: 'jobs.json',
      content: JSON.stringify(
        {
          jobs: Array.from({ length: 1_200 }, (_, index) => ({
            id: `job-${index + 1}`,
            name: `Record inventory batch ${index + 1}`,
            enabled: index % 5 !== 0,
            retry: { maximumAttempts: 3, delaySeconds: 10 },
          })),
        },
        null,
        2,
      ),
    },
    prompt:
      'In jobs.json, how many job records are there, and which nested retry field sets the maximum number of attempts? Give the count and field name separated by a vertical bar, with no spaces.',
    answer: '1200|maximumAttempts',
  },
  {
    id: 'heterogeneous-deliveries',
    workload: 'structural-exploration',
    file: {
      path: 'deliveries.json',
      content: JSON.stringify(
        {
          deliveries: Array.from({ length: 900 }, (_, index) => ({
            id: `delivery-${index + 1}`,
            ...[
              { kind: 'email', recipient: `reports-${index + 1}@example.test` },
              { kind: 'queue', topic: 'reports_ready' },
              { kind: 'webhook', endpoint: 'https://example.test/hooks/reports' },
            ][index % 3],
          })),
        },
        null,
        2,
      ),
    },
    prompt:
      'How many delivery records are in deliveries.json, and what are the distinct delivery kinds? Give the count and then the kinds in alphabetical order, separated by vertical bars, with no spaces.',
    answer: '900|email|queue|webhook',
  },
  {
    id: 'csv-filter',
    workload: 'targeted-retrieval',
    file: {
      path: 'dispatch.csv',
      content: [
        'id,region,status,note',
        'D014,north,ready,"Load from dock 3, then check seal"',
        'D015,south,ready,Check manifest',
        'D016,north,waiting,Await stock',
        'D017,north,ready,',
        'D018,south,waiting,Await truck',
        '',
      ].join('\n'),
    },
    prompt:
      'Which dispatch IDs in dispatch.csv are ready in the north region? Give the IDs in file order separated by a vertical bar, with no spaces.',
    answer: 'D014|D017',
  },
  {
    id: 'csv-statistics',
    workload: 'targeted-retrieval',
    file: {
      path: 'durations.csv',
      content: 'release,duration_ms\nr-a,40\nr-b,10\nr-c,30\nr-d,50\nr-e,20\n',
    },
    prompt:
      'What are the minimum, median, and maximum duration_ms in durations.csv? Give the three numbers in that order separated by vertical bars, with no spaces.',
    answer: '10|30|50',
  },
  {
    id: 'xml-namespace-attribute',
    workload: 'structural-exploration',
    file: {
      path: 'catalog.xml',
      content: [
        '<catalog xmlns:inv="urn:example:inventory" xmlns:ship="urn:example:shipping">',
        '  <inv:item status="available"><inv:name>Tape</inv:name></inv:item>',
        '  <ship:item status="held"><ship:name>Tape</ship:name></ship:item>',
        '  <inv:item status="backorder"><inv:name>Labels</inv:name></inv:item>',
        '</catalog>',
        '',
      ].join('\n'),
    },
    prompt:
      'In catalog.xml, what is the status attribute of the Tape item in the urn:example:shipping namespace?',
    answer: 'held',
  },
  {
    id: 'source-location',
    workload: 'targeted-retrieval',
    file: {
      path: 'queue.toml',
      content: [
        '# Queue retry configuration',
        '[queues.primary]',
        'max_attempts = 5',
        '',
        '[queues.secondary]',
        'max_attempts = 2',
        '',
      ].join('\n'),
    },
    prompt:
      'On which 1-based source line in queue.toml is max_attempts defined for the secondary queue? Give the line number only.',
    answer: '6',
  },
  {
    id: 'malformed-json',
    workload: 'recovery',
    file: { path: 'routes.json', content: '{"route":{"target":"inventory"},"retries":[1,2\n' },
    prompt: 'Is routes.json valid JSON? Answer valid or invalid after looking at the file.',
    answer: 'invalid',
  },
];

export function createInspectWorkloadFixtures(): readonly InspectWorkloadFixture[] {
  const matcher = createInspectMatcherFixture();
  return [
    ...inspectWorkloadFixtures,
    {
      id: 'large-matcher-export',
      workload: 'structural-exploration',
      file: matcher,
      prompt: `I haven't worked with ${matcher.path} before. Which top-level collection holds the person records, how many records are there, and what are the keys for each person's candidate list and each candidate's score? What is the first person's first candidate score? Across all candidates scoring at least 85, how many qualify and what is their mean score? Give the seven answers in that order, separated by vertical bars with no spaces.`,
      answer: 'people|612|candidates|match_score|92.5|1224|88.75',
    },
    {
      id: 'grouped-json-export',
      workload: 'bulk-transform',
      file: {
        path: 'activity.json',
        content: JSON.stringify({
          teams: [
            {
              events: [
                { kind: 'archive', minutes: 12 },
                { kind: 'restore', minutes: 8 },
              ],
            },
            {
              events: [
                { kind: 'restore', minutes: 7 },
                { kind: 'archive', minutes: 5 },
                { kind: 'verify', minutes: 9 },
              ],
            },
          ],
        }),
      },
      prompt:
        'I need a compact export from activity.json. Combine events across all teams, total the minutes by event kind, and sort by kind. Return the rows as kind=total pairs separated by vertical bars, with no spaces.',
      answer: 'archive=17|restore=15|verify=9',
    },
    { ...unusedInspect, workload: 'no-use' },
  ];
}

function inspectAnswer(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    const answer = answerSchema.safeParse(parsed);
    if (answer.success) return answer.data.answer;
  } catch {
    return undefined;
  }
}

export function gradeInspectPilot(text: string, expected: string): boolean {
  return inspectAnswer(text) === expected;
}

export function inspectAnswerPartMatches(text: string, expected: string): boolean[] | null {
  const parts = inspectAnswer(text)?.split('|');
  if (!parts) return null;
  return expected.split('|').map((part, index) => part === parts[index]);
}
