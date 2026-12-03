import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildAgentDeepLinkRoute } from '@getpaseo/protocol/agent-deep-link';
import { createHostClient } from '@getpaseo/client/node';
import type { PaseoAgentHandle } from '@getpaseo/client';
import { startPaseoHost } from '../../../runtime/src/integrations/paseo';
import {
  activityHistoryPageRpc,
  activityHistorySearch,
  type ActivityHistoryCursor,
  type ToolCall,
} from '../../../runtime/src/paseo-plugin/shared/activity';

const root = path.resolve(import.meta.dir, '../../..');
const directory = process.argv[2];
assert(directory);
const workspace = path.join(directory, 'workspace');
await mkdir(workspace);
const host = await startPaseoHost({
  node: process.env.LTCOOK_TEST_NODE ?? 'node',
  home: path.join(directory, 'paseo'),
  deploymentRoot: directory,
  listen: '127.0.0.1:0',
  runtimeApiUrl: 'http://127.0.0.1:1',
  userToken: 'offline-history-acceptance',
  pluginDirectory: path.join(root, 'runtime/dist/paseo-plugin'),
  environment: { ...process.env, PASEO_NODE_ENV: 'development' },
});
const client = createHostClient(host.listen, { clientId: 'activity-history-acceptance' });
const pluginId = 'ltcook';
const node = process.env.LTCOOK_TEST_NODE ?? 'node';
const browserSession = `ltcook-history-${randomUUID()}`;
const run = promisify(execFile);

async function browser(...args: string[]) {
  const { stdout } = await run(
    node,
    [
      path.join(root, 'node_modules/agent-browser/bin/agent-browser.js'),
      '--session',
      browserSession,
      ...args,
    ],
    { timeout: 30_000 },
  );
  return stdout;
}

async function choose(selector: string) {
  await browser('wait', selector);
  await browser(
    'eval',
    `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'center' })`,
  );
  await browser('click', selector);
}

const address = (workspaceId: string, agentId: string) => ({ workspaceId, agentId });
const page = async (input: ReturnType<typeof address>) =>
  activityHistoryPageRpc.output.parse(
    await client.invokePluginRpc(pluginId, activityHistoryPageRpc.name, input),
  );

async function search(
  target: ReturnType<typeof address>,
  query: string,
  { cursor, pauseAfter }: { cursor?: ActivityHistoryCursor; pauseAfter?: number } = {},
) {
  const started = performance.now();
  const subscription = client.observePluginRpc(pluginId, activityHistorySearch.name, {
    ...target,
    query,
    ...(cursor ? { cursor } : {}),
  });
  const result = Promise.withResolvers<void>();
  const timeout = setTimeout(
    () => result.reject(new Error('History search did not settle')),
    5_000,
  );
  let firstMs = 0;
  let scanned = 0;
  let pages = 0;
  let bytes = 0;
  let next: ActivityHistoryCursor | null = null;
  let largestPageBytes = 0;
  const matches: ToolCall[] = [];
  const stop = subscription.subscribe({
    snapshot() {},
    update(message) {
      if (message.type !== 'plugin.rpc.event') return;
      try {
        const payloadBytes = Buffer.byteLength(JSON.stringify(message.payload));
        bytes += payloadBytes;
        const event = activityHistorySearch.event.parse(message.payload.event);
        if (event.kind === 'starting') {
          next = event.cursor;
          return;
        }
        assert.equal(event.kind, 'page', `Search returned ${event.kind}`);
        if (event.kind !== 'page') return;
        pages++;
        if (pages === 1) firstMs = performance.now() - started;
        largestPageBytes = Math.max(largestPageBytes, payloadBytes);
        scanned += event.scannedCalls;
        matches.push(...event.calls);
        next = event.next;
        if (!next || pages === pauseAfter) {
          stop();
          result.resolve();
        }
      } catch (error) {
        result.reject(error);
      }
    },
    error: result.reject,
  });
  try {
    await subscription.ready;
    await result.promise;
    return {
      matches,
      next,
      scanned,
      pages,
      bytes,
      largestPageBytes,
      firstMs: Math.round(firstMs),
      totalMs: Math.round(performance.now() - started),
    };
  } finally {
    clearTimeout(timeout);
    stop();
    await subscription.release();
  }
}

async function emit(agent: PaseoAgentHandle, prompt: string) {
  await agent.send(prompt);
  await agent.waitForFinish(10_000);
}

async function verifyBrowser(agentId: string, childId: string) {
  const status = await fetch(`http://${host.listen}/api/status`);
  assert.equal(status.status, 200);
  const { serverId } = (await status.json()) as { serverId: string };
  assert(serverId);
  await browser('set', 'viewport', '1440', '1000');
  await browser('open', `http://${host.listen}`);
  await browser('wait', '--text', 'New workspace');
  await browser('open', `http://${host.listen}${buildAgentDeepLinkRoute({ serverId, agentId })}`);
  const card = `[data-testid="ltcook-activity-agent-${agentId}"]`;
  const scope = `${card} [data-testid="ltcook-activity-scope"]`;
  const history = `${card} [data-testid="ltcook-activity-history"]`;
  const historyToggle = `${scope} [aria-label="Session History"]`;
  const reactVisibleMs = async (control: string, marker: string) => {
    await browser(
      'eval',
      `(() => {
      const selector = ${JSON.stringify(control)};
      window.historyActivityPaint = null;
      document.querySelector(selector)?.addEventListener('click', () => {
        const started = performance.now();
        const observer = new MutationObserver(() => {
          if (!document.querySelector(${JSON.stringify(card)})?.textContent.includes(${JSON.stringify(marker)})) return;
          observer.disconnect();
          requestAnimationFrame(() => { window.historyActivityPaint = performance.now() - started; });
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      }, { once: true, capture: true });
    })()`,
    );
    await choose(control);
    await browser('wait', '--fn', 'Number.isFinite(window.historyActivityPaint)');
    return Math.round(Number(await browser('eval', 'window.historyActivityPaint')));
  };
  await browser('wait', '--text', 'History sample one');
  if (Number(await browser('get', 'count', '[aria-label="Activity"][aria-selected]')) === 0) {
    await browser('press', 'Control+k');
    await browser(
      'find',
      'placeholder',
      'Search commands, files, workspaces, and agents...',
      'fill',
      'Open Activity panel',
    );
    await browser('find', 'role', 'button', 'click', '--name', 'Open Activity panel', '--exact');
  }
  await browser('wait', historyToggle);
  const scopeMs = await reactVisibleMs(historyToggle, '32 loaded calls');
  assert(scopeMs < 250, `Selecting Session History rendered in ${scopeMs} ms`);
  const search = `${history} [data-testid="ltcook-activity-history-search"]`;
  await browser(
    'eval',
    `document.querySelector(${JSON.stringify(search)})?.scrollIntoView({ block: 'center' })`,
  );
  await browser('fill', search, 'echo');
  const submit = `${history} [aria-label="Search history"]`;
  const searchFeedbackMs = await reactVisibleMs(submit, 'Partial results.');
  assert(searchFeedbackMs < 250, `Search feedback rendered in ${searchFeedbackMs} ms`);
  await browser('wait', '--text', '3000 matches · 3026 scanned calls');
  await browser('wait', '--text', 'Search complete.');
  const group = `${card} [aria-label="echo, 3000 calls"]`;
  await choose(group);
  assert.equal(
    Number(await browser('get', 'count', `${card} [data-testid="ltcook-activity-call"]`)),
    6,
  );
  const pauseDuringSearch = async (card: string, submit: string, action: string) => {
    await browser(
      'eval',
      `(() => {
        const selector = ${JSON.stringify(card)};
        let started;
        window.historyPauseMs = null;
        const observer = new MutationObserver(() => {
          const card = document.querySelector(selector);
          if (started !== undefined && card?.textContent.includes('Partial results. Search paused.')) {
            observer.disconnect();
            window.historyPauseMs = performance.now() - started;
          } else if (started === undefined && card?.textContent.includes('Partial results.') &&
              /[1-9]\\d* scanned calls/.test(card.textContent)) {
            const button = document.querySelector(${JSON.stringify(action)});
            if (!button) return;
            started = performance.now();
            button.click();
          }
        });
        document.querySelector(${JSON.stringify(submit)})?.addEventListener('click', () => {
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        }, { once: true, capture: true });
      })()`,
    );
    await choose(submit);
    await browser('wait', '--fn', 'Number.isFinite(window.historyPauseMs)');
    return Math.round(Number(await browser('eval', 'window.historyPauseMs')));
  };
  await browser('fill', search, 'no-call-contains-this-fixture-query');
  const cancelMs = await pauseDuringSearch(card, submit, `${history} [aria-label="Cancel search"]`);
  assert(cancelMs < 250, `Canceling a search rendered in ${cancelMs} ms`);
  assert.equal(Number(await browser('get', 'count', 'text=No matches in retained history.')), 0);
  await choose(`${history} [aria-label="Continue search"]`);
  await browser('wait', '--text', '0 matches · 3026 scanned calls');
  await browser('wait', '--text', 'No matches in retained history.');

  await choose(`${scope} [aria-label="Recent"]`);
  await browser('wait', `${card} [aria-label*="32 recent,"]`);
  const child = `[data-testid="ltcook-activity-agent-${childId}"]`;
  await choose(`${child} [aria-label="Expand History sample two details"]`);
  await choose(`${child} [aria-label="Session History"]`);
  const childSearch = `${child} [data-testid="ltcook-activity-history-search"]`;
  await browser('fill', childSearch, 'echo');
  await pauseDuringSearch(
    child,
    `${child} [aria-label="Search history"]`,
    `${child} [aria-label="Open History sample two conversation"]`,
  );
  await choose(`${child} [aria-label="Continue search"]`);
  await browser('wait', '--text', '3000 matches · 3025 scanned calls');
  await browser('wait', '--text', 'Search complete.');
  return { scopeMs, searchFeedbackMs, cancelMs };
}

try {
  await client.connect();
  const nativeWorkspace = await host.api.workspaces.open(workspace);
  const config = { provider: 'mock/five-minute-stream' };
  const leader = await nativeWorkspace.agents.create({ title: 'History sample one', config });
  const child = await nativeWorkspace.agents.create({
    title: 'History sample two',
    config,
    parent: leader.id,
  });
  const agents = [leader, child];
  for (const agent of agents) {
    await emit(agent, 'emit 24576 byte large diff agent stream update');
  }
  await Promise.all(
    agents.map(async (agent) => {
      for (let group = 0; group < 24; group++) {
        await emit(agent, 'emit 125 tool agent stream updates');
        await emit(agent, 'emit 49152 byte large file agent stream update');
      }
    }),
  );

  const [first, second] = agents;
  assert(first && second);
  const primary = address(nativeWorkspace.id, first.id);
  const secondary = address(nativeWorkspace.id, second.id);
  const started = performance.now();
  const firstPage = await page(primary);
  const firstPageMs = Math.round(performance.now() - started);
  assert(firstPage.kind === 'page' && firstPage.next);
  assert(firstPage.calls.length > 32 && firstPage.calls.length <= 64);
  assert(firstPageMs < 500);
  assert(Buffer.byteLength(JSON.stringify(firstPage)) < 256 * 1024);
  assert(firstPage.calls.some(({ executable }) => executable === 'echo'));

  const deep = await search(primary, 'src/large-diff.ts', { pauseAfter: 2 });
  assert(deep.next && !deep.matches.length && deep.scanned < 3025);
  await emit(first, 'emit 96 byte large diff agent stream update');
  const continuation = await search(primary, 'src/large-diff.ts', { cursor: deep.next });
  assert.equal(
    continuation.matches.length,
    1,
    'A call starting after the search boundary is excluded',
  );
  assert.equal(continuation.matches[0]?.target?.epoch, deep.next.epoch);
  assert.equal(deep.scanned + continuation.scanned, 3025);
  assert.equal(continuation.next, null);

  const absent = await search(secondary, 'no-call-contains-this-fixture-query');
  assert.equal(absent.scanned, 3025);
  assert.equal(absent.matches.length, 0);
  assert.equal(absent.next, null);
  for (const run of [deep, continuation, absent]) {
    assert(run.totalMs < 5_000);
    assert(run.firstMs < 500);
    assert(run.largestPageBytes < 256 * 1024);
  }
  assert.equal((await page(address('another-workspace', first.id))).kind, 'unavailable');
  const browserTiming = await verifyBrowser(first.id, second.id).catch(async (error) => {
    console.error(
      (await browser('snapshot').catch(() => ''))
        .split('\n')
        .filter((line) => /Activity|History|Loading|Excluded|Workspace|Conversation/.test(line))
        .join('\n'),
    );
    throw error;
  });
  const metrics = ({ matches, next, ...measurements }: Awaited<ReturnType<typeof search>>) => ({
    ...measurements,
    matches: matches.length,
  });
  console.log(
    JSON.stringify({
      result: 'passed',
      firstPageMs,
      firstPageBytes: Buffer.byteLength(JSON.stringify(firstPage)),
      deep: metrics(deep),
      continuation: metrics(continuation),
      absent: metrics(absent),
      browser: browserTiming,
    }),
  );
} finally {
  await browser('close').catch(() => undefined);
  await client.close();
  await host.close();
}
