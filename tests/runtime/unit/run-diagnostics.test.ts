import { expect, test } from 'bun:test';
import { summarizeRunOutput } from '../../../runtime/src/operations/run-diagnostics.js';

test('Run reports observed pytest failures and source locations even when the process exits zero', () => {
  const result = summarizeRunOutput(['uv', 'run', '--locked', 'pytest'], {
    stdout: [
      'src/example.py:82: TypeError: incompatible callback annotation',
      'FAILED tests/test_example.py::test_callback - TypeError: incompatible callback annotation',
      '=================== 1 failed, 247 passed, 1 skipped in 4.12s ===================',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  });
  expect(result).toEqual({
    tests: { failed: 1, passed: 247, skipped: 1 },
    diagnostics: [
      {
        category: 'test',
        severity: 'error',
        file: 'src/example.py',
        line: 82,
        message: 'TypeError: incompatible callback annotation',
      },
      {
        category: 'test',
        severity: 'error',
        file: 'tests/test_example.py',
        message:
          'FAILED tests/test_example.py::test_callback - TypeError: incompatible callback annotation',
      },
    ],
  });
});

test('Run keeps structured pytest reports distinct from successful process termination', () => {
  expect(
    summarizeRunOutput(['python', '-m', 'pytest'], {
      stdout: JSON.stringify({ exitcode: 5, summary: { total: 0, collected: 0 }, tests: [] }),
      stderr: '',
    }).tests,
  ).toEqual({ collected: 0 });

  const wrapped = summarizeRunOutput(['just', 'test'], {
    stdout: '=== 8 passed in 1.02s ===\n=== 1 failed, 2 passed in 0.06s ===',
    stderr: '',
    exitCode: 0,
  });
  expect(wrapped.tests).toBeUndefined();
  expect(wrapped.excerpt).toContain('1 failed');
  expect(
    summarizeRunOutput(['custom-build'], {
      stdout: 'Everything is fine.',
      stderr: '',
      exitCode: 0,
    }).tests,
  ).toBeUndefined();
});

test('Run normalizes Ruff and ESLint machine output and keeps exact columns', () => {
  const results = summarizeRunOutput(['just', 'lint'], {
    stdout: JSON.stringify([
      {
        filename: 'src/module.py',
        code: 'F401',
        message: '\`sys\` imported but unused',
        location: { row: 4, column: 8 },
      },
    ]),
    stderr: JSON.stringify([
      {
        filePath: 'src/module.ts',
        messages: [
          {
            severity: 1,
            line: 8,
            column: 2,
            ruleId: '@typescript-eslint/no-explicit-any',
            message: 'Unexpected any.',
          },
        ],
      },
    ]),
    exitCode: 1,
  });
  expect(results.diagnostics).toEqual([
    {
      category: 'lint',
      severity: 'error',
      file: 'src/module.py',
      line: 4,
      column: 8,
      code: 'F401',
      message: '\`sys\` imported but unused',
    },
    {
      category: 'lint',
      severity: 'warning',
      file: 'src/module.ts',
      line: 8,
      column: 2,
      code: '@typescript-eslint/no-explicit-any',
      message: 'Unexpected any.',
    },
  ]);
});

test('Run recognizes TypeScript text, compiler artifacts and package conflicts', () => {
  const cargo = {
    reason: 'compiler-artifact',
    filenames: ['target/debug/app'],
  };
  const result = summarizeRunOutput(['just', 'ci'], {
    stdout: [
      'src/types.ts(4,27): error TS2345: Argument does not match the declared type.',
      'src/model.ts:12:8 - error TS2304: Cannot find name.',
      JSON.stringify(cargo),
    ].join('\n'),
    stderr: 'npm ERR! code ERESOLVE\nnpm ERR! unable to resolve dependency tree',
  });
  expect(result.artifacts).toEqual(['target/debug/app']);
  expect(result.diagnostics).toContainEqual({
    message: 'Argument does not match the declared type.',
    category: 'type',
    severity: 'error',
    file: 'src/types.ts',
    line: 4,
    column: 27,
    code: 'TS2345',
  });
  expect(result.diagnostics).toContainEqual({
    message: 'Cannot find name.',
    category: 'type',
    severity: 'error',
    file: 'src/model.ts',
    line: 12,
    column: 8,
    code: 'TS2304',
  });
  expect(result.diagnostics).toContainEqual({
    message: 'code ERESOLVE',
    category: 'dependency',
    severity: 'error',
    code: 'ERESOLVE',
  });
});

test('Run redacts explicit environment values, limits fallback and counts omitted diagnostics', () => {
  const secret = 'fixture-"protected"-secret';
  const result = summarizeRunOutput(['ruff'], {
    stdout: JSON.stringify([
      {
        filename: 'src/module.py',
        code: 'F401',
        message: `Command included ${secret}`,
        location: { row: 1, column: 1 },
      },
    ]),
    stderr: '',
    environment: { FIXTURE_TOKEN: secret },
  });
  expect(result.diagnostics[0]?.message).toBe('Command included <redacted>');
  const oversized = summarizeRunOutput(['unknown'], {
    stdout: 'x'.repeat(1800),
    stderr: '',
  });
  expect(oversized.excerpt).toHaveLength(900);
  expect(oversized.excerptTruncated).toBe(true);

  const repeated = summarizeRunOutput(['tsc'], {
    stdout: Array.from(
      { length: 18 },
      (_, i) => `src/module.ts(${i + 1},2): error TS2304: Cannot find name.`,
    ).join('\n'),
    stderr: '',
  });
  expect(repeated.diagnostics).toHaveLength(12);
  expect(repeated.omittedDiagnostics).toBe(6);
});
