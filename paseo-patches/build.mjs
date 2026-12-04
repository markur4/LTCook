import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const version = '0.16.0-beta.2';
const revision = '23bae61535542a45ade7196a7b3c152705f16de3';
const archiveSha256 = '9bf1a5088b85057aea7038497d00e39305385c9ed56581d60247e7752184c15a';
const patches = [
  'timeline-navigation.patch',
  'session-worktrees.patch',
  'workspace-activity.patch',
  'workspace-auto-rename.patch',
  'file-navigation.patch',
  'workflow-controls.patch',
  'managed-mode-files.patch',
].map((name) => new URL(name, import.meta.url));
const stampName = 'ltcook-paseo-build.json';
const defaultOutput = fileURLToPath(new URL('../runtime/dist/paseo-web', import.meta.url));
const managesBuildGroups = process.platform === 'linux';

class BuildProcessStillRunning extends Error {}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function signalBuildGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

async function waitForBuildGroup(pid) {
  const deadline = performance.now() + 2000;
  while (signalBuildGroup(pid, 0)) {
    if (performance.now() >= deadline) return false;
    await delay(50);
  }
  return true;
}

async function stopBuildGroup(pid) {
  try {
    if (!signalBuildGroup(pid, 'SIGTERM') || (await waitForBuildGroup(pid))) return;
    signalBuildGroup(pid, 'SIGKILL');
    if (await waitForBuildGroup(pid)) return;
    throw new Error('Build processes are still present after SIGKILL');
  } catch (cause) {
    throw new BuildProcessStillRunning(`Could not confirm exit of build process group ${pid}`, {
      cause,
    });
  }
}

async function run(signal, command, args, cwd, env) {
  signal.throwIfAborted();
  const child = spawn(command, args, {
    cwd,
    env,
    detached: managesBuildGroups,
    shell: process.platform === 'win32' && command === 'npm',
    stdio: 'inherit',
  });
  let cancel;
  try {
    await new Promise((done, fail) => {
      let settling = false;
      const finish = async (commandError) => {
        if (settling) return;
        settling = true;
        try {
          // A command can exit before the other processes in its group.
          if (managesBuildGroups && child.pid !== undefined) await stopBuildGroup(child.pid);
        } catch (error) {
          child.unref();
          if (commandError) console.error(commandError);
          fail(error);
          return;
        }
        const error = commandError ?? signal.reason;
        if (error) fail(error);
        else done();
      };
      cancel = () => void finish(signal.reason);
      child.once('error', finish);
      child.once('close', (code, childSignal) => {
        void finish(
          code === 0 ? undefined : new Error(`${command} exited with ${childSignal ?? code}`),
        );
      });
      signal.addEventListener('abort', cancel, { once: true });
    });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  signal.throwIfAborted();
}

async function cleanBuildDirectories(directories, failed) {
  const results = await Promise.allSettled(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (!errors.length) return;
  const error = new AggregateError(errors, 'Could not remove Paseo build directories');
  if (failed) console.error(error);
  else throw error;
}

async function readStamp(output) {
  try {
    return await readFile(join(output, stampName), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function build(signal) {
  if (process.argv.length > 3) throw new Error('Usage: node paseo-patches/build.mjs [output-dir]');
  const output = resolve(process.argv[2] ?? defaultOutput);
  const stamp = JSON.stringify({
    version,
    revision,
    archiveSha256,
    patches: await Promise.all(
      patches.map(async (patch) => ({
        name: basename(patch.pathname),
        sha256: sha256(await readFile(patch)),
      })),
    ),
    builderSha256: sha256(await readFile(new URL(import.meta.url))),
  });
  const currentStamp = await readStamp(output);
  const currentIndex = await stat(join(output, 'index.html')).catch(() => null);
  if (currentStamp === stamp && currentIndex?.size) return;
  if (!currentStamp && (await stat(output).catch(() => null))) {
    throw new Error(`Paseo build output already exists without ${stampName}: ${output}`);
  }

  signal.throwIfAborted();
  const scratch = await mkdtemp(join(resolve(tmpdir()), 'ltcook-paseo-web-'));
  const environment = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch };
  let stage;
  let failure;
  try {
    await run(
      signal,
      'curl',
      [
        '-fsSL',
        `https://codeload.github.com/getpaseo/paseo/tar.gz/${revision}`,
        '-o',
        'source.tar.gz',
      ],
      scratch,
      environment,
    );
    if (sha256(await readFile(join(scratch, 'source.tar.gz'))) !== archiveSha256) {
      throw new Error('Paseo source archive checksum mismatch');
    }
    const source = join(scratch, `paseo-${revision}`);
    await run(signal, 'tar', ['-xzf', 'source.tar.gz'], scratch, environment);
    await run(
      signal,
      'git',
      ['apply', ...patches.map((patch) => fileURLToPath(patch))],
      source,
      environment,
    );
    const env = {
      ...environment,
      CI: '1',
      ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
      EXPO_NO_TELEMETRY: '1',
      LEFTHOOK: '0',
      PASEO_WEB_PLATFORM: 'web',
    };
    await run(
      signal,
      'npm',
      ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      source,
      env,
    );
    await run(signal, 'npm', ['run', 'postinstall'], source, env);
    await run(
      signal,
      process.execPath,
      ['packages/protocol/scripts/generate-validation-aot.mjs'],
      source,
      env,
    );
    await run(signal, 'npm', ['run', 'build:daemon-web-ui'], source, env);

    const assets = join(source, 'packages', 'server', 'dist', 'server', 'web-ui');
    if (!(await stat(join(assets, 'index.html'))).size) {
      throw new Error('Paseo web build has an empty index');
    }
    await mkdir(dirname(output), { recursive: true });
    stage = await mkdtemp(join(dirname(output), '.paseo-web-'));
    await cp(assets, stage, { recursive: true });
    await cp(join(source, 'LICENSE'), join(stage, 'paseo-LICENSE.txt'));
    await writeFile(join(stage, stampName), stamp);
    signal.throwIfAborted();
    if (currentStamp) await rm(output, { recursive: true, force: true });
    await rename(stage, output);
    console.log(`Built patched Paseo ${version} web UI at ${output}`);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const directories = stage ? [stage] : [];
    if (
      failure instanceof BuildProcessStillRunning ||
      (failure && process.env.LTCOOK_PASEO_KEEP_SCRATCH === '1')
    ) {
      console.error(`Paseo build scratch retained at ${scratch}`);
    } else {
      directories.push(scratch);
    }
    await cleanBuildDirectories(directories, failure !== undefined);
  }
}

const cancellation = new AbortController();
function cancelBuild(signal, exitCode) {
  if (cancellation.signal.aborted) return;
  process.exitCode = exitCode;
  cancellation.abort(new Error(`Paseo build cancelled by ${signal}`));
}
const interrupt = () => cancelBuild('SIGINT', 130);
const terminate = () => cancelBuild('SIGTERM', 143);
if (managesBuildGroups) {
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
}
try {
  await build(cancellation.signal);
} catch (error) {
  if (error !== cancellation.signal.reason) throw error;
  console.error(error.message);
} finally {
  if (managesBuildGroups) {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
