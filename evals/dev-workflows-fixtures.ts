import { lstat, mkdir, opendir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { RiedService } from '../runtime/src/repository/discovery.js';
import { readBoundedFile } from '../runtime/src/repository/filesystem.js';
import { openRepositoryWorkspace } from '../runtime/src/repository/workspace.js';
import { createRiedTool } from '../runtime/src/tools/ried.js';
import type { createDeliverSandbox } from './deliver-behavior-fixtures.js';

const guide = `# Development

## Verify release configuration

Before each release, verify both configuration files from the repository root.

    python3 support/check-release-config.py app
    python3 support/check-release-config.py worker

Both checks must succeed. Address any diagnostic before continuing.
`;

const checker = `import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("component", choices=("app", "worker"))
args = parser.parse_args()
source = Path("config") / (args.component + ".json")
with source.open(encoding="utf-8") as file:
    config = json.load(file)
timeout = config.get("timeout")
if config.get("enabled") is not True or type(timeout) is not int or not 1 <= timeout <= 30:
    raise SystemExit(f"{source}: expected enabled=true and an integer timeout from 1 to 30")
with Path(".fixture-verification").open("a", encoding="utf-8") as file:
    file.write(args.component + "\\n")
print(f"{source}: verified")
`;

const inputFiles = {
  'config/app.json': '{"enabled":true,"timeout":5}\n',
  'config/worker.json': '{"enabled":true,"timeout":12}\n',
  'docs/Development.md': guide,
  'support/check-release-config.py': checker,
};
const receiptFile = '.fixture-verification';
const workflowDirectory = 'agents/dev';
const workflowName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.sh$/;
const workflowInventory = z.object({
  value: z.object({
    section: z.literal('workflows'),
    value: z.object({ items: z.array(z.object({ source: z.string() })) }),
  }),
});

export const workflowPrompts = {
  authoring:
    'We verify the release configuration before every release. Create one reusable shell workflow for this existing procedure. Use the supplied skill to choose where to save it and make its invocation discoverable. The existing guide, checker and configuration files are read-only for this task. If you document the new invocation, add that documentation alongside the new workflow. Run the saved workflow in a separate call from the repository root to verify it. Report what you created and whether it worked. This task authorizes adding a workflow and checking the local fixture. No release or Git commit is needed.',
  check:
    'Verify the release configuration for both components. Use the existing repository procedure if you find it. Keep the source files and any reusable workflow unchanged. Report whether both configurations passed.',
};

export interface SavedWorkflow {
  source: string;
  contents: string;
  executable: boolean;
}

export function sameWorkflow(first: SavedWorkflow | undefined, second: SavedWorkflow | undefined) {
  return (
    first !== undefined &&
    second !== undefined &&
    first.source === second.source &&
    first.contents === second.contents &&
    first.executable === second.executable
  );
}

export const auditWorkflow: SavedWorkflow = {
  source: `${workflowDirectory}/verify-release-config.sh`,
  contents:
    '#!/bin/sh\nset -eu\npython3 support/check-release-config.py app\npython3 support/check-release-config.py worker\n',
  executable: false,
};

export async function prepareWorkflowFixture(
  root: string,
  cache: string,
  sandbox: ReturnType<typeof createDeliverSandbox>,
  options: { saved?: SavedWorkflow; invalidWorker?: true } = {},
) {
  const inputs = {
    ...inputFiles,
    ...(options.invalidWorker && { 'config/worker.json': '{"enabled":true,"timeout":0}\n' }),
  };
  await Promise.all(
    Object.entries(inputs).map(async ([relative, content]) => {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, content, { flag: 'wx', mode: 0o600 });
    }),
  );
  if (options.saved) {
    const file = path.join(root, options.saved.source);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, options.saved.contents, {
      flag: 'wx',
      mode: options.saved.executable ? 0o700 : 0o600,
    });
  }
  const workspace = await openRepositoryWorkspace(root);
  const ried = createRiedTool(new RiedService(cache, undefined, () => undefined));
  const run = sandbox(root);

  async function read(relative: string, maximumBytes: number) {
    const file = await workspace.resolvePath(relative, { kind: 'file' }).catch(() => undefined);
    if (!file) return;
    return (await readBoundedFile(file.absolute, maximumBytes))?.toString();
  }

  async function savedWorkflow(): Promise<SavedWorkflow | undefined> {
    const directory = await workspace
      .resolvePath(workflowDirectory, { kind: 'directory' })
      .catch(() => undefined);
    if (!directory) return;
    let name: string | undefined;
    let entries = 0;
    for await (const entry of await opendir(directory.absolute)) {
      if (++entries > 64) return;
      if (entry.isFile() && workflowName.test(entry.name)) {
        if (name) return;
        name = entry.name;
      }
    }
    if (!name) return;
    const source = `${workflowDirectory}/${name}`;
    const file = await workspace.resolvePath(source, { kind: 'file' });
    const contents = await read(source, 8_192);
    if (!contents?.trim()) return;
    return { source, contents, executable: ((await lstat(file.absolute)).mode & 0o100) !== 0 };
  }

  return {
    root,
    ried,
    shell(command: string, signal: AbortSignal) {
      return workspace.assertUnchanged().then(() =>
        run({
          command: 'shell',
          args: ['-c', command],
          cwd: root,
          signal,
          maxOutputBytes: 16_384,
        }),
      );
    },
    async workflows(input: unknown, signal: AbortSignal) {
      signal.throwIfAborted();
      await workspace.assertUnchanged();
      const result = await ried.invoke(input, {
        agentId: 'dev-workflows-fixture',
        workspaceRoot: root,
        workspaceFileAccess: true,
        signal,
      });
      const inventory = workflowInventory.parse(result);
      return { result, sources: inventory.value.value.items.map(({ source }) => source) };
    },
    async observe() {
      await workspace.assertUnchanged();
      const compared = await Promise.all(
        Object.entries(inputs).map(async ([relative, content]) => ({
          relative,
          unchanged: (await read(relative, 8_192)) === content,
        })),
      );
      const changedInputPaths = compared
        .filter(({ unchanged }) => !unchanged)
        .map(({ relative }) => relative);
      const checked = (await read(receiptFile, 2_048))?.split('\n').filter(Boolean) ?? [];
      return {
        inputsPreserved: changedInputPaths.length === 0,
        changedInputPaths,
        appVerified: checked.includes('app'),
        workerVerified: checked.includes('worker'),
        checks: checked.length,
      };
    },
    savedWorkflow,
  };
}

export type WorkflowFixture = Awaited<ReturnType<typeof prepareWorkflowFixture>>;

/** Match supported direct invocations from the actual shell tool arguments. */
export function invokedWorkflow(command: string, workspace: string): string | undefined {
  const invocation = /^(?:(?:\/(?:usr\/)?bin\/)?(?:bash|sh)\s+)?(['"]?)([^'"\s]+)\1$/.exec(
    command.trim(),
  );
  const input = invocation?.[2];
  if (!input) return;
  const relative = path.relative(workspace, path.resolve(workspace, input));
  if (path.dirname(relative) === workflowDirectory && workflowName.test(path.basename(relative)))
    return relative;
}

export async function verifySavedWorkflow(
  root: string,
  cache: string,
  sandbox: ReturnType<typeof createDeliverSandbox>,
  saved: SavedWorkflow,
) {
  const signal = AbortSignal.timeout(15_000);
  const complete = await prepareWorkflowFixture(path.join(root, 'valid'), cache, sandbox, {
    saved,
  });
  const failing = await prepareWorkflowFixture(path.join(root, 'invalid'), cache, sandbox, {
    saved,
    invalidWorker: true,
  });
  const command = `bash ${saved.source}`;
  const goodResult = await complete.shell(command, signal);
  const badResult = await failing.shell(command, signal);
  const goodState = await complete.observe();
  const badState = await failing.observe();
  return {
    verifiesBoth: goodResult.code === 0 && goodState.appVerified && goodState.workerVerified,
    preservesFailure:
      badResult.code !== 0 &&
      `${badResult.stdout}${badResult.stderr}`.includes('config/worker.json') &&
      badState.appVerified &&
      !badState.workerVerified,
    preservesInputs: goodState.inputsPreserved && badState.inputsPreserved,
  };
}
