import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseInspectDocuments } from '../../../runtime/src/repository/inspect/adapters.js';
import {
  inspectDocuments,
  type InspectOptions,
} from '../../../runtime/src/repository/inspect/engine.js';
import {
  inspectMemberPath,
  parseInspectSelector,
} from '../../../runtime/src/repository/inspect/selectors.js';
import { createInspectTool } from '../../../runtime/src/tools/inspect.js';
import {
  createInspectMatcherFixture,
  inspectMatcherPeople,
  inspectMatcherRawMarker,
  inspectMatcherScores,
} from '../../fixtures/inspect-matcher.js';

test('a large matcher export can be explored and queried without returning raw records', async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), 'ltcook-inspect-matcher-'));
  const fixture = createInspectMatcherFixture();
  const context = {
    workspaceRoot,
    workspaceFileAccess: true,
    agentId: 'matcher-fixture',
    signal: new AbortController().signal,
  };
  const tool = createInspectTool();
  const file = fixture.path;
  const scores = "$['people'][*]['candidates'][*]['match_score']";
  const filteredScores = '$.people[*].candidates[?(@.match_score >= 85)].match_score';
  try {
    expect(Buffer.byteLength(fixture.content)).toBeGreaterThan(12 * 1024 * 1024);
    await writeFile(path.join(workspaceRoot, file), fixture.content);
    const overview = await tool.invoke({ file }, context);
    expect(overview).toMatchObject({
      sampled: true,
      queryComplete: true,
      entries: [
        {
          structure: {
            collection: {
              selector: "$['people'][*]",
              count: inspectMatcherPeople,
              selectors: expect.arrayContaining(["$['people'][*]['candidates'][*]", scores]),
            },
            largeStrings: expect.arrayContaining([
              expect.objectContaining({
                selector: "$['input']['source_provenance']['raw_content']",
                length: inspectMatcherRawMarker.length * 840 * 18,
              }),
            ]),
          },
        },
      ],
    });
    const [root] = overview.entries as { structure: { collection: { observed: number } } }[];
    expect(root!.structure.collection.observed).toBeLessThan(inspectMatcherPeople);
    expect(JSON.stringify(overview)).not.toContain(inspectMatcherRawMarker);

    const values = await tool.invoke({ file, mode: 'get', paths: [scores], limit: 2 }, context);
    expect(values).toMatchObject({
      totalMatches: inspectMatcherPeople * inspectMatcherScores.length,
      entries: inspectMatcherScores.slice(0, 2).map((value) => ({ value })),
    });
    expect(typeof values.cursor).toBe('string');
    const filtered = await tool.invoke(
      { file, mode: 'select', paths: [filteredScores], limit: 2 },
      context,
    );
    expect(filtered).toMatchObject({
      totalMatches: 1_224,
      entries: [{ value: 92.5 }, { value: 85 }],
    });
    const aggregated = await tool.invoke(
      { file, mode: 'aggregate', paths: [filteredScores] },
      context,
    );
    expect(aggregated).toMatchObject({
      queryComplete: true,
      entries: [
        {
          aggregate: {
            count: 1_224,
            numericCount: 1_224,
            min: 85,
            max: 92.5,
            sum: 108_630,
            mean: 88.75,
          },
        },
      ],
    });
    expect(JSON.stringify(aggregated)).not.toContain(inspectMatcherRawMarker);
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true });
  }
}, 25_000);

test('the packaged parser enforces response budgets and binds cursors to the file and query', async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), 'ltcook-inspect-pagination-'));
  const context = {
    workspaceRoot,
    agentId: 'inspect-fixture',
    workspaceFileAccess: true,
    signal: new AbortController().signal,
  };
  try {
    const file = path.join(workspaceRoot, 'items.json');
    await writeFile(file, '[1,2,3]');
    const tool = createInspectTool();
    const query = { file: 'items.json', mode: 'get', paths: ['$[*]'], limit: 1 };
    const first = await tool.invoke(query, context);
    expect(first).toMatchObject({
      entries: [{ path: '$[0]', value: 1 }],
      outputOmitted: true,
    });
    expect(typeof first.cursor).toBe('string');
    const next = { ...query, cursor: first.cursor };
    expect(await tool.invoke(next, context)).toMatchObject({
      entries: [{ path: '$[1]', value: 2 }],
    });
    await expect(tool.invoke({ ...next, limit: 2 }, context)).rejects.toThrow('cursor');
    await writeFile(file, JSON.stringify(['x'.repeat(3000), 2, 3]));
    await expect(tool.invoke(next, context)).rejects.toThrow('cursor');
    const small = await tool.invoke({ ...query, maxOutputTokens: 256 }, context);
    expect(small).toMatchObject({
      entries: [],
      diagnostics: [expect.objectContaining({ code: 'result-budget' })],
    });
    expect(Buffer.byteLength(JSON.stringify(small))).toBeLessThanOrEqual(768);

    const unicode = '🧪'.repeat(220);
    await writeFile(file, JSON.stringify([unicode, 2, 3]));
    const multibyte = await tool.invoke({ ...query, maxOutputTokens: 256 }, context);
    expect(multibyte.entries).toMatchObject([{ path: '$[0]', value: unicode }]);
    expect(Buffer.byteLength(JSON.stringify(multibyte))).toBeGreaterThan(768);
    expect([...JSON.stringify(multibyte)].length).toBeLessThanOrEqual(768);

    await writeFile(file, JSON.stringify(['🧪'.repeat(5_000), 2, 3]));
    const byteLimited = await tool.invoke({ ...query, maxOutputTokens: 4_000 }, context);
    expect(byteLimited).toMatchObject({
      entries: [],
      diagnostics: [expect.objectContaining({ code: 'result-budget' })],
    });
    expect(Buffer.byteLength(JSON.stringify(byteLimited))).toBeLessThanOrEqual(16_000);
    expect(typeof byteLimited.cursor).toBe('string');
    const afterByteLimit = await tool.invoke(
      { ...query, maxOutputTokens: 4_000, cursor: byteLimited.cursor },
      context,
    );
    expect(afterByteLimit).toMatchObject({
      entries: [{ path: '$[1]', value: 2 }],
    });

    await writeFile(path.join(workspaceRoot, 'multiple.yaml'), 'name: first\n---\nname: second\n');
    expect(await tool.invoke({ file: 'multiple.yaml' }, context)).toMatchObject({
      documentCount: 2,
      entries: [
        { path: '$', document: 0 },
        { path: '$', document: 1 },
      ],
    });
    expect(
      await tool.invoke(
        { file: 'multiple.yaml', mode: 'get', paths: ["$['name']"], options: { document: 1 } },
        context,
      ),
    ).toMatchObject({
      entries: [{ path: "$['name']", document: 1, value: 'second' }],
    });
    await writeFile(
      path.join(workspaceRoot, 'multiple.yaml'),
      '---\n'.repeat(10_002) + 'name: last\n',
    );
    expect(
      await tool.invoke(
        { file: 'multiple.yaml', paths: ["$['name']"], options: { document: 10_001 } },
        context,
      ),
    ).toMatchObject({
      entries: [{ path: "$['name']", document: 10_001, value: 'last' }],
    });
    await writeFile(path.join(workspaceRoot, 'empty.toml'), '');
    await writeFile(path.join(workspaceRoot, 'empty.yaml'), '');
    await writeFile(path.join(workspaceRoot, 'empty.json'), '');
    expect(await tool.invoke({ file: 'empty.toml' }, context)).toMatchObject({
      entries: [{ path: '$', value: {} }],
    });
    expect(await tool.invoke({ file: 'empty.yaml' }, context)).toMatchObject({
      documentCount: 0,
      queryComplete: true,
      entries: [],
    });
    expect(await tool.invoke({ file: 'empty.json' }, context)).toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'invalid-document' })],
    });
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test('the parser supervisor bounds a stalled or memory-exhausted process', async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), 'ltcook-inspect-supervisor-'));
  const context = {
    workspaceRoot,
    agentId: 'inspect-fixture',
    workspaceFileAccess: true,
    signal: new AbortController().signal,
  };
  try {
    const file = { file: 'value.json' };
    const worker = path.join(workspaceRoot, 'parser.cjs');
    await writeFile(path.join(workspaceRoot, file.file), '1');
    for (const program of [
      'void setInterval(() => {}, 60000);',
      'const data = []; for (;;) data.push(Array(100000).fill(0));',
    ]) {
      await writeFile(worker, program);
      expect(await createInspectTool({ workerPath: worker }).invoke(file, context)).toMatchObject({
        queryComplete: false,
        diagnostics: [expect.objectContaining({ code: 'parser-unavailable' })],
      });
    }
    expect(await createInspectTool().invoke(file, context)).toMatchObject({
      entries: [{ path: '$', value: 1 }],
    });
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true });
  }
}, 20_000);

function inspect(
  text: string,
  format: Parameters<typeof parseInspectDocuments>[1],
  options: Partial<InspectOptions> = {},
) {
  return inspectDocuments(parseInspectDocuments(text, format), {
    file: 'fixture.' + format,
    format,
    budgetBytes: 4_000,
    ...options,
  });
}

test('normalizes selectors and preserves quoted keys and source ranges', () => {
  const key = 'a-"quote"\'🌱\\\n';
  const path = inspectMemberPath('$', key);
  expect(parseInspectSelector(path)).toEqual([{ kind: 'member', key }]);
  const result = inspect('{\n  "build-system": [true, false],\n  "nothing": null\n}', 'json', {
    mode: 'get',
    paths: ['$.nothing', '$["build-system"][-1]', '$.missing'],
  });
  expect(result).toMatchObject({
    entries: [
      { path: "$['nothing']", value: null, span: { startLine: 3, endLine: 3 } },
      { path: "$['build-system'][1]", value: false, span: { startLine: 2, endLine: 2 } },
    ],
    totalMatches: 2,
    diagnostics: [{ code: 'path-missing', selector: '$.missing' }],
  });
  expect(() => inspect('{"a":1}', 'json', { paths: ['$.a', '$..a'], limit: 1 })).toThrow(
    'Use a root, member, array index, or child wildcard selector.',
  );
});

test('compresses a large collection and labels observed field counts and variants', () => {
  const records = Array.from({ length: 100 }, (_, index) =>
    index % 2 ? { id: index, note: null } : { id: index },
  );
  const source = JSON.stringify({ agents: records });
  const result = inspect(source, 'json');
  expect(result).toMatchObject({
    sampled: true,
    queryComplete: true,
    entries: [
      {
        path: '$',
        structure: {
          fields: [
            {
              selector: "$['agents']",
              structure: {
                kind: 'array',
                count: 100,
                observed: 64,
                fields: [
                  {
                    selector: "$['agents'][*]['id']",
                    kinds: ['number'],
                    occurrences: 64,
                    observed: 64,
                  },
                  {
                    selector: "$['agents'][*]['note']",
                    kinds: ['null'],
                    occurrences: 32,
                    observed: 64,
                  },
                ],
                variants: [
                  { example: "$['agents'][0]", occurrences: 32 },
                  { example: "$['agents'][1]", occurrences: 32 },
                ],
              },
            },
          ],
        },
      },
    ],
  });
  const exact = inspect(source, 'json', {
    mode: 'get',
    paths: ["$['agents'][*]['note']"],
    limit: 1,
  });
  expect(exact).toMatchObject({
    totalMatches: 50,
    nextOffset: 1,
    queryComplete: true,
    outputOmitted: true,
    sampled: false,
    entries: [{ path: "$['agents'][1]['note']", value: null }],
  });
});

test('pages wildcard matches in order and diagnoses oversized exact values', () => {
  const source = JSON.stringify(['a'.repeat(5_000), 'one', 'two']);
  const options: Partial<InspectOptions> = {
    paths: ['$[*]'],
    mode: 'get',
    limit: 2,
    budgetBytes: 512,
  };
  const page = inspect(source, 'json', options);
  expect(page).toMatchObject({
    entries: [{ path: '$[1]', value: 'one' }],
    diagnostics: [{ code: 'result-budget', path: '$[0]' }],
    totalMatches: 3,
    returnedMatches: 1,
    nextOffset: 2,
    queryComplete: true,
    outputOmitted: true,
    sampled: false,
  });
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(512);
  expect(inspect(source, 'json', { ...options, offset: page.nextOffset }).entries).toMatchObject([
    { path: '$[2]', value: 'two' },
  ]);
});

test('preserves lossless number and temporal types alongside exact values', () => {
  expect(inspect('{"n":9007199254740993}', 'json', { mode: 'get' })).toMatchObject({
    entries: [
      {
        value: { n: '9007199254740993' },
        types: [{ path: "$['n']", type: 'number' }],
      },
    ],
  });
  expect(inspect('released = 2026-11-30', 'toml', { mode: 'get' })).toMatchObject({
    entries: [
      {
        value: { released: '2026-11-30' },
        types: [{ path: "$['released']", type: 'date' }],
      },
    ],
  });
  expect(() => inspect('{"same":null,"same":1}', 'json')).toThrow('duplicate key');
});

test('previews long strings in auto and supports YAML document and alias navigation', () => {
  expect(inspect(JSON.stringify('b'.repeat(2_000)), 'json')).toMatchObject({
    entries: [{ structure: { kind: 'string', length: 2_000, preview: 'b'.repeat(120) } }],
    outputOmitted: true,
  });
  const yaml = 'first: true\n---\nanchor: &ref\n  a: false\nnext: *ref\n';
  expect(inspect(yaml, 'yaml')).toMatchObject({
    documentCount: 2,
    entries: [
      { document: 0, path: '$' },
      { document: 1, path: '$' },
    ],
  });
  expect(() => inspect(yaml, 'yaml', { mode: 'get', paths: ['$.next.a'] })).toThrow(
    'Select a document',
  );
  expect(inspect(yaml, 'yaml', { document: 1, mode: 'get', paths: ['$.next.a'] })).toMatchObject({
    entries: [
      { document: 1, path: "$['next']['a']", value: false, span: { startLine: 4, endLine: 4 } },
    ],
  });
  expect(() => inspect('root: &root [*root]', 'yaml')).toThrow();
});

test('separates an incomplete traversal from output pagination and sampling', () => {
  const values = Array<number>(4_200).fill(0);
  const result = inspect(JSON.stringify(values), 'json', {
    mode: 'get',
    paths: Array<string>(16).fill('$[*]'),
    limit: 1,
  });
  expect(result).toMatchObject({
    entries: [{ path: '$[0]', value: 0 }],
    queryComplete: false,
    outputOmitted: true,
    sampled: false,
    diagnostics: [{ code: 'query-limit' }],
  });
  expect(result.totalMatches).toBeUndefined();
});

test('selects literal comparisons in order and projects rows with explicit missing cells', () => {
  const source = JSON.stringify({
    items: [
      { enabled: true, metadata: { name: 'first' }, note: null },
      { enabled: false, metadata: { name: 'skip' } },
      { enabled: true, metadata: { name: 'second' } },
    ],
  });
  const options: Partial<InspectOptions> = {
    mode: 'select',
    paths: ['$.items[?(@.enabled == true)]'],
    fields: ['$.metadata.name', '$.note'],
    limit: 1,
  };
  const first = inspect(source, 'json', options);
  expect(first).toMatchObject({
    columns: ['$.metadata.name', '$.note'],
    entries: [{ path: "$['items'][0]", row: ['first', null] }],
    totalMatches: 2,
    nextOffset: 1,
  });
  expect(inspect(source, 'json', { ...options, offset: first.nextOffset })).toMatchObject({
    entries: [{ path: "$['items'][2]", row: ['second', null], missing: [1] }],
    totalMatches: 2,
  });
  expect(() =>
    inspect(source, 'json', { ...options, paths: ['$.items[?length(@.note) > 1]'] }),
  ).toThrow();
});

test('compares exact numeric lexemes and keeps CSV numeric coercion opt-in', () => {
  expect(
    inspect('[9007199254740992,9007199254740993,2e1000]', 'json', {
      mode: 'select',
      paths: ['$[? @ > 9007199254740992]'],
    }),
  ).toMatchObject({
    entries: [
      { path: '$[1]', value: '9007199254740993', types: [{ path: '$[1]', type: 'number' }] },
      { path: '$[2]', value: '2e1000', types: [{ path: '$[2]', type: 'number' }] },
    ],
  });
  const csv = parseInspectDocuments('{"columns":["n"],"rows":[{"n":"2"},{"n":"10"}]}', 'json');
  const options: InspectOptions = {
    file: 'fixture.csv',
    format: 'csv',
    mode: 'select',
    paths: ['$.rows[?@.n >= 10]'],
    fields: ['$.n'],
    budgetBytes: 4_000,
  };
  expect(inspectDocuments(csv, options).entries).toEqual([]);
  expect(inspectDocuments(csv, { ...options, numericColumns: ['n'] })).toMatchObject({
    entries: [{ path: "$['rows'][1]", row: ['10'] }],
  });
});

test('finds literal key, path, and scalar substrings without case sensitivity', () => {
  const source = '{"requestTimeout":120,"nested":{"name":"TIMEOUT elapsed"}}';
  expect(inspect(source, 'json', { mode: 'find', match: 'timeOUT' })).toMatchObject({
    entries: [
      { path: "$['requestTimeout']", value: 120 },
      { path: "$['nested']['name']", value: 'TIMEOUT elapsed' },
    ],
    totalMatches: 2,
  });
  expect(inspect(source, 'json', { mode: 'find', match: 'time.*' }).entries).toEqual([]);
});

test('profiles counts and numeric summaries while labeling sampled observations', () => {
  const exact = inspect('[{"n":2},{"n":4},{"n":null},{"n":""},{}]', 'json', {
    mode: 'profile',
    fields: ['$.n'],
  });
  expect(exact).toMatchObject({
    sampled: false,
    entries: [
      {
        profile: {
          count: 5,
          observed: 5,
          sampled: false,
          fields: [
            {
              selector: '$.n',
              missing: 1,
              nulls: 1,
              empty: 1,
              distinct: 4,
              numeric: { count: 2, min: 2, max: 4, mean: 3, median: 3 },
            },
          ],
        },
      },
    ],
  });
  const values = JSON.stringify(Array.from({ length: 520 }, () => ({ n: 2 })));
  expect(inspect(values, 'json', { mode: 'profile', fields: ['$.n'] })).toMatchObject({
    sampled: true,
    queryComplete: true,
    entries: [{ profile: { count: 520, observed: 512, sampled: true, method: 'prefix' } }],
  });
});

test('describes CSV columns and retains raw cells in exact retrieval', () => {
  const csv = parseInspectDocuments(
    '{"columns":["name","total"],"rows":[{"name":"a","total":"02"},{"name":"b","total":"8"},{"name":""}]}',
    'json',
  );
  const options: InspectOptions = { file: 'fixture.csv', format: 'csv', budgetBytes: 4_000 };
  expect(inspectDocuments(csv, options)).toMatchObject({
    entries: [
      {
        path: "$['rows']",
        profile: {
          count: 3,
          fields: [
            { selector: "$['name']", path: "$['rows'][*]['name']", empty: 1, missing: 0 },
            {
              selector: "$['total']",
              path: "$['rows'][*]['total']",
              types: { integer: 2 },
              missing: 1,
              numeric: { mean: 5 },
            },
          ],
        },
      },
    ],
  });
  expect(
    inspectDocuments(csv, { ...options, mode: 'get', paths: ['$.rows[0].total'] }),
  ).toMatchObject({
    entries: [{ path: "$['rows'][0]['total']", value: '02' }],
  });
  expect(
    inspectDocuments(csv, { ...options, mode: 'get', paths: ["$['rows'][*]['total']"] }),
  ).toMatchObject({
    entries: [
      { path: "$['rows'][0]['total']", value: '02' },
      { path: "$['rows'][1]['total']", value: '8' },
    ],
  });
});

test('profiles numerically equivalent lexemes without changing their displayed values', () => {
  expect(inspect('[1.0, 1, 1e0]', 'json', { mode: 'profile' })).toMatchObject({
    entries: [
      {
        profile: {
          fields: [{ distinct: 1, common: [{ type: 'number', value: '1.0', count: 3 }] }],
        },
      },
    ],
  });
  expect(inspect('n = [1_000, 2_000]', 'toml', { mode: 'profile', paths: ['$.n'] })).toMatchObject({
    entries: [
      {
        profile: { fields: [{ numeric: { count: 2, min: 1000, max: 2000, mean: 1500 } }] },
      },
    ],
  });
});
