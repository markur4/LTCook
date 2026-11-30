import { createHash } from 'node:crypto';
import { link, lstat, mkdir, opendir, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RE2JS } from 're2js';
import { z } from 'zod';
import { readBoundedFile } from '../repository/filesystem.js';
import {
  clipRunText,
  runStreamBytes,
  sanitizeRunStream,
  type RunOutput,
} from './run-diagnostics.js';

type Stream = 'stdout' | 'stderr';

export interface RunLogQuery {
  stream?: Stream | 'all';
  pattern?: string;
  context?: number;
  head?: number;
  tail?: number;
  startLine?: number;
  endLine?: number;
  cursor?: string;
  limit?: number;
}

export interface RunLogLine {
  stream: Stream;
  line: number;
  text: string;
  truncated?: true;
}

export interface RunLogPage {
  reference: string;
  rows: RunLogLine[];
  truncated: boolean;
  omitted: number;
  nextCursor?: string;
}

const storedLog = z.strictObject({
  stdout: z.string().max(runStreamBytes),
  stderr: z.string().max(runStreamBytes),
  truncated: z.boolean(),
});
const maxRecordBytes = 2 * runStreamBytes * 6 + 512; // < Account for JSON escapes, including lone surrogates.
const maxCaptures = 128;
const maxPageBytes = 12 * 1024;
const maxLineBytes = 1000;

function logName(id: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,95}$/.test(id)) throw new Error('Invalid run identifier.');
  return `run-${id}.json`;
}

export class RunLogCapacityError extends Error {
  constructor() {
    super('Run log storage is full. Existing captures have been preserved.');
    this.name = 'RunLogCapacityError';
  }
}

async function reserveCapture(
  directory: string,
  capacity: number,
  assertUnchanged: () => Promise<void>,
) {
  // > Flat captures from before slot accounting consume capacity too. A slot-backed
  // > capture retains its slot hard link for as long as it occupies storage.
  let available = capacity;
  for await (const entry of await opendir(directory)) {
    if (!/^run-[a-z0-9][a-z0-9_-]{0,95}\.json$/.test(entry.name) || !entry.isFile()) continue;
    const info = await lstat(path.join(directory, entry.name));
    if (info.nlink === 1 && --available === 0) throw new RunLogCapacityError();
  }
  await assertUnchanged();
  for (let index = 0; index < available; index++) {
    const slot = path.join(directory, `.slot-${index}`);
    try {
      await mkdir(slot, { mode: 0o700 });
      return slot;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new RunLogCapacityError();
}

async function releaseUnpublishedCapture(slot: string, file: string) {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (info && info.nlink !== 1) return;
  await rm(file, { force: true });
  await rmdir(slot);
}

function numberInRange(value: number | undefined, min: number, max: number, field: string) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max))
    throw new Error(`Invalid Run log ${field}.`);
  return value;
}

function normalize(query: RunLogQuery) {
  const stream = query.stream ?? 'all';
  if (!['all', 'stdout', 'stderr'].includes(stream)) throw new Error('Invalid Run log stream.');
  const head = numberInRange(query.head, 1, 20_000, 'head');
  const tail = numberInRange(query.tail, 1, 20_000, 'tail');
  const startLine = numberInRange(query.startLine, 1, 20_000, 'startLine');
  const endLine = numberInRange(query.endLine, 1, 20_000, 'endLine');
  if (
    (head && tail) ||
    ((head || tail) && (startLine || endLine)) ||
    (startLine && endLine && startLine > endLine)
  )
    throw new Error('Use one Run log range, head or tail.');
  const pattern = query.pattern;
  if (
    pattern !== undefined &&
    (typeof pattern !== 'string' ||
      !pattern.length ||
      pattern.length > 512 ||
      /[\0\r\n]/.test(pattern))
  )
    throw new Error('Run log pattern must be at most 512 characters on one line.');
  const context = numberInRange(query.context, 0, 20, 'context') ?? 0;
  if (context > 0 && pattern === undefined) throw new Error('Run log context requires a pattern.');
  const limit = numberInRange(query.limit, 1, 200, 'limit') ?? 100;
  return { stream, pattern, context, head, tail, startLine, endLine, limit };
}

function compilePattern(pattern: string | undefined) {
  if (pattern === undefined) return;
  try {
    return RE2JS.compile(pattern);
  } catch {
    throw new Error('Run log pattern must be a valid RE2 regular expression.');
  }
}

function selectLines(
  stream: Stream,
  text: string,
  query: ReturnType<typeof normalize>,
  pattern: RE2JS | undefined,
) {
  if (!text || (query.stream !== 'all' && query.stream !== stream)) return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const start = (query.startLine ?? 1) - 1;
  const end = Math.min(query.endLine ?? lines.length, lines.length);
  const selected: RunLogLine[] = [];
  if (pattern) {
    let first = start;
    for (let index = start; index < end; index++) {
      if (!pattern.test(lines[index]!)) continue;
      const last = Math.min(end, index + query.context + 1);
      first = Math.max(first, index - query.context);
      while (first < last) {
        selected.push({ stream, line: first + 1, text: lines[first]! });
        first++;
      }
    }
    return selected;
  }
  for (let index = start; index < end; index++)
    selected.push({ stream, line: index + 1, text: lines[index]! });
  return selected;
}

function pageOffset(cursor: string | undefined, signature: string, count: number) {
  if (cursor === undefined) return 0;
  const parsed = /^(\d{1,5})\.([a-f0-9]{64})$/.exec(cursor);
  const offset = Number(parsed?.[1]);
  if (parsed?.[2] !== signature || !Number.isSafeInteger(offset) || offset < 1 || offset > count)
    throw new Error('Run log cursor expired or does not match the query.');
  return offset;
}

/** Storage for immutable Run captures. Authorization and retention ownership remain with Run. */
export class RunLogStore {
  constructor(
    private readonly stateDirectory: string,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly captureCapacity = maxCaptures,
  ) {
    if (
      !Number.isSafeInteger(captureCapacity) ||
      captureCapacity < 1 ||
      captureCapacity > maxCaptures
    )
      throw new Error('Invalid Run log storage capacity.');
  }

  private async openDirectory(create: boolean) {
    if (!path.isAbsolute(this.stateDirectory)) throw new Error('Invalid Run log state location.');
    const root = await realpath(this.stateDirectory);
    const directory = path.join(root, 'run-logs');
    if (create) {
      await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    const identity = await lstat(directory, { bigint: true });
    if (
      !identity.isDirectory() ||
      (process.getuid &&
        (identity.uid !== BigInt(process.getuid()) || (identity.mode & 0o077n) !== 0n)) ||
      path.relative(directory, await realpath(directory)) !== ''
    )
      throw new Error('Run log storage is not private.');
    return {
      directory,
      assertUnchanged: async () => {
        const current = await lstat(directory, { bigint: true });
        if (
          !current.isDirectory() ||
          current.ino !== identity.ino ||
          current.dev !== identity.dev ||
          current.mode !== identity.mode ||
          current.uid !== identity.uid ||
          path.relative(directory, await realpath(directory)) !== ''
        )
          throw new Error('Run log storage changed.');
      },
    };
  }

  async write(id: string, output: RunOutput): Promise<void> {
    const name = logName(id);
    const environment = { ...this.environment, ...output.environment };
    const stdout = sanitizeRunStream(output.stdout, environment, output.truncated);
    const stderr = sanitizeRunStream(output.stderr, environment, output.truncated);
    const content = JSON.stringify({
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: Boolean(output.truncated || stdout.truncated || stderr.truncated),
    });
    const { directory, assertUnchanged } = await this.openDirectory(true).catch(() => {
      throw new Error('Run log storage is unavailable or not private.');
    });
    const slot = await reserveCapture(directory, this.captureCapacity, assertUnchanged).catch(
      (error: unknown) => {
        if (error instanceof RunLogCapacityError) throw error;
        throw new Error('Run log storage is unavailable or not private.');
      },
    );
    const capture = path.join(slot, 'capture.json');
    let published = false;
    try {
      await assertUnchanged();
      await writeFile(capture, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await assertUnchanged();
      // > Publish the fully written capture atomically and never replace evidence for a run ID.
      await link(capture, path.join(directory, name));
      published = true;
      await assertUnchanged();
    } catch {
      throw new Error('Run log capture could not be stored.');
    } finally {
      // > A lost writer can strand a slot. Automatically reusing an uncertain slot
      // > could delete live evidence or admit an extra capture, so leave it reserved.
      if (!published)
        await assertUnchanged()
          .then(() => releaseUnpublishedCapture(slot, capture))
          .catch(() => undefined);
    }
  }

  async read(id: string, query: RunLogQuery = {}): Promise<RunLogPage> {
    const name = logName(id);
    const selection = normalize(query);
    const pattern = compilePattern(selection.pattern);
    let content: Buffer;
    let record: z.infer<typeof storedLog>;
    try {
      const { directory, assertUnchanged } = await this.openDirectory(false);
      const file = path.join(directory, name);
      const entry = await lstat(file, { bigint: true });
      if (
        !entry.isFile() ||
        (process.getuid && (entry.uid !== BigInt(process.getuid()) || (entry.mode & 0o077n) !== 0n))
      )
        throw new Error('Run log capture is not private.');
      const retained = await readBoundedFile(file, maxRecordBytes);
      if (!retained) throw new Error('Run log capture exceeded its storage limit.');
      await assertUnchanged();
      content = retained;
      record = storedLog.parse(JSON.parse(content.toString()) as unknown);
      if (
        Buffer.byteLength(record.stdout) > runStreamBytes ||
        Buffer.byteLength(record.stderr) > runStreamBytes
      )
        throw new Error('Run log capture exceeded its stream limit.');
    } catch {
      throw new Error('Run logs are unavailable.');
    }

    let selected = [
      ...selectLines('stdout', record.stdout, selection, pattern),
      ...selectLines('stderr', record.stderr, selection, pattern),
    ];
    if (selection.head !== undefined) selected = selected.slice(0, selection.head);
    if (selection.tail !== undefined) selected = selected.slice(-selection.tail);
    const signature = createHash('sha256')
      .update(content)
      .update(JSON.stringify([id, selection]))
      .digest('hex');
    const start = pageOffset(query.cursor, signature, selected.length);
    const rows: RunLogLine[] = [];
    let size = 0;
    for (const row of selected.slice(start, start + selection.limit)) {
      const text = clipRunText(row.text, maxLineBytes);
      const entry = text === row.text ? row : { ...row, text, truncated: true as const };
      size += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (size > maxPageBytes) break;
      rows.push(entry);
    }
    const next = start + rows.length;
    return {
      reference: id,
      rows,
      truncated: record.truncated,
      omitted: selected.length - next,
      ...(next < selected.length && { nextCursor: `${next}.${signature}` }),
    };
  }
}
