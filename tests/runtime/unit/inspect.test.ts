import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseInspectDocuments,
  type InspectFormat,
} from '../../../runtime/src/repository/inspect/adapters.js';
import {
  inspectDocuments,
  type InspectOptions,
} from '../../../runtime/src/repository/inspect/engine.js';
import {
  inspectMemberPath,
  parseInspectSelector,
} from '../../../runtime/src/repository/inspect/selectors.js';
import { createInspectTool } from '../../../runtime/src/tools/inspect.js';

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
    expect(Buffer.byteLength(JSON.stringify(small))).toBeLessThanOrEqual(1024);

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

function inspect(text: string, format: InspectFormat, options: Partial<InspectOptions> = {}) {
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
