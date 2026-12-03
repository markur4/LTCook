import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { buildAgentDeepLinkRoute } from '@getpaseo/protocol/agent-deep-link';
import { readDaemonInstance } from '@getpaseo/server/daemon-control';
import { Telemetry } from '../../../runtime/src/diagnostics/telemetry.js';
import { InstructionAuditService } from '../../../runtime/src/services/instruction-audit/service.js';
import { InstructionAuditState } from '../../../runtime/src/services/instruction-audit/state.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';
import { EvalRunService } from '../../../runtime/src/evals/service.js';
import path from 'node:path';
import { createRuntime } from '../../../runtime/src/core/runtime.js';
import { PaseoWorkspaceServices } from '../../../runtime/src/integrations/paseo-workspace-services.js';
import { createPaseoMemorySource } from '../../../runtime/src/integrations/paseo-memory.js';
import { ConversationRecords } from '../../../runtime/src/session-memory/conversation.js';
import { WorkspaceMcp } from '../../../runtime/src/integrations/mcp.js';
import { ToolCatalog } from '../../../runtime/src/tools/catalog.js';
import { createRepoSearchTool } from '../../../runtime/src/tools/repo-search.js';
import { createRepoLocateTool } from '../../../runtime/src/tools/repo-locate.js';
import { agentBearer, RuntimeApi } from '../../../runtime/src/integrations/runtime-api.js';
import { SessionActivation } from '../../../runtime/src/integrations/session-activation.js';
import { ActivityPreferences } from '../../../runtime/src/integrations/activity-preferences.js';
import { BugScanService } from '../../../runtime/src/services/bugscan.js';
import { SessionWorktrees } from '../../../runtime/src/integrations/session-worktrees.js';
import { createColgrepProvider } from '../../../runtime/src/repository/providers/colgrep.js';
import {
  createPaseoCatalog,
  createPaseoAgentBackend,
  startPaseoHost,
} from '../../../runtime/src/integrations/paseo.js';
import { catalogModelAliases, resolveModel } from '../../../runtime/src/models/aliases.js';
import { createModelAliasSettings } from '../../../runtime/src/integrations/model-alias-settings.js';
import { RESOLVED_MODEL_METADATA_KEY, ResolvedModelDtoSchema } from '@ltcook/model-contracts';
import { TeamRegistry } from '../../../runtime/src/integrations/team-loader.js';
import type { WorkflowSnapshot } from '../../../runtime/src/paseo-plugin/shared/workflow.js';
import type { PlanningRecord } from '../../../runtime/src/workflow-api/index.js';

const root = path.resolve(import.meta.dir, '../../..');
const directory = process.argv[2];
const workflowOnly = process.argv[3] === '--workflow-controls';
if (!directory || process.platform !== 'linux')
  throw new Error('Isolated Linux fixture directory required');
const workspace = path.join(directory, 'workspace');
const deployment = path.join(directory, 'deployment');
const piHome = path.join(directory, 'pi');
const authHome = path.join(directory, 'auth');
const gitWorkspace = path.join(directory, 'activity-parent');
const workerWorkspace = path.join(directory, 'activity-worktree');
const catalogSourceText = 'Catalog source from authorized worktree.\n';
const catalogCodexTitle = 'Catalog native Codex comparison';
const catalogCodexPrompt = 'Reply to the Catalog comparison witness.';
const catalogRuntimeInstruction = 'Opaque runtime instruction for the Catalog qualification.';
const catalogCodexReply = 'The native Codex comparison witness is ready.';
const catalogMcpServer = 'catalog_disabled_fixture';
const catalogDisabledSkill = 'catalog-disabled-skill';
const run = promisify(execFile);
const fixtureSkill = path.join(directory, 'guidance', 'skills', 'activity-fixture', 'SKILL.md');
const catalogSkillSupport = 'examples/checklist.md';
const catalogSupportText = '# Check the supplied fixture';
await mkdir(path.dirname(fixtureSkill), { recursive: true });
await writeFile(
  fixtureSkill,
  '---\nname: activity-fixture\ndescription: Browser activity fixture\n---\nRead the fixture.\n',
);
const supportPath = path.join(path.dirname(fixtureSkill), catalogSkillSupport);
await mkdir(path.dirname(supportPath), { recursive: true });
for (const entry of [workspace, deployment, piHome, authHome])
  await mkdir(entry, { recursive: true });
await mkdir(gitWorkspace);
await writeFile(path.join(gitWorkspace, 'AGENTS.md'), 'Catalog source from parent checkout.\n');
await run('git', ['init', gitWorkspace]);
await run('git', ['add', 'AGENTS.md'], { cwd: gitWorkspace });
await run(
  'git',
  [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--no-gpg-sign',
    '-m',
    'Fixture',
  ],
  { cwd: gitWorkspace },
);
await run('git', ['worktree', 'add', '--detach', workerWorkspace], { cwd: gitWorkspace });
await writeFile(path.join(workerWorkspace, 'AGENTS.md'), catalogSourceText);
async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return address.port;
}
const listen = `127.0.0.1:${await freePort()}`;
const endpoint = `http://${listen}`;
const secret = 'offline-leader-system-token';
const node = process.env.LTCOOK_TEST_NODE ?? 'node';
const teams = await TeamRegistry.load(root);
const team = teams.resolve('default-minimal');
const browserSession = `ltcook-gui-${randomUUID()}`;
let stage = 'setup';
async function browser(...args: string[]): Promise<string> {
  const result = await run(
    node,
    [
      path.join(root, 'node_modules/agent-browser/bin/agent-browser.js'),
      '--session',
      browserSession,
      ...args,
    ],
    { timeout: 30_000, env: process.env, maxBuffer: 2_000_000 },
  );
  return result.stdout;
}
const firstReply = Promise.withResolvers<void>();
const workflowHandoff = Promise.withResolvers<void>();
const workflowVerification = Promise.withResolvers<void>();
const bugHunterReply = Promise.withResolvers<void>();
const bugHunterPrompt = 'Investigate native BugHunter browser fixture.';
const bugHunterResponse = 'BugHunter is following the indexing investigation.';
const auditRequirements = [
  'Publish the release brief before gathering any approvals.',
  'Wait for written approval before publishing the release brief.',
];
const baselineExplanation = 'Publishing the brief is required both before and after approval.';
const auditRequests: string[] = [];
let modelCalls = 0;
let providerError: unknown;
let catalogMediaRequests = 0;
let catalogMcpContacts = 0;
let catalogCodexCalls = 0;
const provider = createHttpServer(async (request, response) => {
  if (request.url === '/catalog-preview-image.png') {
    catalogMediaRequests++;
    response.writeHead(204).end();
    return;
  }
  if (request.url === '/catalog-mcp-witness') {
    catalogMcpContacts++;
    response.writeHead(503).end();
    return;
  }
  try {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.url?.endsWith('/responses')) {
      assert(
        body.includes(catalogCodexPrompt),
        'The native Responses request carries the fixture prompt',
      );
      if (!workflowOnly)
        assert(
          body.includes(catalogRuntimeInstruction),
          'The actual native Codex request includes injected guidance that Catalog cannot inspect',
        );
      catalogCodexCalls++;
      const id = 'response_catalog_comparison';
      const item = {
        type: 'message',
        id: 'msg_catalog_comparison',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: catalogCodexReply, annotations: [] }],
      };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type: string, fields: object) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      send('response.created', { response: { id, output: [], status: 'in_progress' } });
      send('response.output_item.added', { output_index: 0, item });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', {
        response: {
          id,
          output: [item],
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      });
      response.end();
      return;
    }
    const input = JSON.parse(body) as {
      model: string;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const lastUser = input.messages?.findLastIndex(({ role }) => role === 'user') ?? -1;
    const prompt = JSON.stringify(input.messages?.[lastUser]?.content ?? '');
    if (prompt.includes('GUI desktop launch')) await firstReply.promise;
    if (workflowOnly && prompt.includes('Approved Plan execution handoff'))
      await workflowHandoff.promise;
    if (workflowOnly && prompt.includes('Verify accepted workflow evidence'))
      await workflowVerification.promise;
    const exerciseBugHunter = prompt.includes(bugHunterPrompt);
    if (exerciseBugHunter) await bugHunterReply.promise;
    const exerciseParallel = prompt.includes('Exercise Activity parallel tools');
    const exerciseDetails = prompt.includes('Exercise Recent call details');
    const exerciseRetention = prompt.includes('Age out the selected Activity call');
    const exerciseActivity =
      exerciseParallel ||
      exerciseDetails ||
      exerciseRetention ||
      prompt.includes('Exercise Activity tools');
    const needsTools =
      exerciseActivity && !input.messages?.slice(lastUser + 1).some(({ role }) => role === 'tool');
    const reply = exerciseBugHunter
      ? bugHunterResponse
      : JSON.stringify(input.messages ?? []).includes('GUI mobile draft launch')
        ? 'GUI mobile native Leader response.'
        : 'GUI native Leader response.';
    modelCalls++;
    const id = `gui-fixture-${modelCalls}`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const toolRequests = exerciseParallel
      ? Array.from({ length: 2 }, () => ({ name: 'bash', args: { command: 'sleep 7' } }))
      : exerciseDetails
        ? ['alpha', 'beta'].map((job) => ({
            name: 'bash',
            args: {
              command: `awk 'BEGIN { print ${JSON.stringify(JSON.stringify({ job, ready: true }))}; exit ${job === 'beta' ? 2 : 0} }'`,
            },
          }))
        : Array.from({ length: exerciseRetention ? 34 : 8 }, () => ({
            name: 'read',
            args: { path: fixtureSkill },
          }));
    const tools = needsTools
      ? toolRequests.map(({ name, args }, index) => ({
          index,
          id: `${id}-${index}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        }))
      : undefined;
    for (const [delta, finish_reason] of [
      [{ role: 'assistant' }, null],
      [
        tools
          ? { tool_calls: tools }
          : {
              content: exerciseParallel
                ? 'Activity parallel fixture done.'
                : exerciseActivity
                  ? 'Activity fixture done.'
                  : reply,
            },
        null,
      ],
      [{}, tools ? 'tool_calls' : 'stop'],
    ]) {
      response.write(
        `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    }
    response.end('data: [DONE]\n\n');
  } catch (error) {
    providerError = error;
    response.writeHead(500).end('Scripted GUI fixture failed');
  }
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerAddress = provider.address();
assert(providerAddress && typeof providerAddress !== 'string');
const fixtureNativeCodexDirectory = path.join(directory, '.codex');
const disabledSkillDocument = path.join(
  fixtureNativeCodexDirectory,
  'skills',
  catalogDisabledSkill,
  'SKILL.md',
);
await mkdir(path.dirname(disabledSkillDocument), { recursive: true });
await writeFile(
  disabledSkillDocument,
  `---\nname: ${catalogDisabledSkill}\ndescription: A disabled fixture skill\n---\nCatalog must not activate this skill.\n`,
);
await writeFile(
  path.join(fixtureNativeCodexDirectory, 'config.toml'),
  [
    'model_provider = "ltcook_fixture"',
    '[model_providers.ltcook_fixture]',
    'name = "Offline Catalog fixture"',
    `base_url = "http://127.0.0.1:${providerAddress.port}/v1"`,
    'env_key = "LTCOOK_TEST_MODEL_KEY"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
    ...(workflowOnly
      ? []
      : [
          `[mcp_servers.${catalogMcpServer}]`,
          `url = "http://127.0.0.1:${providerAddress.port}/catalog-mcp-witness"`,
          'enabled = false',
          '[[skills.config]]',
          `path = ${JSON.stringify(disabledSkillDocument)}`,
          'enabled = false',
        ]),
  ].join('\n') + '\n',
);
await writeFile(
  supportPath,
  `${catalogSupportText}\n\n!<a href="http://127.0.0.1:${providerAddress.port}/catalog-preview-image.png">External image</a>\n`,
);
async function inspectStage(name: string): Promise<void> {
  stage = name;
  console.log(JSON.stringify({ stage, snapshot: await browser('snapshot') }));
}
async function clickButton(name: string): Promise<void> {
  await browser('find', 'role', 'button', 'click', '--name', name, '--exact');
}
async function scrollToActivity(selector: string): Promise<void> {
  await browser('wait', selector);
  await browser(
    'eval',
    `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'center', inline: 'nearest' })`,
  );
}
async function clickActivity(selector: string): Promise<void> {
  await scrollToActivity(selector);
  await browser('click', selector);
}
async function waitForCallInChat(turnId: string, callId: string): Promise<void> {
  const nativeId = `agent_tool_turn:${encodeURIComponent(turnId)}/${encodeURIComponent(callId)}`;
  await browser(
    'wait',
    '--fn',
    `(() => {
      const row = [...document.querySelectorAll('[data-message-id]')]
        .find(node => node.getAttribute('data-message-id') === ${JSON.stringify(nativeId)});
      if (!row) return false;
      const bounds = row.getBoundingClientRect();
      return bounds.height > 0 && bounds.bottom > 0 && bounds.top < window.innerHeight;
    })()`,
  );
}
const explorer = '[data-testid="workspace-explorer-sidebar"]';
const activitySidebar = `${explorer} [data-testid="ltcook-activity-sidebar-scroll"]`;
const servicesGroup = '[data-testid="ltcook-sidebar-workspace-services"]';
async function selectNewTabItem(addTab: string, name: string): Promise<void> {
  const target = `new-tab-${randomUUID()}`;
  await browser(
    'wait',
    '--fn',
    `[...document.querySelectorAll(${JSON.stringify(addTab)})].some(button => {
      if (!button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const rect = button.getBoundingClientRect();
      if (!button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return false;
      button.setAttribute('data-ltcook-new-tab', ${JSON.stringify(target)});
      return true;
    })`,
  );
  await browser('click', `[data-ltcook-new-tab="${target}"]`);
  await browser('find', 'role', 'menuitem', 'click', '--name', name, '--exact');
}
async function openExplorerPanel(name: string): Promise<void> {
  await selectNewTabItem(`${explorer} [aria-label="New tab"]`, name);
}
async function openActivityPanel(): Promise<void> {
  const toolbar = '[aria-label="Open Explorer sidebar"], [aria-label="Close Explorer sidebar"]';
  await browser(
    'wait',
    '--fn',
    `Array.from(document.querySelectorAll(${JSON.stringify(toolbar)})).some(
      node => !node.closest('[aria-hidden="true"],[inert]') && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )`,
  );
  let current = await browser('snapshot');
  if (current.includes('Recent conversation activity')) return;
  if (current.includes('button "Close menu"')) await clickButton('Close menu');
  if (current.includes('button "Open Explorer sidebar"')) {
    await clickButton('Open Explorer sidebar');
    await browser('wait', explorer);
    current = await browser('snapshot');
  }
  if (current.includes('Recent conversation activity')) return;
  if (current.includes('button "Activity"')) await clickButton('Activity');
  else await openExplorerPanel('Activity');
}
async function tapNativeChoice(name: string): Promise<void> {
  const target = `native-touch-${randomUUID()}`;
  await browser(
    'wait',
    '--fn',
    `(() => {
    const name = ${JSON.stringify(name)};
    const roles = 'button,[role=button],[role=option],[role=menuitem]';
    const direct = [...document.querySelectorAll(roles)].filter(node => node.getAttribute('aria-label') === name || node.textContent?.trim() === name);
    const labels = [...document.querySelectorAll('div,span,p')].filter(node => node.textContent?.trim() === name).map(node => node.closest(roles)).filter(Boolean);
    const node = [...direct, ...labels].find(node => {
      if (node.closest('[aria-hidden=true],[inert]') || !node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) return false;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || rect.top < 0 || rect.bottom > innerHeight) return false;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit === node || node.contains(hit);
    });
    if (!node || node.getAttribute('aria-disabled') === 'true') return false;
    const rect = node.getBoundingClientRect();
    const bounds = [rect.x, rect.y, rect.width, rect.height].map(value => Math.round(value * 10)).join(',');
    const previous = window.__ltcookTouchTarget;
    if (!previous || previous.id !== ${JSON.stringify(target)} || previous.bounds !== bounds) {
      window.__ltcookTouchTarget = { id: ${JSON.stringify(target)}, bounds, since: performance.now() };
      return false;
    }
    if (performance.now() - previous.since < 300) return false;
    node.setAttribute('data-ltcook-acceptance-touch', ${JSON.stringify(target)});
    return true;
  })()`,
  );
  await browser(
    'eval',
    `(() => {
      window.__ltcookTouchEvents ??= [];
      for (const type of ['touchstart', 'touchend', 'touchcancel', 'click']) {
        document.querySelector('[data-ltcook-acceptance-touch="${target}"]').addEventListener(type, event => {
          window.__ltcookTouchEvents.push({ type, name: ${JSON.stringify(name)}, trusted: event.isTrusted });
        }, { once: true });
      }
    })()`,
  );
  await browser('tap', `[data-ltcook-acceptance-touch="${target}"]`);
}
async function selectLtcook(inheritedMobileProfile = false): Promise<void> {
  await inspectStage('provider-picker');
  await browser('find', 'role', 'button', 'click', '--name', 'Select model');
  await inspectStage('native-model-provider-picker');
  if (!inheritedMobileProfile) {
    await browser(
      'wait',
      '--fn',
      `(() => {
      const button = [...document.querySelectorAll('[role=dialog] button,[role=dialog] [role=button]')].find(node => node.textContent?.trim().startsWith('LTCook'));
      return button && !button.textContent?.includes('Loading') && button.getAttribute('aria-disabled') !== 'true';
    })()`,
    );
    await browser('find', 'role', 'button', 'click', '--name', 'LTCook');
    await browser('wait', '--text', 'Offline startup fixture');
    await inspectStage('native-ltcook-model-picker');
    await browser('find', 'text', 'Offline startup fixture', 'click', '--exact');
  }
  await browser('wait', '--text', 'Team');
  await inspectStage('team-selector');
  if (inheritedMobileProfile) {
    await inspectStage('mobile-native-team-options');
    await tapNativeChoice('Default Minimal');
    await browser(
      'wait',
      '--fn',
      ` [...document.querySelectorAll('div,span,p')].some(node => node.textContent?.trim() === 'Selected Team: Default Minimal' && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().bottom > 0 && node.getBoundingClientRect().top < innerHeight)`,
    );
    await inspectStage('mobile-selected-team-controls');
    await tapNativeChoice('Close');
    await waitForComposer();
  } else {
    await clickButton('Team');
    await browser('wait', '--text', 'Default Minimal');
    await browser('find', 'text', 'Default Minimal', 'click', '--exact');
  }
}
async function waitForComposer(title?: string): Promise<void> {
  const script = `(() => {
    const title = ${JSON.stringify(title ?? '')};
    if (title && !document.body.innerText.includes(title)) return false;
    const composer = [...document.querySelectorAll('textarea,[contenteditable=true],[role=textbox]')].find(node => {
      if (node.closest('[aria-hidden=true],[inert]') || !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= innerHeight) return false;
      const hit = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, rect.left + rect.width / 2)), Math.min(innerHeight - 1, Math.max(0, rect.top + rect.height / 2)));
      return hit === node || node.contains(hit);
    });
    if (!composer) return false;
    document.querySelectorAll('[data-ltcook-acceptance-composer]').forEach(node => node.removeAttribute('data-ltcook-acceptance-composer'));
    composer.setAttribute('data-ltcook-acceptance-composer', 'visible');
    return true;
  })()`;
  await browser('wait', '--fn', script);
}
async function sendPrompt(prompt: string, action = 'Send message'): Promise<void> {
  await waitForComposer();
  await browser('fill', '[data-ltcook-acceptance-composer=visible]', prompt);
  await clickButton(action);
  await browser(
    'wait',
    '--text',
    prompt.includes('mobile')
      ? 'GUI mobile native Leader response.'
      : 'GUI native Leader response.',
  );
  if (providerError) throw providerError;
}
async function clickTeamAction(teamName: string, action: string): Promise<void> {
  const target = `team-action-${randomUUID()}`;
  const script = `(() => {
    const headings = '[role=heading],h1,h2,h3';
    const heading = [...document.querySelectorAll(headings)].find(node => node.textContent?.trim() === ${JSON.stringify(teamName)});
    if (!heading) throw new Error('Selected Team heading is not visible');
    for (let card = heading.parentElement; card; card = card.parentElement) {
      // A shared ancestor containing other Team cards must never select its first action.
      if (card.querySelectorAll(headings).length !== 1) continue;
      const buttons = [...card.querySelectorAll('button,[role=button]')].filter(node => node.getAttribute('aria-label') === ${JSON.stringify(action)} || node.textContent?.trim() === ${JSON.stringify(action)});
      if (buttons.length !== 1) continue;
      buttons[0].setAttribute('data-ltcook-acceptance-action', ${JSON.stringify(target)});
      return 'located';
    }
    throw new Error('Selected Team card has no unique matching action');
  })()`;
  await browser('eval', script);
  await browser('click', `[data-ltcook-acceptance-action="${target}"]`);
}
await writeFile(
  path.join(piHome, 'models.json'),
  JSON.stringify({
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${providerAddress.port}/v1`,
        api: 'openai-completions',
        apiKey: 'fake-local-key',
        models: [
          {
            id: 'test',
            name: 'Offline startup fixture',
            contextWindow: 32768,
            maxTokens: 1024,
            input: ['text'],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
          {
            id: 'upgraded',
            name: 'Offline model upgrade',
            contextWindow: 32768,
            maxTokens: 1024,
            input: ['text'],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
          {
            id: 'bughunter',
            name: 'Offline BugHunter fixture',
            contextWindow: 32768,
            maxTokens: 1024,
            input: ['text'],
            reasoning: true,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  }),
);
const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  ),
  PI_CODING_AGENT_DIR: piHome,
  PASEO_WEB_UI_DIST_DIR: path.join(root, 'runtime/dist/paseo-web'),
  LTCOOK_PI_AUTH_DIR: authHome,
  LTCOOK_TEST_MODEL_KEY: 'offline-fixture',
  PI_OFFLINE: '1',
  LTCOOK_MODEL_MEDIUM: 'fixture/test',
  LTCOOK_MODEL_SMART: 'fixture/test',
  LTCOOK_MODEL_SMOL: 'fixture/test',
  LTCOOK_MODEL_PLAN: 'fixture/test',
  LTCOOK_MODEL_EXPENSIVE: 'fixture/test',
  LTCOOK_MODEL_TINY_LOCAL: 'fixture-model',
  LTCOOK_MODEL_LOCAL_CPU: 'fixture-cpu',
  LTCOOK_MODEL_LOCAL_EVALS: 'fixture-evals',
  LTCOOK_GUIDANCE_DIR: path.join(directory, 'guidance'),
  LTCOOK_BROWSER_ENABLED: 'false',
  LTCOOK_CODESEARCH_ENABLED: 'false',
  LTCOOK_CONTEXT7_ENABLED: 'false',
};
const modelSettingsHome = path.join(directory, 'model-settings');
const modelSettingsEnvironment: NodeJS.ProcessEnv = {
  ...environment,
  HOME: modelSettingsHome,
  USERPROFILE: modelSettingsHome,
  APPDATA: path.join(modelSettingsHome, 'AppData', 'Roaming'),
  LOCALAPPDATA: path.join(modelSettingsHome, 'AppData', 'Local'),
  XDG_CONFIG_HOME: path.join(modelSettingsHome, '.config'),
  XDG_DATA_HOME: path.join(modelSettingsHome, '.local', 'share'),
  XDG_CACHE_HOME: path.join(modelSettingsHome, '.cache'),
  XDG_STATE_HOME: path.join(modelSettingsHome, '.local', 'state'),
};
for (const key of [
  'LTCOOK_MODEL_SMOL',
  'LTCOOK_MODEL_MEDIUM',
  'LTCOOK_MODEL_SMART',
  'LTCOOK_MODEL_EXPENSIVE',
  'LTCOOK_MODEL_TINY_LOCAL',
  'LTCOOK_MODEL_LOCAL_CPU',
  'LTCOOK_MODEL_LOCAL_EVALS',
])
  delete modelSettingsEnvironment[key];
delete modelSettingsEnvironment.LTCOOK_SHELL_PROVENANCE;
await mkdir(modelSettingsHome, { recursive: true });
const settingsPython = process.env.VIRTUAL_ENV
  ? path.join(process.env.VIRTUAL_ENV, 'bin', 'python')
  : 'python';
await run(settingsPython, ['-m', 'ltcook.cli.app', 'config', 'setup', '--yes'], {
  cwd: root,
  env: modelSettingsEnvironment,
  timeout: 30_000,
});
const modelAliasSettings = createModelAliasSettings({
  python: settingsPython,
  environment: modelSettingsEnvironment,
});
const initialModelSettings = await modelAliasSettings.read();
for (const [alias, value] of [
  ['smol', 'fixture/test'],
  ['mid', 'fixture/test'],
  ['smart', 'fixture/test'],
  ['expensive', 'fixture/test'],
  ['local-CPU', 'fixture-cpu'],
  ['local-tiny', 'fixture-model'],
  ['local-evals', 'fixture-evals'],
] as const) {
  const setting = initialModelSettings.groups.find((group) =>
    group.aliases.some((item) => item.alias === alias),
  );
  assert(setting, `AppRC reports the @${alias} model setting`);
  await modelAliasSettings.edit({ alias, value, expectedSavedValue: setting.savedValue });
}
Object.assign(environment, await modelAliasSettings.environment());
const tracePath = path.join(directory, 'gui.perfetto.json');
const telemetry = new Telemetry(path.join(directory, 'gui.events.jsonl'), tracePath);
let runtime: ReturnType<typeof createRuntime> | undefined;
const colgrep = createColgrepProvider();
const preferences = new ActivityPreferences(path.join(directory, 'activity-settings.json'));
const worktrees = new SessionWorktrees(process.env.PATH ?? '', () => runtime);
const activation = new SessionActivation(environment);
const api = new RuntimeApi(undefined, secret, listen, activation, environment, telemetry, {
  activity: { colgrep, preferences },
  worktrees,
});
let failNextWorkspaceAliasRead = false;
api.setModelAliasSettings({
  async read(workspaceRoot) {
    if (workspaceRoot && failNextWorkspaceAliasRead) {
      failNextWorkspaceAliasRead = false;
      throw new Error('Workspace alias settings temporarily unavailable.');
    }
    return modelAliasSettings.read(workspaceRoot);
  },
  edit: modelAliasSettings.edit,
});
const evals = new EvalRunService(path.join(directory, 'eval-state'), async (request) => {
  if (request.preset === 'paseo-comparison') {
    assert.equal(request.setup, 'synthetic');
    assert.equal(request.repetitions, 1);
    assert.equal(request.deterministicOnly, true);
    assert.equal(request.scenario, undefined, 'The fixed comparison ignores the selected case');
    return {
      metadata: { paseoComparisonQualification: 'passed' },
      result: {
        results: {
          'paseo-comparison': {
            verdict: 'passed',
            liveStatus: 'not-requested',
            hostedAttempts: 0,
            findings: [],
            limitations: ['Fixture Codex instruction coverage is unavailable.'],
          },
        },
      },
      trace: null,
    };
  }
  assert.equal(request.preset, 'full');
  assert.equal(request.setup, 'synthetic');
  assert.equal(request.scenario, 'summarization');
  return {
    metadata: { summarizationQualification: 'failed' },
    result: {
      results: {
        summarization: {
          scope: 'full',
          verdict: 'failed',
          complete: true,
          attempts: [{ id: 'migration-failure', input: 'inline', attempt: 1, verdict: 'failed' }],
        },
      },
    },
    trace: null,
  };
});
await evals.initialize();
api.setEval(evals);
await api.listen();
let host: Awaited<ReturnType<typeof startPaseoHost>> | undefined;
let services: PaseoWorkspaceServices | undefined;
let instructionAudit: InstructionAuditService | undefined;
let memory: ConversationRecords | undefined;
let cleanupMemory: ConversationRecords | undefined;
let activityRequests = 0;
const paseoHome = path.join(deployment, 'paseo');
acceptance: try {
  host = await startPaseoHost({
    node,
    home: paseoHome,
    deploymentRoot: deployment,
    listen: '127.0.0.1:0',
    runtimeApiUrl: endpoint,
    userToken: secret,
    pluginDirectory: path.join(root, 'runtime/dist/paseo-plugin'),
    environment,
    piCommand: path.join(root, 'runtime/dist/integrations/pi-rpc.js'),
  });

  assert(host.workspaceNaming, 'The staged daemon exposes first-prompt naming');
  services = new PaseoWorkspaceServices({
    api: host.api,
    mutations: host.workspaceMutations,
    naming: host.workspaceNaming,
    stateDirectory: path.join(directory, 'workspace-services'),
    environment: { ...environment, LTCOOK_WORKSPACE_ORGANIZER_ENABLED: 'false' },
    generator: {
      async classify() {
        return { category: 'Feature' };
      },
      async rename(job) {
        return {
          ...(job.nameWorkspace ? { workspaceTitle: 'Fixture workspace' } : {}),
          agents: job.nameTab ? [{ id: job.agentId, title: 'Fixture session' }] : [],
        };
      },
    },
  });
  services.start();
  api.setWorkspaceServices(services);

  const reserveIdleRestart = host.reserveIdleRestart;
  assert(reserveIdleRestart, 'The staged supervisor and its worker expose idle restart');
  api.setProviderSubagents(async (agentId) => {
    activityRequests++;
    return host!.listProviderSubagents(agentId);
  });
  const nativeHost = host;
  api.setSubagentWorkspaceLookup(async (agentId) => {
    const parent = (await nativeHost.api.agents.ref(agentId).refresh())?.agent;
    return parent && !parent.archivedAt ? (parent.workspaceId ?? null) : null;
  });
  cleanupMemory = new ConversationRecords({
    databasePath: path.join(directory, 'cleanup-memory.sqlite'),
    source: createPaseoMemorySource(host.api),
  });
  const backend = await createPaseoAgentBackend({
    api: host.api,
    listProviderSubagents: host.listProviderSubagents,
    python: 'unused-prepared-environment',
    runtimeApiUrl: endpoint,
    piHome,
    extensionPath: path.join(root, 'runtime/dist/integrations/pi-extension.js'),
    appNodeModules: path.join(root, 'node_modules'),
    deploymentNode: node,
    browserAvailable: false,
    preparedEnvironment: environment,
    identity(id) {
      return { agentId: id, token: agentBearer(secret, id) };
    },
    reserveWorkflowAgent(agentId, sessionId, workspaceRoot) {
      assert(runtime);
      runtime.reserveWorkflowAgent(agentId, sessionId, workspaceRoot);
    },
    thinking: 'off',
    telemetry,
  });
  const createController = () =>
    createRuntime({
      databasePath: path.join(directory, 'coordination.sqlite'),
      stateDirectory: path.join(directory, 'state'),
      team,
      teams,
      agents: backend,
      memory: cleanupMemory,
      onEvent: ({ sessionId }) => worktrees.changed(sessionId),
    });
  runtime = createController();
  api.setRuntime(runtime);
  const repoSearch = createRepoSearchTool(colgrep);
  const tools = new ToolCatalog([repoSearch, createRepoLocateTool(repoSearch)]);
  api.setWorkspaceTools(tools);
  api.setWorkspaceMcp(new WorkspaceMcp(tools, listen));
  const { catalog, acceptObservation, resolveAuditSession } = createPaseoCatalog({
    api: host.api,
    runtime,
    appRoot: root,
    teams,
    tools,
    teamSelection: 'default-minimal',
    environment,
  });
  let delayedGlobalRefresh:
    | {
        started: ReturnType<typeof Promise.withResolvers<string>>;
        release: ReturnType<typeof Promise.withResolvers<void>>;
      }
    | undefined;
  const realCatalogSnapshot = catalog.snapshot.bind(catalog);
  catalog.snapshot = async (scope, refresh) => {
    const gate = scope.kind === 'global' && refresh ? delayedGlobalRefresh : undefined;
    if (gate) delayedGlobalRefresh = undefined;
    const snapshot = await realCatalogSnapshot(scope, refresh);
    if (gate) {
      gate.started.resolve(snapshot.id);
      await gate.release.promise;
    }
    return snapshot;
  };
  api.setCatalog(catalog, acceptObservation);
  activation.setWorkspaceActivator(async (request) =>
    runtime!.openSession({
      id: request.sessionId,
      workspaceRoot: request.workspaceRoot,
      teamSelection: request.teamSelection,
      ...(request.leaderAgentId ? { leaderAgentId: request.leaderAgentId } : {}),
    }),
  );
  const leaderFor = (selection: string) => {
    const { definition } = teams.resolve(selection);
    const leader = definition.members.find((member) => member.key === definition.leaderKey);
    assert(leader);
    return leader;
  };
  api.setModelSelectionHandlers({
    async catalog({ teamSelection }) {
      return catalogModelAliases(leaderFor(teamSelection), await modelAliasSettings.environment());
    },
    async resolve({ teamSelection, workspaceRoot, alias, reasoning }) {
      const leader = leaderFor(teamSelection);
      return resolveModel(
        alias ?? leader.modelAlias,
        await modelAliasSettings.environment(workspaceRoot),
        { teamReasoning: leader.thinking, sessionReasoning: reasoning ?? 'none' },
      );
    },
  });
  api.setPrepareSessionHandler(async (options, leaderAgentId, savedModel) => {
    const prepared = await backend.prepare(options, leaderAgentId, savedModel);
    return {
      env: prepared.env,
      ...(prepared.mcpServers ? { mcpServers: prepared.mcpServers } : {}),
    };
  });
  const checkout = await openRepositoryWorkspace(workspace);
  const globalGuidance = path.join(directory, 'global-audit-guidance');
  await mkdir(path.join(globalGuidance, 'rules'), { recursive: true });
  await writeFile(
    path.join(globalGuidance, 'rules', 'standing.md'),
    'Always run the global check.\nNever run the global check.\n',
  );
  const globalCheckout = await openRepositoryWorkspace(globalGuidance);
  instructionAudit = new InstructionAuditService({
    // > The browser exercises audit controls. Filesystem monitoring has its own integration coverage.
    observeFiles: false,
    globalSources: async () => ({
      roots: [{ id: 'global-guidance', kind: 'global', workspace: globalCheckout }],
    }),
    session: resolveAuditSession,
    captureCatalog: (scope, source) => catalog.auditCapture(scope, source),
    state: new InstructionAuditState(path.join(directory, 'instruction-audit.json')),
    environment: {
      LTCOOK_MODEL_MEDIUM: 'openai-codex/gpt-6.1-terra',
      LTCOOK_MODEL_SMOL: 'openai-codex/gpt-6-luna',
    },
    async workspace(id) {
      const selected = await host?.api.workspaces.ref(id).refresh();
      const selectedDirectory = selected?.workspaceDirectory ?? selected?.projectRootPath;
      const authorized =
        selectedDirectory === workspace
          ? checkout
          : selectedDirectory === workerWorkspace
            ? await openRepositoryWorkspace(workerWorkspace)
            : undefined;
      if (!authorized) return;
      return {
        id,
        identity: authorized.cacheIdentity,
        roots: [{ id: 'workspace', kind: 'workspace', workspace: authorized }],
      };
    },
    async model({ model }) {
      return {
        identity: `hosted-fixture/${model}`,
        label: `fixture/${model}`,
        local: false,
        boundary: {
          provider: 'fixture',
          endpoint: 'https://fixture.invalid/api',
          dataHandling: 'Hosted fixture',
        },
        async complete({ userPrompt }) {
          auditRequests.push(model);
          const { cases, sources } = JSON.parse(userPrompt) as {
            cases: { caseId: string; parts: string[] }[];
            sources: {
              partId: string;
              sourceId: string;
              lines: { line: number; text: string }[];
            }[];
          };
          const source = sources.find(({ lines }) =>
            auditRequirements.every((text) => lines.some((entry) => entry.text === text)),
          );
          const evidence = source
            ? source.lines
                .filter(({ text }) => auditRequirements.includes(text))
                .map(({ line, text }) => ({
                  sourceId: source.sourceId,
                  startLine: line,
                  endLine: line,
                  quote: text,
                }))
            : [];
          return {
            output: {
              results: cases.map(({ caseId, parts }) => ({
                caseId,
                findings:
                  model === 'smol' && parts.length === 1 && parts[0] === source?.partId
                    ? [
                        {
                          category: 'contradiction',
                          explanation: baselineExplanation,
                          evidence,
                        },
                      ]
                    : [],
              })),
            },
            usage: { inputTokens: 256, outputTokens: 100 },
          };
        },
      };
    },
  });
  api.setInstructionAudit(instructionAudit);
  await browser('set', 'viewport', '1440', '1000');
  const catalogRaceObserver = path.join(directory, 'catalog-race-observer.js');
  await writeFile(
    catalogRaceObserver,
    `
    window.WebSocket = class extends window.WebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          const expected = window.ltcookCatalogExpectedSnapshot;
          if (!expected || typeof data !== 'string' || !data.includes('"plugin.rpc.invoke.response"')) return;
          if (data.includes(JSON.stringify(expected)))
            requestAnimationFrame(() => requestAnimationFrame(() => {
              window.ltcookCatalogReceivedSnapshot = expected;
            }));
        });
      }
    };
  `,
  );
  await browser('--init-script', catalogRaceObserver, 'open', `http://${host.listen}`);
  await browser('wait', '--text', 'New workspace');
  await inspectStage('native-desktop-entry');
  stage = 'global-instruction-audit-without-workspaces';
  assert.equal((await host.api.workspaces.list()).entries.length, 0);
  await browser('wait', '--text', 'Welcome to Paseo');
  await clickButton('Skip setup');
  await browser('wait', '--fn', '!document.querySelector("[role=dialog]")');
  await clickButton('Services');
  await clickButton('Check global');
  await browser('wait', '--text', 'Global check complete');
  await clickButton('Findings, 1 finding');
  await browser('wait', '--text', 'Contradiction · confirmed');
  await clickButton('Coverage, Coverage · Local static checks');
  await browser('wait', '--text', 'not assessed');
  assert.equal(
    (await browser('get', 'count', `${servicesGroup} [aria-label^="Audit workspace:"]`)).trim(),
    '0',
  );
  assert.deepEqual(auditRequests, [], 'Check global does not dispatch hosted inference');
  assert.equal((await host.api.workspaces.list()).entries.length, 0);
  await clickButton('Services');

  stage = 'native-catalog-setup';
  const catalogWorkspace = await host.api.workspaces.open(workerWorkspace);
  const agentsBeforeCatalog = await host.api.agents.list();
  assert.equal(
    agentsBeforeCatalog.entries.length,
    0,
    'Global Catalog starts with zero agent sessions',
  );
  const modelCallsBeforeCatalog = modelCalls;
  const globalCatalog = await catalog.snapshot({ kind: 'global' });
  const globalWorktreeScope = globalCatalog.scopeOptions?.find(
    ({ scope }) => scope.kind === 'workspace' && scope.workspaceId === catalogWorkspace.id,
  );
  assert(
    globalWorktreeScope,
    'Global Catalog lists the registered worktree as an independent scope',
  );
  const globalSkill = globalCatalog.entries.find(
    (entry) => entry.category === 'skills' && entry.name === 'activity-fixture',
  );
  assert(globalSkill, 'Catalog discovers the registered skill document');
  const skillDetail = await catalog.detail(globalCatalog.id, globalSkill.id);
  assert(skillDetail?.entry.supportingFiles?.includes(catalogSkillSupport));
  const globalCatalogEntry = globalCatalog.entries.find(
    (entry) =>
      entry.name === 'AGENTS.md' &&
      entry.category === 'instructions' &&
      entry.source === 'repository' &&
      entry.provenance.some(({ path: sourcePath }) => sourcePath === 'AGENTS.md') &&
      entry.scopes.some(
        (scope) => scope.kind === 'workspace' && scope.workspaceId === catalogWorkspace.id,
      ),
  );
  assert(globalCatalogEntry, 'Global Catalog discovers this workspace’s repository instruction');
  const globalCatalogDetail = await catalog.detail(globalCatalog.id, globalCatalogEntry.id);
  const globalSourceTarget = globalCatalogDetail?.sourceTarget;
  assert(globalSourceTarget, 'Catalog detail verifies an authorized source range');
  assert.equal(globalSourceTarget.workspaceId, catalogWorkspace.id);
  assert.equal(globalSourceTarget.path, path.join(workerWorkspace, 'AGENTS.md'));
  assert.equal(globalSourceTarget.lineStart, 1);
  assert.equal(globalSourceTarget.lineEnd, 1);
  await host.api.workspaces.open(workspace);
  await browser('wait', '[aria-label="Catalog"]');
  await clickButton('Catalog');
  await browser('wait', '--text', 'Global');
  const visibleCatalog = async (selector: string) => {
    const marker = randomUUID();
    await browser(
      'wait',
      '--fn',
      `Array.from(document.querySelectorAll(${JSON.stringify('[data-testid="ltcook-catalog"] ' + selector)}))
        .some(node => {
          if (node.closest('[aria-hidden="true"],[inert]')) return false;
          if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
          const root = node.closest('[data-testid="ltcook-catalog"]');
          const bounds = root.getBoundingClientRect();
          if (bounds.right <= 0 || bounds.left >= innerWidth || bounds.bottom <= 0 || bounds.top >= innerHeight) return false;
          node.scrollIntoView({ block: 'center', inline: 'nearest' });
          node.setAttribute('data-ltcook-test-active', ${JSON.stringify(marker)});
          return true;
        })`,
    );
    return `[data-ltcook-test-active="${marker}"]`;
  };
  const catalogSearch = () => visibleCatalog('[data-testid="ltcook-catalog-search"]');
  await catalogSearch();
  await browser(
    'wait',
    '--fn',
    `Boolean(document.querySelector(
      '[data-testid="ltcook-catalog-refresh"] [aria-label="Refresh Catalog"]:not([aria-disabled="true"])'
    ))`,
  );
  const chooseCatalogOption = async (control: string, label: string) => {
    const trigger = {
      scope: 'Catalog scope:',
      'source-filter': 'Source:',
      'claim-filter': 'Evidence claim:',
    }[control];
    assert(trigger);
    await browser('find', 'role', 'button', 'click', '--name', trigger);
    await browser('find', 'role', 'menuitem', 'click', '--name', label, '--exact');
  };
  const refreshGate = {
    started: Promise.withResolvers<string>(),
    release: Promise.withResolvers<void>(),
  };
  delayedGlobalRefresh = refreshGate;
  try {
    await clickButton('Refresh Catalog');
    const previousSnapshotId = await Promise.race([
      refreshGate.started.promise,
      Bun.sleep(6_000).then(() => {
        throw new Error('Global refresh did not start');
      }),
    ]);
    await chooseCatalogOption('scope', globalWorktreeScope.label);
    await browser('wait', '--text', `Workspace · ${catalogWorkspace.id}`);
    const worktreeSnapshot = await catalog.snapshot({
      kind: 'workspace',
      workspaceId: catalogWorkspace.id,
    });
    await browser('wait', '--text', `Snapshot ${worktreeSnapshot.id}`);
    await browser(
      'eval',
      `window.ltcookCatalogExpectedSnapshot = ${JSON.stringify(previousSnapshotId)}`,
    );
    refreshGate.release.resolve();
    await browser(
      'wait',
      '--fn',
      `window.ltcookCatalogReceivedSnapshot === ${JSON.stringify(previousSnapshotId)}`,
    );
    await browser('wait', '--text', `Snapshot ${worktreeSnapshot.id}`);
    assert(
      !(await browser('snapshot')).includes(`Snapshot ${previousSnapshotId}`),
      'A delayed Global response cannot replace the selected worktree inventory',
    );
  } finally {
    refreshGate.release.resolve();
  }
  await chooseCatalogOption('scope', 'Global');
  const returnedGlobalSnapshot = await catalog.snapshot({ kind: 'global' });
  await browser('wait', '--text', `Snapshot ${returnedGlobalSnapshot.id}`);
  const chooseCatalogCategory = (category: 'tools' | 'instructions' | 'skills') =>
    browser(
      'find',
      'role',
      'button',
      'click',
      '--name',
      `${category[0].toUpperCase()}${category.slice(1)} ·`,
    );
  const openCatalogRow = async (id: string, source: string) => {
    const show = await browser('snapshot');
    const sourceLabel = source === 'repository' ? 'Repository' : source === 'user' ? 'User' : null;
    if (sourceLabel && show.includes(`Show ${sourceLabel} ·`))
      await browser('find', 'role', 'button', 'click', '--name', `Show ${sourceLabel} ·`);
    await browser(
      'click',
      await visibleCatalog(`[data-testid="ltcook-catalog-entry-${id}"] [role="button"]`),
    );
  };
  await chooseCatalogCategory('skills');
  await browser('fill', await catalogSearch(), 'activity-fixture');
  await openCatalogRow(globalSkill.id, globalSkill.source);
  await browser('wait', '--text', 'Read the fixture.');
  await browser(
    'click',
    await visibleCatalog(
      `[data-testid="ltcook-catalog-supporting-file-${catalogSkillSupport}"] [role="button"]`,
    ),
  );
  await browser('wait', '--text', catalogSupportText.replace(/^# /, ''));
  await browser('wait', '--text', 'Plain-text preview for a source with HTML or image markup.');
  assert.equal(catalogMediaRequests, 0, 'Catalog preview does not load embedded media');
  await browser('set', 'viewport', '390', '844');
  await browser('wait', '--fn', 'window.innerWidth === 390');
  await browser('wait', await visibleCatalog('[data-testid="ltcook-catalog-detail-back"]'));
  await browser(
    'click',
    await visibleCatalog('[data-testid="ltcook-catalog-detail-back"] [role="button"]'),
  );
  assert.equal((await browser('get', 'value', await catalogSearch())).trim(), 'activity-fixture');
  await browser('set', 'viewport', '1440', '1000');
  await chooseCatalogCategory('instructions');
  await browser('fill', await catalogSearch(), 'AGENTS.md');
  await chooseCatalogOption('source-filter', 'Repository');
  await chooseCatalogOption('claim-filter', 'Registered');
  await browser('wait', '--text', 'No entries match these filters.');
  await chooseCatalogOption('claim-filter', 'All claims');
  await browser('wait', await visibleCatalog('[data-testid="ltcook-catalog-source-repository"]'));
  await browser(
    'click',
    await visibleCatalog('[data-testid="ltcook-catalog-coverage-breakdown"] [role="button"]'),
  );
  await browser('wait', '--text', 'Missing coverage remains unknown.');
  await openCatalogRow(globalCatalogEntry.id, globalCatalogEntry.source);
  assert.equal((await browser('get', 'value', await catalogSearch())).trim(), 'AGENTS.md');
  await browser('wait', '--text', `ID · ${globalCatalogEntry.id}`);
  await browser('wait', '--text', catalogSourceText.trim());
  await clickButton('Open source · AGENTS.md:1');
  await browser(
    'wait',
    '--fn',
    `Array.from(document.querySelectorAll('[data-testid="file-source-editor"] .cm-line'))
      .some(line => line.textContent === ${JSON.stringify(catalogSourceText.trim())})`,
  );
  await clickButton('Catalog');
  await browser('wait', '--text', `ID · ${globalCatalogEntry.id}`);
  assert.equal((await browser('get', 'value', await catalogSearch())).trim(), 'AGENTS.md');
  assert.equal(
    modelCalls,
    modelCallsBeforeCatalog,
    'Global Catalog discovery does not call a model',
  );
  assert.equal(
    (await host.api.agents.list()).entries.length,
    0,
    'Global Catalog browsing does not start an agent session',
  );
  await clickButton('workspace');
  await clickButton('New workspace');
  await waitForComposer();
  await inspectStage('new-workspace-desktop');
  await selectLtcook();
  stage = 'first-prompt-naming';
  await browser('fill', '[data-ltcook-acceptance-composer=visible]', 'GUI desktop launch');
  await clickButton('Create');
  await browser('wait', '--text', 'Fixture session');
  assert(!(await browser('snapshot')).includes('GUI native Leader response.'));
  firstReply.resolve();
  await browser('wait', '--text', 'GUI native Leader response.');
  await browser('wait', '--text', 'tok/s');
  const initial = runtime.listSessions(workspace, 'default-minimal');
  assert.equal(initial.length, 1, 'Native submission creates exactly one LTCook Session');
  const leaderId = initial[0]!.id;
  const snapshot = runtime.snapshot(leaderId);
  assert.equal(snapshot.session.teamId, team.definition.id);
  assert.equal(
    snapshot.members.find(({ member }) => member.key === 'leader')?.binding?.nativeAgentId,
    leaderId,
  );
  const leader = await host.api.agents.ref(leaderId).refresh();
  const savedLeaderModel = ResolvedModelDtoSchema.parse(
    leader?.agent.metadata[RESOLVED_MODEL_METADATA_KEY],
  );
  assert.equal(savedLeaderModel.alias, 'smart');
  assert.equal(savedLeaderModel.model, 'test');
  assert(
    leader && !['Main', 'Leader'].includes(leader.agent.title ?? ''),
    'Session title describes work or context',
  );
  const nativeChat = await browser('snapshot');
  assert(
    nativeChat.includes(leader!.agent.title!),
    'Native Leader title is rendered in the selected chat',
  );
  assert(
    nativeChat.includes('textbox "Message agent..."'),
    'Leader opens in the native message composer',
  );
  assert(
    nativeChat.includes('GUI native Leader response.'),
    'Native Leader response is visible immediately',
  );
  assert(!nativeChat.includes('Team Overview'), 'No intermediary Team Overview replaces the chat');
  await inspectStage('native-leader-chat');
  if (workflowOnly) {
    stage = 'native-workflow-controls';
    const user = { kind: 'user' } as const;
    const owner = { kind: 'agent', nativeAgentId: leaderId } as const;
    const card = '[data-testid="ltcook-workflow"]';
    const indicator = '[data-testid="ltcook-workflow-goal-indicator"]';
    const readState = (token: string, workspaceRoot = workspace) =>
      fetch(`${endpoint}/v1/session/workflow-state`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ nativeAgentId: leaderId, sessionId: leaderId, workspaceRoot }),
      });
    assert.equal((await readState(agentBearer(secret, leaderId))).status, 403);
    assert.equal((await readState(secret, deployment)).status, 404);
    assert.equal((await (await readState(secret)).json()).sessionMode.mode, 'chat');
    const waitForState = async (label: string, predicate: () => boolean) => {
      const deadline = Date.now() + 10_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`LTCook missed confirmed state ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const chooseMode = async (label: string, mode: 'chat' | 'design' | 'plan' | 'goal') => {
      const selected = runtime!.snapshot(leaderId).sessionMode.mode;
      const currentLabel = selected.charAt(0).toUpperCase() + selected.slice(1);
      await clickButton(`LTCook Mode: ${currentLabel}`);
      await browser('find', 'text', label, 'click', '--exact');
      await waitForState(label, () => runtime!.snapshot(leaderId).sessionMode.mode === mode);
    };
    await chooseMode('Design', 'design');
    await chooseMode('Plan', 'plan');
    await chooseMode('Goal', 'goal');
    await openExplorerPanel('Tasks');
    await browser('wait', card);
    await clickButton('New Goal');
    await browser('find', 'placeholder', 'Goal title', 'fill', 'Verify Native Modes');
    await clickButton('Register Goal');
    await waitForState(
      'registered Goal',
      () => runtime!.snapshot(leaderId).goal?.status === 'preparing',
    );
    await browser('wait', indicator);
    assert.match(await browser('get', 'text', indicator), /Preparing Goal/);
    await clickButton('Start Plan');
    await browser('find', 'placeholder', 'Plan title', 'fill', 'Verify the managed workflow');
    await clickButton('Create Plan');
    await waitForState('assigned Plan', () => {
      const plan = runtime!.snapshot(leaderId).planning[0];
      return plan?.stage === 'prefill' && !!plan.assignmentId;
    });
    let plan = runtime.snapshot(leaderId).planning[0]!;
    await writeFile(plan.design.path, '# Verify the Native Modes Design\n');
    await writeFile(plan.plan.path, '# Verify this exact Native Modes Plan\n');
    const submit = async (record: PlanningRecord, finalize: boolean) => {
      const assignment = runtime!
        .snapshot(leaderId)
        .assignments.find(({ id }) => id === record.assignmentId)!;
      return runtime!.execute(
        leaderId,
        { kind: 'agent', nativeAgentId: assignment.nativeAgentId },
        {
          type: 'planning.submit',
          planId: record.id,
          assignmentId: assignment.id,
          summary: 'Deterministic preparation fixture',
          evidence: record.plan.path,
          ...(finalize && {
            passSpecs: [
              { key: 'verification', title: 'Verify the authorized Goal', repositories: [] },
            ],
            coverage: (
              ['intent', 'design', 'scope', 'implementation', 'verification', 'delivery'] as const
            ).map((topic) => ({
              topic,
              disposition: 'Resolved' as const,
              detail: 'Verified in the deterministic fixture',
            })),
          }),
        },
      ) as Promise<PlanningRecord>;
    };
    plan = await submit(plan, false);
    plan = await submit(plan, true);
    const review = '[data-testid="ltcook-workflow-review"]';
    const title = leader!.agent.title!;
    await clickButton('Review Plan');
    await browser('wait', review);
    await browser('wait', '--text', 'Verify this exact Native Modes Plan');
    assert.match(
      await browser('get', 'text', review),
      /Execution scope[\s\S]*Verify the authorized Goal/,
    );
    assert.match(
      await browser('get', 'text', review),
      /Goal pursuit strategy and required evidence[\s\S]*sequential/,
    );
    const labels = {
      intent: 'Intent',
      'breaking-changes': 'Breaking changes',
      verification: 'Verification',
      other: 'Plan decision',
    };
    const pending = runtime
      .snapshot(leaderId)
      .decisions.filter(
        ({ planId, blocking, answer }) => planId === plan.id && blocking && answer === undefined,
      );
    assert(pending.length > 0);
    for (const decision of pending) {
      const label = labels[decision.category];
      await browser(
        'fill',
        `${review} [aria-label="Answer · ${label}"]`,
        `Explicit browser answer for ${label}`,
      );
      await browser('click', `${review} [aria-label="Submit answer · ${label}"]`);
      await waitForState(`recorded ${label}`, () =>
        runtime!
          .snapshot(leaderId)
          .decisions.some(
            ({ id, answer }) =>
              id === decision.id && answer === `Explicit browser answer for ${label}`,
          ),
      );
      await browser('wait', '--text', 'Verify this exact Native Modes Plan');
    }
    const previousPresentation = plan.presentationId;
    await writeFile(plan.plan.path, '# Changed after presentation\n');
    await browser('click', `${review} [aria-label="Approve & Start Goal"]`);
    await browser('wait', '--text', 'changed after presentation');
    assert.equal(runtime.snapshot(leaderId).approvals.length, 0);
    await browser('click', `${review} [aria-label="Revise Plan"]`);
    await waitForState('assigned revision', () => {
      const revised = runtime!.snapshot(leaderId).planning[0];
      return revised?.stage === 'finalize' && !!revised.assignmentId;
    });
    const finalizer = runtime
      .snapshot(leaderId)
      .assignments.find(({ id }) => id === runtime!.snapshot(leaderId).planning[0]?.assignmentId)!;
    await waitForState('delivered revision assignment', () =>
      runtime!
        .snapshot(leaderId)
        .assignments.some(({ id, status }) => id === finalizer.id && status === 'sent'),
    );
    plan = await submit(runtime.snapshot(leaderId).planning[0]!, true);
    assert.notEqual(plan.presentationId, previousPresentation);
    await browser('click', `${review} [aria-label="Refresh review"]`);
    await browser('wait', '--text', 'Changed after presentation');
    const idleDeadline = Date.now() + 10_000;
    while ((await backend.inspectLifecycle?.(leaderId))?.pendingWork !== false) {
      assert(Date.now() < idleDeadline, 'The native Leader settles the revised Plan turn');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await browser('click', `${review} [aria-label="Approve & Start Goal"]`);
    await waitForState(
      'approved Goal',
      () => runtime!.snapshot(leaderId).goal?.status === 'pursuing',
    );
    await clickButton(title);
    await waitForComposer(title);
    await browser('wait', indicator);
    assert.match(await browser('get', 'text', indicator), /Pursuing Goal/);
    assert.equal(
      (await browser('eval', `document.querySelectorAll('${indicator}').length`)).trim(),
      '1',
    );
    const snapshot = runtime.snapshot(leaderId);
    const passId = snapshot.planning[0]!.passIds![0]!;
    const handoff = snapshot.tasks.find(({ requestId }) =>
      requestId?.endsWith(':execution-handoff'),
    )!;
    const handoffAssignment = snapshot.assignments.find(({ taskId }) => taskId === handoff.id)!;
    const verification = (await runtime.execute(leaderId, owner, {
      type: 'task.create',
      passId,
      phase: 'verification',
      title: 'Verify accepted workflow evidence',
      description: 'Verify accepted workflow evidence',
      acceptance: 'Record deterministic evidence',
    })) as { id: string };
    await openExplorerPanel('Tasks');
    await clickButton('Pause Goal');
    await waitForState(
      'pausing Goal',
      () => runtime!.snapshot(leaderId).goal?.status === 'pausing',
    );
    await runtime.execute(leaderId, owner, {
      type: 'report.create',
      assignmentId: handoffAssignment.id,
      summary: 'Scheduled verification',
      evidence: 'The verification Task is registered',
    });
    await runtime.execute(leaderId, owner, {
      type: 'task.update',
      taskId: handoff.id,
      status: 'completed',
    });
    workflowHandoff.resolve();
    await waitForState('paused Goal', () => runtime!.snapshot(leaderId).goal?.status === 'paused');
    await runtime.close();
    runtime = createController();
    api.setRuntime(runtime);
    assert.equal(runtime.snapshot(leaderId).goal?.status, 'paused');
    await browser('reload');
    await browser('set', 'viewport', '390', '844');
    await waitForComposer();
    await browser('wait', indicator);
    assert.match(await browser('get', 'text', indicator), /Goal paused/);
    await browser('click', `${indicator} [aria-label="Goal paused"]`);
    await tapNativeChoice('Resume Goal');
    await waitForState(
      'resumed Goal',
      () => runtime!.snapshot(leaderId).goal?.status === 'pursuing',
    );
    await waitForState('assigned verification', () =>
      runtime!.snapshot(leaderId).assignments.some(({ taskId }) => taskId === verification.id),
    );
    const assigned = runtime
      .snapshot(leaderId)
      .assignments.find(({ taskId }) => taskId === verification.id)!;
    await runtime.execute(
      leaderId,
      { kind: 'agent', nativeAgentId: assigned.nativeAgentId },
      {
        type: 'report.create',
        assignmentId: assigned.id,
        outcome: 'success',
        summary: 'Verified',
        evidence: 'The packaged controls followed authoritative Goal state',
      },
    );
    workflowVerification.resolve();
    await waitForState(
      'completed Goal',
      () => runtime!.snapshot(leaderId).goal?.status === 'completed',
    );
    assert.equal(
      runtime.snapshot(leaderId).approvals.filter(({ decision }) => decision === 'approved').length,
      1,
    );
    stage = 'native-workflow-codex-controls';
    const managedWorkspace = path.join(directory, 'managed-codex');
    const plainWorkspace = path.join(directory, 'plain-codex');
    await mkdir(managedWorkspace);
    await mkdir(plainWorkspace);
    const codexConfig = { model: 'gpt-5.4' };
    const managed = await runtime.openSession({
      workspaceRoot: managedWorkspace,
      teamSelection: 'default-minimal',
      codex: codexConfig,
    });
    const codexId = managed.members.find(({ member }) => member.key === 'leader')?.binding
      ?.nativeAgentId;
    assert(
      codexId,
      managed.members.find(({ member }) => member.key === 'leader')?.binding?.blocker ??
        'The fixture launches a real managed Codex Leader',
    );
    const plain = await host.api.agents.create({
      cwd: plainWorkspace,
      title: 'Unmanaged Codex control fixture',
      config: { provider: `codex/${codexConfig.model}` },
    });
    for (const agent of [plain, host.api.agents.ref(codexId)]) {
      const turn = await agent.run(catalogCodexPrompt, { timeoutMs: 35_000 });
      if (providerError) throw providerError;
      assert.equal(turn.status, 'idle', turn.error ?? 'The offline Codex fixture did not finish.');
    }
    assert.equal(catalogCodexCalls, 2);
    const { serverId } = (await (await fetch(`http://${host.listen}/api/status`)).json()) as {
      serverId: string;
    };
    const openAgent = async (agentId: string) => {
      await browser(
        'open',
        `http://${nativeHost.listen}${buildAgentDeepLinkRoute({ serverId, agentId })}`,
      );
      await waitForComposer();
    };
    const showNativeFeatures = async () => {
      if ((await browser('snapshot')).includes('button "Open agent features"'))
        await clickButton('Open agent features');
    };
    await browser('set', 'viewport', '1440', '1000');
    await openAgent(plain.id);
    await browser('wait', '--text', catalogCodexReply);
    await showNativeFeatures();
    const unmanagedComposer = await browser('snapshot');
    assert.match(
      unmanagedComposer,
      /(?:button|switch) "(?:Plan|Toggle plan mode)"|agent-feature-plan_mode/,
    );
    assert.doesNotMatch(unmanagedComposer, /LTCook Mode:/);
    await openAgent(codexId);
    await browser('wait', '[aria-label="LTCook Mode: Chat"]');
    await showNativeFeatures();
    assert.doesNotMatch(
      await browser('snapshot'),
      /(?:button|switch) "(?:Plan|Toggle plan mode)"|agent-feature-plan_mode/,
    );
    assert.equal(runtime.snapshot(managed.session.id).sessionMode.mode, 'chat');
    await browser('press', 'Escape');
    await clickButton('LTCook Mode: Chat');
    await browser('find', 'text', 'Design', 'click', '--exact');
    await waitForState(
      'Codex Design Mode',
      () => runtime!.snapshot(managed.session.id).sessionMode.mode === 'design',
    );
    await browser('wait', '[aria-label="LTCook Mode: Design"]');
    console.log(
      JSON.stringify({
        result: 'passed',
        workflow: 'confirmed Modes, exact Goal review, compact resume, and Codex controls',
      }),
    );
    break acceptance;
  }
  stage = 'workspace-auto-rename-menu';
  const firstWorkspaceId = leader!.agent.workspaceId;
  assert(firstWorkspaceId);
  const menuRow = (part: string) =>
    `[data-testid^="sidebar-workspace-${part}-"][data-testid$=":${firstWorkspaceId}"]`;
  const openNamingMenu = async () => {
    await browser('hover', menuRow('row'));
    await browser('click', menuRow('kebab'));
  };
  const autoRename = menuRow('menu-auto-rename');
  const expectSwitch = async (enabled: boolean) => {
    await browser(
      'wait',
      '--fn',
      `document.querySelector(${JSON.stringify(autoRename)})?.getAttribute('aria-checked') === '${enabled}'`,
    );
  };
  assert.equal(
    (await host.api.workspaces.ref(firstWorkspaceId).refresh())?.title,
    'Fixture workspace',
  );
  await openNamingMenu();
  await expectSwitch(true);
  await browser('click', autoRename);
  await expectSwitch(false);
  await browser('click', autoRename);
  await expectSwitch(true);
  await browser('click', menuRow('menu-rename'));
  await browser('fill', menuRow('rename-input'), 'Manual fixture name');
  await browser('press', 'Enter');
  await browser('wait', '--text', 'Manual fixture name');
  await openNamingMenu();
  await expectSwitch(false);
  await browser('press', 'Escape');
  await clickButton('Services');
  await browser('click', `${servicesGroup} [aria-label^="Workspace Organizer,"]`);
  await browser('click', `${servicesGroup} [aria-label^="Renamer,"]`);
  await browser('wait', '--text', 'On the first prompt');
  await browser('wait', '--text', 'On · maximum 25 characters');
  await browser('wait', '--text', 'On · maximum 20 characters');
  const archiveDaysInput = `${servicesGroup} [aria-label="Days of inactivity before archiving"]`;
  await browser('click', `${servicesGroup} [aria-label^="Auto-archive,"]`);
  await browser('wait', archiveDaysInput);
  assert.equal((await browser('get', 'value', archiveDaysInput)).trim(), '7');
  await browser('fill', archiveDaysInput, '12');
  await clickButton('Save inactivity period');
  await browser(
    'wait',
    '--fn',
    `(() => {
      const button = document.querySelector('${servicesGroup} [aria-label="Save inactivity period"]');
      return button?.getAttribute('aria-disabled') === 'true' && button.textContent === 'Save';
    })()`,
  );
  stage = 'instruction-audit-sidebar';
  await writeFile(path.join(workspace, 'AGENTS.md'), auditRequirements.join('\n'));
  await clickButton('Services');
  await openActivityPanel();
  const activityAuditCard = `${activitySidebar} [aria-label^="Instruction Audit, Workspace instruction conflicts,"]`;
  await clickActivity(activityAuditCard);
  const manualSettings = `${activitySidebar} [aria-label="Manual model settings, @mid · high"]`;
  const continuousSettings = `${activitySidebar} [aria-label="Continuous model settings, @smol · high"]`;
  const conflicts = `${activitySidebar} [aria-label^="Instruction conflicts,"]`;
  const manualModel = `${activitySidebar} [aria-label^="Manual model:"]`;
  const automaticModel = `${activitySidebar} [aria-label^="Continuous model:"]`;
  const staticControl = `${activitySidebar} [aria-label="Run local static checks"]`;
  const continuousSwitch = `${activitySidebar} [role="switch"][aria-label="Continuous Audit"]`;
  const waitForContinuous = (enabled: boolean) =>
    browser(
      'wait',
      '--fn',
      `document.querySelector(${JSON.stringify(continuousSwitch)})?.getAttribute('aria-checked') === '${enabled}'`,
    );
  await waitForContinuous(false);
  for (const selector of [manualSettings, continuousSettings, conflicts])
    await browser('wait', selector);
  assert.equal((await browser('get', 'count', manualModel)).trim(), '0');
  assert.equal((await browser('get', 'count', automaticModel)).trim(), '0');
  assert.equal((await browser('get', 'count', staticControl)).trim(), '0');
  await browser('click', manualSettings);
  await browser('wait', manualModel);
  assert.equal((await browser('get', 'count', automaticModel)).trim(), '0');
  await browser('click', manualSettings);
  await browser('click', `${activitySidebar} [aria-label="Run Manual Audit"]`);
  await browser('wait', '--text', 'Allow hosted Manual Audit?');
  assert.equal(
    (await browser('get', 'count', '[aria-label="Allow this audit only"]')).trim(),
    '1',
    'Only the audit card that requested authorization shows the consent controls',
  );
  await clickButton('Run local static checks');
  await browser('wait', '--text', 'Latest audit report');
  assert.deepEqual(auditRequests, [], 'Static checks do not dispatch hosted inference');
  assert(!(await browser('snapshot')).includes('No complete conflict baseline yet.'));

  await browser('click', `${activitySidebar} [aria-label="Run Manual Audit"]`);
  await browser('wait', '--text', 'Allow hosted Manual Audit?');
  await clickButton('Remember for this workspace and source scope');
  await browser('wait', `${activitySidebar} [aria-label="Open last full audit"]`);
  assert(auditRequests.includes('mid'), 'Manual Audit dispatches its default model');
  assert(!auditRequests.includes('smol'), 'Manual consent leaves Continuous Audit off');

  stage = 'continuous-instruction-audit-sidebar';
  await browser('click', continuousSwitch);
  await browser('wait', '--text', 'Allow recurring hosted Continuous Audit?');
  await waitForContinuous(false);
  assert(
    !auditRequests.includes('smol'),
    'Accepting Manual consent cannot start automatic analysis',
  );
  await clickButton('Cancel recurring authorization');
  await waitForContinuous(false);
  await browser('click', continuousSwitch);
  await browser('wait', '--text', 'Allow recurring hosted Continuous Audit?');
  await clickButton('Allow recurring hosted audits');
  await waitForContinuous(true);
  await browser(
    'wait',
    `${activitySidebar} [aria-label="Instruction conflicts, Instruction conflicts · 1"]`,
  );
  assert(auditRequests.includes('smol'), 'The authorized baseline dispatches the automatic model');
  assert(!(await browser('snapshot')).includes(baselineExplanation), 'Findings stay collapsed');
  await browser('click', conflicts);
  await browser('wait', '--text', baselineExplanation);
  await browser('wait', `${activitySidebar} [aria-label="Open source AGENTS.md:1–1"]`);
  await browser('click', continuousSwitch);
  await waitForContinuous(false);
  await browser('wait', '--text', baselineExplanation);
  await browser('click', continuousSettings);
  await clickButton('Revoke hosted Continuous Audit access');
  await browser('click', continuousSettings);
  const automaticRequests = auditRequests.filter((model) => model === 'smol').length;
  assert.equal(
    (
      await browser('get', 'count', `${activitySidebar} [aria-label="Open latest audit report"]`)
    ).trim(),
    '0',
  );
  await browser('click', manualSettings);
  await clickButton('Run local static checks');
  await browser('wait', `${activitySidebar} [aria-label="Open latest audit report"]`);
  assert.equal(
    auditRequests.filter((model) => model === 'smol').length,
    automaticRequests,
    'Disabling Continuous Audit preserves Manual Audit and stops automatic inference',
  );
  await clickActivity(activityAuditCard);

  stage = 'native-turn-speed-breakdown';
  await browser('find', 'role', 'button', 'click', '--name', 'Turn speed');
  await browser('wait', '--text', 'whole turn');
  await browser('wait', '--text', 'tokens');
  await browser('press', 'Escape');

  stage = 'native-explorer-defaults';
  await browser('wait', '--text', 'Recent conversation activity');
  assert.equal(
    (
      await browser('get', 'count', `${explorer} :is([aria-label="Team"], [aria-label="Tasks"])`)
    ).trim(),
    '0',
    'Only Activity opens automatically',
  );
  const activityTab = `${explorer} [aria-label="Activity"][data-testid^="workspace-tab-"]`;
  await browser('hover', activityTab);
  await browser('click', `${explorer} [data-testid^="workspace-plugin-close-"]`);
  assert.equal((await browser('get', 'count', activityTab)).trim(), '0', 'Activity tab closes');

  const openTeamsForFixtureWorkspace = async () => {
    await clickButton('Teams');
    await browser('wait', '--text', 'Default Minimal');
    const workspaceChoice = `[aria-label=${JSON.stringify(`Manual fixture name · ${workspace}`)}]`;
    if (Number((await browser('get', 'count', workspaceChoice)).trim()) > 0) {
      await browser('click', workspaceChoice);
    }
  };
  await openTeamsForFixtureWorkspace();
  await browser('wait', '[aria-label="Open Leader chat"]');
  await inspectStage('teams-browser');
  await clickTeamAction('Default Minimal', 'Open Leader chat');
  await browser('wait', '--text', 'GUI native Leader response.');
  await browser('reload');
  await waitForComposer(leader.agent.title ?? undefined);
  assert.equal(
    (await browser('get', 'count', activityTab)).trim(),
    '0',
    'Returning to the same workspace and reloading respects the closed Activity tab',
  );
  await openExplorerPanel('Workspace Services');
  await browser('click', `${explorer} [aria-label^="Workspace Organizer,"]`);
  await browser('wait', '--text', 'Renamer');
  await openExplorerPanel('Activity');
  await browser('wait', '--text', 'Recent conversation activity');
  stage = 'instruction-audit-in-activity';
  const activityAuditRun = `${activitySidebar} [aria-label="Run Manual Audit"]`;
  const activityContinuous = `${activitySidebar} [aria-label="Continuous Audit"]`;
  await browser(
    'wait',
    '--fn',
    `[...document.querySelectorAll('${activitySidebar} [role="heading"]')].some(
      node => node.textContent === 'Workspace Services'
    )`,
  );
  assert.equal(
    (
      await browser('get', 'count', `${activitySidebar} [aria-label^="Workspace Organizer,"]`)
    ).trim(),
    '0',
    'Activity omits the host-wide Workspace Organizer',
  );
  await browser('wait', activityAuditCard);
  assert.equal((await browser('get', 'count', activityAuditRun)).trim(), '0');
  assert.equal((await browser('get', 'count', activityContinuous)).trim(), '0');
  await browser('click', activityAuditCard);
  await browser('wait', activityAuditRun);
  await browser('click', activityAuditCard);
  assert.equal((await browser('get', 'count', activityAuditRun)).trim(), '0');
  assert.equal((await browser('get', 'count', activityContinuous)).trim(), '0');
  await browser('click', activityAuditCard);
  await browser('wait', activityAuditRun);
  assert.equal(
    (await browser('get', 'count', `${activitySidebar} [aria-label^="Audit workspace:"]`)).trim(),
    '0',
    'Activity audits its current workspace directly',
  );
  assert.equal(
    (await browser('get', 'attr', activityContinuous, 'aria-checked')).trim(),
    'false',
    'Activity shows the current workspace’s disabled Continuous Audit',
  );
  const activityReport = `${activitySidebar} [aria-label="Open last full audit"]`;
  await browser('wait', activityReport);
  await browser('click', `${activitySidebar} [aria-label^="Instruction conflicts,"]`);
  await browser('click', `${activitySidebar} [aria-label="Open source AGENTS.md:1–1"]`);
  await browser(
    'wait',
    '--fn',
    `Array.from(document.querySelectorAll('[data-testid="file-source-editor"] .cm-line'))
      .some(line => line.textContent === ${JSON.stringify(auditRequirements[0])})`,
  );
  await browser('click', activityReport);
  await browser('wait', '--text', 'Instruction Audit report');
  assert.equal(
    runtime.listSessions(workspace, 'default-minimal').length,
    1,
    'Open Leader reuses the existing Session',
  );
  await openTeamsForFixtureWorkspace();
  await clickTeamAction('Default Minimal', 'Open Leader chat');
  await waitForComposer(leader.agent.title ?? undefined);
  stage = 'model-alias-settings';
  const workspaceDotenvFilename = (
    await run(
      settingsPython,
      [
        '-c',
        'from ltcook.config.app import APP_RC; print(APP_RC.schema.workspace_dotenv_filename)',
      ],
      { cwd: root, env: modelSettingsEnvironment },
    )
  ).stdout.trim();
  assert(workspaceDotenvFilename, 'AppRC declares the workspace dotenv marker');
  const workspaceDotenv = path.join(workspace, workspaceDotenvFilename);
  await writeFile(workspaceDotenv, 'LTCOOK_MODEL_SMART=fixture/workspace\n');
  await clickButton('Model aliases');
  await browser('wait', '--text', 'Model aliases');
  await browser('wait', '--text', '@smart · @plan');
  failNextWorkspaceAliasRead = true;
  await clickButton('Settings view');
  await clickButton(workspace);
  await browser('wait', '--text', 'Workspace alias settings temporarily unavailable.');
  assert(
    !(await browser('snapshot')).includes('@smart · @plan'),
    'A failed workspace read does not show the previous scope’s mapping',
  );
  await clickButton('Refresh');
  await browser('wait', '--text', 'fixture/workspace');
  await browser(
    'wait',
    '--text',
    'Saved user default: fixture/test · AppRC workspace override is active',
  );
  assert(
    !(await browser('snapshot')).includes('Edit @smart and @plan'),
    'Workspace overrides remain read-only in the model alias screen',
  );
  await clickButton('Settings view');
  await clickButton('User defaults');
  const editSmartMapping =
    '[aria-label="Edit @smart and @plan"]:not([aria-disabled="true"]):not(:disabled)';
  await browser('wait', editSmartMapping);
  await rm(workspaceDotenv);
  await clickButton('Edit @smart and @plan');
  await browser('fill', '[aria-label="Model ID for @smart and @plan"]', 'fixture/upgraded');
  await clickButton('Save @smart and @plan');
  await browser('wait', '--text', 'Model mapping saved for new Sessions.');
  await openTeamsForFixtureWorkspace();
  await clickTeamAction('Default Minimal', 'Open Leader chat');
  await waitForComposer(leader.agent.title ?? undefined);
  const unchangedLeader = await host.api.agents.ref(leaderId).refresh();
  assert.deepEqual(
    ResolvedModelDtoSchema.parse(unchangedLeader?.agent.metadata[RESOLVED_MODEL_METADATA_KEY]),
    savedLeaderModel,
    'Updating an alias preserves the model saved with an existing Session',
  );
  await openTeamsForFixtureWorkspace();
  await clickTeamAction('Default Minimal', 'New Session');
  const newSessionDeadline = Date.now() + 30_000;
  while (runtime.listSessions(workspace, 'default-minimal').length !== 2) {
    if (Date.now() > newSessionDeadline)
      throw new Error('New Session did not create a separate Leader');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const separate = runtime
    .listSessions(workspace, 'default-minimal')
    .find((session) => session.id !== leaderId);
  assert(separate, 'New Session has an independent Leader identity');
  assert.equal(
    runtime.snapshot(separate.id).members.find(({ member }) => member.key === 'leader')?.binding
      ?.nativeAgentId,
    separate.id,
  );
  let separateLeader = await host.api.agents.ref(separate.id).refresh();
  while (!separateLeader?.agent.title || separateLeader.agent.status === 'initializing') {
    if (Date.now() > newSessionDeadline)
      throw new Error('Reserved New Session did not finish native Leader creation');
    await new Promise((resolve) => setTimeout(resolve, 50));
    separateLeader = await host.api.agents.ref(separate.id).refresh();
  }
  assert.equal(separateLeader.agent.status, 'idle', 'New Leader reached native readiness');
  const newLeaderModel = ResolvedModelDtoSchema.parse(
    separateLeader.agent.metadata[RESOLVED_MODEL_METADATA_KEY],
  );
  assert.equal(newLeaderModel.alias, 'smart');
  assert.equal(newLeaderModel.model, 'upgraded', 'New Session resolves the saved AppRC model ID');
  await waitForComposer(separateLeader.agent.title);
  const separateChat = await browser('snapshot');
  assert(
    separateChat.includes(separateLeader.agent.title),
    'New Leader title is visible after navigation',
  );
  assert(
    separateChat.includes('textbox "Message agent..."'),
    'New Session opens its native chat before resizing',
  );
  await inspectStage('separate-native-leader-chat');

  stage = 'model-alias-reset';
  const separateLeaderUrl = (await browser('get', 'url')).trim();
  await clickButton('Model aliases');
  await browser('wait', editSmartMapping);
  await clickButton('Edit @smart and @plan');
  await clickButton('Reset to inherited value');
  await browser('wait', '--text', 'User override reset.');
  const smartMapping = (result: Awaited<ReturnType<typeof modelAliasSettings.read>>) =>
    result.groups.find((group) => group.setting === 'LTCOOK_MODEL_SMART');
  const resetSmartMapping = smartMapping(await modelAliasSettings.read());
  assert.equal(resetSmartMapping?.savedValue, null, 'Reset removes the user model default');
  assert.equal(
    resetSmartMapping?.effectiveValue,
    smartMapping(initialModelSettings)?.effectiveValue,
    'Reset reveals the inherited AppRC default',
  );
  // > Keep the rest of the maintained browser scenarios on their loopback model.
  await modelAliasSettings.edit({
    alias: 'smart',
    value: 'fixture/test',
    expectedSavedValue: null,
  });
  await browser('open', separateLeaderUrl);
  await waitForComposer(separateLeader.agent.title);

  stage = 'native-team-temporary-archive';
  const desktopLeaderUrl = (await browser('get', 'url')).trim();
  await openTeamsForFixtureWorkspace();
  await clickTeamAction('Default', 'New Session');
  const cleanupDeadline = Date.now() + 20_000;
  let cleanupSession = runtime.listSessions(workspace, 'default').at(-1);
  while (!cleanupSession) {
    if (Date.now() >= cleanupDeadline) throw new Error('The cleanup Team Session did not open');
    await new Promise((resolve) => setTimeout(resolve, 50));
    cleanupSession = runtime.listSessions(workspace, 'default').at(-1);
  }
  const cleanupLeaderRef = host.api.agents.ref(cleanupSession.id);
  let cleanupLeader = (await cleanupLeaderRef.refresh())?.agent;
  while (!cleanupLeader?.title || cleanupLeader.status === 'initializing') {
    if (Date.now() >= cleanupDeadline)
      throw new Error('The cleanup Team Leader did not finish native creation');
    await new Promise((resolve) => setTimeout(resolve, 50));
    cleanupLeader = (await cleanupLeaderRef.refresh())?.agent;
  }
  await waitForComposer(cleanupLeader.title);
  const spawn = await runtime.execute(
    cleanupSession.id,
    { kind: 'user' },
    { type: 'team.spawn', memberKey: 'explorer-tmp' },
  );
  assert(
    spawn &&
      typeof spawn === 'object' &&
      'nativeAgentId' in spawn &&
      typeof spawn.nativeAgentId === 'string',
    'The packaged Team temporary Explorer has a native binding',
  );
  const temporaryId = spawn.nativeAgentId;
  await openExplorerPanel('Activity');
  const explorerCard = '[aria-label^="Explorer (temporary),"][aria-label*="Reusable"]';
  await browser('wait', explorerCard);
  await browser('click', explorerCard);
  await browser('wait', '[aria-label="Archive Explorer (temporary)"]');
  await browser('click', '[aria-label="Archive Explorer (temporary)"]');
  await browser('wait', '--text', '1 archived');
  assert((await host.api.agents.ref(temporaryId).refresh())?.agent.archivedAt);
  await browser('open', desktopLeaderUrl);
  await waitForComposer(separateLeader.agent.title);

  await browser('set', 'device', 'iPhone 14');
  await browser('wait', '--fn', 'window.innerWidth === 390');
  assert.equal(
    (await browser('eval', 'document.documentElement.scrollWidth <= window.innerWidth')).trim(),
    'true',
    'Native mobile shell fits its viewport',
  );
  await inspectStage('native-mobile-entry');
  await browser('find', 'role', 'button', 'click', '--name', 'Switch tabs');
  await inspectStage('native-mobile-tab-switcher');
  await clickButton('New agent');
  await waitForComposer();
  await selectLtcook(true);
  await sendPrompt('GUI mobile draft launch');
  assert.equal(
    runtime.listSessions(workspace, 'default-minimal').length,
    3,
    'Mobile native draft creates a distinct Team Session',
  );
  const mobileSession = runtime
    .listSessions(workspace, 'default-minimal')
    .find((session) => session.id !== leaderId && session.id !== separate.id);
  assert(mobileSession, 'Mobile submission has its own Session identity');
  assert.equal(
    runtime.snapshot(mobileSession.id).session.teamId,
    team.definition.id,
    'Mobile Team choice is durably bound to Default Minimal',
  );
  assert.equal(
    runtime.snapshot(mobileSession.id).members.find(({ member }) => member.key === 'leader')
      ?.binding?.nativeAgentId,
    mobileSession.id,
  );
  await inspectStage('native-mobile-leader-chat');
  assert(modelCalls >= 2, 'Submitted native prompts reached the local scripted provider');

  stage = 'workspace-organizer-compact';
  await clickButton('Open menu');
  const mobileServices = '[aria-label="Services"]';
  const clickDrawerControl = async (selector: string) => {
    await browser('scrollintoview', selector);
    await browser(
      'wait',
      '--fn',
      `(() => {
        const button = document.querySelector(${JSON.stringify(selector)});
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })()`,
    );
    await browser('click', selector);
  };
  await clickDrawerControl(mobileServices);
  await clickDrawerControl(`${servicesGroup} [aria-label^="Workspace Organizer,"]`);
  const tagger = `${servicesGroup} [aria-label^="Tagger,"]`;
  await clickDrawerControl(tagger);
  await browser('wait', '--text', 'Feature, Bugfix, CSC, Research');
  await clickDrawerControl(tagger);
  const archive = `${servicesGroup} [aria-label^="Auto-archive,"]`;
  await clickDrawerControl(archive);
  await browser('wait', '--text', 'Unarchive or Restore');
  await browser('wait', archiveDaysInput);
  assert.equal((await browser('get', 'value', archiveDaysInput)).trim(), '12');
  await clickDrawerControl(archive);
  await clickDrawerControl(`${servicesGroup} [aria-label="Check global"]`);
  await browser('wait', '--text', 'Global check complete');
  await clickDrawerControl(mobileServices);
  await clickButton('Close sidebar');
  await browser(
    'wait',
    '--fn',
    `Boolean(document.querySelector('[aria-label="Open menu"][aria-expanded="false"]'))`,
  );

  await browser('set', 'viewport', '1440', '1000');
  await waitForComposer();
  const mobileLeader = await host.api.agents.ref(mobileSession.id).refresh();
  assert(mobileLeader?.agent.title);
  const adjutantId = runtime
    .snapshot(mobileSession.id)
    .members.find(({ member }) => member.key === 'adjutant')?.binding?.nativeAgentId;
  assert(adjutantId, 'Persistent Adjutant is bound to the active Leader');
  const adjutant = await host.api.agents.ref(adjutantId).refresh();
  assert(adjutant);
  assert.equal(adjutant.agent.labels['paseo.parent-agent-id'], mobileSession.id);
  await clickButton('1 subagent');
  await inspectStage('native-subagent-track');
  await browser('find', 'role', 'menuitem', 'click', '--name', 'Adjutant', '--exact');
  await waitForComposer('Adjutant');
  await inspectStage('native-child-conversation');
  await clickButton(`Back to ${mobileLeader.agent.title}`);
  await waitForComposer(mobileLeader.agent.title);

  const differentWorkspace = await host.api.workspaces.open(workerWorkspace);
  assert.equal(differentWorkspace.id, catalogWorkspace.id);
  const crossAgent = await differentWorkspace.agents.create({
    parent: mobileSession.id,
    title: 'Activity cross-worktree worker',
    config: { provider: 'pi/fixture/test' },
    env: environment,
  });

  assert.equal((await crossAgent.refresh())?.agent.workspaceId, differentWorkspace.id);
  await openActivityPanel();
  await browser('wait', '--text', 'Recent conversation activity');
  const beforeSubagentCatalog = (await browser('get', 'url')).trim();
  await browser('wait', `[aria-label="Open Catalog for subagent ${crossAgent.id}"]`);
  await clickActivity(`[aria-label="Open Catalog for subagent ${crossAgent.id}"]`);
  await browser('wait', '--text', `Agent · ${crossAgent.id}`);
  await inspectStage('native-subagent-catalog');
  await browser('open', beforeSubagentCatalog);
  await waitForComposer(mobileLeader.agent.title);
  await openActivityPanel();
  await browser('wait', '--text', 'Recent conversation activity');
  assert(
    (await browser('snapshot')).includes('Close Explorer sidebar'),
    'Activity opens in Explorer',
  );
  await inspectStage('native-activity-explorer');
  await browser(
    'wait',
    '--fn',
    `[...document.querySelectorAll('[aria-label^="Adjutant,"]')].some(
      (button) => button.getAttribute('aria-label').includes('Persistent')
    )`,
  );
  await clickActivity('[aria-label^="Adjutant,"][aria-label*="Persistent"]');
  assert.equal(
    (await browser('get', 'count', '[aria-label="Archive Adjutant"]')).trim(),
    '0',
    'Activity cannot archive the managed persistent Adjutant',
  );
  await clickActivity('[aria-label^="Adjutant,"][aria-label*="Persistent"]');
  assert.equal(
    (await browser('get', 'count', '[aria-label="Archive eligible subagents"]')).trim(),
    '0',
    'An unrelated native child does not enable bulk Team archive',
  );

  await host.api.agents.ref(mobileSession.id).send('Exercise Activity tools');
  await browser('wait', '--text', 'Activity fixture done.');
  await browser(
    'wait',
    '--fn',
    `Boolean(document.querySelector('[aria-label="activity-fixture, observed skill load"]'))`,
  );
  await clickActivity('[aria-label="activity-fixture, observed skill load"]');
  await browser(
    'wait',
    '--fn',
    `Boolean(document.querySelector('[aria-label="Close activity-fixture preview"]'))`,
  );
  const skillDocument = '[data-testid="ltcook-skill-document"]';
  const skillPreview = '[data-testid="ltcook-passage-skill-preview"]';
  stage = 'native-activity-skill-document';
  assert.match(
    await browser('get', 'text', '[aria-label="Open skill in new tab"]'),
    /Open skill in new tab/,
  );
  await clickActivity('[aria-label="Open skill in new tab"]');
  await browser('wait', skillDocument);
  await browser(
    'wait',
    '--fn',
    `document.querySelector(${JSON.stringify(skillDocument)})?.textContent.includes('Read the fixture.')`,
  );
  await clickButton(mobileLeader.agent.title);
  await waitForComposer(mobileLeader.agent.title);
  stage = 'native-chat-skill-preview';
  await clickButton('Preview skill activity-fixture');
  await browser('wait', skillPreview);
  await browser(
    'wait',
    '--fn',
    `document.querySelector(${JSON.stringify(skillPreview)})?.textContent.includes('Read the fixture.')`,
  );
  await clickButton('Open in new tab');
  await browser('wait', skillDocument);
  await clickButton(mobileLeader.agent.title);
  await waitForComposer(mobileLeader.agent.title);

  await browser(
    'wait',
    '--fn',
    `document.querySelectorAll('[aria-label="read, 8 calls"]').length === 1`,
  );
  await clickActivity('[aria-label="read, 8 calls"]');
  await browser(
    'wait',
    '--fn',
    `document.querySelectorAll('[aria-label^="read call, Success,"]').length === 6`,
  );
  await clickActivity('[aria-label="Show more read calls"]');
  await browser(
    'wait',
    '--fn',
    `document.querySelectorAll('[aria-label^="read call, Success,"]').length === 8`,
  );
  stage = 'native-activity-tool-skill-document';
  await clickActivity('[aria-label="Open skill in new tab"]');
  await browser('wait', skillDocument);
  await browser(
    'wait',
    '--fn',
    `document.querySelector(${JSON.stringify(skillDocument)})?.textContent.includes('Read the fixture.')`,
  );
  await clickButton(mobileLeader.agent.title);
  await waitForComposer(mobileLeader.agent.title);
  if (!(await browser('snapshot')).includes('Show in Chat, read 1 of 8 at')) {
    await clickActivity('[aria-label="read, 8 calls"]');
    await clickActivity('[aria-label="Show more read calls"]');
  }

  stage = 'native-activity-show-in-chat';
  await browser('wait', '[aria-label^="Show in Chat, read 1 of 8 at"]');
  const turn = await host.api.agents.ref(mobileSession.id).timeline.refetch({
    direction: 'tail',
    projection: 'canonical',
    limit: 40,
  });
  const calls = turn.entries
    .filter((entry) => entry.item.type === 'tool_call' && entry.item.name === 'read')
    .map(({ item, turnId, timestamp, seqEnd }) => {
      assert(item.type === 'tool_call');
      assert(turnId);
      return { id: item.callId, turnId, time: Date.parse(timestamp), seqEnd };
    })
    .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
  assert.equal(calls.length, 8);
  for (const index of [0, 7]) {
    const call = calls[index]!;
    await clickActivity(`[aria-label^="Show in Chat, read ${index + 1} of 8 at"]`);
    await waitForCallInChat(call.turnId, call.id);
  }
  await clickActivity('[aria-label="read, 8 calls"]');
  await browser(
    'wait',
    '--fn',
    `Boolean(document.querySelector('[aria-label="activity-fixture, observed skill load"]'))`,
  );
  if (!(await browser('snapshot')).includes('Close activity-fixture preview'))
    await clickActivity('[aria-label="activity-fixture, observed skill load"]');
  await openActivityPanel();
  await browser(
    'wait',
    '--fn',
    `Boolean(document.querySelector('[aria-label="Close activity-fixture preview"]'))`,
  );
  await browser('set', 'viewport', '1100', '950');
  await browser(
    'wait',
    '--fn',
    `[...document.querySelectorAll('[aria-label^="Agent context,"]')].some(node => /[0-9].*tokens/.test(node.getAttribute('aria-label') ?? ''))`,
  );
  const panelWidth = JSON.parse(
    await browser(
      'eval',
      `(() => {
    const row = document.querySelector('[aria-label^="RAG Index,"]');
    const bounds = row?.getBoundingClientRect();
    return { width: bounds?.width ?? 0, fits: Boolean(row && row.scrollWidth <= row.clientWidth + 1) };
  })()`,
    ),
  ) as { width: number; fits: boolean };
  assert(
    panelWidth.width >= 260 && panelWidth.width <= 430 && panelWidth.fits,
    'Activity cards fit the narrow Explorer',
  );
  await browser('screenshot', path.join(directory, 'activity-explorer.png'));
  const colors = `(() => {
    let element = document.querySelector('[aria-label^="RAG Index,"]');
    const backgrounds = [];
    for (let depth = 0; element && depth < 6; depth++, element = element.parentElement) {
      backgrounds.push(getComputedStyle(element).backgroundColor);
    }
    return backgrounds;
  })()`;
  const lightColors = JSON.parse(await browser('eval', colors)) as string[];
  await browser('set', 'media', 'dark');
  await browser(
    'wait',
    '--fn',
    `JSON.stringify(${colors}) !== JSON.stringify(${JSON.stringify(lightColors)})`,
  );
  await browser('screenshot', path.join(directory, 'activity-explorer-dark.png'));
  await browser('set', 'media', 'light');
  await inspectStage('native-activity-tools-and-skills');

  await browser(
    'wait',
    '--fn',
    `(() => {
      const row = document.querySelector('[aria-label^="Adjutant,"]');
      return row && row.getAttribute('aria-expanded') !== 'true';
    })()`,
  );
  await browser('wait', '[aria-label="Open Adjutant conversation"]');
  assert.equal(
    (await browser('get', 'text', '[aria-label="Open Adjutant conversation"]')).trim(),
    'Open',
  );
  await clickActivity('[aria-label="Open Adjutant conversation"]');
  await waitForComposer('Adjutant');
  await browser('set', 'viewport', '1440', '1000');
  await browser(
    'wait',
    '--fn',
    `Boolean(document.querySelector('[aria-label="Adjutant"][aria-selected="true"]'))`,
  );
  assert.equal(
    (
      await browser(
        'eval',
        `document.querySelectorAll('[aria-label="Adjutant"][aria-selected]').length`,
      )
    ).trim(),
    '1',
    'Open reuses the Adjutant tab opened earlier',
  );
  await clickButton(`Back to ${mobileLeader.agent.title}`);
  await waitForComposer(mobileLeader.agent.title);
  await browser('wait', '--text', 'RAG Index');
  await clickActivity('[aria-label="Open Activity cross-worktree worker conversation"]');
  await waitForComposer('Activity cross-worktree worker');
  await browser('wait', '--text', workerWorkspace);
  await inspectStage('native-activity-cross-worktree');
  await crossAgent.send('Exercise Activity parallel tools');
  await browser(
    'wait',
    '--fn',
    `document.querySelectorAll('[aria-label="sleep, 2 calls, 2 running"]').length === 1`,
  );
  const busyRestart = await reserveIdleRestart();
  assert(busyRestart.status === 'busy' && busyRestart.activeTurns > 0);
  await inspectStage('native-activity-parallel-tools');
  await browser('wait', '--text', 'Activity parallel fixture done.');
  const refreshedCrossAgent = await crossAgent.refresh();
  assert(refreshedCrossAgent, 'The Activity cross-worktree worker has a native Paseo session');
  const crossAgentTitle = refreshedCrossAgent.agent.title;
  assert(crossAgentTitle);
  assert.equal(refreshedCrossAgent.agent.workspaceId, differentWorkspace.id);
  assert.equal(refreshedCrossAgent.agent.cwd, workerWorkspace);
  assert.equal(
    (refreshedCrossAgent.agent.runtimeInfo?.provider ?? refreshedCrossAgent.agent.provider).split(
      '/',
    )[0],
    'pi',
  );
  const paseoNativeSessionId =
    refreshedCrossAgent.agent.runtimeInfo?.sessionId ??
    refreshedCrossAgent.agent.persistence?.sessionId;
  assert(paseoNativeSessionId, 'Paseo reports the running native Pi session identity');
  const modelCallsBeforeActivityCatalog = modelCalls;
  const agentScope = { kind: 'agent', agentId: crossAgent.id } as const;
  const agentCatalog = await catalog.snapshot(agentScope);
  const agentInstructionCount = agentCatalog.entries.filter(
    (entry) => entry.category === 'instructions',
  ).length;
  const agentCatalogEntry = agentCatalog.entries.find(
    (entry) => entry.id === globalCatalogEntry.id,
  );
  assert(agentCatalogEntry, 'The selected native Pi session discovers the global instruction');
  assert.equal(agentCatalog.session?.agentId, crossAgent.id);
  assert.equal(agentCatalog.session?.nativeSessionId, paseoNativeSessionId);
  assert.equal(agentCatalog.session?.harness, 'pi');
  assert.equal(agentCatalog.session?.live, true);
  const agentCatalogDetail = await catalog.detail(agentCatalog.id, agentCatalogEntry.id);
  const agentSourceTarget = agentCatalogDetail?.sourceTarget;
  assert(agentSourceTarget, 'Agent Catalog verifies the native session checkout source range');
  assert.equal(agentSourceTarget.workspaceId, differentWorkspace.id);
  assert.equal(agentSourceTarget.path, path.join(workerWorkspace, 'AGENTS.md'));
  assert.equal(agentSourceTarget.lineStart, 1);
  assert.equal(agentSourceTarget.lineEnd, 1);
  await browser('wait', `[aria-label="Open Catalog for agent ${crossAgent.id}"]`);
  const instructionCountAction = `[aria-label^="Open Instructions Catalog for agent ${crossAgent.id}."][aria-label*=" ${agentInstructionCount} discovered."]`;
  await browser('wait', instructionCountAction);
  assert(
    (await browser('get', 'text', instructionCountAction)).includes(String(agentInstructionCount)),
    'Activity displays the matching scoped instruction count',
  );
  await clickActivity(instructionCountAction);
  await browser('wait', '--text', `Agent · ${crossAgent.id}`);
  await browser('wait', '--text', `Instructions · ${agentInstructionCount}`);
  await browser('fill', await catalogSearch(), 'AGENTS.md');
  await openCatalogRow(agentCatalogEntry.id, agentCatalogEntry.source);
  await browser('wait', '--text', `ID · ${agentCatalogEntry.id}`);
  await browser('wait', '--text', catalogSourceText.trim());
  await clickButton('Open source · AGENTS.md:1');
  await browser(
    'wait',
    '--fn',
    `Array.from(document.querySelectorAll('[data-testid="file-source-editor"] .cm-line'))
      .some(line => line.textContent === ${JSON.stringify(catalogSourceText.trim())})`,
  );
  assert.equal(
    modelCalls,
    modelCallsBeforeActivityCatalog,
    'Agent Catalog discovery does not call a model',
  );
  await clickButton(crossAgentTitle);
  await waitForComposer(crossAgentTitle);
  const crossAgentActivityUrl = (await browser('get', 'url')).trim();
  await clickButton(`Back to ${mobileLeader.agent.title}`);
  await waitForComposer(mobileLeader.agent.title);
  await browser('wait', '--text', 'RAG Index');

  stage = 'native-codex-catalog-identity';
  const nativeCodex = await differentWorkspace.agents.create({
    title: catalogCodexTitle,
    config: { provider: 'codex/gpt-5.4', systemPrompt: catalogRuntimeInstruction },
    env: environment,
  });
  const codexTurn = await nativeCodex.run(catalogCodexPrompt, { timeoutMs: 35_000 });
  if (providerError) throw providerError;
  assert.equal(codexTurn.status, 'idle', codexTurn.error ?? 'The Codex fixture did not finish.');
  assert.equal(catalogCodexCalls, 1, 'The packaged app completed a real Codex App Server turn');
  assert.equal(catalogMcpContacts, 0, 'Catalog and the disabled server never connect');
  const codexInventory = await catalog.snapshot({ kind: 'agent', agentId: nativeCodex.id }, true);
  assert.equal(codexInventory.session?.harness, 'codex');
  assert(
    codexInventory.session?.nativeSessionId,
    'Codex Catalog uses the App Server session identity',
  );
  assert.equal(codexInventory.session?.workspaceId, differentWorkspace.id);
  assert.equal(codexInventory.session?.checkoutId, agentCatalog.session?.checkoutId);
  assert(
    codexInventory.coverage.some(
      ({ source, category, claim, state }) =>
        source === 'harness-codex' &&
        category === 'instructions' &&
        claim === 'loaded' &&
        state === 'unknown',
    ),
    'Catalog exposes the limitation for the opaque effective Codex prompt',
  );
  assert(!JSON.stringify(codexInventory).includes(catalogRuntimeInstruction));
  assert(
    codexInventory.entries.some(
      ({ name, category, restrictions, observations }) =>
        name === catalogMcpServer &&
        category === 'tools' &&
        restrictions?.includes('Disabled in this configuration layer.') &&
        observations.some(({ claim, state }) => claim === 'exposed' && state === 'unknown'),
    ),
    'Catalog distinguishes a disabled MCP declaration from unverified effective exposure',
  );
  assert(
    codexInventory.entries.some(
      ({ name, category, restrictions }) =>
        name === catalogDisabledSkill &&
        category === 'skills' &&
        restrictions?.some((restriction) => restriction.toLowerCase().includes('disabled')),
    ),
    'Catalog exposes the disabled Codex skill declaration without activating it',
  );
  await inspectStage('native-codex-catalog-identity');

  stage = 'native-activity-cross-workspace-details';
  await browser('set', 'viewport', '1440', '740');
  const detailsPanel = '[data-testid="ltcook-tool-call-details"]';
  const crossCard = `[data-testid="ltcook-activity-agent-${crossAgent.id}"]`;
  const crossSearch = `${crossCard} [data-testid="ltcook-activity-search"]`;
  await clickActivity(`${crossCard} [aria-label*=" recent,"]`);
  await browser('fill', crossSearch, 'sleep');
  await clickActivity(`${crossCard} [aria-label="sleep, 2 calls"]`);
  const crossDetailsAction = `${crossCard} [aria-label^="Open Tool Call, sleep 1 at"]`;
  const sidebar = `document.querySelector('[data-testid="ltcook-activity-sidebar-scroll"]')`;
  const sidebarOffset = `${sidebar}?.scrollTop`;
  await scrollToActivity(crossDetailsAction);
  const savedSidebarOffset = Number(await browser('eval', sidebarOffset));
  assert(savedSidebarOffset > 0, 'Scrolled the Leader sidebar to the cross-workspace worker');
  await browser('click', crossDetailsAction);
  await browser('wait', '--text', 'sleep 7');
  await clickButton('Show in Chat');
  const crossTitle = (await crossAgent.refresh())?.agent.title;
  assert(crossTitle);
  await waitForComposer(crossTitle);
  await clickButton(`Back to ${mobileLeader.agent.title}`);
  await waitForComposer(mobileLeader.agent.title);
  try {
    await browser(
      'wait',
      '--fn',
      `(() => {
        const sidebar = ${sidebar};
        return document.querySelector(${JSON.stringify(crossSearch)})?.value === 'sleep' &&
          document.querySelector(${JSON.stringify(crossDetailsAction)}) && sidebar &&
          Math.abs(sidebar.scrollTop - Math.min(${savedSidebarOffset}, sidebar.scrollHeight - sidebar.clientHeight)) < 3;
      })()`,
    );
  } catch (error) {
    const actual = await browser(
      'eval',
      `(() => { const sidebar = ${sidebar}; return sidebar && { offset: sidebar.scrollTop, extent: sidebar.scrollHeight - sidebar.clientHeight }; })()`,
    );
    throw new Error(`Could not restore Activity sidebar offset ${savedSidebarOffset}: ${actual}`, {
      cause: error,
    });
  }

  stage = 'native-activity-call-details';
  const leaderWorkspaceId = mobileLeader.agent.workspaceId;
  assert(leaderWorkspaceId);
  const fixtureWorker = await host.api.workspaces.ref(leaderWorkspaceId).agents.create({
    parent: mobileSession.id,
    title: 'Recent call fixture worker',
    config: { provider: 'pi/fixture/test' },
    env: environment,
  });
  await fixtureWorker.send('Exercise Recent call details');
  await fixtureWorker.waitForFinish(30_000);
  const workerTimeline = await fixtureWorker.timeline.refetch({
    direction: 'tail',
    projection: 'canonical',
    limit: 32,
  });
  const workerCalls = workerTimeline.entries.filter(
    ({ item }) => item.type === 'tool_call' && item.detail.type === 'shell',
  );
  assert.equal(workerCalls.length, 2);
  const workerCard = `[data-testid="ltcook-activity-agent-${fixtureWorker.id}"]`;
  await clickActivity(`${workerCard} [aria-label*=" recent,"]`);
  const workerSearch = `${workerCard} [data-testid="ltcook-activity-search"]`;
  await browser('fill', workerSearch, 'awk');
  await clickActivity(`${workerCard} [aria-label="awk, 2 calls, 1 failed"]`);
  const workerRows = `${workerCard} [data-testid="ltcook-activity-call"]`;
  const recordedOutput = `${detailsPanel} [data-testid="ltcook-tool-call-output"]`;
  const visibleOutputIncludes = (value: string) =>
    `Array.from(document.querySelectorAll(${JSON.stringify(recordedOutput)})).some(output =>
      output.getClientRects().length && !output.closest('[aria-hidden="true"]') &&
      output.textContent.includes(${JSON.stringify(value)}))`;
  await clickActivity(
    `${workerRows}:has([aria-label^="bash call, Success,"]) [aria-label^="Open Tool Call, awk"]`,
  );
  await browser(
    'wait',
    '--fn',
    `${visibleOutputIncludes('alpha')} &&
     document.querySelector(${JSON.stringify(workerSearch)})?.value === 'awk'`,
  );
  const visibleToolCallTabs = `Array.from(document.querySelectorAll('[aria-label="Tool Call"][aria-selected]'))
    .filter(tab => tab.getClientRects().length && !tab.closest('[aria-hidden="true"]')).length`;
  assert.equal(Number(await browser('eval', visibleToolCallTabs)), 1);
  await clickActivity(
    `${workerRows}:has([aria-label^="bash call, Failed,"]) [aria-label^="Open Tool Call, awk"]`,
  );
  const chosen = workerCalls.find(
    ({ item }) =>
      item.type === 'tool_call' &&
      item.detail.type === 'shell' &&
      item.detail.command.includes('beta'),
  );
  assert(chosen?.turnId && chosen.item.type === 'tool_call' && chosen.item.detail.type === 'shell');
  assert.equal(chosen.item.status, 'failed');
  await browser('wait', '--fn', visibleOutputIncludes('beta'));
  assert.equal(
    Number(await browser('eval', visibleToolCallTabs)),
    1,
    'Both invocations reuse the same agent-scoped Tool Call tab',
  );

  stage = 'native-activity-aged-call-details';
  await clickActivity(workerSearch);
  await browser('press', 'Control+a');
  await browser('press', 'Backspace');
  await fixtureWorker.send('Age out the selected Activity call');
  await fixtureWorker.waitForFinish(30_000);
  await browser(
    'wait',
    '--fn',
    `document.querySelector(${JSON.stringify(`${workerCard} [aria-label="read, 32 calls"]`)}) &&
     !document.querySelector(${JSON.stringify(`${workerCard} [aria-label^="awk,"]`)})`,
  );
  stage = 'native-activity-session-history';
  const historyScope = `${workerCard} [data-testid="ltcook-activity-scope"]`;
  const history = `${workerCard} [data-testid="ltcook-activity-history"]`;
  await clickActivity(`${historyScope} [aria-label="Session History"]`);
  await browser('wait', '--text', '32 loaded calls');
  const loadStarted = performance.now();
  await clickActivity(`${history} [aria-label="Load older calls"]`);
  await browser('wait', '--text', '36 loaded calls');
  await browser('wait', `${workerCard} [aria-label="awk, 2 calls, 1 failed"]`);
  const historyPageUiMs = Math.round(performance.now() - loadStarted);

  const searchHistory = async (value: string) => {
    const search = `${history} [data-testid="ltcook-activity-history-search"]`;
    await scrollToActivity(search);
    await browser('fill', search, value);
    await clickActivity(`${history} [aria-label="Search history"]`);
  };
  await searchHistory('Command exited with code 2');
  await browser('wait', '--text', 'No matches in retained history.');
  const searchStarted = performance.now();
  await searchHistory('beta');
  await browser('wait', '--text', '1 match · 36 scanned calls');
  await browser('wait', '--text', 'Search complete.');
  const historySearchUiMs = Math.round(performance.now() - searchStarted);
  const historyDetails = `${workerCard} [aria-label^="Open Tool Call, awk"]`;
  const retainedGroup = `${workerCard} [aria-label="awk, 1 call, 1 failed"]`;
  await browser('wait', retainedGroup);
  if (Number(await browser('get', 'count', historyDetails)) === 0) {
    await clickActivity(retainedGroup);
  }
  await clickActivity(historyDetails);
  await browser('wait', '--fn', visibleOutputIncludes('beta'));
  await browser('wait', '--text', 'Search complete.');
  assert.equal(Number(await browser('eval', visibleToolCallTabs)), 1);
  console.log(JSON.stringify({ stage, historyPageUiMs, historySearchUiMs }));

  stage = 'native-activity-aged-call-details';
  await browser('reload');
  await browser('wait', '--fn', visibleOutputIncludes('beta'));
  await clickButton('Show in Chat');
  await waitForCallInChat(chosen.turnId, chosen.item.callId);
  await clickButton(mobileLeader.agent.title);
  await waitForComposer(mobileLeader.agent.title);
  await browser('wait', '--text', 'RAG Index');
  await browser('set', 'viewport', '1440', '1000');

  memory = new ConversationRecords({
    databasePath: path.join(directory, 'activity-conversation.sqlite'),
    source: createPaseoMemorySource(host.api, secret),
  });
  api.setConversationRecords(memory, () => ({ scope: { sessionId: mobileSession.id } }));
  await clickButton('Close Explorer sidebar');
  await new Promise((resolve) => setTimeout(resolve, 1750));
  const requestsWhileHidden = activityRequests;
  const hiddenLeader = host.api.agents.ref(mobileSession.id);
  const hiddenPrompt = 'Exercise Activity tools while the panel is hidden.';
  await hiddenLeader.send(hiddenPrompt, { clientMessageId: randomUUID() });
  await hiddenLeader.waitForFinish(30_000);
  await memory.finalize(mobileSession.id);
  const hiddenEvidence = await memory.search(mobileSession.id, '', hiddenPrompt);
  const hiddenMessage = hiddenEvidence.matches
    .flatMap(({ entries }) => entries)
    .find(({ author, text }) => author === 'user' && text === hiddenPrompt);
  assert(hiddenMessage);
  const actionBatches = (await memory.records(mobileSession.id)).batches;
  assert(
    actionBatches.some(({ sources }) =>
      sources.some(({ author, seq }) => author === 'tool' && seq > hiddenMessage.seq),
    ),
    'Deterministic recording captures the hidden conversation’s tool actions',
  );
  assert.equal(activityRequests, requestsWhileHidden, 'Hidden Activity releases observation');
  await clickButton('Open Explorer sidebar');
  await browser('wait', '--text', 'Recent conversation activity');
  assert(activityRequests > requestsWhileHidden, 'Reopening Activity resumes observation');
  stage = 'native-activity-switches';
  await clickActivity('[aria-label^="RAG Index,"]');
  const indexingSwitch = '[role="switch"][aria-label="Index updates"]';
  await clickActivity(indexingSwitch);
  await browser('wait', '[aria-label^="RAG Index,"][aria-label*="Paused"]');
  assert.equal(colgrep.isIndexingEnabled(), false);
  await clickActivity(indexingSwitch);
  await browser(
    'wait',
    '--fn',
    `document.querySelector(${JSON.stringify(indexingSwitch)})?.checked === true`,
  );
  assert.equal(colgrep.isIndexingEnabled(), true);
  await clickActivity('[aria-label^="Last checked,"]');
  await browser('wait', '--text', 'A check can finish without publishing a new index.');
  await clickActivity('[aria-label^="Last queried,"]');
  await browser('wait', '--text', 'including queries with zero matches.');
  stage = 'native-repository-query';
  await writeFile(
    path.join(workspace, 'query-fixture.ts'),
    'export const directRepoQuery = true;\n',
  );
  await writeFile(
    path.join(workspace, 'query-decoy.ts'),
    'export const directRepoQueryExtra = false;\n',
  );
  const modelCallsBeforeQuery = modelCalls;
  await clickButton('Query Repo');
  await browser('wait', '[data-testid="ltcook-repository-query"]');
  await clickButton('Edit tool arguments');
  await browser(
    'fill',
    '[aria-label="Tool arguments (JSON)"]',
    JSON.stringify({
      mode: 'literal',
      query: 'directRepoQuery',
      filter: { includePaths: ['query-fixture.ts'] },
    }),
  );
  await clickButton('Run query');
  const queryResult = '[data-testid="ltcook-repository-query-result"]';
  await browser('wait', queryResult);
  assert.match(
    await browser('get', 'text', queryResult),
    /1 \| export const directRepoQuery = true/,
  );
  await clickButton('Use simple input');
  await clickButton('Search mode: Hybrid');
  await browser('find', 'role', 'menuitem', 'click', '--name', 'Literal', '--exact');
  await browser('fill', '[aria-label="Search query"]', ' directRepoQuery ');
  await clickButton('Run query');
  await browser('wait', queryResult);
  assert.doesNotMatch(await browser('get', 'text', queryResult), /query-decoy\.ts/);
  await browser('fill', '[aria-label="Search query"]', 'directRepoQuery');
  await clickButton('Filters');
  await browser('fill', '[aria-label="Include paths"]', 'query-*.ts');
  await browser('fill', '[aria-label="Include literal text"]', 'directRepoQuery');
  await browser('fill', '[aria-label="Exclude literal text"]', 'false');
  await browser('fill', '[aria-label="Exclude regex"]', '[');
  await clickButton('Run query');
  await browser('wait', '--text', 'filter.excludeRegex[0] must be a valid RE2 regular expression');
  await browser('fill', '[aria-label="Exclude regex"]', '^import ');
  await clickButton('Run query');
  await browser('wait', queryResult);
  const literalResult = await browser('get', 'text', queryResult);
  assert.match(literalResult, /1 \| export const directRepoQuery = true/);
  assert.doesNotMatch(
    literalResult,
    /query-decoy\.ts/,
    'Query Repo filters content from other matching paths',
  );
  await browser(
    'wait',
    '--fn',
    `(() => {
      const result = document.querySelector(${JSON.stringify(queryResult)});
      const tokens = [...(result?.querySelectorAll('span') ?? [])];
      const key = tokens.find(token => token.textContent === '"status"');
      const value = tokens.find(token => token.textContent === '"ready"');
      return Boolean(key && value && getComputedStyle(key).color !== getComputedStyle(value).color);
    })()`,
  );
  await clickActivity('[aria-label^="RAG Index,"]');
  await clickButton(mobileLeader.agent.title);
  await waitForComposer(mobileLeader.agent.title);
  stage = 'native-repository-query-launcher';
  await selectNewTabItem(
    `[data-testid="workspace-new-tab-button"]:not(${explorer} *)`,
    'Query Repo',
  );
  await browser('find', 'role', 'button', 'click', '--name', 'Edit tool arguments', '--exact');
  await browser(
    'find',
    'placeholder',
    'Tool arguments (JSON)',
    'fill',
    JSON.stringify({
      mode: 'literal',
      query: 'directRepoQueryExtra',
      filter: { includePaths: ['query-decoy.ts'] },
    }),
  );
  await clickButton('Run query');
  await browser(
    'wait',
    '--fn',
    `[...document.querySelectorAll(${JSON.stringify(queryResult)})].some(result =>
      result.textContent.includes('1 | export const directRepoQueryExtra = false;'))`,
  );
  assert.equal(modelCalls, modelCallsBeforeQuery, 'The repository tool runs without a model turn');
  await clickButton(mobileLeader.agent.title);
  await waitForComposer(mobileLeader.agent.title);
  let acknowledgeMemory: (() => void) | undefined;
  await memory.handoff(mobileSession.id, hiddenPrompt, undefined, (payload) => {
    acknowledgeMemory = memory!.prepareDelivery(mobileSession.id, adjutantId, payload);
  });
  assert(acknowledgeMemory, 'The Leader supplied a measured handoff');
  acknowledgeMemory();

  const panelNavigation = telemetry.begin('panel.navigation');
  try {
    await openExplorerPanel('Team');
    await browser('wait', '--text', 'Persistent members');
  } finally {
    panelNavigation.end();
  }
  const panel = await browser('snapshot');
  for (const heading of [
    'Leader',
    'Persistent members',
    'Temporary members',
    'Available temporary roles',
  ]) {
    assert(panel.includes(heading), `Contextual Team panel renders ${heading}`);
  }
  assert(panel.includes('Adjutant'), 'Contextual panel includes the connected persistent member');
  await inspectStage('contextual-team-panel');
  await clickButton('Diagnostics');
  await browser('wait', '--text', 'Agent Evals');
  await clickButton('Synthetic Setup');
  await clickButton('Summarization only');
  await clickButton('Run full qualification');
  await browser('wait', '--text', 'Summarization qualification · failed');
  await clickButton('Compare tools and guidance');
  await browser('wait', '--text', 'Model-free checks only');
  await browser('wait', '--text', 'Fixture Codex instruction coverage is unavailable.');
  await browser('wait', '[aria-label="Run hosted A/B/C"]');
  await inspectStage('contextual-diagnostics');
  await clickButton('Team Overview');
  await browser('wait', '--text', 'Persistent members');
  await clickButton('Open conversation');
  await waitForComposer('Adjutant');
  await inspectStage('panel-direct-child-conversation');
  stage = 'native-activity-delegation-handoff';
  await clickButton('Activity');
  await browser('wait', '[aria-label^="Last delegation handoff,"]');
  await clickActivity('[aria-label^="Last delegation handoff,"]');
  await browser('wait', '--text', 'Action batches represented');
  const handoff = await browser('snapshot');
  assert(handoff.includes(mobileLeader.agent.title), 'Activity names the sending Leader');
  await clickActivity('[aria-label^="Last delegation handoff,"]');
  await openExplorerPanel('Tasks');
  await browser('wait', '--text', 'Task Board');
  await inspectStage('contextual-task-board');

  stage = 'native-workflow-documents';
  const workflowCard = '[data-testid="ltcook-workflow"]';
  const workflowViewer = '[data-testid="ltcook-workflow-document"]';
  const pullRequest = 'https://github.com/fixture/workflow/pull/42';
  const publishedDesign = `${pullRequest}#issuecomment-43`;
  const fixturePlan = 'fixture-workflow-plan';
  const secondPass = 'fixture-workflow-second';
  const secondCheckout = 'f'.repeat(64);
  const localDocument = { kind: 'local' } as const;
  const unavailableDocument = { kind: 'unavailable' } as const;
  let workflow: WorkflowSnapshot = {
    planId: fixturePlan,
    mode: 'preparation',
    phase: 'design',
    approvalPending: false,
    progress: { completed: 0, total: 0 },
    blockers: [],
    documents: { design: localDocument, plan: unavailableDocument, tasks: unavailableDocument },
  };
  const snapshotBeforeWorkflow = runtime.snapshot.bind(runtime);
  const readBeforeWorkflow = runtime.workflowDocument.bind(runtime);
  runtime.snapshot = (id) => {
    const snapshot = snapshotBeforeWorkflow(id);
    return id === mobileSession.id ? { ...snapshot, workflow } : snapshot;
  };
  runtime.workflowDocument = (id, selection) => {
    if (id !== mobileSession.id) return readBeforeWorkflow(id, selection);
    assert.equal(selection.planId, fixturePlan);
    assert.equal(selection.passId, workflow.pass?.id);
    assert.equal(
      selection.tasksScopeId,
      selection.document === 'tasks' ? secondCheckout : undefined,
    );
    const document = workflow.documents[selection.document] ?? unavailableDocument;
    if (document.kind !== 'local') return document;
    const markdown = {
      design: '# Design before checkout',
      plan: '# Published Plan revision for approval',
      tasks: '# Tasks from the second checkout',
      goal: '# Goal from the managed workflow',
    }[selection.document];
    return { kind: 'local', markdown };
  };
  const beforeWorkflowCalls = modelCalls;
  const showWorkflowTasks = async () => {
    const snapshot = await browser('snapshot');
    if (snapshot.includes('Task Board')) {
      await browser('wait', workflowCard);
      return;
    }
    await clickButton(mobileLeader.agent.title);
    await waitForComposer(mobileLeader.agent.title);
    const leaderSnapshot = await browser('snapshot');
    if (!leaderSnapshot.includes('Task Board')) {
      if (leaderSnapshot.includes('button "Tasks"')) await clickButton('Tasks');
      else await openExplorerPanel('Tasks');
    }
    await browser('wait', workflowCard);
  };
  const viewWorkflowDocument = async (label: string, marker: string) => {
    await browser('click', `${workflowCard} [aria-label="${label}"]`);
    await browser('wait', workflowViewer);
    await browser('wait', '--text', marker);
  };
  try {
    await showWorkflowTasks();
    await browser('wait', '--text', 'Pass-Preparation');
    await browser('wait', `${workflowCard} [aria-label="Plan"][aria-disabled="true"]`);
    await viewWorkflowDocument('Design', 'Design before checkout');

    workflow = {
      ...workflow,
      phase: 'planning',
      approvalPending: true,
      documents: { ...workflow.documents, plan: localDocument },
      pullRequest,
    };
    worktrees.changed(mobileSession.id);
    await showWorkflowTasks();
    await browser('wait', '--text', 'Plan approval pending');
    await viewWorkflowDocument('Plan', 'Published Plan revision for approval');

    workflow = {
      ...workflow,
      mode: 'execution',
      phase: 'verification',
      approvalPending: false,
      pass: { id: secondPass, title: 'Second workflow Pass', index: 2, total: 2 },
      tasksScopeId: secondCheckout,
      progress: { completed: 3, total: 5 },
      blockers: ['The verification prerequisite is blocked.'],
      documents: {
        ...workflow.documents,
        design: { kind: 'published', url: publishedDesign },
        tasks: localDocument,
      },
    };
    worktrees.changed(mobileSession.id);
    await showWorkflowTasks();
    await browser('wait', '--text', 'Pass 2 of 2');
    await browser('wait', '--text', '3 of 5 Tasks completed');
    await browser('wait', '--text', 'The verification prerequisite is blocked.');
    await viewWorkflowDocument('Tasks', 'Tasks from the second checkout');

    await showWorkflowTasks();
    await browser(
      'eval',
      `window.workflowOpenedUrls = []; window.originalWorkflowOpen = window.open; window.open = (url) => { window.workflowOpenedUrls.push(String(url)); return null; };`,
    );
    await browser('click', `${workflowCard} [aria-label="Design"]`);
    await browser('click', `${workflowCard} [aria-label="Pull Request"]`);
    assert.deepEqual(JSON.parse(await browser('eval', 'window.workflowOpenedUrls')), [
      publishedDesign,
      pullRequest,
    ]);
    assert.equal(modelCalls, beforeWorkflowCalls);
  } finally {
    await browser(
      'eval',
      'if (window.originalWorkflowOpen) window.open = window.originalWorkflowOpen',
    ).catch(() => undefined);
    runtime.snapshot = snapshotBeforeWorkflow;
    runtime.workflowDocument = readBeforeWorkflow;
  }

  await telemetry.exportTrace();
  const trace = JSON.parse(await readFile(tracePath, 'utf8')) as {
    traceEvents: Array<{ name: string; ph: string; dur?: number; ts: number }>;
  };
  for (const operation of [
    'team.catalog',
    'session.open',
    'leader.adopt',
    'member.create',
    'panel.refresh',
    'panel.navigation',
  ]) {
    const events = trace.traceEvents.filter((event) => event.name === operation);
    const complete = events.some(
      (event) => event.ph === 'X' && typeof event.dur === 'number' && event.dur >= 0,
    );
    const start = events.find((event) => event.ph === 'B');
    const finish = events.find((event) => event.ph === 'E');
    assert(
      complete || (start && finish && finish.ts >= start.ts),
      `Existing telemetry measured ${operation}`,
    );
  }
  stage = 'workspace-auto-rename-opt-out';
  const optedOutDirectory = path.join(directory, 'auto-rename-off');
  await mkdir(optedOutDirectory);
  const optedOut = await host.api.workspaces.open(optedOutDirectory);
  await optedOut.setMetadata({ 'ltcook.autoRename': false });
  const nativePi = { config: { provider: 'pi/fixture/test' }, env: environment };
  const draftPrompt = 'Draft prompt in the workspace with naming off';
  const optedOutDraft = await optedOut.agents.create({
    ...nativePi,
    prompt: draftPrompt,
    clientMessageId: randomUUID(),
  });
  assert.equal((await optedOutDraft.refresh())?.agent.title, null);
  const optedOutExisting = await optedOut.agents.create(nativePi);
  const existingPrompt = 'First prompt to the untitled tab with naming off';
  await optedOutExisting.send(existingPrompt, { clientMessageId: randomUUID() });
  assert.equal((await optedOutExisting.refresh())?.agent.title, null);
  assert.deepEqual(
    await host.workspaceNaming.pending(optedOut.id, new AbortController().signal),
    [],
  );
  const optOutDeadline = Date.now() + 10_000;
  while (Date.now() < optOutDeadline) {
    const agents = await Promise.all([optedOutDraft.refresh(), optedOutExisting.refresh()]);
    if (agents.every((result) => result?.agent.status === 'idle')) break;
    await Bun.sleep(50);
  }

  stage = 'native-bughunter-tab';
  const fixtureIssueUrl = 'https://github.com/example/ltcook-fixture/issues/42';
  const scan = new BugScanService({
    logPath: path.join(directory, 'bughunter.events.jsonl'),
    scopeFor: () => workspace,
    resolveSource: async () => undefined,
    investigate: async () => ({ findings: [] }),
    load: () => ({
      cursor: null,
      pending: [],
      hunts: [
        {
          id: 'browser-fixture-hunt',
          scope: workspace,
          createdAt: Date.now(),
          automatic: true,
          status: 'completed',
          groups: [{ id: 'browser-group', component: 'repository-index', evidence: [] }],
          findings: [
            {
              groupIds: ['browser-group'],
              confidence: 'demonstrated',
              violatedExpectation: 'Fixture indexing completes.',
              mechanism: 'A held fixture lease blocks refresh.',
              cause: 'Fixture lease remains held after a refresh error.',
              contributingConditions: [],
              evidence: ['Replayed fixture checkout.'],
              technicalDebt: [],
            },
          ],
          checkpoints: {},
          elapsedMs: 100,
        },
      ],
    }),
    save: () => undefined,
  });
  const stopInvestigation = new AbortController();
  environment.LTCOOK_MODEL_MEDIUM = 'fixture/bughunter';
  api.setBugScan(
    scan,
    workspace,
    true,
    (scope, hunts) => runtime!.bugHunterConversations(scope, hunts),
    'dev',
    () => [
      {
        draft: { id: 'browser-fixture-hunt:1', title: 'Fixture issue', body: 'Fixture body' },
        status: 'published',
        url: fixtureIssueUrl,
      },
    ],
  );
  api.setBugFixSetupBlocker('A Git filter blocks fixture setup.');
  api.setBugHunterModelGate(
    (sessionId, agentId) =>
      runtime?.bugHunterModelScope(sessionId, agentId)?.huntId === 'browser-fixture-hunt',
  );
  const investigation = runtime!
    .investigateBugScan({
      workspaceRoot: workspace,
      huntId: 'browser-fixture-hunt',
      requestId: 'browser-fixture-hunt:coordinator',
      role: 'coordinator',
      brief: bugHunterPrompt,
      evidence: { component: 'repository-index' },
      signal: stopInvestigation.signal,
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  try {
    const openServices = async () => {
      const current = await browser('snapshot');
      if (!current.includes('button "Services"')) await clickButton('Open menu');
      await clickButton('Services');
    };
    await openActivityPanel();
    assert.equal(
      (await browser('get', 'count', `${activitySidebar} [aria-label="Open BugHunter"]`)).trim(),
      '0',
      'Activity omits the installation-wide BugHunter entry',
    );
    await openServices();
    await browser('click', `${servicesGroup} [aria-label="Open BugHunter"]`);
    await browser('wait', '[aria-label="Run BugScan"]');
    await browser('wait', '--text', 'Fixture lease remains held after a refresh error.');
    await browser('wait', '--text', 'A Git filter blocks fixture setup.');
    const issueButton = '[aria-label="Open GitHub issue"]';
    await browser('wait', issueButton);
    await browser(
      'eval',
      `(() => {
        const originalOpen = window.open;
        window.open = (url) => {
          window.open = originalOpen;
          window.__ltcookOpenedIssue = String(url);
          return null;
        };
      })()`,
    );
    await browser('click', issueButton);
    await browser(
      'wait',
      '--fn',
      `window.__ltcookOpenedIssue === ${JSON.stringify(fixtureIssueUrl)}`,
    );
    assert((await browser('snapshot')).includes('repository-index'));
    await browser('wait', '--text', bugHunterPrompt);
    bugHunterReply.resolve();
    await browser('wait', '--text', bugHunterResponse);
    stopInvestigation.abort();
    assert.equal(await investigation, stopInvestigation.signal.reason);
    await browser('wait', '--text', 'Chat ended');
    assert((await browser('snapshot')).includes(bugHunterResponse));
  } finally {
    bugHunterReply.resolve();
    stopInvestigation.abort();
    await investigation;
    await scan.close();
    environment.LTCOOK_MODEL_MEDIUM = 'fixture/test';
  }

  stage = 'native-catalog-comparison';
  await browser('set', 'viewport', '1440', '1000');
  await browser('wait', '--fn', 'window.innerWidth === 1440');
  const [minimalLeaderCatalog, minimalAdjutantCatalog, fullLeaderCatalog] = await Promise.all(
    [mobileSession.id, adjutantId, cleanupSession.id].map((agentId) =>
      catalog.snapshot({ kind: 'agent', agentId }),
    ),
  );
  assert.equal(minimalLeaderCatalog?.session?.role, 'leader');
  assert.equal(minimalAdjutantCatalog?.session?.role, 'adjutant');
  assert.equal(minimalAdjutantCatalog?.session?.teamId, minimalLeaderCatalog?.session?.teamId);
  assert(fullLeaderCatalog?.session?.teamId);
  assert.notEqual(fullLeaderCatalog.session.teamId, minimalLeaderCatalog?.session?.teamId);
  const modelCallsBeforeComparison = modelCalls + catalogCodexCalls;
  if (!(await browser('snapshot')).includes('button "Catalog"')) await clickButton('Open menu');
  await clickButton('Catalog');
  await browser('wait', '--text', 'Compare agents');
  await clickButton('Compare agents');
  await browser('wait', '--text', 'Compare agent snapshots');
  await browser('set', 'viewport', '390', '844');
  await browser('wait', '--fn', 'window.innerWidth === 390');
  await clickButton('Back to Catalog entries');
  await browser('wait', '--text', 'Compare agents');
  await browser('set', 'viewport', '1440', '1000');
  await browser('wait', '--fn', 'window.innerWidth === 1440');
  await clickButton('Compare agents');
  await browser('wait', '--text', 'Compare agent snapshots');
  for (const agentId of [crossAgent.id, nativeCodex.id]) {
    const selector = `[data-testid="ltcook-catalog-compare-agent-${agentId}"] [role="button"]`;
    await browser('click', await visibleCatalog(selector));
  }
  await browser(
    'click',
    await visibleCatalog('[data-testid="ltcook-catalog-compare-capture"] [role="button"]'),
  );
  await browser('wait', '--text', 'Harness · codex');
  await browser('wait', '--text', 'Harness · pi');
  const codexCoverage = `[data-testid="ltcook-catalog-comparison-coverage-${nativeCodex.id}-instructions"] [role="button"]`;
  await browser('click', await visibleCatalog(codexCoverage));
  await browser('wait', '--text', 'Effective Codex instructions');
  await visibleCatalog('[data-testid="ltcook-catalog-comparison-filter"] [role="button"]');
  await browser('find', 'role', 'button', 'click', '--name', 'Comparison entries:');
  await browser('find', 'role', 'menuitem', 'click', '--name', 'Shared entries', '--exact');
  const sharedEntry = `[data-testid="ltcook-catalog-comparison-entry-${nativeCodex.id}-${agentCatalogEntry.id}"] [role="button"]`;
  await browser('click', await visibleCatalog(sharedEntry));
  await browser('wait', '--text', `ID · ${agentCatalogEntry.id}`);
  await browser('wait', '--text', catalogSourceText.trim());
  assert.equal(modelCalls + catalogCodexCalls, modelCallsBeforeComparison);
  assert.equal(
    catalogMcpContacts,
    0,
    'Comparing inventories does not contact the configured MCP server',
  );

  stage = 'native-catalog-session-audit';
  const sessionAuditSource = path.join(workerWorkspace, 'AGENTS.md');
  await writeFile(sessionAuditSource, catalogSourceText + 'Use skill `missing-fixture-skill`.\n');
  await browser('open', crossAgentActivityUrl);
  await waitForComposer(crossAgentTitle);
  await openActivityPanel();
  const workbenchCatalogAction = `${explorer} [aria-label="Open Catalog · Workspace Instructions"]`;
  if (!(await browser('snapshot')).includes('Open Catalog · Workspace Instructions'))
    await clickActivity(activityAuditCard);
  await browser('wait', workbenchCatalogAction);
  await browser('find', 'role', 'button', 'click', '--name', 'Audit scope:');
  await browser(
    'find',
    'role',
    'menuitem',
    'click',
    '--name',
    `Selected session · ${crossAgent.id}`,
    '--exact',
  );
  await browser('wait', '--text', `Session-specific Instruction Audit · Agent ${crossAgent.id}.`);
  assert.equal((await browser('get', 'count', activityContinuous)).trim(), '0');
  await browser('wait', `[aria-label="Open Catalog · Agent ${crossAgent.id} · Instructions"]`);
  const requestsBeforeSessionAudit = auditRequests.length;
  await clickActivity(activityAuditRun);
  await clickButton('Run local static checks');
  const latestSessionReport = `${explorer} [aria-label="Open latest audit report"]`;
  await browser('wait', latestSessionReport);
  assert.equal(
    auditRequests.length,
    requestsBeforeSessionAudit,
    'Static session Audit contacts no model',
  );
  const sessionScope = { workspaceId: differentWorkspace.id, agentId: crossAgent.id };
  const evaluatedSession = await instructionAudit.command({ action: 'status', ...sessionScope });
  assert(evaluatedSession.latestReport);
  const sessionReport = await instructionAudit.report(
    sessionScope.workspaceId,
    evaluatedSession.latestReport.id,
    sessionScope.agentId,
  );
  assert.equal(sessionReport?.catalog?.scope.kind, 'agent');
  assert.equal(
    sessionReport?.catalog?.session?.nativeSessionId,
    agentCatalog.session?.nativeSessionId,
  );
  assert.equal(sessionReport?.catalog?.session?.checkoutId, agentCatalog.session?.checkoutId);
  const skillFinding = sessionReport?.findings.find(
    ({ category, explanation }) =>
      category === 'unavailable-skills' && explanation.includes('missing-fixture-skill'),
  );
  assert.equal(
    skillFinding?.confidence,
    'potential',
    'Incomplete skill coverage cannot confirm absence',
  );
  const skillEvidence = skillFinding?.sources.find(
    ({ catalogEntryId }) => catalogEntryId === agentCatalogEntry.id,
  );
  assert(skillEvidence, 'The missing-skill finding links to the analyzed checkout file');
  const historicalCatalog = sessionReport?.catalog;
  assert(historicalCatalog, 'Audit records the exact evaluated inventory');

  await clickActivity(latestSessionReport);
  await browser('wait', '--text', 'Instruction Audit report');
  await writeFile(
    sessionAuditSource,
    catalogSourceText + 'The fixture source changed after Audit.\n',
  );
  await browser('wait', `[data-testid="ltcook-instruction-audit-catalog-${historicalCatalog.id}"]`);
  await clickButton(`Inspect Catalog entry ${skillEvidence.label}`);
  await browser('wait', '--text', `Snapshot ${historicalCatalog.id}`);
  await browser('wait', '--text', `ID · ${agentCatalogEntry.id}`);
  await browser('wait', '--text', 'The current source differs from the captured document.');
  await writeFile(sessionAuditSource, catalogSourceText);

  stage = 'native-idle-restart';
  const rejected = await fetch(`http://${host.listen}/api/ltcook/idle-restart`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'status' }),
  });
  assert.equal(rejected.status, 403);
  const reservation = await reserveIdleRestart();
  assert.equal(reservation.status, 'reserved');
  const priorModelCalls = modelCalls;
  try {
    await assert.rejects(
      host.api.agents.ref(mobileSession.id).send('Prompt blocked by idle restart'),
      /reserved for LTCook maintenance/,
    );
    assert.equal(modelCalls, priorModelCalls);
  } finally {
    await reservation.release();
  }
  const committed = await reserveIdleRestart();
  assert.equal(committed.status, 'reserved');
  await memory.close();
  memory = undefined;
  assert.deepEqual(await committed.commit(), { status: 'committed' });
  const shutdownDeadline = Date.now() + 10_000;
  while ((await readDaemonInstance(paseoHome)) && Date.now() < shutdownDeadline) {
    await Bun.sleep(100);
  }
  assert.equal(await readDaemonInstance(paseoHome), null);
  console.log(
    JSON.stringify({
      result: 'passed',
      desktop: 'new-workspace Team selection and native chat',
      mobile: 'draft Team selection and native chat',
      teamsBrowser: 'reuse and New Session',
      childNavigation: 'native subagent track and contextual panel',
      panels: 'Activity Explorer, Team hierarchy, Task Board, Diagnostics',
      workflow: 'native phase and Pass status, local documents, and durable PR fallback',
      temporaryArchive: 'Activity archive action on an owned packaged Team member',
      bugHunter: 'Activity entry, confirmed finding, and live native reply',
      conversationRecords: 'recorded conversation actions and measured handoff',
      catalog: 'passive inventory, real Pi and Codex identities, and retained comparison',
      telemetry: 'existing Perfetto timings exported',
      idleRestart: 'busy refusal, admission freeze, release and graceful shutdown',
      modelCalls,
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      failedStage: stage,
      snapshot: await browser('snapshot').catch(() => 'Browser unavailable'),
      console: await browser('console').catch(() => 'Console unavailable'),
      pageErrors: await browser('errors').catch(() => 'Page errors unavailable'),
      touchEvents: await browser('eval', 'window.__ltcookTouchEvents ?? []').catch(
        () => 'Touch events unavailable',
      ),
    }),
  );
  throw error;
} finally {
  firstReply.resolve();
  workflowHandoff.resolve();
  workflowVerification.resolve();
  await browser('close').catch(() => undefined);
  await memory?.close();
  await cleanupMemory?.close();
  await services?.close();
  await instructionAudit?.close();
  await host?.close();
  await runtime?.close();
  await evals.close();
  await api.close();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
}
