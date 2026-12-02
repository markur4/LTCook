import { expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  estimateMemoryTokens,
  memoryPreview,
} from '../../../runtime/src/paseo-plugin/server/memory-text.js';
import {
  ConversationRecords,
  type MemorySource,
} from '../../../runtime/src/session-memory/conversation.js';
import { PastedDocuments } from '../../../runtime/src/session-memory/pasted-documents.js';
import type { MemorySourceMessage } from '../../../runtime/src/session-memory/units.js';

test('shares the code-point estimate and preserves a whole Unicode preview around evidence', () => {
  expect(estimateMemoryTokens('é𝄞🧪x')).toBe(2);
  expect(memoryPreview('🧪é𝄞x', 1)).toBe('🧪é𝄞');
  expect(memoryPreview('前🧪src/check.ts 次の記録', 5, '', ['src/check.ts'])).toBe(
    '🧪src/check.ts 次',
  );
});

function timeline(get: () => { epoch: string; messages: MemorySourceMessage[] }): MemorySource {
  return {
    async read(_id, cursor, direction) {
      const { epoch, messages } = get();
      const latest = messages.at(-1)?.seq ?? -1;
      const page =
        direction === 'tail'
          ? messages.slice(-2)
          : direction === 'before'
            ? messages.filter(({ seq }) => seq < cursor!.seq).slice(-2)
            : messages.filter(({ seq }) => seq > (cursor?.seq ?? -1)).slice(0, 2);
      return {
        epoch,
        latest,
        through: page.at(-1)?.seq ?? cursor?.seq ?? -1,
        start: page[0]?.seq,
        earliest: messages[0]?.seq,
        messages: page.map((item) => ({ ...item })),
        reset: cursor !== undefined && cursor.epoch !== epoch,
      };
    },
  };
}

test('stops fetching older originals when the delegation deadline expires', async () => {
  const messages: MemorySourceMessage[] = [
    ...Array.from({ length: 8 }, (_, index) => ({
      seq: index + 1,
      author: 'user' as const,
      text: `Original evidence ${index}`,
    })),
  ];
  const source = timeline(() => ({ epoch: 'one', messages }));
  const deadline = new AbortController();
  let pages = 0;
  const memory = new ConversationRecords({
    databasePath: ':memory:',
    source: {
      async read(...args) {
        const page = await source.read(...args);
        if (args[2] === 'before') {
          pages++;
          deadline.abort();
        }
        return page;
      },
    },
  });
  try {
    await expect(memory.handoff('leader', 'Locate absent.ts.', deadline.signal)).rejects.toThrow();
    expect(pages).toBe(1);
  } finally {
    await memory.close();
  }
});

test('re-reads an existing recovery baseline before accepting an archive checkpoint', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-memory-checkpoint-'));
  let available = true;
  const source = timeline(() => ({
    epoch: 'one',
    messages: [{ seq: 1, author: 'user', text: 'Original evidence.' }],
  }));
  const options = {
    databasePath: path.join(root, 'conversation.sqlite'),
    source: {
      async read(...args: Parameters<MemorySource['read']>) {
        if (!available && args[2] !== 'tail') throw new Error('Private provider details');
        return source.read(...args);
      },
    },
  };
  let memory = new ConversationRecords(options);
  try {
    await memory.recover(['temporary']);
    await memory.close();
    memory = new ConversationRecords(options);
    available = false;
    await expect(memory.checkpoint('temporary')).rejects.toThrow(
      'Conversation history is unavailable.',
    );
    available = true;
    const expected = { epoch: 'one', position: 1 };
    await expect(
      Promise.all([memory.checkpoint('temporary'), memory.checkpoint('temporary')]),
    ).resolves.toEqual([expected, expected]);
    await expect(memory.checkpoint('temporary')).resolves.toEqual(expected);
  } finally {
    await memory.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('verifies a known empty history but refuses an incomplete prefix or active turn', async () => {
  let messages: MemorySourceMessage[] = [];
  const memory = new ConversationRecords({
    databasePath: ':memory:',
    source: timeline(() => ({ epoch: 'one', messages })),
  });
  try {
    await expect(memory.checkpoint('temporary')).resolves.toEqual({ epoch: 'one', position: -1 });
    messages = [{ seq: 3, author: 'user', text: 'The only surviving message.' }];
    await expect(memory.checkpoint('temporary')).rejects.toThrow();
    messages = [{ seq: 1, author: 'user', text: 'Pending request.', turnId: 'turn' }];
    memory.turn('temporary', { turnId: 'turn', outcome: 'running' });
    await expect(memory.checkpoint('temporary')).rejects.toThrow();
    memory.turn('temporary', { turnId: 'turn', outcome: 'completed' });
    await expect(memory.checkpoint('temporary')).resolves.toEqual({ epoch: 'one', position: 1 });
  } finally {
    await memory.close();
  }
});

test('rejects a history reset during a checkpoint and allows retry on a stable epoch', async () => {
  let epoch = 'one';
  let replaceAtFinalRead = true;
  let readCount = 0;
  const source = timeline(() => ({
    epoch,
    messages: [{ seq: 1, author: 'user', text: 'Conversation evidence.' }],
  }));
  const memory = new ConversationRecords({
    databasePath: ':memory:',
    source: {
      async read(...args) {
        if (args[2] === 'tail' && ++readCount === 2 && replaceAtFinalRead) epoch = 'two';
        return source.read(...args);
      },
    },
  });
  try {
    await expect(memory.checkpoint('temporary')).rejects.toThrow();
    replaceAtFinalRead = false;
    await expect(memory.checkpoint('temporary')).resolves.toEqual({ epoch: 'two', position: 1 });
  } finally {
    await memory.close();
  }
});

test('persists exact signed pasted bytes and removes an invalidated attachment', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-paste-'));
  const store = new PastedDocuments(directory, 'receipt-secret');
  const original = '  tricky 🧪\r\nreference\n\n';
  try {
    const signed = await store.draft(original);
    const submitted = 'Review this reference.\n\n' + signed.text;
    const projected = await store.project('native-agent', 'one', 7, submitted);
    expect(projected.text).toBe('Review this reference.');
    expect(projected.attachments[0]?.text).toBe(original);
    const files = await readdir(directory, { recursive: true });
    const file = files.find((entry) => entry.endsWith('.txt'));
    expect(file).toBeDefined();
    expect(await readFile(path.join(directory, file!), 'utf8')).toBe(original);
    const tampered = await store.project(
      'native-agent',
      'one',
      8,
      submitted.replace('reference\n\n', 'changed\n\n'),
    );
    expect(tampered.attachments).toEqual([]);
    await store.invalidate('native-agent', 'one', 7);
    expect(
      (await readdir(directory, { recursive: true })).some((entry) => entry.endsWith('.txt')),
    ).toBe(false);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
