import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { BashOperations } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { isWithin } from '../path-containment.js';
import { isolatedLinuxSandboxArgs, linuxBubblewrap } from '../services/bugfix-verification.js';
import { allowsRestrictedTool } from '../tools/capabilities.js';
import type { NativeWorkflowPolicy } from '../workflow-api/index.js';

export type ManagedNativePolicy = Extract<NativeWorkflowPolicy, { managed: true }>;

export function nativeToolAllowed(readOnly: boolean, toolName: string): boolean {
  return !readOnly || allowsRestrictedTool(toolName);
}

const PRIVATE_PARENT_KEYS = [
  'LTCOOK_API_TOKEN',
  'LTCOOK_RUNTIME_USER_TOKEN',
  'LTCOOK_PASEO_PASSWORD',
  'LTCOOK_SHELL_PROVENANCE',
];

export function agentEnvironment(source: Record<string, string>): Record<string, string> {
  const environment = { ...source };
  for (const key of PRIVATE_PARENT_KEYS) environment[key] = '';
  return environment;
}

const nativeWorkflowPolicySchema = z.object({
  managed: z.literal(true),
  sessionId: z.string().min(1),
  mode: z.enum(['chat', 'design', 'plan', 'goal']),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  workspaceRoot: z.string(),
  execution: z.boolean(),
  guidance: z.string().min(1),
}) satisfies z.ZodType<ManagedNativePolicy>;

export async function activeNativeWorkflowPolicy(
  response: Response,
  sessionId: string,
  cwd: string,
): Promise<ManagedNativePolicy> {
  const policy = response.ok
    ? nativeWorkflowPolicySchema.safeParse(await response.json())
    : undefined;
  if (
    !policy?.success ||
    policy.data.sessionId !== sessionId ||
    !path.isAbsolute(policy.data.workspaceRoot) ||
    path.resolve(cwd) !== policy.data.workspaceRoot ||
    (await realpath(cwd)) !== policy.data.workspaceRoot
  )
    throw new Error('LTCook workflow policy is unavailable for this native Session and checkout.');
  return policy.data;
}

/** Use the same literal path in Core authorization and the native operation. */
export function literalNativeFile(cwd: string, file: unknown): string {
  if (
    typeof file !== 'string' ||
    !file ||
    /^(@|~(?:\/|\\|$)|file:\/\/)/.test(file) ||
    /[\0\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(file)
  )
    throw new Error('Use a literal path for a managed file operation.');
  const absolute = path.resolve(cwd, file);
  if (absolute.split(path.sep).some((part) => part.toLowerCase() === '.git'))
    throw new Error('Git metadata is unavailable to managed native file tools.');
  return absolute;
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK;

function fileDescriptor(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

/** Traverse with open directory handles so path aliases cannot swap an ancestor for a symlink. */
async function openNativeDirectory(directory: string, root?: string): Promise<FileHandle> {
  if (process.platform !== 'linux' || !path.isAbsolute(directory))
    throw new Error('Managed file operations require Linux descriptor-based path checks.');
  let current = await open('/', directoryFlags);
  try {
    let physical = '/';
    for (const component of directory.split('/').filter(Boolean)) {
      physical = path.join(physical, component);
      const next = path.join(fileDescriptor(current), component);
      if (root && isWithin(root, physical))
        await mkdir(next).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
      const opened = await open(next, directoryFlags);
      await current.close();
      current = opened;
    }
    if ((await realpath(fileDescriptor(current))) !== directory)
      throw new Error('The managed file directory changed before use.');
    return current;
  } catch (error) {
    await current.close();
    throw error;
  }
}

export function assertNativeFileScope(root: string, file: string): void {
  if (!path.isAbsolute(root) || path.resolve(root) !== root || !isWithin(root, file))
    throw new Error('The file is outside the runtime-authorized directory.');
}

async function openManagedNativeFile(
  root: string,
  file: string,
  writable = false,
  create = false,
): Promise<FileHandle> {
  assertNativeFileScope(root, file);
  const parent = await openNativeDirectory(path.dirname(file), create ? root : undefined);
  try {
    const handle = await open(
      path.join(fileDescriptor(parent), path.basename(file)),
      fileFlags |
        (writable ? constants.O_WRONLY : constants.O_RDONLY) |
        (create ? constants.O_CREAT : 0),
      0o666,
    );
    try {
      const status = await handle.stat();
      if (
        !status.isFile() ||
        status.nlink !== 1 ||
        (await realpath(fileDescriptor(handle))) !== file
      )
        throw new Error('Managed file operations require a regular file with one filesystem link.');
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  } finally {
    await parent.close();
  }
}

export async function readManagedNativeFile(root: string, file: string): Promise<Buffer> {
  const handle = await openManagedNativeFile(root, file);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function managedFileOperations(
  root: string,
  file: string,
  confirmWrite?: () => Promise<void>,
) {
  function exact(resolved: string) {
    if (resolved !== file)
      throw new Error('The native tool resolved a different path from the runtime grant.');
  }
  async function write(resolved: string, content: string, create: boolean) {
    exact(resolved);
    await confirmWrite?.();
    const handle = await openManagedNativeFile(root, file, true, create);
    try {
      await handle.truncate(0);
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
  }
  const access = async (resolved: string) => exact(resolved);
  const readFile = (resolved: string) => {
    exact(resolved);
    return readManagedNativeFile(root, file);
  };
  return {
    read: {
      access,
      readFile,
      async *createReadStream(resolved: string, options: { signal?: AbortSignal }) {
        exact(resolved);
        const handle = await openManagedNativeFile(root, file);
        const stream = handle.createReadStream({ autoClose: false, signal: options.signal });
        try {
          yield* stream;
        } finally {
          stream.destroy();
          await handle.close();
        }
      },
    },
    edit: {
      access,
      readFile,
      writeFile: (resolved: string, content: string) => write(resolved, content, false),
    },
    write: {
      // > The pinned native write creates missing parents through the authorized descriptor.
      mkdir: async () => {},
      writeFile: (resolved: string, content: string) => write(resolved, content, true),
    },
  };
}

/** Run only in the approved checkout and give the child its own PID, network and mount view. */
export function managedPiShell(
  authorize: (cwd: string, command: string) => Promise<ManagedNativePolicy>,
): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout }) {
      signal?.throwIfAborted();
      const policy = await authorize(cwd, command);
      if (!policy.execution)
        throw new Error('Native shell commands require an active approved Pass checkout.');
      const sandbox = await linuxBubblewrap();
      if (!sandbox) throw new Error('Managed shell execution requires Linux Bubblewrap.');
      const workspace = policy.workspaceRoot;
      const checkout = await openNativeDirectory(workspace);
      try {
        const gitFile = await lstat(path.join(fileDescriptor(checkout), '.git'));
        if (!gitFile.isFile() || gitFile.nlink !== 1)
          throw new Error('Managed shell execution requires a linked Pass checkout.');
        const { dev, ino } = await checkout.stat({ bigint: true });
        signal?.throwIfAborted();
        // > Bubblewrap resolves the inherited descriptor to a bind source during setup.
        // > Close it before running agent code and confirm the mounted checkout identity.
        const bootstrap = [
          'set -e',
          'exec 3<&-',
          'if [ "$(/usr/bin/stat --format=%d:%i -- /workspace)" != "$1" ]; then',
          '  echo "The mounted Pass checkout changed before execution." >&2',
          '  exit 1',
          'fi',
          'exec /bin/bash --noprofile --norc -c "$2"',
        ].join('\n');
        const args = isolatedLinuxSandboxArgs();
        for (const systemPath of ['/usr/bin', '/usr/lib', '/usr/lib64', '/bin', '/lib', '/lib64'])
          args.push('--ro-bind-try', systemPath, systemPath);
        args.push(
          '--bind',
          '/proc/self/fd/3',
          '/workspace',
          '--ro-bind',
          '/dev/null',
          '/workspace/.git',
          '--dir',
          '/tmp/home',
          '--chdir',
          '/workspace',
          '--',
          '/bin/bash',
          '--noprofile',
          '--norc',
          '-c',
          bootstrap,
          'ltcook-managed-shell',
          `${dev}:${ino}`,
          command,
        );
        const child = spawn(sandbox, args, {
          env: { PATH: '/usr/bin:/bin', HOME: '/tmp/home', TMPDIR: '/tmp', LANG: 'C.UTF-8' },
          stdio: ['ignore', 'pipe', 'pipe', checkout.fd],
        });
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
        const stop = () => child.kill('SIGKILL');
        signal?.addEventListener('abort', stop, { once: true });
        if (signal?.aborted) stop();
        const deadline = timeout && timeout > 0 ? setTimeout(stop, timeout * 1000) : undefined;
        try {
          const exitCode = await new Promise<number | null>((resolve, reject) => {
            child.once('error', reject);
            child.once('close', resolve);
          });
          signal?.throwIfAborted();
          return { exitCode };
        } finally {
          clearTimeout(deadline);
          signal?.removeEventListener('abort', stop);
        }
      } finally {
        await checkout.close();
      }
    },
  };
}
