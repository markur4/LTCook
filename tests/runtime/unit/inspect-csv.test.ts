import { expect, test } from 'bun:test';
import {
  InspectParseError,
  type InspectNode,
} from '../../../runtime/src/repository/inspect/adapters.js';
import {
  parseInspectCsv,
  type InspectCsvOptions,
} from '../../../runtime/src/repository/inspect/csv.js';

function member(node: InspectNode, key: string): InspectNode {
  if (node.kind !== 'object') throw new Error('Expected an Inspect object.');
  const value = node.entries.find((entry) => entry.key === key)?.node;
  if (!value) throw new Error('Missing Inspect property ' + key + '.');
  return value;
}

function parseCsv(text: string, options?: InspectCsvOptions) {
  const [document] = parseInspectCsv(text, options);
  const columns = member(document!, 'columns');
  const rows = member(document!, 'rows');
  if (columns.kind !== 'array' || rows.kind !== 'array')
    throw new Error('Expected CSV columns and rows.');
  return { columns: columns.items, rows: rows.items };
}

function failureCode(text: string, options?: InspectCsvOptions): string {
  try {
    parseInspectCsv(text, options);
  } catch (error) {
    if (error instanceof InspectParseError) return error.code;
    throw error;
  }
  throw new Error('Expected an Inspect parse diagnostic.');
}

test('CSV preserves original cells and physical source rows across line endings', () => {
  const { columns, rows } = parseCsv(
    'name;notes;state\r\n' + 'Åsa;"a; b\r\nline ""two""";\r\n' + 'Ivo;  001  \n' + 'Mira;text;null',
  );
  expect(columns).toEqual([
    { kind: 'string', value: 'name' },
    { kind: 'string', value: 'notes' },
    { kind: 'string', value: 'state' },
  ]);
  expect(rows.map((row) => row.span)).toEqual([
    { startLine: 2, endLine: 3 },
    { startLine: 4, endLine: 4 },
    { startLine: 5, endLine: 5 },
  ]);
  expect(member(rows[0]!, 'notes')).toMatchObject({ value: 'a; b\r\nline "two"' });
  expect(member(rows[0]!, 'state')).toMatchObject({ kind: 'string', value: '' });
  expect(member(rows[1]!, 'notes')).toMatchObject({ value: '  001  ' });
  expect(rows[1]).toMatchObject({
    entries: [{ key: 'name' }, { key: 'notes' }],
  });
  expect(member(rows[2]!, 'state')).toMatchObject({ kind: 'string', value: 'null' });
});

test('CSV detects textual headers and allows explicit headerless and header modes', () => {
  const numeric = parseCsv('001,true\n002,false');
  expect(numeric.columns).toEqual([
    { kind: 'string', value: 'column_1' },
    { kind: 'string', value: 'column_2' },
  ]);
  expect(member(numeric.rows[0]!, 'column_1')).toMatchObject({ value: '001' });

  const headerless = parseCsv('Sam,London\nTess,Paris', { header: false });
  expect(member(headerless.rows[0]!, 'column_2')).toMatchObject({ value: 'London' });

  const explicit = parseCsv('0,1\nx,y', { header: true });
  expect(member(explicit.rows[0]!, '0')).toMatchObject({ value: 'x' });
});

test('CSV diagnoses ambiguous delimiters, malformed rows, and bad headers', () => {
  expect(failureCode('a,b;c\n1,2;3')).toBe('ambiguous-delimiter');
  expect(parseCsv('a,b;c\n1,2;3', { delimiter: ',' }).columns).toEqual([
    { kind: 'string', value: 'a' },
    { kind: 'string', value: 'b;c' },
  ]);
  expect(failureCode('a,b\n1,2,3')).toBe('extra-csv-fields');
  expect(failureCode('a,b\n1,"unfinished')).toBe('invalid-document');
  expect(failureCode('name,name\nleft,right')).toBe('duplicate-key');
  expect(failureCode('name,\nleft,right')).toBe('empty-header');
});

test('CSV represents empty input and caps records and columns', () => {
  expect(parseCsv('')).toEqual({ columns: [], rows: [] });
  expect(failureCode('0\n'.repeat(10_001), { delimiter: ',', header: false })).toBe(
    'structure-limit',
  );
  expect(failureCode('a,'.repeat(512) + 'z', { delimiter: ',' })).toBe('structure-limit');
});
