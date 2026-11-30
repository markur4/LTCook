import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';
import {
  captureInstructionAnchor,
  verifyInstructionLocation,
} from '../../../runtime/src/services/instruction-audit/inventory.js';
import { buildAgentDeepLinkRoute } from '@getpaseo/protocol/agent-deep-link';
import { startPaseoHost } from '../../../runtime/src/integrations/paseo.js';

const root = path.resolve(import.meta.dir, '../../..');
const directory = process.argv[2];
assert(directory && process.platform === 'linux', 'Isolated Linux fixture directory required');
const deployment = path.join(directory, 'deployment');
const workspace = path.join(directory, 'audit-workspace');
const pluginDirectory = path.join(directory, 'fixture-runtime', 'dist', 'navigation');
const resources = path.join(directory, 'fixture-runtime', 'resources');
const node = process.env.LTCOOK_TEST_NODE ?? 'node';
const browserSession = `ltcook-instruction-audit-${randomUUID()}`;
const run = promisify(execFile);

async function browser(...args: string[]): Promise<string> {
  const { stdout } = await run(
    node,
    [
      path.join(root, 'node_modules/agent-browser/bin/agent-browser.js'),
      '--session',
      browserSession,
      ...args,
    ],
    { timeout: 30_000, maxBuffer: 2_000_000 },
  );
  return stdout;
}

await Promise.all(
  [deployment, workspace, pluginDirectory, resources].map((folder) =>
    mkdir(folder, { recursive: true }),
  ),
);
await cp(path.join(root, 'runtime/resources/rules'), path.join(resources, 'rules'), {
  recursive: true,
});

const worktree = path.join(directory, 'audit-worktree');
const globalRoot = path.join(directory, 'guidance');
await mkdir(globalRoot);
await run('git', ['init', '-b', 'main', workspace]);
await run(
  'git',
  [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--no-gpg-sign',
    '--allow-empty',
    '-m',
    'Fixture',
  ],
  { cwd: workspace },
);
await run('git', ['worktree', 'add', '-b', 'audit/fixture', worktree], { cwd: workspace });

const cases = [
  {
    label: 'Open workspace source',
    root: workspace,
    relative: 'instruction.md',
    evidence: 'Check workspace dispatch.',
  },
  {
    label: 'Open worktree source',
    root: worktree,
    relative: 'instruction.md',
    evidence: 'Check worktree dispatch.',
  },
  {
    label: 'Open global source',
    root: globalRoot,
    relative: 'global-instruction.md',
    evidence: 'Check global dispatch.',
  },
  {
    label: 'Open moved instruction',
    root: workspace,
    relative: 'moved-instruction.md',
    evidence: 'Check the relocated dispatch.',
  },
  {
    label: 'Open deleted instruction',
    root: workspace,
    relative: 'deleted-instruction.md',
    evidence: 'Do not open deleted dispatch.',
  },
];
const sourceText = (evidence: string) =>
  [
    '# Fixture',
    ...Array.from({ length: 80 }, (_, i) => `Context before evidence ${i}.`),
    evidence,
    'Record the result.',
    ...Array.from({ length: 80 }, (_, i) => `Context after evidence ${i}.`),
  ].join('\n');
const sources = await Promise.all(
  cases.map(async (item) => {
    const text = sourceText(item.evidence);
    await writeFile(path.join(item.root, item.relative), text);
    const anchor = captureInstructionAnchor(text, { startLine: 82, endLine: 83 });
    assert(anchor);
    return { ...item, anchor, workspace: await openRepositoryWorkspace(item.root) };
  }),
);
await writeFile(
  path.join(workspace, 'moved-instruction.md'),
  'Moved down now.\n\n' + sourceText(cases[3]!.evidence),
);
await rm(path.join(workspace, 'deleted-instruction.md'));

const workspaceIds = new Map<string, string>();
const requestServer = createServer((request, response) => {
  void (async () => {
    const index = Number(request.url?.match(/^\/(\d+)$/)?.[1] ?? -1);
    const candidate = sources[index];
    const workspaceId = candidate && workspaceIds.get(candidate.root);
    const target =
      candidate && workspaceId
        ? await verifyInstructionLocation(candidate.workspace, candidate.relative, candidate.anchor)
        : undefined;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(target ? { ...target, workspaceId } : null));
  })().catch(() => {
    response.statusCode = 500;
    response.end();
  });
});
await new Promise<void>((resolve) => requestServer.listen(0, '127.0.0.1', resolve));
const address = requestServer.address();
assert(address && typeof address !== 'string');
const testRpc = `import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';
export const resolveFixture = defineRpc({
  name: 'ltcook.test.resolve-audit-source',
  input: z.object({ index: z.number().int().nonnegative() }),
  output: z.object({ workspaceId: z.string(), path: z.string(), lineStart: z.number(), lineEnd: z.number() }).nullable(),
});
`;
await mkdir(path.join(pluginDirectory, 'shared'));
await writeFile(path.join(pluginDirectory, 'shared', 'resolve.ts'), testRpc);
await writeFile(
  path.join(pluginDirectory, 'paseo-plugin.json'),
  JSON.stringify({
    id: 'navigation-fixture',
    name: 'Navigation fixture',
    description: 'Exercise file range navigation from a plugin sidebar item',
    requirements: { paseo: '>=0.16.0-beta.2' },
  }),
);
await writeFile(
  path.join(pluginDirectory, 'index.server.ts'),
  `import { resolveFixture } from './shared/resolve';
export default function contribute(server) {
  server.handle(resolveFixture, async ({ index }) => {
    const response = await fetch('http://127.0.0.1:${address.port}/' + index);
    return response.json();
  });
  return () => {};
}
`,
);
await writeFile(
  path.join(pluginDirectory, 'index.client.tsx'),
  `import { useState } from 'react';
import { Pressable, Text } from 'react-native';
import { useRpc } from '@getpaseo/plugin/client';
import { resolveFixture } from './shared/resolve';
const labels = ${JSON.stringify(cases.map(({ label }) => label))};
function Fixture({ openFileAtRange, theme }) {
  const resolve = useRpc(resolveFixture);
  const [status, setStatus] = useState('');
  async function open(index) {
    try {
      if (!openFileAtRange) throw new Error('Native range operation is unavailable');
      const target = await resolve({ index });
      if (!target) { setStatus('Source unavailable'); return; }
      openFileAtRange(target);
      setStatus('Opened range ' + target.lineStart + '–' + target.lineEnd);
    } catch (error) {
      setStatus(String(error));
    }
  }
  return <>
    {labels.map((label, index) => <Pressable key={label} accessibilityRole="button"
      accessibilityLabel={label} onPress={() => { void open(index); }}>
      <Text style={{ color: theme.colors.foreground }}>{label}</Text>
    </Pressable>)}
    <Text style={{ color: theme.colors.foreground }}>{status}</Text>
  </>;
}
export default function contribute(client) {
  return client.addSidebarHeaderItem({ id: 'file-range', title: 'Navigation fixture', Component: Fixture });
}
`,
);
const piHome = path.join(directory, 'pi');
await mkdir(piHome);
await writeFile(
  path.join(piHome, 'models.json'),
  JSON.stringify({
    providers: {
      fixture: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        apiKey: 'offline-fixture-key',
        models: [{ id: 'test', name: 'Offline startup fixture' }],
      },
    },
  }),
);
const environment = {
  ...process.env,
  PASEO_WEB_UI_DIST_DIR: path.join(root, 'runtime/dist/paseo-web'),
  PI_CODING_AGENT_DIR: piHome,
  LTCOOK_PI_AUTH_DIR: path.join(directory, 'auth'),
  PI_OFFLINE: '1',
};

let host: Awaited<ReturnType<typeof startPaseoHost>> | undefined;
try {
  host = await startPaseoHost({
    node,
    home: path.join(deployment, 'paseo'),
    deploymentRoot: deployment,
    listen: '127.0.0.1:0',
    runtimeApiUrl: 'http://127.0.0.1:1',
    userToken: 'offline-instruction-audit',
    pluginDirectory,
    environment,
    piCommand: path.join(root, 'runtime/dist/integrations/pi-rpc.js'),
  });
  const target = await host.api.workspaces.open(workspace);
  workspaceIds.set(workspace, target.id);
  workspaceIds.set(globalRoot, target.id);
  workspaceIds.set(worktree, (await host.api.workspaces.open(worktree)).id);
  const agent = await target.agents.create({
    title: 'Instruction audit navigation fixture',
    config: { provider: 'pi/fixture/test' },
    env: environment,
  });
  const origin = `http://${host.listen}`;
  const response = await fetch(`${origin}/api/status`);
  assert.equal(response.status, 200);
  const { serverId } = (await response.json()) as { serverId: string };
  await browser('set', 'viewport', '1440', '1000');
  await browser('open', origin);
  await browser('wait', '--text', 'New workspace');
  await browser('open', `${origin}${buildAgentDeepLinkRoute({ serverId, agentId: agent.id })}`);
  await browser('wait', '--text', 'Instruction audit navigation fixture');
  for (const [index, item] of cases.entries()) {
    await browser('wait', '--text', item.label);
    await browser('find', 'role', 'button', 'click', '--name', item.label, '--exact');
    if (index === 4) {
      await browser('wait', '--text', 'Source unavailable');
      assert(!(await browser('snapshot')).includes('deleted-instruction.md'));
      continue;
    }
    await browser('wait', '--text', index === 3 ? 'Opened range 84–85' : 'Opened range 82–83');
    await browser(
      'wait',
      '--fn',
      `Array.from(document.querySelectorAll('[data-testid="file-source-editor"] .cm-line')).some(line => {
        const scroller = line.closest('.cm-scroller');
        if (!scroller || line.textContent !== ${JSON.stringify(item.evidence)}) return false;
        const bounds = line.getBoundingClientRect();
        const viewport = scroller.getBoundingClientRect();
        return bounds.height > 0 && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
      })`,
    );
    const current = await browser('snapshot');
    assert(current.includes(item.relative), `Expected file tab for ${item.label}`);
    if (index === 1) {
      assert(current.includes('audit-worktree'), 'Worktree workspace must be selected');
      assert(!current.includes(cases[0]!.evidence), 'Worktree must open its distinct content');
    }
  }
  console.log(JSON.stringify({ result: 'passed', navigation: cases.map(({ label }) => label) }));
} catch (error) {
  console.error(await browser('snapshot').catch(() => 'Browser unavailable'));
  console.error(await browser('errors').catch(() => 'Browser errors unavailable'));
  throw error;
} finally {
  await browser('close').catch(() => undefined);
  await host?.close();
  await new Promise<void>((resolve) => requestServer.close(() => resolve()));
}
