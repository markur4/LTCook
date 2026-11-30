import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { OperationalCommandError, type OperationalCommandRunner } from '../operations/process.js';
import { readBoundedFile } from '../repository/filesystem.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';

type PiRunContext = Pick<ExtensionToolContext, 'cwd' | 'executeTool' | 'tools'>;
const captureHead = '/usr/bin/head';
const captureDrain = '/bin/cat';
const createPipe = '/usr/bin/mkfifo';
const maxEnvironmentBytes = 256 * 1024;
const maxCaptureBytes = 16 * 1024 * 1024;

function shellWord(value: string): string {
  if (value.includes('\0')) throw new OperationalCommandError('spawn-failed');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function environmentPatch(environment: NodeJS.ProcessEnv | undefined): string {
  if (!environment) return '';
  const keys = new Set([...Object.keys(process.env), ...Object.keys(environment)]);
  const fields: string[] = [];
  for (const key of keys) {
    const value = environment[key];
    if (value === process.env[key]) continue;
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ||
      key.startsWith('ltcook_pi_run_') ||
      value?.includes('\0')
    )
      throw new OperationalCommandError('spawn-failed');
    fields.push(value === undefined ? `-${key}` : key, value ?? '');
  }
  const patch = fields.length ? fields.join('\0') + '\0' : '';
  if (Buffer.byteLength(patch) > maxEnvironmentBytes)
    throw new OperationalCommandError('spawn-failed');
  return patch;
}

function bashCommand(cwd: string, argv: string[], directory: string, maxBytes: number): string {
  const file = (name: string) => shellWord(path.join(directory, name));
  const drain = (name: string) =>
    `(${captureHead} -c ${maxBytes + 1} >| ${file(name)} && ${captureDrain} >/dev/null) < ${file(`${name}.pipe`)} &`;
  // > Keep the real argv visible to native hooks. Only private, typed environment data travels out of band.
  return [
    'set +x',
    `cd -P -- ${shellWord(cwd)} && [[ "$PWD" == ${shellWord(cwd)} ]] || exit 125`,
    `${createPipe} -m 600 ${file('stdout.pipe')} ${file('stderr.pipe')} || exit 125`,
    drain('stdout'),
    'ltcook_pi_run_stdout_pid=$!',
    drain('stderr'),
    'ltcook_pi_run_stderr_pid=$!',
    'if (',
    "  while IFS= read -r -d '' ltcook_pi_run_key; do",
    "    IFS= read -r -d '' ltcook_pi_run_value || exit 125",
    '    if [[ "$ltcook_pi_run_key" == -* ]]; then',
    '      unset -v -- "${ltcook_pi_run_key:1}" || exit 125',
    '    else',
    '      export -- "$ltcook_pi_run_key=$ltcook_pi_run_value" || exit 125',
    '    fi',
    `  done < ${file('environment')}`,
    `  exec -- ${argv.map(shellWord).join(' ')}`,
    `) > ${file('stdout.pipe')} 2> ${file('stderr.pipe')}; then ltcook_pi_run_status=0; else ltcook_pi_run_status=$?; fi`,
    'wait "$ltcook_pi_run_stdout_pid" && wait "$ltcook_pi_run_stderr_pid" || exit 125',
    `printf '%s\\n' "$ltcook_pi_run_status" >| ${file('exit-code')} || exit 125`,
    'exit "$ltcook_pi_run_status"',
  ].join('\n');
}

function nativeExitCode(structured: unknown): number | undefined {
  if (
    typeof structured === 'object' &&
    structured !== null &&
    'exit_code' in structured &&
    typeof structured.exit_code === 'number' &&
    Number.isInteger(structured.exit_code) &&
    structured.exit_code >= 0 &&
    structured.exit_code <= 255
  )
    return structured.exit_code;
}

async function output(directory: string, maxBytes: number) {
  const [stdout, stderr] = await Promise.all(
    ['stdout', 'stderr'].map(async (name) =>
      readBoundedFile(path.join(directory, name), maxBytes + 1).catch(() => undefined),
    ),
  );
  if (!stdout || !stderr) return;
  const stdoutLimit = Math.max(Math.floor(maxBytes / 2), maxBytes - stderr.length);
  const stdoutEnd = Math.min(stdout.length, stdoutLimit);
  return {
    stdout: stdout.subarray(0, stdoutEnd).toString(),
    stderr: stderr.subarray(0, maxBytes - stdoutEnd).toString(),
    truncated: stdout.length + stderr.length > maxBytes,
  };
}

/** Execute through Pi's callable native Bash tool and its ordinary tool hooks. */
export function createPiRunExecutor(
  context: PiRunContext,
  stateDirectory: string,
): OperationalCommandRunner {
  return async ({
    command,
    args,
    cwd,
    signal,
    env,
    timeout = 30_000,
    maxOutputBytes = 4_194_304,
    capturePartial,
  }) => {
    if (signal.aborted) throw new OperationalCommandError('cancelled');
    if (
      !['linux', 'darwin'].includes(process.platform) ||
      !context.tools.some(({ name }) => name === 'bash') ||
      !path.isAbsolute(stateDirectory) ||
      !path.isAbsolute(cwd) ||
      !command ||
      !Number.isInteger(timeout) ||
      timeout < 1 ||
      timeout > 2_147_483_647 ||
      !Number.isSafeInteger(maxOutputBytes) ||
      maxOutputBytes < 1 ||
      maxOutputBytes > maxCaptureBytes
    )
      throw new OperationalCommandError('spawn-failed');

    const workspace = await openRepositoryWorkspace(context.cwd);
    await workspace.resolvePath(path.relative(workspace.root, cwd) || '.', {
      kind: 'directory',
      allowRoot: true,
    });
    await Promise.all([
      access('/bin/bash', constants.X_OK),
      access(captureHead, constants.X_OK),
      access(captureDrain, constants.X_OK),
      access(createPipe, constants.X_OK),
    ]);
    const environment = environmentPatch(env);
    const directory = await mkdtemp(path.join(await realpath(stateDirectory), 'run-pi-'));
    try {
      await Promise.all(
        Object.entries({ environment, stdout: '', stderr: '' }).map(([name, text]) =>
          writeFile(path.join(directory, name), text, { mode: 0o600, flag: 'wx' }),
        ),
      );
      await workspace.assertUnchanged();
      if (signal.aborted) throw new OperationalCommandError('cancelled');
      const deadline = AbortSignal.timeout(timeout);
      const nativeSignal = AbortSignal.any([signal, deadline]);
      const native = await context
        .executeTool(
          'bash',
          {
            command: bashCommand(cwd, [command, ...args], directory, maxOutputBytes),
            timeout: timeout / 1000,
          },
          { signal: nativeSignal },
        )
        .catch(() => undefined);
      const capture = await output(directory, maxOutputBytes);
      if (signal.aborted || deadline.aborted) {
        if (capture) capturePartial?.(capture);
        throw new OperationalCommandError(signal.aborted ? 'cancelled' : 'timeout');
      }
      const code = nativeExitCode(native?.result.structuredContent);
      const exit = await readBoundedFile(path.join(directory, 'exit-code'), 4).catch(
        () => undefined,
      );
      if (
        code === undefined ||
        exit?.toString() !== `${code}\n` ||
        !capture ||
        (code === 0 && native?.isError)
      ) {
        if (capture) capturePartial?.(capture);
        throw new OperationalCommandError('interrupted');
      }
      await workspace.assertUnchanged();
      return { code, ...capture };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}
