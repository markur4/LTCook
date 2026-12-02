import { estimateCharacters } from '../runtime/src/paseo-plugin/shared/token-estimation.js';

export type Fixture = {
  name: string;
  command: string;
  purpose: string;
  status: number;
  lines: string[];
  critical: number[];
  exact?: boolean;
};

export function recorded(
  name: string,
  command: string,
  purpose: string,
  status: number,
  total: number,
  ordinary: (line: number) => string,
  diagnostics: Record<number, string>,
): Fixture {
  return {
    name,
    command,
    purpose,
    status,
    lines: Array.from(
      { length: total },
      (_, offset) => diagnostics[offset + 1] ?? ordinary(offset + 1),
    ),
    critical: Object.keys(diagnostics).map(Number),
  };
}

export const fixtures: Fixture[] = [
  recorded(
    'short',
    'just format-check',
    'Verify formatting.',
    0,
    4,
    (line) => `Checking source directory ${line}`,
    { 4: 'All 71 files already formatted.' },
  ),
  recorded(
    'verbose-tests',
    'pytest -vv',
    'Find skipped coverage and confirm the test outcome.',
    0,
    264,
    (line) => `tests/unit/test_parser.py::test_variant_${line} PASSED`,
    {
      104: 'tests/unit/test_parser.py::test_invalid_timezone SKIPPED (time zone fixture missing)',
      264: '263 passed, 1 skipped in 4.80s',
    },
  ),
  recorded(
    'compile-failure',
    'tsc --noEmit',
    'Locate the compile errors and their relevant context.',
    2,
    170,
    (line) => `Resolution trace: resolved package export entry ${line}.`,
    {
      63: 'src/clock.ts(48,22): error TS2345: Argument of type string is not assignable to parameter of type Duration.',
      64: 'src/time-types.ts(16,6): Duration is a number measured in milliseconds.',
      112: 'src/runner.ts(81,11): error TS2304: Cannot find name RetryPolicy.',
      170: 'Found 2 errors in 2 files.',
    },
  ),
  recorded(
    'successful-warning',
    'just build',
    'Check the resulting artifact and any warning from the build.',
    0,
    203,
    (line) => `Building development bundle chunk ${line}... done`,
    {
      127: 'WARNING: plugin settings use deprecated option cacheDir. Replace with cache.dir before v5.',
      203: 'Built development bundle at dist/app.js.',
    },
  ),
  recorded(
    'script',
    'python3 scripts/check-fixture.py',
    'Find the configured port and storage check result.',
    0,
    146,
    (line) => `Validated fixture record ${line} successfully.`,
    {
      42: 'Listening port: 7819',
      93: 'Storage capacity 196 MiB available, threshold 128 MiB.',
      146: 'Fixture configuration passed.',
    },
  ),
  {
    name: 'structured',
    command: 'tool inventory --json',
    purpose: 'Use the exact inventory.',
    status: 0,
    lines: JSON.stringify(
      Array.from({ length: 60 }, (_, id) => ({ id, ready: true })),
      null,
      2,
    ).split('\n'),
    critical: [],
    exact: true,
  },
  recorded(
    'recovery',
    'just verify-refresh',
    'Identify the failed verification and next action.',
    1,
    237,
    (line) => `Checking generated artifact ${line}: unchanged`,
    {
      71: 'FAIL config/schema.json: generated schema is stale.',
      72: 'Run `just refresh-fixture-schema` in the fixture root to regenerate the checked artifact.',
      166: 'Expected schema digest b497a27d; found e25190a1.',
      237: 'Verify refresh failed: 1 artifact needs regeneration.',
    },
  ),
];

function boundary(tokens: number): Fixture {
  const warning = 'WARNING: verification used a deprecated fixture option.';
  const final = 'Verification complete.';
  const lines = [final];
  let remaining = estimateCharacters(tokens) - warning.length - final.length - 1;
  for (let index = 1; remaining > 1; index++) {
    const length = Math.min(60, remaining - 1);
    lines.unshift(`Verification case ${index}: passed `.padEnd(length, '.').slice(0, length));
    remaining -= length + 1;
  }
  if (remaining === 1) lines[0] += '.';
  const middle = Math.floor(lines.length / 2);
  lines.splice(middle, 0, warning);
  return {
    name: `boundary-${tokens}`,
    command: 'just check-fixture',
    purpose: 'Identify warnings and confirm the verification result.',
    status: 0,
    lines,
    critical: [middle + 1, lines.length],
  };
}

export const hostedFixtures = [
  ...fixtures,
  ...[300, 301, 499, 500, 5000, 5001].map(boundary),
  recorded(
    'native-clipped',
    'just check-fixture',
    'Locate the original failed configuration and the final diagnostic.',
    1,
    1800,
    (line) => `Verification case ${line}: known synthetic log entry was accepted.`,
    {
      13: 'FAIL configuration fixture: field color uses the old schema.',
      981: 'ERROR fixture parser: color must be a named value.',
      1800: 'Verification failed. Run the fixture schema check.',
    },
  ),
];

export type NativeRecordedOutput = {
  name: string;
  status: number;
  modelFacing: string;
  retained: string;
};
