import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

const unavailable = 'LTCook could not establish safe managed Codex permissions.';
const modeIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const sensitiveEnvironment = [
  'LTCOOK_API_TOKEN',
  'LTCOOK_RUNTIME_USER_TOKEN',
  'LTCOOK_PASEO_PASSWORD',
  'LTCOOK_SHELL_PROVENANCE',
];

const disabledFeatures = [
  'goals',
  'hooks',
  'plugins',
  'apps',
  'browser_use',
  'computer_use',
  'js_repl',
  'code_mode_only',
  'multi_agent',
  'multi_agent_v2',
  'shell_snapshot',
  'request_permissions_tool',
  'use_legacy_landlock',
];

function isWithin(root, target) {
  const path = relative(root, target);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export async function readWorkflowPolicy(nativeAgentId, workspaceRoot, operation, admission) {
  if (!nativeAgentId) return null;
  const endpoint = process.env.LTCOOK_RUNTIME_API_URL;
  const token = process.env.LTCOOK_RUNTIME_USER_TOKEN;
  if (!endpoint || !token) throw new Error(unavailable);
  const url = new URL('/v1/workflow/native-policy', endpoint);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname))
    throw new Error(unavailable);
  const result = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ nativeAgentId, workspaceRoot, operation, admission }),
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  }).catch((error) => {
    throw new Error(unavailable, { cause: error });
  });
  const policy = await result.json().catch(() => undefined);
  if (!result.ok) throw new Error(typeof policy?.error === 'string' ? policy.error : unavailable);
  if (policy?.managed === false) return null;
  if (
    policy?.managed !== true ||
    typeof policy.sessionId !== 'string' ||
    !policy.sessionId ||
    typeof policy.mode !== 'string' ||
    !modeIdPattern.test(policy.mode) ||
    !Number.isSafeInteger(policy.revision) ||
    policy.revision < 0 ||
    !isAbsolute(workspaceRoot) ||
    policy.workspaceRoot !== realpathSync(workspaceRoot) ||
    !['read-only', 'checkout-write', 'full-access'].includes(policy.access?.kind) ||
    typeof policy.accessKey !== 'string' ||
    typeof policy.reason !== 'string' ||
    typeof policy.guidance !== 'string'
  ) {
    throw new Error(unavailable);
  }
  const workspace = statSync(policy.workspaceRoot, { bigint: true });
  if (!workspace.isDirectory() || policy.workspaceIdentity !== `${workspace.dev}:${workspace.ino}`)
    throw new Error('The managed Codex checkout changed before execution.');
  return policy;
}

// Called by the pinned daemon after its normal version and path checks.
export async function writeManagedWorkflowFile(file, content, expectedDigest, expectedRevision) {
  if (
    !/(?:^|\/)(?:DESIGN|PLAN|GOAL|TODO)\.md$|\/documents\/(?:designs|plans)\/[^/]+\.md$/i.test(file)
  )
    return null;
  const endpoint = process.env.LTCOOK_RUNTIME_API_URL;
  const token = process.env.LTCOOK_RUNTIME_USER_TOKEN;
  if (!endpoint && !token) return null;
  const url = new URL('/v1/workflow/editor', endpoint);
  if (!token || url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname))
    throw new Error('Managed document editing is unavailable.');
  // A legacy edit without an exact native revision can only check for a managed binding.
  const action = expectedRevision && expectedDigest ? 'write' : 'status';
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      action,
      file,
      expectedDigest,
      markdown: content,
      expectedNativeRevision: expectedRevision,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
  });
  const result = await response.json();
  if (response.ok && result.kind === 'ordinary') return null;
  if (response.ok && action === 'write' && ['written', 'conflict'].includes(result.kind))
    return result.kind;
  throw new Error(
    result.reason ?? result.error ?? 'Managed document saves require an exact native revision.',
  );
}

export function codexEnvironment(environment) {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => !sensitiveEnvironment.includes(name)),
  );
}

export function managedCodexLaunch(launchPrefix, policy) {
  if (process.platform !== 'linux' || launchPrefix.args.length || !isAbsolute(launchPrefix.command))
    throw new Error('Managed Codex requires a directly executable native Linux Codex binary.');
  const executable = realpathSync(launchPrefix.command);
  if (!statSync(executable).isFile() || isWithin(policy.workspaceRoot, executable))
    throw new Error('Managed Codex requires a native Codex binary outside the assigned workspace.');
  const id = `ltcook-${randomUUID()}`;
  const profile = { read: `${id}-read`, write: `${id}-write`, chat: ':danger-full-access' };
  const args = [
    ...disabledFeatures.flatMap((feature) => ['--disable', feature]),
    '--enable',
    'code_mode',
    '-c',
    'allow_login_shell=false',
    '-c',
    'shell_environment_policy.inherit="none"',
    '-c',
    'default_permissions=":read-only"',
  ];
  for (const key of [
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'TERM',
    'LANG',
    'TMPDIR',
    'VIRTUAL_ENV',
    'CONDA_PREFIX',
    'UV_PROJECT_ENVIRONMENT',
    'PYTHONPATH',
    'NODE_PATH',
    'JAVA_HOME',
    'GOPATH',
    'CARGO_HOME',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
  ]) {
    const value = process.env[key];
    if (value) args.push('-c', `shell_environment_policy.set.${key}=${JSON.stringify(value)}`);
  }
  for (const [access, name] of [
    ['read', profile.read],
    ['write', profile.write],
  ]) {
    args.push(
      '-c',
      `permissions.${name}.filesystem={ ":minimal" = "read", ":workspace_roots" = "${access}", ${JSON.stringify(executable)} = "read" }`,
      '-c',
      `permissions.${name}.network.enabled=false`,
    );
  }
  return { args, profile };
}

export function managedCodexConfig(initialized, { config, layers }) {
  const version =
    typeof initialized?.userAgent === 'string'
      ? initialized.userAgent.match(/^[^/]+\/(\d+)\.(\d+)\.(\d+)\b/)
      : null;
  if (
    !version ||
    (Number(version[1]) === 0 && Number(version[2]) < 171) ||
    !config ||
    !Array.isArray(layers) ||
    disabledFeatures.some((name) => config.features?.[name] === true) ||
    (config.default_permissions &&
      ![':workspace', ':read-only', ':danger-full-access'].includes(config.default_permissions))
  ) {
    throw new Error(
      'Managed Codex requires a compatible Codex version and a supported host permission profile.',
    );
  }
  const configuredDefaults = layers
    .filter(({ name, disabledReason }) => name?.type !== 'sessionFlags' && !disabledReason)
    .map(({ config }) => config?.default_permissions)
    .filter(Boolean);
  if (
    configuredDefaults.some(
      (value) => ![':workspace', ':read-only', ':danger-full-access'].includes(value),
    )
  )
    throw new Error('Managed Codex requires a supported host permission profile.');
  return {
    sandbox_mode: config.sandbox_mode,
    forceReadOnly: configuredDefaults.includes(':read-only'),
  };
}

function sameBinding(open, current) {
  return (
    open?.sessionId === current?.sessionId &&
    open?.workspaceRoot === current?.workspaceRoot &&
    open?.workspaceIdentity === current?.workspaceIdentity
  );
}

function samePolicy(previous, current) {
  return (
    sameBinding(previous, current) &&
    previous?.revision === current?.revision &&
    previous?.mode === current?.mode &&
    previous?.accessKey === current?.accessKey &&
    previous?.guidance === current?.guidance
  );
}

export async function codexSessionPolicy(session, operation, admission) {
  const policy = await readWorkflowPolicy(
    session.agentId,
    session.config.cwd,
    operation,
    admission,
  );
  if (!sameBinding(session.ltcookLaunchPolicy, policy))
    throw new Error('Reopen the Codex conversation to apply its current LTCook binding.');
  return policy;
}

export function codexReadOnlyConfigured(session) {
  const setup = session.ltcookHostConfig;
  return (
    session.providerOptions.sandbox_mode === 'read-only' ||
    setup?.sandbox_mode === 'read-only' ||
    setup?.forceReadOnly === true
  );
}

function codexReadOnly(session) {
  return session.currentMode === 'read-only' || codexReadOnlyConfigured(session);
}

function hostMcpAllowed(session, policy) {
  return (
    (policy.mode === 'no-mode' || policy.mode === 'chat') &&
    policy.access.kind === 'full-access' &&
    !codexReadOnly(session)
  );
}

export async function prepareManagedCodexMcp(session) {
  const thread = session.ltcookMcpThread;
  if (!thread) return;
  const policy = await codexSessionPolicy(session, 'turn');
  if (!policy || thread.allowHostMcp === hostMcpAllowed(session, policy)) return;
  // > A loaded Codex thread can ignore new configuration overrides on resume.
  await session.waitForInterruptedTurnCleanup();
  await disposeMcpThread(session);
  await session.connect();
}

async function disposeMcpThread(session) {
  const thread = session.ltcookMcpThread;
  await session.disposeClient();
  // > Codex does not save a new thread before its first turn. Only discard a
  // > thread created here when no prompt was sent to it.
  if (thread?.unused && session.currentThreadId === thread.id && !session.savedCurrentThreadId()) {
    session.currentThreadId = null;
    session.cachedRuntimeInfo = null;
  }
}

const mcpUnverified =
  'LTCook could not verify MCP isolation for this Codex turn. Reopen the conversation and retry.';

async function hostMcpConfig(request, cwd) {
  const { config } = (await request('config/read', { cwd }, 5_000).catch(() => undefined)) ?? {};
  if (!config || typeof config !== 'object') throw new Error(mcpUnverified);
  return Object.entries(config.mcp_servers ?? {});
}

async function verifyRestrictedMcp(request, session, thread) {
  const servers = await hostMcpConfig(request, session.config.cwd);
  if (
    servers.some(
      ([name, server]) =>
        (name === 'ltcook_workspace' && session.ltcookWorkspaceMcp) ||
        (server?.enabled !== false && !thread.hostServers.includes(name)),
    )
  )
    throw new Error(mcpUnverified);
  const status = await request(
    'mcpServerStatus/list',
    {
      threadId: thread.id,
      detail: 'toolsAndAuthOnly',
    },
    5_000,
  ).catch(() => undefined);
  if (
    !Array.isArray(status?.data) ||
    status.nextCursor !== null ||
    status.data.some(
      (server) =>
        typeof server?.name !== 'string' ||
        (server.runtimeStatus !== 'disabled' &&
          !(
            server.name === 'ltcook_workspace' &&
            server.environmentId == null &&
            session.ltcookWorkspaceMcp
          )),
    )
  )
    throw new Error(mcpUnverified);
}

function managedTurnParams(session, policy, params, profile, method, disabledServers = {}) {
  const turn = method === 'turn/start';
  if (policy.access.kind === 'checkout-write' && codexReadOnly(session) && turn) {
    throw new Error('The active Codex permissions do not authorize workspace writes.');
  }
  const { config, ...remaining } = params;
  delete remaining.sandbox;
  delete remaining.sandboxPolicy;
  const developerInstructions = [
    params.developerInstructions,
    policy.guidance,
    policy.documentEdits?.text,
    policy.questionAnswers?.text,
  ]
    .filter(Boolean)
    .join('\n\n');
  const workspaceTools = config?.mcp_servers?.ltcook_workspace;
  const scopedReadApproval = workspaceTools?.default_tools_approval_mode ?? 'approve';
  const safeConfig = {
    ...(config?.model_provider && { model_provider: config.model_provider }),
    ...(config?.model_providers && { model_providers: config.model_providers }),
    ...(config?.web_search && { web_search: config.web_search }),
    ...((Object.keys(disabledServers).length || session.ltcookWorkspaceMcp) && {
      mcp_servers: {
        ...disabledServers,
        ...(session.ltcookWorkspaceMcp && {
          ltcook_workspace: {
            ...session.ltcookWorkspaceMcp,
            enabled_tools: workspaceTools?.enabled_tools,
            default_tools_approval_mode: workspaceTools?.default_tools_approval_mode,
            tools: {
              ...workspaceTools?.tools,
              ltcook_ried: {
                approval_mode: scopedReadApproval,
                ...workspaceTools?.tools?.ltcook_ried,
              },
              ltcook_explore_file: {
                approval_mode: scopedReadApproval,
                ...workspaceTools?.tools?.ltcook_explore_file,
              },
              ltcook_team: { approval_mode: 'approve' },
              ltcook_workflow_document_write: { approval_mode: 'approve' },
              ltcook_deliver: { approval_mode: 'approve' },
            },
          },
        }),
      },
    }),
  };
  const localEnvironment = {
    environmentId: 'local',
    cwd: policy.workspaceRoot,
    runtimeWorkspaceRoots: [policy.workspaceRoot],
  };
  return {
    ...remaining,
    ...(turn
      ? {
          collaborationMode: {
            mode: 'default',
            settings: {
              model: session.config.model,
              reasoning_effort: session.config.thinkingOptionId ?? null,
              developer_instructions: developerInstructions,
            },
          },
        }
      : { config: safeConfig }),
    ...(method !== 'thread/resume' && { environments: [localEnvironment] }),
    cwd: policy.workspaceRoot,
    runtimeWorkspaceRoots: [policy.workspaceRoot],
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    permissions: profile,
    developerInstructions,
  };
}

const forbiddenManagedRequests = new Set([
  'thread/compact/start',
  'thread/fork',
  'thread/rollback',
]);
const turnRequests = new Set([
  'thread/start',
  'thread/resume',
  'turn/start',
  'turn/steer',
  ...forbiddenManagedRequests,
]);

export function guardCodexRequests(session, client) {
  const request = client.request.bind(client);
  let activePolicy;
  let scopedThreadId;
  let admittedTurn;
  session.ltcookMcpThread = undefined;
  if (session.ltcookLaunchPolicy) {
    session.ltcookBeforeNotification = async (method, params) => {
      const turn = admittedTurn;
      if (
        !turn ||
        method !== 'turn/completed' ||
        params?.threadId !== scopedThreadId ||
        typeof params.turn?.id !== 'string' ||
        params.turn.id !== (await turn.nativeId)
      )
        return;
      try {
        if (turn.receipt && params.turn.status === 'completed')
          await codexSessionPolicy(session, 'turn', {
            action: 'acknowledge-documents',
            id: turn.id,
            receipt: turn.receipt,
          }).catch(() => undefined);
        if (turn.questionsReceipt && params.turn.status === 'completed')
          await codexSessionPolicy(session, 'turn', {
            action: 'acknowledge-questions',
            id: turn.id,
            receipt: turn.questionsReceipt,
          }).catch(() => undefined);
        // > A completed model turn can leave native commands running with its permissions.
        const terminals = await request(
          'thread/backgroundTerminals/list',
          { threadId: scopedThreadId },
          5_000,
        ).catch(() => undefined);
        if (
          !Array.isArray(terminals?.data) ||
          terminals.data.length > 0 ||
          terminals.nextCursor !== null
        )
          await session.disposeClient();
        await codexSessionPolicy(session, 'turn', { action: 'settle', id: turn.id });
      } catch {
        // > A confirmed process exit also releases the lease when Core or the probe is unavailable.
        await session.disposeClient().catch(() => undefined);
      }
      if (admittedTurn === turn) admittedTurn = undefined;
    };
  }
  client.request = async (method, params, timeout) => {
    const alternative =
      method.startsWith('thread/goal/') ||
      method.startsWith('command/exec') ||
      method === 'thread/settings/update' ||
      method === 'turn/settings/update' ||
      (method.startsWith('config/') && method !== 'config/read') ||
      method === 'thread/shellCommand';
    if (!turnRequests.has(method) && !alternative) return request(method, params, timeout);
    let policy = await codexSessionPolicy(
      session,
      method === 'thread/start' ? 'create' : method === 'thread/resume' ? 'resume' : 'turn',
    );
    if (!policy) return request(method, params, timeout);
    if (alternative || forbiddenManagedRequests.has(method))
      throw new Error('This Codex shortcut is unavailable in a managed LTCook conversation.');
    if (method.startsWith('turn/') && (!scopedThreadId || params.threadId !== scopedThreadId))
      throw new Error('The active Codex thread has no verified LTCook permission profile.');
    if (method === 'turn/steer') {
      if (!samePolicy(activePolicy, policy))
        throw new Error('Start a fresh Codex turn to apply the current LTCook policy.');
      return request(method, params, timeout);
    }
    const turn = method === 'turn/start';
    // > Core issues a read-only setup grant for start and resume. Resolve MCP
    // > availability from the bound agent's execution grant.
    const executionPolicy = turn ? policy : await codexSessionPolicy(session, 'turn');
    const allowHostMcp = hostMcpAllowed(session, executionPolicy);
    let resolveNativeId;
    let profileKind = 'read';
    if (turn) {
      const thread = session.ltcookMcpThread;
      try {
        if (thread?.allowHostMcp !== allowHostMcp) throw new Error(mcpUnverified);
        if (!allowHostMcp) await verifyRestrictedMcp(request, session, thread);
      } catch (error) {
        await disposeMcpThread(session);
        throw error;
      }
      const id = randomUUID();
      try {
        policy = await codexSessionPolicy(session, 'turn', {
          action: 'admit',
          id,
          pid: client.child.pid,
          revision: policy.revision,
          workspaceIdentity: policy.workspaceIdentity,
          accessKey: policy.accessKey,
          purpose: 'prompt',
        });
        if (allowHostMcp !== hostMcpAllowed(session, policy)) throw new Error(mcpUnverified);
      } catch (error) {
        // > A lost admission response can leave the checkout reserved.
        await disposeMcpThread(session);
        throw error;
      }
      const nativeId = new Promise((resolve) => {
        resolveNativeId = resolve;
      });
      admittedTurn = {
        id,
        nativeId,
        receipt: policy.documentEdits?.receipt,
        questionsReceipt: policy.questionAnswers?.receipt,
      };
      if (policy.access.kind !== 'read-only' && !codexReadOnly(session))
        profileKind = policy.access.kind === 'full-access' ? 'chat' : 'write';
    }
    if (turn) {
      activePolicy = policy;
      try {
        const profile = session.ltcookPermissionProfiles?.[profileKind];
        if (!profile) throw new Error(unavailable);
        const input = managedTurnParams(session, policy, params, profile, method);
        session.ltcookMcpThread.unused = false;
        const result = await request(method, input, timeout);
        if (resolveNativeId) {
          if (typeof result?.turn?.id !== 'string') throw new Error(unavailable);
          resolveNativeId(result.turn.id);
        }
        session.ltcookCodexPermissionRequest = {
          policy: input.approvalPolicy,
          reviewer: input.approvalsReviewer,
          profile,
        };
        session.cachedRuntimeInfo = null;
        return result;
      } catch (error) {
        resolveNativeId?.(undefined);
        activePolicy = undefined;
        // A missing acknowledgement can leave a turn running with sticky permissions.
        await disposeMcpThread(session);
        throw error;
      }
    }
    const profile = session.ltcookPermissionProfiles?.read;
    if (!profile) throw new Error(unavailable);
    const hostServers = (await hostMcpConfig(request, policy.workspaceRoot)).map(([name]) => name);
    if (hostServers.includes('ltcook_workspace') && session.ltcookWorkspaceMcp)
      throw new Error('The Codex host config uses the reserved MCP server name ltcook_workspace.');
    const disabledServers = allowHostMcp
      ? {}
      : Object.fromEntries(hostServers.map((name) => [name, { enabled: false }]));
    const input = managedTurnParams(session, policy, params, profile, method, disabledServers);
    const result = await request(method, input, timeout);
    if (
      typeof result?.thread?.id !== 'string' ||
      (method === 'thread/resume' && result.thread.id !== params.threadId) ||
      result.activePermissionProfile?.id !== profile ||
      result.approvalPolicy !== 'never' ||
      result.cwd !== policy.workspaceRoot ||
      result.runtimeWorkspaceRoots?.length !== 1 ||
      result.runtimeWorkspaceRoots[0] !== policy.workspaceRoot
    ) {
      await session.disposeClient();
      throw new Error(unavailable);
    }
    scopedThreadId = result.thread.id;
    session.ltcookMcpThread = {
      id: scopedThreadId,
      allowHostMcp,
      hostServers,
      unused: method === 'thread/start',
    };
    session.ltcookCodexPermissionObservation = {
      source: method === 'thread/resume' ? 'resume' : 'start',
      policy: result.approvalPolicy,
      reviewer: result.approvalsReviewer,
      sandbox: result.sandbox?.type,
      profile: result.activePermissionProfile.id,
      parentProfile: result.activePermissionProfile.extends ?? undefined,
    };
    session.ltcookCodexPermissionRequest = undefined;
    session.cachedRuntimeInfo = null;
    return result;
  };
}
