import { expect, test } from 'bun:test';
import type { InspectOptions } from '../../../runtime/src/repository/inspect/engine.js';
import { inspectMarkdown } from '../../../runtime/src/repository/inspect/markdown.js';

function inspect(text: string, options: Partial<InspectOptions> = {}) {
  return inspectMarkdown(text, {
    file: 'guide.md',
    format: 'markdown',
    budgetBytes: 4_000,
    ...options,
  });
}

test('Markdown outline reports document headings and nested section line ranges', () => {
  const result = inspect(
    [
      '# Guide ###',
      'Introduction.',
      '## Install',
      'Install notes.',
      '### Details',
      'More notes.',
      '> # Quoted example',
      '> This is quoted.',
      '## More',
      'More information.',
      '# Guide ###',
      'Final section.',
    ].join('\n'),
  );

  expect(result.entries).toEqual([
    { heading: 'Guide', level: 1, span: { startLine: 1, endLine: 10 } },
    { heading: 'Install', level: 2, span: { startLine: 3, endLine: 8 } },
    { heading: 'Details', level: 3, span: { startLine: 5, endLine: 8 } },
    { heading: 'More', level: 2, span: { startLine: 9, endLine: 10 } },
    { heading: 'Guide', level: 1, span: { startLine: 11, endLine: 12 } },
  ]);
  expect(result.queryComplete).toBe(true);
});

test('Markdown outline recognizes Setext headings and ignores headings inside code fences', () => {
  const result = inspect(
    [
      'First title',
      '===========',
      '',
      '```md',
      '# Example',
      '```',
      '',
      'Second title',
      '----------',
    ].join('\n'),
  );

  expect(result.entries).toEqual([
    { heading: 'First title', level: 1, span: { startLine: 1, endLine: 9 } },
    { heading: 'Second title', level: 2, span: { startLine: 8, endLine: 9 } },
  ]);
});

test('Markdown get returns exact selected lines and preserves CRLF between them', () => {
  const result = inspect('Title\r\nfirst line\r\nsecond line\r\n', {
    mode: 'get',
    lines: { start: 2, end: 3 },
  });

  expect(result).toMatchObject({
    format: 'markdown',
    entries: [
      {
        path: '#L2-L3',
        span: { startLine: 2, endLine: 3 },
        value: 'first line\r\nsecond line',
      },
    ],
    queryComplete: true,
    outputOmitted: false,
    totalMatches: 2,
    returnedMatches: 2,
  });
});

test('Markdown outlines include CRLF headings and treat closing hashes as markers', () => {
  const result = inspect('# Guide\r\n\r\n# ###\r\n\r\nSetup\r\n-----\r\n');

  expect(result.entries).toEqual([
    { heading: 'Guide', level: 1, span: { startLine: 1, endLine: 2 } },
    { heading: '', level: 1, span: { startLine: 3, endLine: 6 } },
    { heading: 'Setup', level: 2, span: { startLine: 5, endLine: 6 } },
  ]);
});

test('Markdown outlines defer a heading that fits on the next page', () => {
  const firstHeading = 'a'.repeat(60);
  const secondHeading = 'b'.repeat(60);
  const source = '# ' + firstHeading + '\n# ' + secondHeading;
  const budgetBytes = 450;
  const first = inspect(source, { budgetBytes });

  expect(first).toMatchObject({
    entries: [{ heading: firstHeading }],
    outputOmitted: true,
    queryComplete: false,
    nextOffset: 1,
  });
  expect(first.diagnostics).toBeUndefined();
  const second = inspect(source, { budgetBytes, offset: first.nextOffset });
  expect(second).toMatchObject({
    entries: [{ heading: secondHeading }],
    outputOmitted: false,
    queryComplete: true,
  });
});

test('Markdown get paginates at complete line boundaries under the response budget', () => {
  const text = ['a'.repeat(180), 'b'.repeat(180), 'c'.repeat(180)].join('\n');
  const options = { mode: 'get', lines: { start: 1, end: 3 }, budgetBytes: 600 } as const;
  const first = inspect(text, options);
  const second = inspect(text, { ...options, offset: first.nextOffset });

  expect(first).toMatchObject({
    queryComplete: false,
    outputOmitted: true,
    returnedMatches: 1,
    entries: [{ span: { startLine: 1, endLine: 1 }, value: 'a'.repeat(180) }],
  });
  expect(second).toMatchObject({
    queryComplete: false,
    outputOmitted: true,
    returnedMatches: 1,
    entries: [{ span: { startLine: 2, endLine: 2 }, value: 'b'.repeat(180) }],
  });
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(options.budgetBytes);
  expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(options.budgetBytes);
});

test('Markdown reports unsupported modes, missing ranges, and out-of-range selections', () => {
  expect(() => inspect('# Heading', { mode: 'get' })).toThrow('Provide start and end line numbers');
  expect(() => inspect('# Heading', { mode: 'aggregate' })).toThrow(
    'Markdown supports auto, structure, and get modes',
  );
  expect(() => inspect('one line', { mode: 'get', lines: { start: 1, end: 2 } })).toThrow(
    'extends beyond the end of the file',
  );
});

test('Empty Markdown has an empty outline and can return its empty first line', () => {
  expect(inspect('')).toMatchObject({ entries: [], totalMatches: 0, queryComplete: true });
  expect(inspect('', { mode: 'get', lines: { start: 1, end: 1 } })).toMatchObject({
    entries: [{ span: { startLine: 1, endLine: 1 }, value: '' }],
    queryComplete: true,
  });
});
