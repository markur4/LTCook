import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DocumentReference,
  PassCheckoutIntent,
  PlanPassSpec,
  PlanPresentation,
  PlanningRecord,
} from '../workflow-api/index.js';

const maxPlanBytes = 256 * 1024;

export function safeDocument(directory: string, candidate: string): void {
  if (path.dirname(candidate) !== directory || fs.realpathSync(directory) !== directory) {
    throw new Error('Document directory must not use a symbolic link');
  }
  const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(candidate) !== candidate)) {
    throw new Error('Document must be a regular file without a symbolic link');
  }
}

function fileIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function unchangedFile(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  return (
    after.isFile() &&
    fileIdentity(before) === fileIdentity(after) &&
    before.nlink === after.nlink &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

interface DocumentSnapshot {
  identity: string;
  digest: string;
  nativeRevision?: string;
}

function snapshotDocument(file: string, maxLinks = 1) {
  const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry) return;
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!unchangedFile(entry, stat) || stat.nlink > BigInt(maxLinks))
      throw new Error('Document was replaced or linked');
    if (stat.size > BigInt(maxPlanBytes)) throw new Error('Document must be at most 256 KiB');
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error('Document changed while reading');
      offset += count;
    }
    if (
      !unchangedFile(stat, fs.fstatSync(fd, { bigint: true })) ||
      !unchangedFile(stat, fs.lstatSync(file, { bigint: true }))
    )
      throw new Error('Document changed while reading');
    return {
      bytes,
      snapshot: {
        identity: fileIdentity(stat),
        // > Match the pinned Paseo file panel’s version token.
        nativeRevision: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`,
        digest: createHash('sha256').update(bytes).digest('hex'),
      },
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function readDocumentBytes(file: string): Buffer | undefined {
  safeDocument(path.dirname(file), file);
  if (process.platform === 'linux')
    return withDocumentDirectory(
      path.dirname(file),
      (directory) => snapshotDocument(path.join(directory, path.basename(file)))?.bytes,
    );
  const captured = snapshotDocument(file);
  safeDocument(path.dirname(file), file);
  return captured?.bytes;
}

export function readPlanMarkdown(record: PlanningRecord): string {
  const bytes = readDocumentBytes(record.plan.path);
  if (!bytes?.length)
    throw new Error('Assigned Team must write a nonempty Plan of at most 256 KiB');
  const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (markdown.includes('\0')) throw new Error('Assigned Plan must contain UTF-8 Markdown');
  return markdown;
}

export function documentDigest(file: string): string | undefined {
  const bytes = readDocumentBytes(file);
  if (bytes) return createHash('sha256').update(bytes).digest('hex');
}

export function planPresentation(
  markdown: string,
  passSpecs: PlanPassSpec[],
  goal?: PlanPresentation['goal'],
  scope?: PlanPresentation['scope'],
): PlanPresentation {
  const content = scope
    ? [markdown, passSpecs, goal ?? null, scope]
    : goal
      ? [markdown, passSpecs, goal]
      : [markdown, passSpecs];
  const revision = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return { revision, markdown, passSpecs, ...(goal && { goal }), ...(scope && { scope }) };
}

export function sameCheckout(left: PassCheckoutIntent, right: PassCheckoutIntent): boolean {
  return (
    left.kind === right.kind &&
    left.path === right.path &&
    left.branch === right.branch &&
    left.startRevision === right.startRevision &&
    left.targetBranch === right.targetBranch &&
    (left.signaturesRequired === true) === (right.signaturesRequired === true)
  );
}

// > Pin the directory used for each mutation so a replaced ancestor cannot redirect it.
function withDocumentDirectory<T>(
  directory: string,
  use: (base: string, identity: string) => T,
  expectedIdentity?: string,
): T {
  if (process.platform !== 'linux')
    throw new Error('Managed document relocation requires pinned directory operations on Linux');
  if (fs.realpathSync(directory) !== directory)
    throw new Error('Document directory must not use a symbolic link');
  const fd = fs.openSync(directory, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const base = `/proc/self/fd/${fd}`;
    const identity = fileIdentity(fs.fstatSync(fd, { bigint: true }));
    const unchanged = () =>
      fs.realpathSync(base) === directory &&
      fileIdentity(fs.lstatSync(directory, { bigint: true })) === identity;
    if (!unchanged() || (expectedIdentity !== undefined && expectedIdentity !== identity))
      throw new Error('Document directory changed identity');
    const result = use(base, identity);
    if (!unchanged()) throw new Error('Document directory changed during relocation');
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

export function ensurePreparationDocuments(checkout: string, incarnation: string): string {
  const agents = path.join(checkout, 'agents');
  for (const [parent, name] of [
    [checkout, 'agents'],
    [agents, 'draft-pr'],
  ] as const) {
    withDocumentDirectory(
      parent,
      (base) => {
        const directory = path.join(base, name);
        if (!fs.lstatSync(directory, { throwIfNoEntry: false }))
          fs.mkdirSync(directory, { mode: 0o700 });
        if (
          !fs.lstatSync(directory).isDirectory() ||
          fs.realpathSync(directory) !== path.join(parent, name)
        )
          throw new Error('Preparation document directory must be canonical');
      },
      parent === checkout ? incarnation : undefined,
    );
  }
  return path.join(agents, 'draft-pr');
}

export class DocumentRevisionConflict extends Error {}

/** Write one previously authorized path through a pinned directory and return its content digest. */
export function writeDocumentMarkdown(
  file: string,
  markdown: string,
  expectedDigest?: string,
  expectedNativeRevision?: string,
): { digest: string } {
  if (!path.isAbsolute(file) || path.normalize(file) !== file)
    throw new Error('Document path must be canonical');
  const bytes = Buffer.from(markdown, 'utf8');
  if (bytes.length > maxPlanBytes || bytes.toString('utf8') !== markdown || markdown.includes('\0'))
    throw new Error('Document must be valid UTF-8 of at most 256 KiB');
  return withDocumentDirectory(path.dirname(file), (directory) => {
    const target = path.join(directory, path.basename(file));
    const current = snapshotDocument(target)?.snapshot;
    if (expectedDigest !== current?.digest)
      throw new DocumentRevisionConflict('Document digest does not match the previous revision');
    if (expectedNativeRevision !== undefined && expectedNativeRevision !== current?.nativeRevision)
      throw new DocumentRevisionConflict('Document no longer matches the editor revision');
    if (current?.digest === createHash('sha256').update(bytes).digest('hex'))
      return { digest: current.digest };
    const temporary = path.join(directory, `.ltcook-document-${randomUUID()}`);
    fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    try {
      const verified = snapshotDocument(target)?.snapshot;
      if (
        (current ? !matches(verified, current) : verified !== undefined) ||
        (expectedNativeRevision !== undefined &&
          verified?.nativeRevision !== expectedNativeRevision)
      )
        throw new DocumentRevisionConflict('Document changed before writing');
      if (current) fs.renameSync(temporary, target);
      else fs.linkSync(temporary, target);
      return { digest: createHash('sha256').update(bytes).digest('hex') };
    } finally {
      if (fs.lstatSync(temporary, { throwIfNoEntry: false })) fs.unlinkSync(temporary);
    }
  });
}

export interface DocumentMove {
  source: DocumentReference;
  target: string;
  snapshot?: DocumentSnapshot;
  sourceDirectory: string;
  targetDirectory: string;
  scratch: string;
  staged?: DocumentSnapshot;
}

export function beginDocumentMove(source: DocumentReference, target: string): DocumentMove {
  const original = withDocumentDirectory(path.dirname(source.path), (directory, identity) => ({
    snapshot: snapshotDocument(path.join(directory, path.basename(source.path)))?.snapshot,
    sourceDirectory: identity,
  }));
  const targetDirectory = withDocumentDirectory(
    path.dirname(target),
    (_base, identity) => identity,
  );
  return {
    source,
    target,
    ...original,
    targetDirectory,
    scratch: `.ltcook-relocation-${randomUUID()}`,
  };
}

function matches(actual: DocumentSnapshot | undefined, expected: DocumentSnapshot): boolean {
  return (
    actual !== undefined &&
    actual.identity === expected.identity &&
    actual.digest === expected.digest
  );
}

/** Copy to a staged path, checkpoint its identity, and make the target visible without replacing it. */
export function publishDocumentMove(
  move: DocumentMove,
  registeredAtTarget: boolean,
  checkpoint: () => void,
): void {
  withDocumentDirectory(
    path.dirname(move.target),
    (directory) => {
      const target = path.join(directory, path.basename(move.target));
      const staged = path.join(directory, move.scratch);
      const existing = snapshotDocument(target, 2);
      const original = registeredAtTarget
        ? undefined
        : withDocumentDirectory(
            path.dirname(move.source.path),
            (source) => snapshotDocument(path.join(source, path.basename(move.source.path))),
            move.sourceDirectory,
          );
      if (!move.snapshot) {
        if (original) throw new Error(`Relocation source changed for ${path.basename(target)}`);
        if (existing)
          throw new Error(`Relocation destination already contains ${path.basename(target)}`);
        return;
      }
      if (!registeredAtTarget && (!original || !matches(original.snapshot, move.snapshot)))
        throw new Error(`Relocation source changed for ${path.basename(target)}`);
      if (!move.staged) {
        if (existing || fs.existsSync(staged) || !original)
          throw new Error(`Relocation has an unverified destination for ${path.basename(target)}`);
        fs.writeFileSync(staged, original.bytes, { flag: 'wx', mode: 0o600, flush: true });
        const verified = snapshotDocument(staged);
        if (!verified || verified.snapshot.digest !== move.snapshot.digest)
          throw new Error(`Relocation copy changed for ${path.basename(target)}`);
        move.staged = verified.snapshot;
        checkpoint();
      }
      if (!existing) {
        if (!matches(snapshotDocument(staged)?.snapshot, move.staged))
          throw new Error(`Relocation staging file changed for ${path.basename(target)}`);
        fs.linkSync(staged, target);
      }
      if (!matches(snapshotDocument(target, 2)?.snapshot, move.staged))
        throw new Error(`Relocation destination changed for ${path.basename(target)}`);
      const stagedFile = snapshotDocument(staged, 2);
      if (stagedFile) {
        if (!matches(stagedFile.snapshot, move.staged))
          throw new Error(`Relocation staging file changed for ${path.basename(target)}`);
        fs.unlinkSync(staged);
      }
    },
    move.targetDirectory,
  );
}

/** Retire only the recorded bytes, preserving a replacement in quarantine if it races the move. */
export function retireDocumentMove(move: DocumentMove, preserveSource: boolean): void {
  if (preserveSource || !move.snapshot) return;
  const expected = move.snapshot;
  withDocumentDirectory(
    path.dirname(move.source.path),
    (directory) => {
      const source = path.join(directory, path.basename(move.source.path));
      const hidden = path.join(directory, move.scratch);
      if (!fs.existsSync(hidden)) {
        const original = snapshotDocument(source);
        if (!original) return;
        if (!matches(original.snapshot, expected))
          throw new Error(`Relocation source changed for ${path.basename(source)}`);
        fs.mkdirSync(hidden, { mode: 0o700 });
      }
      const quarantine = fs.realpathSync(hidden);
      const originalDirectory = path.dirname(move.source.path);
      if (quarantine !== path.join(originalDirectory, move.scratch))
        throw new Error('Relocation quarantine changed identity');
      withDocumentDirectory(quarantine, (heldDirectory) => {
        const held = path.join(heldDirectory, 'document');
        if (
          !fs.lstatSync(held, { throwIfNoEntry: false }) &&
          fs.lstatSync(source, { throwIfNoEntry: false })
        )
          fs.renameSync(source, held);
        const retired = snapshotDocument(held);
        if (retired) {
          if (!matches(retired.snapshot, expected))
            throw new Error(
              `Relocation source was replaced and retained at ${path.join(quarantine, 'document')}`,
            );
          fs.unlinkSync(held);
        }
      });
      fs.rmdirSync(hidden);
      if (fs.lstatSync(source, { throwIfNoEntry: false }))
        throw new Error(`Relocation source was replaced and retained at ${move.source.path}`);
    },
    move.sourceDirectory,
  );
}

export function preparedDocument(
  source: DocumentReference,
  directory: string,
  name: string,
): DocumentReference {
  const target = path.join(directory, name);
  if (target === source.path) return source;
  const bytes = readDocumentBytes(source.path);
  const existing = readDocumentBytes(target);
  if (existing) {
    if (!bytes?.equals(existing))
      throw new Error(`The preparation checkout already contains a different ${name}`);
  } else if (bytes) {
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
  }
  return { ...source, path: target };
}

export function isValidationPath(file: string): boolean {
  const components = file.split('/');
  return (
    file.length > 0 &&
    !file.includes('\\') &&
    !file.includes('\0') &&
    components.every(
      (component) => component && !['.', '..', '.git'].includes(component.toLowerCase()),
    ) &&
    components.slice(0, 2).join('/').toLowerCase() !== 'agents/draft-pr'
  );
}
