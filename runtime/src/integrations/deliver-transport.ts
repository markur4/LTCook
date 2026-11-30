import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { DeliverTransportBlocked, type DeliverRemoteScope } from '../operations/deliver-remote.js';
import type { OperationalCommandInput, OperationalCommandRunner } from '../operations/process.js';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Git reads only tool-owned configuration while holding a GitHub credential. */
export function createDeliverTransport(
  stateDirectory: string,
  runCommand: (
    input: OperationalCommandInput,
    scope: DeliverRemoteScope,
  ) => ReturnType<OperationalCommandRunner>,
) {
  return async (scope: DeliverRemoteScope, input: OperationalCommandInput) => {
    const run: OperationalCommandRunner = (command) => runCommand(command, scope);
    const [operation] = input.args;
    const separator = input.args.indexOf('--');
    const suppliedRemote = input.args[separator + 1];
    if (
      input.command !== 'git' ||
      !['ls-remote', 'push', 'fetch'].includes(operation ?? '') ||
      separator < 1 ||
      suppliedRemote !== scope.remote ||
      !/^[\w-]+\/[\w.-]+$/.test(scope.repository) ||
      /\/\.{1,2}$/.test(scope.repository) ||
      !scope.gitDirectory
    )
      throw new DeliverTransportBlocked(
        'DELIVERY_TRANSPORT_UNAVAILABLE',
        'The approved Git transport is unavailable.',
      );

    const localGit = (args: string[]) => run({ ...input, args });
    const objectFormat = await localGit(['rev-parse', '--show-object-format']);
    const common = await localGit(['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const format = objectFormat.stdout.trim();
    const gitDirectory = scope.gitDirectory;
    const objects = path.join(gitDirectory, 'objects');
    if (
      objectFormat.code ||
      !['sha1', 'sha256'].includes(format) ||
      common.code ||
      (await realpath(common.stdout.trimEnd())) !== gitDirectory ||
      (await realpath(objects)) !== objects
    )
      throw new DeliverTransportBlocked(
        'DELIVERY_TRANSPORT_UNAVAILABLE',
        'The approved Git object directory changed.',
      );

    async function requireNoHook(name: string) {
      const hook = await localGit([
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        `hooks/${name}`,
      ]);
      if (hook.code || !path.isAbsolute(hook.stdout.trimEnd()))
        throw new DeliverTransportBlocked(
          'DELIVERY_GIT_HOOK_UNSUPPORTED',
          'The configured Git hook path could not be verified.',
        );
      const present = await lstat(hook.stdout.trimEnd()).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return false;
        },
      );
      if (present)
        throw new DeliverTransportBlocked(
          'DELIVERY_GIT_HOOK_UNSUPPORTED',
          `The approved transport cannot execute the configured ${name} hook.`,
        );
    }

    const spec = input.args[separator + 2] ?? '';
    const [source, destination] = spec.split(':');
    const tracking =
      operation === 'fetch'
        ? destination
        : operation === 'push' && destination?.startsWith('refs/heads/')
          ? `refs/remotes/${scope.remote}/${destination.slice('refs/heads/'.length)}`
          : undefined;
    if (operation === 'push') await requireNoHook('pre-push');
    if (tracking) await requireNoHook('reference-transaction');
    const trackingBefore =
      tracking && (await localGit(['rev-parse', '--verify', '--quiet', tracking]));
    if (
      trackingBefore &&
      trackingBefore.code !== 1 &&
      (trackingBefore.code !== 0 || !oid.test(trackingBefore.stdout.trim()))
    )
      throw new Error('The Git tracking reference could not be verified.');

    const temporary = await mkdtemp(path.join(stateDirectory, 'deliver-transport-'));
    try {
      const isolated = {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: devNull,
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_GRAFT_FILE: devNull,
        GIT_ALLOW_PROTOCOL: 'https',
      };
      const privateGit = (args: string[], env: NodeJS.ProcessEnv = isolated) =>
        run({ ...input, cwd: temporary, args, env });
      const initialized = await privateGit([
        'init',
        '--bare',
        '--template=',
        `--object-format=${format}`,
      ]);
      if (initialized.code) throw new Error('The protected Git transport could not be prepared.');

      const auth = await run({
        ...input,
        command: 'gh',
        cwd: temporary,
        args: ['auth', 'token', '--hostname', 'github.com'],
        maxOutputBytes: 4096,
      });
      const token = auth.stdout.trim();
      if (auth.code || !/^[A-Za-z0-9_]{20,255}$/.test(token))
        throw new DeliverTransportBlocked(
          'DELIVERY_GITHUB_AUTH_REQUIRED',
          'The protected GitHub credential is unavailable.',
        );
      const header = Buffer.from(`x-access-token:${token}`).toString('base64');
      const args = input.args.slice();
      args[separator + 1] = `https://github.com/${scope.repository}.git`;
      const result = await privateGit(
        [
          '-c',
          'http.followRedirects=false',
          '-c',
          'http.sslVerify=true',
          '-c',
          'maintenance.auto=false',
          '-c',
          'gc.auto=0',
          ...args,
        ],
        {
          ...isolated,
          GIT_DIR: temporary,
          GIT_OBJECT_DIRECTORY: objects,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.extraHeader',
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${header}`,
        },
      );
      if (!trackingBefore || !tracking || result.code) return result;

      const fetched =
        operation === 'fetch' ? await privateGit(['rev-parse', '--verify', tracking]) : undefined;
      const revision = fetched ? fetched.stdout.trim() : source;
      const previous =
        trackingBefore.code === 0
          ? trackingBefore.stdout.trim()
          : '0'.repeat(format === 'sha256' ? 64 : 40);
      if ((fetched && (fetched.code || !revision)) || (revision && !oid.test(revision)))
        throw new Error('The Git transfer completed but its tracking reference is unverified.');
      if (!revision && trackingBefore.code === 1) return result;
      const updated = await localGit(
        revision
          ? [
              '-c',
              `core.hooksPath=${temporary}`,
              'update-ref',
              '--no-deref',
              tracking,
              revision,
              previous,
            ]
          : [
              '-c',
              `core.hooksPath=${temporary}`,
              'update-ref',
              '--no-deref',
              '-d',
              tracking,
              previous,
            ],
      );
      if (updated.code && operation === 'fetch')
        throw new Error('The Git transfer completed but its tracking reference changed.');
      return result;
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  };
}
