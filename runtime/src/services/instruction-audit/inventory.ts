import { createHash } from 'node:crypto';
import { assertRepositoryPathVisible, readBoundedFile } from '../../repository/filesystem.js';
import type { RepositoryWorkspace } from '../../repository/workspace.js';

const sourceByteLimit = 256 * 1024;
const evidenceLineLimit = 64;

export interface InstructionRange {
  startLine: number;
  endLine: number;
}

export interface InstructionAnchor extends InstructionRange {
  fileHash: string;
  evidenceHash: string;
}

export interface VerifiedInstructionLocation {
  path: string;
  lineStart: number;
  lineEnd: number;
}

export function instructionHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sourceLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function evidenceHash(lines: string[], startLine: number, endLine: number): string {
  return instructionHash(lines.slice(startLine - 1, endLine).join('\n'));
}

/** Capture the exact lines from trusted source bytes. The persistent anchor needs no excerpt. */
export function captureInstructionAnchor(
  text: string,
  { startLine, endLine }: InstructionRange,
): InstructionAnchor | undefined {
  const lines = sourceLines(text);
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length ||
    endLine - startLine >= evidenceLineLimit ||
    !lines.slice(startLine - 1, endLine).some((line) => line.trim())
  ) {
    return;
  }
  return {
    fileHash: instructionHash(text),
    evidenceHash: evidenceHash(lines, startLine, endLine),
    startLine,
    endLine,
  };
}

function relocateInstruction(
  text: string,
  anchor: InstructionAnchor,
): InstructionRange | undefined {
  const lines = sourceLines(text);
  const length = anchor.endLine - anchor.startLine + 1;
  if (!Number.isSafeInteger(length) || length < 1 || length > evidenceLineLimit) return;

  if (
    instructionHash(text) === anchor.fileHash &&
    anchor.endLine <= lines.length &&
    anchor.startLine >= 1 &&
    evidenceHash(lines, anchor.startLine, anchor.endLine) === anchor.evidenceHash
  ) {
    return { startLine: anchor.startLine, endLine: anchor.endLine };
  }

  let match: InstructionRange | undefined;
  for (let startLine = 1; startLine + length - 1 <= lines.length; startLine++) {
    const endLine = startLine + length - 1;
    if (evidenceHash(lines, startLine, endLine) !== anchor.evidenceHash) continue;
    if (match) return;
    match = { startLine, endLine };
  }
  return match;
}

/** Recheck current access and evidence in the root selected by the authenticated caller. */
export async function verifyInstructionLocation(
  workspace: RepositoryWorkspace,
  relative: string,
  anchor: InstructionAnchor,
): Promise<VerifiedInstructionLocation | undefined> {
  try {
    await workspace.assertUnchanged();
    const file = await workspace.resolvePath(relative, { kind: 'file' });
    assertRepositoryPathVisible(file.relative);
    const bytes = await readBoundedFile(file.absolute, sourceByteLimit);
    if (!bytes) return;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const location = relocateInstruction(text, anchor);
    if (!location) return;
    await workspace.assertUnchanged();
    return { path: file.absolute, lineStart: location.startLine, lineEnd: location.endLine };
  } catch {
    // > Missing, changed, unreadable and unauthorized sources cannot be navigated.
    return;
  }
}
