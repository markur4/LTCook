import { expect, test } from 'bun:test';
import type { InspectOptions } from '../../../runtime/src/repository/inspect/engine.js';
import { inspectXml } from '../../../runtime/src/repository/inspect/xml.js';

const xml = [
  '<config xmlns="https://fixture.test/config" xmlns:s="urn:service">',
  '  <s:service id="one">before<s:endpoint>north</s:endpoint>after</s:service>',
  '  <s:service id="two"><s:endpoint>south</s:endpoint></s:service>',
  '</config>',
].join('\r\n');

const root = '/Q{https://fixture.test/config}config[1]';
const services = root + '/Q{urn:service}service';

function inspect(text: string, options: Partial<InspectOptions> = {}) {
  return inspectXml(text, { file: 'fixtures.xml', format: 'xml', budgetBytes: 4_000, ...options });
}

test('XML overview compresses repeated elements using reusable namespace paths', () => {
  const result = inspect(xml);
  expect(result).toMatchObject({
    sampled: true,
    queryComplete: true,
    entries: [
      {
        path: root,
        span: { startLine: 1, endLine: 4 },
        structure: {
          fields: expect.arrayContaining([
            expect.objectContaining({
              selector: services,
              occurrences: 2,
            }),
          ]),
        },
      },
    ],
  });
  expect(inspect(xml, { paths: [services], mode: 'get' }).entries.map(({ path }) => path)).toEqual([
    services + '[1]',
    services + '[2]',
  ]);
});

test('XML exact retrieval preserves mixed text, child order, and attribute identity', () => {
  expect(inspect(xml, { mode: 'get', paths: [services + '[1]'] })).toMatchObject({
    entries: [
      {
        path: services + '[1]',
        span: { startLine: 2, endLine: 2 },
        value: {
          name: 'Q{urn:service}service',
          attributes: { id: 'one' },
          content: ['before', { name: 'Q{urn:service}endpoint', content: ['north'] }, 'after'],
        },
      },
    ],
  });
  expect(inspect(xml, { mode: 'get', paths: [services + '[1]/text()[2]'] })).toMatchObject({
    entries: [{ path: services + '[1]/text()[2]', value: 'after' }],
  });
});

test('XML select filters attributes and projects reusable results', () => {
  const filter = services + "[@id = 'two']";
  const field = 'Q{urn:service}endpoint/text()';
  expect(inspect(xml, { mode: 'select', paths: [filter], fields: ['@id', field] })).toMatchObject({
    entries: [{ path: services + '[2]', value: { '@id': 'two', [field]: 'south' } }],
  });
  expect(inspect(xml, { mode: 'find', match: 'NORTH' })).toMatchObject({
    entries: [{ path: services + '[1]/Q{urn:service}endpoint[1]/text()[1]', value: 'north' }],
  });
});

test('XML paginates in document order and reports over-budget exact entries', () => {
  const first = inspect(xml, { paths: [services], limit: 1, mode: 'get' });
  expect(first).toMatchObject({
    entries: [{ path: services + '[1]' }],
    nextOffset: 1,
    totalMatches: 2,
  });
  expect(inspect(xml, { paths: [services], limit: 1, offset: 1, mode: 'get' })).toMatchObject({
    entries: [{ path: services + '[2]' }],
    outputOmitted: false,
  });
  const limited = inspect('<r>' + 'x'.repeat(4_000) + '</r>', { mode: 'get', budgetBytes: 1_024 });
  expect(limited).toMatchObject({
    entries: [],
    diagnostics: [expect.objectContaining({ code: 'result-budget' })],
    outputOmitted: true,
  });
  expect(Buffer.byteLength(JSON.stringify(limited))).toBeLessThanOrEqual(1_024);
});

test('XML omits the whole projected record when its query work runs out', () => {
  const result = inspect('<r>' + '<a/>'.repeat(30_000) + '<z/></r>', {
    mode: 'select',
    paths: ['/r'],
    fields: ['a[1]', 'missing', 'z'],
  });
  expect(result).toMatchObject({
    entries: [],
    queryComplete: false,
    outputOmitted: true,
    diagnostics: [expect.objectContaining({ code: 'query-limit' })],
  });
  expect(result.nextOffset).toBeUndefined();
});

test('XML rejects DTDs, unsupported XPath, and malformed markup', () => {
  expect(() => inspect('<!DOCTYPE r SYSTEM "file:///unavailable"><r/>')).toThrow('document type');
  expect(() => inspect('<r>&unknown;</r>')).toThrow('valid XML');
  expect(() => inspect('<r/>', { paths: ['//r'] })).toThrow('selector');
  expect(() => inspect('<r/>', { paths: ['/r[document("file:///unavailable")]'] })).toThrow(
    'selector',
  );
  expect(() => inspect('<r><a></r>')).toThrow('valid XML');
});
