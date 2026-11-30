import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RunLogCapacityError, RunLogStore } from '../../../runtime/src/operations/run-logs.js';

async function fixture() {
  const state = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-run-logs-'));
  return {
    state,
    store: new RunLogStore(state, {}),
    close: () => rm(state, { recursive: true, force: true }),
  };
}

test('Run log pages deduplicate overlapping context, retain source lines and bind cursors', async () => {
  const { store, close } = await fixture();
  try {
    await store.write('run-1', {
      stdout: 'before\nTypeError: first\nmiddle\nTypeError: second\nafter\n',
      stderr: 'other output\nTypeError: third\n',
    });
    const request = {
      stream: 'stdout',
      pattern: 'TypeError: (first|second)',
      context: 1,
      limit: 3,
    } as const;
    const first = await store.read('run-1', request);
    expect(first).toMatchObject({
      reference: 'run-1',
      rows: [
        { stream: 'stdout', line: 1, text: 'before' },
        { stream: 'stdout', line: 2, text: 'TypeError: first' },
        { stream: 'stdout', line: 3, text: 'middle' },
      ],
      truncated: false,
      omitted: 2,
    });
    expect(first.nextCursor).toBeDefined();
    const next = await store.read('run-1', { ...request, cursor: first.nextCursor });
    expect(next).toEqual({
      reference: 'run-1',
      rows: [
        { stream: 'stdout', line: 4, text: 'TypeError: second' },
        { stream: 'stdout', line: 5, text: 'after' },
      ],
      truncated: false,
      omitted: 0,
    });
    await expect(
      store.read('run-1', {
        ...request,
        stream: 'stderr',
        cursor: first.nextCursor,
      }),
    ).rejects.toThrow('cursor');

    expect((await store.read('run-1', { stream: 'stderr', tail: 1 })).rows).toEqual([
      { stream: 'stderr', line: 2, text: 'TypeError: third' },
    ]);
    expect(
      (await store.read('run-1', { startLine: 2, endLine: 2 })).rows.map(({ stream, line }) => [
        stream,
        line,
      ]),
    ).toEqual([
      ['stdout', 2],
      ['stderr', 2],
    ]);
    await expect(store.read('run-1', { pattern: '(?=TypeError)' })).rejects.toThrow('RE2');
  } finally {
    await close();
  }
});

test('Run log storage is private, redacted, bounded, and immutable for a completed run', async () => {
  const { state, store, close } = await fixture();
  try {
    const secret = 'fixture-private-value';
    await store.write('run-2', {
      stdout: `secret with styling: fixture-\u001b[31mprivate-value\u001b[0m\n${'🚀'.repeat(75_000)}`,
      stderr: 'Authorization: Basic not-a-real-credential\n',
      environment: { FIXTURE_TOKEN: secret },
    });
    const file = path.join(state, 'run-logs', 'run-run-2.json');
    const stored = await readFile(file, 'utf8');
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain('not-a-real-credential');
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o077).toBe(0);
      expect((await stat(path.dirname(file))).mode & 0o077).toBe(0);
    }
    expect(await store.read('run-2')).toEqual({
      reference: 'run-2',
      rows: [
        { stream: 'stdout', line: 1, text: 'secret with styling: <redacted>' },
        { stream: 'stderr', line: 1, text: 'Authorization: <redacted>' },
      ],
      truncated: true,
      omitted: 0,
    });
    await expect(store.write('run-2', { stdout: 'replacement', stderr: '' })).rejects.toThrow(
      'could not be stored',
    );
    expect(await readFile(file, 'utf8')).toBe(stored);
    await expect(store.read('../run-2')).rejects.toThrow('Invalid run identifier');

    await store.write('partial', {
      stdout: 'ready\nfixture-private-v',
      stderr: '',
      truncated: true,
      environment: { FIXTURE_TOKEN: secret },
    });
    expect(await store.read('partial')).toEqual({
      reference: 'partial',
      rows: [{ stream: 'stdout', line: 1, text: 'ready' }],
      truncated: true,
      omitted: 0,
    });
  } finally {
    await close();
  }
});

test('Run log pages bound serialized rows without dropping the next line', async () => {
  const { store, close } = await fixture();
  try {
    const line = '"'.repeat(1500);
    await store.write('run-3', { stdout: Array(20).fill(line).join('\n'), stderr: '' });
    const first = await store.read('run-3');
    expect(first.truncated).toBe(false);
    expect(first.rows.length).toBeLessThan(20);
    expect(first.rows[0]).toMatchObject({ line: 1, truncated: true });
    expect(Buffer.byteLength(JSON.stringify(first.rows))).toBeLessThanOrEqual(12 * 1024);
    expect(first.nextCursor).toBeDefined();
    const next = await store.read('run-3', { cursor: first.nextCursor });
    expect(next.rows[0]?.line).toBe(first.rows.length + 1);
    expect((await store.read('run-3', { pattern: '^(a+)+b$' })).rows).toEqual([]);
  } finally {
    await close();
  }
});

test('Run log writers compete for the same finite storage capacity', async () => {
  const { state, close } = await fixture();
  try {
    const first = new RunLogStore(state, {}, 2);
    const second = new RunLogStore(state, {}, 2);
    const ids = ['one', 'two', 'three', 'four'];
    const results = await Promise.allSettled(
      ids.map((id, index) =>
        (index % 2 === 0 ? first : second).write(id, { stdout: id, stderr: '' }),
      ),
    );
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
    for (const [index, result] of results.entries()) {
      const id = ids[index]!;
      if (result.status === 'fulfilled') {
        expect((await second.read(id)).rows).toEqual([{ stream: 'stdout', line: 1, text: id }]);
      } else {
        expect(result.reason).toBeInstanceOf(RunLogCapacityError);
        await expect(second.read(id)).rejects.toThrow('Run logs are unavailable');
      }
    }
    await expect(first.write('extra', { stdout: '', stderr: '' })).rejects.toThrow(
      'Run log storage is full',
    );
  } finally {
    await close();
  }
});

test('Run log capacity preserves older captures and releases a failed unpublished slot', async () => {
  const { state, close } = await fixture();
  try {
    const directory = path.join(state, 'run-logs');
    await mkdir(directory, { mode: 0o700 });
    await writeFile(
      path.join(directory, 'run-existing.json'),
      '{"stdout":"preserved","stderr":"","truncated":false}',
      { mode: 0o600 },
    );
    const store = new RunLogStore(state, {}, 2);
    await expect(store.write('existing', { stdout: 'replacement', stderr: '' })).rejects.toThrow(
      'could not be stored',
    );
    await store.write('new', { stdout: 'new output', stderr: '' });
    await expect(store.write('excess', { stdout: '', stderr: '' })).rejects.toBeInstanceOf(
      RunLogCapacityError,
    );
    expect((await store.read('existing')).rows[0]?.text).toBe('preserved');
    expect((await store.read('new')).rows[0]?.text).toBe('new output');
  } finally {
    await close();
  }
});

test('Run log reservations abandoned by a lost writer remain reserved', async () => {
  const { state, close } = await fixture();
  try {
    const directory = path.join(state, 'run-logs');
    await mkdir(directory, { mode: 0o700 });
    await mkdir(path.join(directory, '.slot-0'), { mode: 0o700 });
    const store = new RunLogStore(state, {}, 2);
    await store.write('surviving', { stdout: 'still writable', stderr: '' });
    await expect(store.write('excess', { stdout: '', stderr: '' })).rejects.toBeInstanceOf(
      RunLogCapacityError,
    );
    expect((await stat(path.join(directory, '.slot-0'))).isDirectory()).toBe(true);
    expect((await store.read('surviving')).rows[0]?.text).toBe('still writable');
  } finally {
    await close();
  }
});

test.skipIf(process.platform === 'win32')(
  'Run log retrieval refuses a symlink outside storage',
  async () => {
    const { state, store, close } = await fixture();
    try {
      await store.write('ordinary', { stdout: '', stderr: '' });
      const external = path.join(state, 'unrelated.json');
      await writeFile(external, '{"stdout":"unrelated","stderr":"","truncated":false}', {
        mode: 0o600,
      });
      await symlink(external, path.join(state, 'run-logs', 'run-linked.json'));
      await expect(store.read('linked')).rejects.toThrow('Run logs are unavailable');
    } finally {
      await close();
    }
  },
);
