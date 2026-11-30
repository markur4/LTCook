import { expect, test } from 'bun:test';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPiRunExecutor } from '../../../runtime/src/integrations/run-pi-exec.js';

type PiContext = Parameters<typeof createPiRunExecutor>[0];
type ExecuteTool = ExtensionToolContext['executeTool'];

function nativeOutcome(args: { command: string; timeout: number }, code: number | undefined) {
  return {
    toolCall: { type: 'toolCall' as const, id: 'tool/1', name: 'bash', arguments: args },
    isError: code !== 0,
    result: {
      content: [{ type: 'text' as const, text: code === undefined ? 'Shell call denied' : '' }],
      details: {},
      ...(code !== undefined && { structuredContent: { exit_code: code } }),
    },
  };
}

function bashArgs(input: unknown) {
  if (
    typeof input !== 'object' ||
    input === null ||
    !('command' in input) ||
    typeof input.command !== 'string' ||
    !('timeout' in input) ||
    typeof input.timeout !== 'number'
  )
    throw new Error('Invalid Bash fixture input.');
  return { command: input.command, timeout: input.timeout };
}

function runBash(command: string, signal?: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile('/bin/bash', ['-c', command], { signal }, (error) => {
      if (!error) resolve(0);
      else if (typeof error.code === 'number') resolve(error.code);
      else reject(error);
    });
  });
}

async function fixture(
  executeTool: ExecuteTool,
  available = true,
  consumePreExecutionDenial?: (nativeToolCallId: string) => boolean,
) {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-run-pi-test-'));
  const cwd = path.join(root, 'worktree');
  const state = path.join(root, 'state');
  await Promise.all([mkdir(cwd), mkdir(state)]);
  const context: PiContext = {
    cwd,
    tools: (available ? [{ name: 'bash' }] : []) as PiContext['tools'],
    executeTool,
  };
  return {
    cwd,
    state,
    execute: createPiRunExecutor(context, state, consumePreExecutionDenial),
    close: () => rm(root, { force: true, recursive: true }),
  };
}

const supported = process.platform === 'linux' || process.platform === 'darwin';

test.skipIf(!supported)(
  'Pi Run preserves literal argv, environment and separate bounded streams',
  async () => {
    const secret = "fixture-value-with-'\n$(false)";
    const data = 'literal \' " ; $HOME $(false)\nline';
    const holder = await fixture(async (name, input, options) => {
      const args = bashArgs(input);
      expect(name).toBe('bash');
      expect(args.command).not.toContain(secret);
      expect(args.command).toContain('exec --');
      return nativeOutcome(args, await runBash(args.command, options?.signal));
    });
    try {
      const controller = new AbortController();
      const result = await holder.execute({
        command: process.execPath,
        args: [
          '-e',
          'const [value] = process.argv.slice(1); process.stdout.write(value); process.stderr.write(process.env.PI_RUN_TEST_VALUE); process.exitCode = 7;',
          data,
        ],
        cwd: holder.cwd,
        env: { ...process.env, PI_RUN_TEST_VALUE: secret },
        signal: controller.signal,
        timeout: 5000,
      });
      expect(result).toEqual({ code: 7, stdout: data, stderr: secret, truncated: false });
      const bounded = await holder.execute({
        command: process.execPath,
        args: [
          '-e',
          'process.stdout.write("x".repeat(8192)); process.stderr.write("y".repeat(8192));',
        ],
        cwd: holder.cwd,
        signal: controller.signal,
        timeout: 5000,
        maxOutputBytes: 64,
      });
      expect(bounded).toEqual({
        code: 0,
        stdout: 'x'.repeat(32),
        stderr: 'y'.repeat(32),
        truncated: true,
      });
      expect(await readdir(holder.state)).toEqual([]);
    } finally {
      await holder.close();
    }
  },
);

test.skipIf(!supported)(
  'Pi Run never admits a denied native call or reports a process exit',
  async () => {
    let calls = 0;
    let admissions = 0;
    const authorize: ExecuteTool = async (_name, input) => {
      calls++;
      return nativeOutcome(bashArgs(input), undefined);
    };
    for (const available of [false, true]) {
      const holder = await fixture(authorize, available);
      try {
        const request = {
          command: 'true',
          args: [],
          cwd: holder.cwd,
          signal: new AbortController().signal,
          onStarted: () => admissions++,
        };
        await expect(holder.execute(request)).rejects.toMatchObject({
          code: available ? 'interrupted' : 'spawn-failed',
        });
        expect(await readdir(holder.state)).toEqual([]);
      } finally {
        await holder.close();
      }
    }
    expect(calls).toBe(1);
    expect(admissions).toBe(0);
  },
);

test.skipIf(!supported)(
  'Pi Run requires a matching native denial receipt and no evidence of execution',
  async () => {
    let response: 'denied' | 'different-id' | 'completed' | 'lost-exit' = 'denied';
    const holder = await fixture(
      async (_name, input, options) => {
        const args = bashArgs(input);
        const outcome = nativeOutcome(args, undefined);
        if (response === 'different-id')
          return { ...outcome, toolCall: { ...outcome.toolCall, id: 'tool/2' } };
        if (response === 'denied') return outcome;
        const code = await runBash(args.command, options?.signal);
        return response === 'completed' ? nativeOutcome(args, code) : outcome;
      },
      true,
      (id) => id === 'tool/1',
    );
    try {
      const request = {
        command: 'true',
        args: [],
        cwd: holder.cwd,
        signal: new AbortController().signal,
      };
      await expect(holder.execute(request)).rejects.toMatchObject({ code: 'permission-denied' });
      response = 'different-id';
      await expect(holder.execute(request)).rejects.toMatchObject({ code: 'interrupted' });
      response = 'completed';
      expect(await holder.execute(request)).toMatchObject({ code: 0 });
      response = 'lost-exit';
      await expect(holder.execute(request)).rejects.toMatchObject({ code: 'interrupted' });
      expect(await readdir(holder.state)).toEqual([]);
    } finally {
      await holder.close();
    }
  },
);

test.skipIf(!supported)(
  'Pi Run admits a live wrapper only after native authorization',
  async () => {
    const nativeCall = Promise.withResolvers<void>();
    const allow = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    let admissions = 0;
    let nativeFinished = false;
    const holder = await fixture(async (_name, input, options) => {
      const args = bashArgs(input);
      nativeCall.resolve();
      await allow.promise;
      const code = await runBash(args.command, options?.signal);
      nativeFinished = true;
      return nativeOutcome(args, code);
    });
    const stop = path.join(holder.cwd, 'stop');
    const controller = new AbortController();
    const execution = holder.execute({
      command: process.execPath,
      args: [
        '-e',
        'const { existsSync } = require("node:fs"); const timer = setInterval(() => { if (existsSync(process.argv[1])) clearInterval(timer); }, 10);',
        stop,
      ],
      cwd: holder.cwd,
      env: { ...process.env, PI_RUN_TEST_VALUE: 'admission-fixture' },
      signal: controller.signal,
      timeout: 5000,
      onStarted() {
        admissions++;
        admitted.resolve();
      },
    });
    try {
      await Promise.race([nativeCall.promise, execution]);
      expect(admissions).toBe(0);
      allow.resolve();
      await Promise.race([admitted.promise, execution]);
      expect(admissions).toBe(1);
      expect(nativeFinished).toBe(false);
      const [scratch] = await readdir(holder.state);
      expect(scratch).toBeDefined();
      expect(await readdir(path.join(holder.state, scratch!))).not.toContain('environment');
      await writeFile(stop, '');
      expect(await execution).toMatchObject({ code: 0 });
      expect(admissions).toBe(1);
      expect(await readdir(holder.state)).toEqual([]);
    } finally {
      allow.resolve();
      await writeFile(stop, '').catch(() => undefined);
      controller.abort();
      await execution.catch(() => undefined);
      await holder.close();
    }
  },
);

test.skipIf(!supported)(
  'Pi Run keeps execution deadlines separate from caller cancellation',
  async () => {
    const launched = Promise.withResolvers<void>();
    const holder = await fixture(async (_name, input, options) => {
      const args = bashArgs(input);
      launched.resolve();
      if (!options?.signal?.aborted) {
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener('abort', () => resolve(), { once: true }),
        );
      }
      return nativeOutcome(args, undefined);
    });
    try {
      const controller = new AbortController();
      const request = { command: 'true', args: [], cwd: holder.cwd, signal: controller.signal };
      const cancelled = holder.execute(request);
      await launched.promise;
      controller.abort();
      await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' });
      await expect(
        holder.execute({ ...request, signal: new AbortController().signal, timeout: 20 }),
      ).rejects.toMatchObject({ code: 'timeout' });
      expect(await readdir(holder.state)).toEqual([]);
    } finally {
      await holder.close();
    }
  },
);
