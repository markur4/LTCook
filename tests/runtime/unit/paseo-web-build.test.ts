import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const builder = fileURLToPath(new URL('../../../paseo-patches/build.mjs', import.meta.url));

// Replace the download with a real process tree, with no network or upstream install.
const downloadFixture = `#!/bin/sh
set -eu
printf 'download in progress' > source.tar.gz
printf 'download tool cache' > "$TMPDIR/download.cache"
if [ "$BUILD_TEST_MODE" = fail ]; then
  echo 'download fixture failed' >&2
  exit 23
fi
if [ "$BUILD_TEST_MODE" = early-exit ]; then
  node "$BUILD_TEST_WORKER" &
  while [ ! -s "$BUILD_TEST_READY" ]; do
    kill -0 "$!" || exit 24
    /bin/sleep 0.02
  done
  exit 23
fi
/bin/sleep 15 &
worker=$!
trap 'wait "$worker" 2>/dev/null || :; cat source.tar.gz > "$BUILD_TEST_READY.stopped"; exit 0' TERM
printf '%s\n%s\n' "$PWD" "$worker" > "$BUILD_TEST_READY.partial"
mv "$BUILD_TEST_READY.partial" "$BUILD_TEST_READY"
wait "$worker"
`;

const downloadWorker = `
const fs = require('node:fs');
const ready = process.env.BUILD_TEST_READY;
process.on('SIGTERM', () => {
  fs.writeFileSync(ready + '.stopped', fs.readFileSync('source.tar.gz'));
  process.exit(0);
});
fs.writeFileSync(ready, String(process.pid));
setTimeout(() => {}, 15_000);
`;

async function withBuildFixture(operation: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'ltcook-paseo-build-test-'));
  try {
    await mkdir(join(root, 'bin'));
    await mkdir(join(root, 'scratch'));
    await writeFile(join(root, 'bin', 'curl'), downloadFixture, { mode: 0o700 });
    await writeFile(join(root, 'worker.cjs'), downloadWorker);
    await operation(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function startBuild(
  root: string,
  name: string,
  mode: 'fail' | 'wait' | 'early-exit',
  keep = false,
) {
  const ready = join(root, name + '.ready');
  const output = join(root, name);
  const child = Bun.spawn(['node', builder, output], {
    env: {
      ...process.env,
      PATH: join(root, 'bin') + delimiter + process.env.PATH,
      TMPDIR: join(root, 'scratch'),
      BUILD_TEST_MODE: mode,
      BUILD_TEST_READY: ready,
      BUILD_TEST_WORKER: join(root, 'worker.cjs'),
      LTCOOK_PASEO_KEEP_SCRATCH: keep ? '1' : '',
    },
    stderr: 'pipe',
    stdout: 'ignore',
  });
  return { child, ready, output, stderr: new Response(child.stderr).text() };
}

async function waitForDownload(build: ReturnType<typeof startBuild>) {
  const deadline = performance.now() + 4000;
  while (!existsSync(build.ready)) {
    if (build.child.exitCode !== null || performance.now() >= deadline) {
      throw new Error('The build download fixture did not start');
    }
    await Bun.sleep(20);
  }
  const [scratch, worker] = (await readFile(build.ready, 'utf8')).trimEnd().split('\n');
  return { scratch, worker: Number(worker) };
}

describe.skipIf(process.platform !== 'linux')('Paseo web build scratch', () => {
  test('removes a failed download by default and can retain it for debugging', async () => {
    await withBuildFixture(async (root) => {
      const failed = startBuild(root, 'failed', 'fail');
      expect(await failed.child.exited).toBe(1);
      expect(await failed.stderr).toContain('curl exited with 23');
      expect(existsSync(failed.output)).toBe(false);
      expect(await readdir(join(root, 'scratch'))).toEqual([]);

      const debug = startBuild(root, 'debug', 'fail', true);
      expect(await debug.child.exited).toBe(1);
      const entries = await readdir(join(root, 'scratch'));
      expect(entries).toHaveLength(1);
      const retained = join(root, 'scratch', entries[0]);
      expect(await debug.stderr).toContain(`Paseo build scratch retained at ${retained}`);
      expect(await readFile(join(retained, 'source.tar.gz'), 'utf8')).toBe('download in progress');
      expect(await readFile(join(retained, 'download.cache'), 'utf8')).toBe('download tool cache');
    });
  });

  test('settles a worker after its command fails and keeps the command error', async () => {
    await withBuildFixture(async (root) => {
      const failed = startBuild(root, 'early-exit', 'early-exit');
      expect(await failed.child.exited).toBe(1);
      expect(await failed.stderr).toContain('curl exited with 23');
      expect(await readFile(failed.ready + '.stopped', 'utf8')).toBe('download in progress');
      expect(existsSync(failed.output)).toBe(false);
      expect(await readdir(join(root, 'scratch'))).toEqual([]);
    });
  }, 10_000);

  test('cancels the process group before removing only that invocation’s scratch', async () => {
    await withBuildFixture(async (root) => {
      const first = startBuild(root, 'first', 'wait');
      const second = startBuild(root, 'second', 'wait');
      try {
        const [firstDownload, secondDownload] = await Promise.all([
          waitForDownload(first),
          waitForDownload(second),
        ]);
        first.child.kill('SIGINT');
        expect(await first.child.exited).toBe(130);
        expect(await first.stderr).toContain('cancelled by SIGINT');
        expect(await readFile(first.ready + '.stopped', 'utf8')).toBe('download in progress');
        expect(() => process.kill(firstDownload.worker, 0)).toThrow();
        expect(existsSync(firstDownload.scratch)).toBe(false);
        expect(existsSync(first.output)).toBe(false);
        expect(second.child.exitCode).toBeNull();
        expect(await readFile(join(secondDownload.scratch, 'source.tar.gz'), 'utf8')).toBe(
          'download in progress',
        );

        second.child.kill('SIGTERM');
        expect(await second.child.exited).toBe(143);
        expect(await second.stderr).toContain('cancelled by SIGTERM');
        expect(await readdir(join(root, 'scratch'))).toEqual([]);
      } finally {
        for (const build of [first, second]) {
          if (build.child.exitCode === null) build.child.kill('SIGTERM');
        }
        await Promise.all([first.child.exited, second.child.exited]);
      }
    });
  }, 10_000);
});
