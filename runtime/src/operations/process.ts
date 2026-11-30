import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';

export type OperationalCommandInput = {
  command: string;
  args: string[];
  cwd: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxOutputBytes?: number;
  capturePartial?(output: { stdout: string; stderr: string }): void;
  onStarted?(): void;
};

export type OperationalCommandResult = {
  code: number;
  stdout: string;
  stderr: string;
  truncated?: boolean;
};
export type OperationalCommandRunner = (
  input: OperationalCommandInput,
) => Promise<OperationalCommandResult>;

const messages = {
  'spawn-failed': 'The operation process could not start.',
  cancelled: 'The operation process was cancelled.',
  timeout: 'The operation process exceeded its execution deadline.',
  'output-limit': 'The operation process exceeded its combined output limit.',
  interrupted: 'The operation process ended without a confirmed exit code.',
  'permission-denied': 'The native execution authority denied the command.',
} as const;

export class OperationalCommandError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'OperationalCommandError';
  }
}

/**
 * Execute a bounded foreground command with the exact environment supplied by the caller.
 * A numeric exit code, including a nonzero code, is a completed process result.
 * Cancellation targets the Unix process group or the direct Windows child.
 */
export const runOperationalCommand: OperationalCommandRunner = async ({
  command,
  args,
  cwd,
  signal,
  env = {},
  timeout = 30_000,
  maxOutputBytes = 4_194_304,
  capturePartial,
  onStarted,
}) => {
  if (signal.aborted) throw new OperationalCommandError('cancelled');
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)
    throw new RangeError('Execution deadline must be a positive timer interval.');
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1)
    throw new RangeError('Output limit must be a positive byte count.');

  const group = process.platform !== 'win32';
  let child: ChildProcessByStdio<null, Readable, Readable>;
  try {
    child = spawn(command, args, {
      cwd,
      env,
      detached: group,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new OperationalCommandError('spawn-failed');
  }

  return new Promise((resolve, reject) => {
    let failure: OperationalCommandError | undefined;
    let bytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => stop('timeout'), timeout);
    const cancel = () => stop('cancelled');
    const pipeFailed = () => stop('interrupted');

    function stop(code: OperationalCommandError['code']) {
      if (failure) return;
      failure = new OperationalCommandError(code);
      clearTimeout(timer);
      if (child.pid !== undefined) {
        try {
          if (group) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // > The process or group may already have exited. Settlement still waits for close.
        }
      }

      // > Descendants outside the group, or on Windows, can still hold copies of these pipes.
      child.stdout.destroy();
      child.stderr.destroy();
    }

    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      if (failure) return;
      const remaining = maxOutputBytes - bytes;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        if (capturePartial && remaining > 0) chunks.push(chunk.subarray(0, remaining));
        stop('output-limit');
      } else chunks.push(chunk);
    };

    child.stdout.on('data', collect(stdout)).on('error', pipeFailed);
    child.stderr.on('data', collect(stderr)).on('error', pipeFailed);
    child.once('error', () => stop('spawn-failed'));
    if (onStarted)
      child.once('spawn', () => {
        try {
          onStarted();
        } catch {
          stop('interrupted');
        }
      });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (failure || code === null) {
        try {
          capturePartial?.({
            stdout: Buffer.concat(stdout).toString(),
            stderr: Buffer.concat(stderr).toString(),
          });
        } catch {
          // > The original process outcome still applies if the caller cannot retain its output.
        }
        reject(failure ?? new OperationalCommandError('interrupted'));
        return;
      }
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
      });
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
};
