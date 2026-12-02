import { createHash } from 'node:crypto';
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

export function readPlanMarkdown(record: PlanningRecord): string {
  const file = record.plan.path;
  safeDocument(path.dirname(file), file);
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxPlanBytes) {
      throw new Error('Assigned Team must write a nonempty Plan of at most 256 KiB');
    }
    const buffer = Buffer.alloc(maxPlanBytes + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = fs.readSync(fd, buffer, used, buffer.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used === 0 || used > maxPlanBytes) {
      throw new Error('Assigned Team must write a nonempty Plan of at most 256 KiB');
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      buffer.subarray(0, used),
    );
  } finally {
    fs.closeSync(fd);
  }
}

export function planPresentation(markdown: string, passSpecs: PlanPassSpec[]): PlanPresentation {
  const revision = createHash('sha256')
    .update(JSON.stringify([markdown, passSpecs]))
    .digest('hex');
  return { revision, markdown, passSpecs };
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

export function preparedDocument(
  source: DocumentReference,
  directory: string,
  name: string,
): DocumentReference {
  const target = path.join(directory, name);
  safeDocument(directory, target);
  safeDocument(path.dirname(source.path), source.path);
  if (target === source.path) return source;
  const hasSource = fs.existsSync(source.path);
  if (fs.existsSync(target)) {
    if (!hasSource || !fs.readFileSync(source.path).equals(fs.readFileSync(target))) {
      throw new Error(`The preparation checkout already contains a different ${name}`);
    }
  } else if (hasSource) {
    fs.copyFileSync(source.path, target, fs.constants.COPYFILE_EXCL);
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
    !file.startsWith('agents/draft-pr/')
  );
}
