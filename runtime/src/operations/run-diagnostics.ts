import { stripVTControlCharacters } from 'node:util';
import { redactDiagnosticText } from '../diagnostics/telemetry.js';

export interface RunOutput {
  stdout: string;
  stderr: string;
  truncated?: boolean;
  environment?: NodeJS.ProcessEnv;
}

export interface RunDiagnostic {
  message: string;
  severity: 'error' | 'warning' | 'info';
  category: 'test' | 'lint' | 'type' | 'build' | 'dependency';
  file?: string;
  line?: number;
  column?: number;
  code?: string;
}

export interface RunTestCounts {
  passed?: number;
  failed?: number;
  skipped?: number;
  errors?: number;
  xfailed?: number;
  xpassed?: number;
  deselected?: number;
  collected?: number;
}

export interface RunDiagnostics {
  diagnostics: RunDiagnostic[];
  tests?: RunTestCounts;
  artifacts?: string[];
  omittedArtifacts?: number;
  omittedDiagnostics?: number;
  excerpt?: string;
  excerptTruncated?: true;
  outputTruncated?: true;
}

export const runStreamBytes = 256 * 1024;
const maxStreamLines = 20_000;
const maxDiagnostics = 12;

/** Clip at a UTF-8 character boundary. */
export function clipRunText(text: string, limit: number): string {
  const bytes = Buffer.from(text.slice(0, limit));
  if (bytes.length <= limit) return bytes.toString();
  let end = limit;
  while (end > 0 && (bytes[end]! & 0b1100_0000) === 0b1000_0000) end--;
  return bytes.subarray(0, end).toString();
}

function completeCapture(text: string) {
  const head = clipRunText(text, runStreamBytes);
  const clipped = head.length < text.length;
  let retained = clipped ? head.slice(0, head.lastIndexOf('\n') + 1) : head;
  let lineEnd = -1;
  for (let line = 0; line < maxStreamLines; line++) {
    lineEnd = retained.indexOf('\n', lineEnd + 1);
    if (lineEnd === -1) return retained;
  }
  retained = retained.slice(0, lineEnd + 1);
  return retained;
}

export function sanitizeRunStream(
  text: string,
  environment = process.env,
  sourceTruncated = false,
) {
  // > Drop an incomplete final line before redaction so a clipped credential cannot escape.
  const retained = completeCapture(
    sourceTruncated ? text.slice(0, text.lastIndexOf('\n') + 1) : text,
  );
  const cleaned = stripVTControlCharacters(retained)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '')
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, '');
  const jsonEscaped = Object.fromEntries(
    Object.entries(environment).flatMap(([key, value]) => {
      if (!value) return [];
      const escaped = JSON.stringify(value).slice(1, -1);
      return escaped === value ? [] : [[key, escaped]];
    }),
  );
  const redacted = redactDiagnosticText(redactDiagnosticText(cleaned, environment), jsonEscaped);
  const capture = completeCapture(redacted);
  return {
    text: capture,
    truncated: retained.length < text.length || capture.length < redacted.length,
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function decode(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function position(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number === 'number' && Number.isSafeInteger(number) && number > 0) return number;
}

function diagnostic(
  message: unknown,
  category: RunDiagnostic['category'],
  severity: RunDiagnostic['severity'],
  source: { file?: unknown; line?: unknown; column?: unknown; code?: unknown } = {},
): RunDiagnostic | undefined {
  if (typeof message !== 'string' || !message.trim()) return;
  const line = position(source.line);
  const column = position(source.column);
  return {
    message: clipRunText(message.trim().replace(/\s*\n\s*/g, ' '), 420),
    category,
    severity,
    ...(typeof source.file === 'string' &&
      source.file.trim() && {
        file: clipRunText(source.file.trim(), 360),
      }),
    ...(line !== undefined && { line }),
    ...(column !== undefined && line !== undefined && { column }),
    ...(typeof source.code === 'string' && source.code && { code: clipRunText(source.code, 80) }),
  };
}

type AddDiagnostic = (entry: RunDiagnostic | undefined) => void;

function lintReport(value: unknown, add: AddDiagnostic): boolean {
  if (!Array.isArray(value) || !value.length) return false;
  const first = object(value[0]);
  if (typeof first?.filePath === 'string' && Array.isArray(first.messages)) {
    for (const result of value as unknown[]) {
      const file = object(result);
      if (typeof file?.filePath !== 'string' || !Array.isArray(file.messages)) continue;
      for (const raw of file.messages as unknown[]) {
        const item = object(raw);
        if (item?.severity === 1 || item?.severity === 2)
          add(
            diagnostic(item.message, 'lint', item.severity === 2 ? 'error' : 'warning', {
              file: file.filePath,
              line: item.line,
              column: item.column,
              code: item.ruleId,
            }),
          );
      }
    }
    return true;
  }

  if (typeof first?.filename !== 'string' || !object(first.location)) return false;
  for (const result of value as unknown[]) {
    const item = object(result);
    const location = object(item?.location);
    if (typeof item?.filename === 'string' && location)
      add(
        diagnostic(item.message, 'lint', 'error', {
          file: item.filename,
          line: location.row,
          column: location.column,
          code: item.code,
        }),
      );
  }
  return true;
}

function cargoDiagnostic(line: string): RunDiagnostic | undefined {
  if (!line.startsWith('{') || !line.includes('"compiler-message"')) return;
  const item = object(decode(line));
  const message = object(item?.message);
  if (item?.reason !== 'compiler-message' || !message) return;
  if (message.level !== 'error' && message.level !== 'warning') return;
  const span = Array.isArray(message.spans)
    ? (message.spans as unknown[]).map(object).find((candidate) => candidate?.is_primary === true)
    : undefined;
  return diagnostic(message.message, 'build', message.level, {
    file: span?.file_name,
    line: span?.line_start,
    column: span?.column_start,
    code: object(message.code)?.code,
  });
}

function cargoArtifacts(line: string): string[] {
  if (!line.startsWith('{') || !line.includes('"compiler-artifact"')) return [];
  const item = object(decode(line));
  if (item?.reason !== 'compiler-artifact' || !Array.isArray(item.filenames)) return [];
  return (item.filenames as unknown[]).filter(
    (file): file is string =>
      typeof file === 'string' && Boolean(file.trim()) && Buffer.byteLength(file) <= 360,
  );
}

const pytestFields = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  error: 'errors',
  errors: 'errors',
  xfailed: 'xfailed',
  xpassed: 'xpassed',
  deselected: 'deselected',
} as const;

function pytestSummary(line: string, known: boolean): RunTestCounts | undefined {
  if (!known && !line.startsWith('===')) return;
  const withoutBorder = line
    .trim()
    .replace(/^=+|=+$/g, '')
    .trim();
  if (/^no tests ran in \d+(?:\.\d+)?s(?:\s+\([^)]*\))?$/.test(withoutBorder))
    return { collected: 0 };
  const counts = /^(.+?) in \d+(?:\.\d+)?s(?:\s+\([^)]*\))?$/.exec(withoutBorder)?.[1];
  if (!counts) return;
  const summary: RunTestCounts = {};
  for (const part of counts.split(', ')) {
    if (/^\d+ warnings?$/.test(part)) continue;
    const match = /^(\d+) (passed|failed|skipped|errors?|xfailed|xpassed|deselected)$/.exec(part);
    if (!match) return;
    const count = Number(match[1]);
    const field = pytestFields[match[2] as keyof typeof pytestFields];
    if (!Number.isSafeInteger(count) || summary[field] !== undefined) return;
    summary[field] = count;
  }
  if (Object.keys(summary).length) return summary;
}

function pytestReport(value: unknown): RunTestCounts | undefined {
  const report = object(value);
  const summary = object(report?.summary);
  if (!summary || !Array.isArray(report?.tests) || typeof report?.exitcode !== 'number') return;
  const counts: RunTestCounts = {};
  for (const field of [
    'passed',
    'failed',
    'skipped',
    'errors',
    'xfailed',
    'xpassed',
    'deselected',
    'collected',
  ] as const) {
    const observed = summary[field];
    if (typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0)
      counts[field] = observed;
  }
  if (Object.keys(counts).length) return counts;
}

function formatSeverity(level: string): RunDiagnostic['severity'] {
  return /warning|warn/i.test(level) ? 'warning' : 'error';
}

function lineDiagnostic(
  line: string,
  eslintFile: string | undefined,
  pytest: boolean,
): RunDiagnostic | undefined {
  if (line.length > 4096) return cargoDiagnostic(line);
  const typescript = /^(.+)\((\d+),(\d+)\): (error|warning) (TS\d+): (.+)$/.exec(line);
  if (typescript)
    return diagnostic(typescript[6], 'type', formatSeverity(typescript[4]!), {
      file: typescript[1],
      line: typescript[2],
      column: typescript[3],
      code: typescript[5],
    });

  const located =
    /^(.+?):(\d+)(?::(\d+))?\s*(?::| -)\s*(fatal error|error|warning)(?:(?: (TS\d+))?:)\s*(.+)$/i.exec(
      line,
    );
  if (located) {
    const [, file, number, column, level, code, message] = located;
    return diagnostic(
      message,
      code || /\.(?:py|[cm]?tsx?)$/i.test(file!) ? 'type' : 'build',
      formatSeverity(level!),
      {
        file,
        line: number,
        column,
        code,
      },
    );
  }

  const ruff = /^(.+?):(\d+):(\d+):\s+([A-Z]{1,6}\d{2,5})\s+(.+)$/.exec(line);
  if (ruff)
    return diagnostic(ruff[5], 'lint', 'error', {
      file: ruff[1],
      line: ruff[2],
      column: ruff[3],
      code: ruff[4],
    });

  const eslint = eslintFile && /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+)$/.exec(line);
  if (eslint) {
    const text = eslint[4]!.trim();
    const separator = text.lastIndexOf('  ');
    const suffix = separator < 0 ? undefined : text.slice(separator + 2).trim();
    const code = suffix && /^[\w@/-]+$/.test(suffix) ? suffix : undefined;
    return diagnostic(code ? text.slice(0, separator) : text, 'lint', formatSeverity(eslint[3]!), {
      file: eslintFile,
      line: eslint[1],
      column: eslint[2],
      code,
    });
  }

  const test = /^\s*(?:FAILED|ERROR)\s+(.+)$/.exec(line);
  const testFile = test?.[1]?.split(' - ', 1)[0]?.split('::', 1)[0];
  if (testFile?.endsWith('.py')) return diagnostic(line, 'test', 'error', { file: testFile });
  const traceback = pytest && /^(.+?\.py):(\d+):\s+([\w.]+(?:Error|Exception): .+)$/.exec(line);
  if (traceback)
    return diagnostic(traceback[3], 'test', 'error', { file: traceback[1], line: traceback[2] });

  const packageError = /^(?:npm (?:ERR!|error)|ERR_PNPM_[A-Z_]+|➤ YN\d{4})\s*(.*)$/.exec(line);
  if (packageError && !/^npm (?:ERR!|error) A complete log/.test(line)) {
    const code = /\b(ERR_PNPM_[A-Z_]+|YN\d{4}|ERESOLVE|EBADENGINE|ELOCKVERIFY)\b/.exec(line)?.[1];
    // > Yarn prints YN0000 and other informational messages with the same prefix.
    if (!line.startsWith('➤') || /failed|error|conflict|cannot|incompatible/i.test(line))
      return diagnostic(packageError[1] || code, 'dependency', 'error', { code });
  }
  if (
    /^(?:make(?:\[\d+\])?: \*\*\*|ninja: (?:error|build stopped)|> Task \S+ FAILED|error:)/i.test(
      line,
    )
  )
    return diagnostic(line, 'build', 'error');
  return cargoDiagnostic(line);
}

/** Extract observations from recognized output. Process and gating status belong to the caller. */
export function summarizeRunOutput(
  argv: readonly string[],
  output: RunOutput & { exitCode?: number },
): RunDiagnostics {
  const stdout = sanitizeRunStream(output.stdout, output.environment, output.truncated);
  const stderr = sanitizeRunStream(output.stderr, output.environment, output.truncated);
  const combined = [stdout.text, stderr.text].filter(Boolean).join('\n');
  const outputTruncated = Boolean(output.truncated || stdout.truncated || stderr.truncated);
  const pytest = argv.slice(0, 12).some((value) => /(?:^|[/\\])pytest(?:\.exe)?$/i.test(value));
  const diagnostics: RunDiagnostic[] = [];
  const seen = new Set<string>();
  const tests: RunTestCounts[] = [];
  const artifacts = new Set<string>();
  const add: AddDiagnostic = (entry) => {
    if (!entry) return;
    const key = JSON.stringify(entry);
    if (seen.has(key)) return;
    seen.add(key);
    if (diagnostics.length < maxDiagnostics) diagnostics.push(entry);
  };

  for (const stream of [stdout.text, stderr.text]) {
    const text = stream.trim();
    if (text.startsWith('[') && lintReport(decode(text), add)) continue;
    if (pytest && text.startsWith('{')) {
      const report = pytestReport(decode(text));
      if (report) {
        tests.push(report);
        continue;
      }
    }
    let eslintFile: string | undefined;
    for (const line of stream.split('\n')) {
      if (/^(?:[\w./\\:\- ]+\.)[cm]?[jt]sx?$/.test(line)) eslintFile = line;
      else if (!line.trim()) eslintFile = undefined;
      const summary = line.length <= 1024 ? pytestSummary(line, pytest) : undefined;
      if (summary) tests.push(summary);
      add(lineDiagnostic(line, eslintFile, pytest));
      for (const artifact of cargoArtifacts(line)) artifacts.add(artifact);
    }
  }
  const fallback =
    !diagnostics.length && (tests.length !== 1 || (output.exitCode ?? 0) !== 0)
      ? (stderr.text || combined).trim()
      : '';
  const excerpt = clipRunText(fallback, 900);
  return {
    diagnostics,
    ...(tests.length === 1 && { tests: tests[0] }),
    ...(artifacts.size && { artifacts: [...artifacts].slice(0, 8) }),
    ...(artifacts.size > 8 && { omittedArtifacts: artifacts.size - 8 }),
    ...(seen.size > diagnostics.length && { omittedDiagnostics: seen.size - diagnostics.length }),
    ...(excerpt && { excerpt }),
    ...(excerpt.length < fallback.length && { excerptTruncated: true }),
    ...(outputTruncated && { outputTruncated }),
  };
}
