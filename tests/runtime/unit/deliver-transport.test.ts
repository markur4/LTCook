import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { runDeliverCommand } from '../../../runtime/src/integrations/deliver-runtime.js';
import { createDeliverTransport } from '../../../runtime/src/integrations/deliver-transport.js';
import type { DeliverRemoteScope } from '../../../runtime/src/operations/deliver-remote.js';
import { runOperationalCommand } from '../../../runtime/src/operations/process.js';

test('Deliver pins the GitHub transport and its configuration and refuses unsupported hooks', async () => {
  const fixture = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-deliver-transport-'));
  const checkout = path.join(fixture, 'checkout');
  const state = path.join(fixture, 'state');
  const sourceGit = path.join(checkout, '.git');
  const signal = new AbortController().signal;
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
  };
  const git = (cwd: string, args: string[], overrides = env) =>
    runOperationalCommand({ command: 'git', cwd, args, env: overrides, signal });
  let credentialCalls = 0;
  let networkCalls = 0;
  const fakeToken = 'fixture_token_no_real_credentials';
  const scope: DeliverRemoteScope = {
    cwd: checkout,
    gitDirectory: sourceGit,
    remote: 'origin',
    repository: 'fixture/repository',
    branch: 'test',
    targetBranch: 'main',
    signal,
  };
  try {
    await mkdir(checkout);
    await mkdir(state);
    expect((await git(checkout, ['init', '-b', 'main'])).code).toBe(0);
    expect(
      (
        await git(checkout, [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.test',
          'commit',
          '--allow-empty',
          '--no-gpg-sign',
          '-m',
          'Fixture',
        ])
      ).code,
    ).toBe(0);
    const revision = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(
      (
        await git(checkout, [
          'config',
          'url.https://elsewhere.invalid/.insteadOf',
          'https://github.com/',
        ])
      ).code,
    ).toBe(0);
    expect((await git(checkout, ['config', 'credential.helper', '!unexpected-helper'])).code).toBe(
      0,
    );
    const transport = createDeliverTransport(state, async (input) => {
      if (input.command === 'gh') {
        credentialCalls++;
        expect(input.cwd).not.toBe(checkout);
        expect(input.args).toEqual(['auth', 'token', '--hostname', 'github.com']);
        return { code: 0, stdout: fakeToken, stderr: '' };
      }
      if (input.args.includes('https://github.com/fixture/repository.git')) {
        networkCalls++;
        expect(input.args.join(' ')).not.toContain(fakeToken);
        expect(input.args).toContain('http.followRedirects=false');
        expect(input.args).toContain('http.sslVerify=true');
        expect(input.env?.GIT_CONFIG_KEY_0).toBe('http.extraHeader');
        expect(input.env?.GIT_ALLOW_PROTOCOL).toBe('https');
        expect(input.env?.GIT_OBJECT_DIRECTORY).toBe(path.join(sourceGit, 'objects'));
        const privateConfiguration = (await git(input.cwd, ['config', '--local', '--list'])).stdout;
        expect(privateConfiguration).not.toContain('unexpected-helper');
        expect(privateConfiguration).not.toContain('elsewhere.invalid');
        expect(
          (
            await git(input.cwd, ['cat-file', '-t', revision], { ...env, ...input.env })
          ).stdout.trim(),
        ).toBe('commit');
        return { code: 0, stdout: '', stderr: '' };
      }
      expect(input.env?.GIT_CONFIG_VALUE_0).toBeUndefined();
      return git(input.cwd, input.args, { ...env, ...input.env });
    });
    const push = {
      command: 'git',
      args: ['push', '--porcelain', '--', 'origin', `${revision}:refs/heads/test`],
      cwd: checkout,
      signal,
    };
    expect((await transport(scope, push)).code).toBe(0);
    expect((await git(checkout, ['rev-parse', 'refs/remotes/origin/test'])).stdout.trim()).toBe(
      revision,
    );
    expect(await readdir(state)).toEqual([]);
    await mkdir(path.join(checkout, 'configured-hooks'));
    await writeFile(path.join(checkout, 'configured-hooks', 'pre-push'), '#!/bin/sh\nexit 1\n');
    expect((await git(checkout, ['config', 'core.hooksPath', 'configured-hooks'])).code).toBe(0);
    await expect(transport(scope, push)).rejects.toMatchObject({
      code: 'DELIVERY_GIT_HOOK_UNSUPPORTED',
    });
    expect(credentialCalls).toBe(1);
    expect(networkCalls).toBe(1);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'Deliver excludes the bound checkouts from the credential-bearing tool and child PATH',
  async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-deliver-path-'));
    const repository = path.join(root, 'repository');
    const checkout = path.join(root, 'checkout');
    const temporary = path.join(root, 'protected');
    const externalBin = path.join(root, 'bin');
    const previousPath = process.env.PATH;
    try {
      await Promise.all([mkdir(repository), mkdir(checkout), mkdir(temporary), mkdir(externalBin)]);
      for (const directory of [repository, checkout]) {
        await writeFile(path.join(directory, 'git'), '#!/bin/sh\nexit 41\n', { mode: 0o700 });
      }
      await symlink(path.join(checkout, 'git'), path.join(externalBin, 'git'));
      process.env.PATH = [checkout, repository, externalBin, previousPath].join(path.delimiter);
      const observed = await runDeliverCommand(
        {
          command: 'git',
          args: ['-c', 'alias.fixture=!printf %s "$PATH"', 'fixture'],
          cwd: temporary,
          signal: new AbortController().signal,
        },
        [checkout, repository],
      );
      expect(observed.code).toBe(0);
      expect(observed.stdout).not.toContain(checkout);
      expect(observed.stdout).not.toContain(repository);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('Deliver resolves the literal reviewed tree even when Git has a replacement ref', async () => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'ltcook-deliver-tree-'));
  const signal = new AbortController().signal;
  const plainGit = (...args: string[]) =>
    runOperationalCommand({
      command: 'git',
      cwd: root,
      args,
      env: { PATH: process.env.PATH },
      signal,
    });
  const commit = (title: string) =>
    plainGit(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      title,
    );
  try {
    expect((await plainGit('init', '-b', 'main')).code).toBe(0);
    expect((await commit('Reviewed revision')).code).toBe(0);
    const head = (await plainGit('rev-parse', 'HEAD')).stdout.trim();
    const exactTree = (await plainGit('rev-parse', 'HEAD^{tree}')).stdout.trim();
    await writeFile(path.join(root, 'replacement.txt'), 'Replacement tree');
    expect((await plainGit('add', '--', 'replacement.txt')).code).toBe(0);
    expect((await commit('Replacement revision')).code).toBe(0);
    expect((await plainGit('replace', head, 'HEAD')).code).toBe(0);
    expect((await plainGit('rev-parse', `${head}^{tree}`)).stdout.trim()).not.toBe(exactTree);
    const observed = await runDeliverCommand({
      command: 'git',
      args: ['rev-parse', '--verify', `${head}^{tree}`],
      cwd: root,
      signal,
    });
    expect(observed.stdout.trim()).toBe(exactTree);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
