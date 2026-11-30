import { z } from 'zod';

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

export type InspectWorkloadFixture = InspectPilotFixture & {
  workload: 'structural-exploration' | 'targeted-retrieval' | 'recovery' | 'no-use';
};

export const inspectWorkloadFixtures: readonly InspectWorkloadFixture[] = [
  { ...knownJsonValue, workload: 'targeted-retrieval' },
  {
    id: 'unfamiliar-toml',
    workload: 'structural-exploration',
    file: {
      path: 'pyproject.toml',
      content: [
        '[project]',
        'name = "harbor-sync"',
        'requires-python = ">=3.12"',
        '[project.scripts]',
        'harbor-sync = "harbor.cli:main"',
        '[tool.harbor.transports.rest]',
        'retries = 4',
        '[tool.harbor.transports.queue]',
        'max_pending = 64',
        '',
      ].join('\n'),
    },
    prompt:
      'Which transport in pyproject.toml has a limit on pending work, and what is the limit? Give the transport name and limit separated by a vertical bar, with no spaces.',
    answer: 'queue|64',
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
      path: 'service.json',
      content: JSON.stringify({
        routing: { ingress: { port: 8443 }, egress: { port: 9443 } },
        processing: { jobs: { concurrency: 16 }, workers: { concurrency: 8 } },
        retention: { archives: { days: 21 }, logs: { days: 7 } },
      }),
    },
    prompt:
      'Find the ingress port, job concurrency, and archive retention in days in service.json. Give the three numbers in that order separated by vertical bars, with no spaces.',
    answer: '8443|16|21',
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
  { ...unusedInspect, workload: 'no-use' },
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
