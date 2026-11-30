import { parse } from 'csv-parse/sync';
import { InspectParseError, type InspectNode, type InspectSpan } from './adapters.js';

const DELIMITERS = [',', ';', '\t', '|'] as const;
const MAX_COLUMNS = 512;
const MAX_ROWS = 10_000;
const MAX_NODES = 50_000;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const SAMPLE_ROWS = 16;

export interface InspectCsvOptions {
  delimiter?: (typeof DELIMITERS)[number];
  header?: boolean;
}

const csvOptions = {
  bom: true,
  record_delimiter: ['\r\n', '\n', '\r'],
  relax_column_count: true,
  max_record_size: MAX_RECORD_BYTES,
};

function detectDelimiter(input: Buffer): NonNullable<InspectCsvOptions['delimiter']> {
  const candidates = DELIMITERS.map((delimiter) => {
    try {
      const rows = parse(input, { ...csvOptions, delimiter, to: SAMPLE_ROWS });
      const width = rows[0]?.length ?? 0;
      const consistent = rows.filter((row) => row.length === width).length;
      return { delimiter, score: width > 1 ? consistent : 0 };
    } catch {
      return { delimiter, score: 0 };
    }
  });
  const score = Math.max(...candidates.map((candidate) => candidate.score));
  if (!score) return ',';
  const best = candidates.filter((candidate) => candidate.score === score);
  if (best.length > 1) {
    throw new InspectParseError('ambiguous-delimiter', 'Supply a CSV delimiter explicitly.');
  }
  return best[0]!.delimiter;
}

/** Treat a textual first record as labels and expose an override for textual data rows. */
function looksLikeHeader(cells: string[]): boolean {
  const labels = cells.map((cell) => cell.trim()).filter(Boolean);
  return (
    labels.length > 0 &&
    labels.every(
      (cell) =>
        !/^(?:true|false|null)$/i.test(cell) &&
        !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(cell),
    )
  );
}

function columnNames(cells: string[], header: boolean): string[] {
  if (!header) return cells.map((_, index) => 'column_' + (index + 1));
  if (cells.some((cell) => !cell.trim()))
    throw new InspectParseError('empty-header', 'A CSV header contains an empty column name.');
  if (new Set(cells).size !== cells.length)
    throw new InspectParseError('duplicate-key', 'A CSV header contains a duplicate column name.');
  return cells;
}

/** Match original UTF-8 byte offsets to physical lines, including quoted CRLF. */
function recordSpans(input: Buffer) {
  let offset = 0;
  let line = 1;
  return (end: number): InspectSpan => {
    const startLine = line;
    let endedWithNewline = false;
    while (offset < end) {
      const byte = input[offset++];
      endedWithNewline = byte === 10 || byte === 13;
      if (!endedWithNewline) continue;
      if (byte === 13 && offset < end && input[offset] === 10) offset++;
      line++;
    }
    return { startLine, endLine: Math.max(startLine, line - Number(endedWithNewline)) };
  };
}

export function parseInspectCsv(text: string, options: InspectCsvOptions = {}): InspectNode[] {
  const input = Buffer.from(text, 'utf8');
  const delimiter = options.delimiter ?? detectDelimiter(input);
  const spanAt = recordSpans(input);
  const rows: InspectNode[] = [];
  let columns: string[] | undefined;
  let headerSpan: InspectSpan | undefined;
  let nodes = 3;
  try {
    parse(input, {
      ...csvOptions,
      delimiter,
      on_record(cells, info) {
        const span = spanAt(info.bytes);
        if (!columns) {
          if (cells.length > MAX_COLUMNS) throw structureLimit();
          const header = options.header ?? looksLikeHeader(cells);
          columns = columnNames(cells, header);
          nodes += columns.length;
          if (header) {
            headerSpan = span;
            return undefined;
          }
        }
        const names = columns;
        if (cells.length > names.length) {
          throw new InspectParseError(
            'extra-csv-fields',
            'A CSV row has more fields than its columns.',
          );
        }
        nodes += 1 + cells.length;
        if (nodes > MAX_NODES || rows.length >= MAX_ROWS) throw structureLimit();
        rows.push({
          kind: 'object',
          span,
          entries: cells.map((value, index) => ({
            key: names[index]!,
            node: { kind: 'string', value, span },
          })),
        });
        return undefined;
      },
    });
  } catch (error) {
    if (error instanceof InspectParseError) throw error;
    if (
      typeof error === 'object' &&
      error &&
      'code' in error &&
      error.code === 'CSV_MAX_RECORD_SIZE'
    )
      throw structureLimit();
    throw new InspectParseError('invalid-document', 'The file is not valid CSV.');
  }
  return [
    {
      kind: 'object',
      entries: [
        {
          key: 'columns',
          node: {
            kind: 'array',
            items: (columns ?? []).map((value) => ({ kind: 'string', value })),
            ...(headerSpan ? { span: headerSpan } : {}),
          },
        },
        { key: 'rows', node: { kind: 'array', items: rows } },
      ],
    },
  ];
}

function structureLimit(): InspectParseError {
  return new InspectParseError('structure-limit', 'The CSV document exceeds the structure limits.');
}
