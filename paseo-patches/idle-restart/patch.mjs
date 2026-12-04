// @getpaseo/server 0.16.0-beta.2, upstream 23bae61535542a45ade7196a7b3c152705f16de3.
// Each edit applies to the published ESM after exact content verification.

function replaceOnce(source, anchor, replacement) {
  const start = source.indexOf(anchor);
  if (start === -1 || start !== source.lastIndexOf(anchor)) {
    throw new Error(`Unexpected Paseo idle restart patch anchor: ${anchor}`);
  }
  return source.slice(0, start) + replacement + source.slice(start + anchor.length);
}

function addAtOpening(source, declaration, code) {
  const opening = `${declaration} {\n`;
  return replaceOnce(source, opening, opening + code + '\n');
}

function trackAsyncBody(source, declaration, guard = '', admissionAgent) {
  const indent = declaration.match(/^ */)[0];
  const opening = `${declaration} {\n`;
  const openingAt = source.indexOf(opening);
  const start = openingAt + opening.length;
  const end = source.indexOf(`\n${indent}}\n`, start);
  if (openingAt === -1 || end === -1) {
    throw new Error(`Unexpected Paseo idle restart patch body: ${declaration}`);
  }
  const body = source.slice(start, end);
  const wrapper = admissionAgent
    ? `idleRestart.run(() => teamTransitions.run(${admissionAgent}, async () => {`
    : 'idleRestart.run(async () => {';
  const endWrapper = admissionAgent ? '}));' : '});';
  return replaceOnce(
    source,
    opening + body + `\n${indent}}\n`,
    opening +
      guard +
      `${indent}    return ${wrapper}\n` +
      body +
      `\n${indent}    ${endWrapper}\n${indent}}\n`,
  );
}

function importGate(source, gateUrl) {
  return `import { idleRestart, teamTransitions } from ${JSON.stringify(gateUrl)};\n${source}`;
}

function importNaming(
  source,
  { gateUrl, namingUrl = new URL('./workspace-naming.mjs', gateUrl).href },
) {
  return `import { workspaceNaming, configureWorkspaceNaming, workspaceNamingPath, workspaceNamingMetadata, workspacePreference, manualWorkspaceTitle, agentTitleMetadata, withoutNamingMetadata, workspaceCreationMetadata } from ${JSON.stringify(namingUrl)};
${source}`;
}

function importDiagnostics(source, options) {
  const diagnosticsUrl =
    options.diagnosticsUrl ??
    new URL(
      '../../runtime/src/paseo-plugin/shared/paseo-diagnostic-forwarding.mjs',
      options.gateUrl,
    ).href;
  return `import { paseoDaemonDiagnostics } from ${JSON.stringify(diagnosticsUrl)};
${source}`;
}

function patchCodex(source, options) {
  for (const [declaration, cwd, operation] of [
    [
      '        const sessionConfig = { ...config, provider: CODEX_PROVIDER };',
      'sessionConfig.cwd',
      'create',
    ],
    [
      '            cwd: overrides?.cwd ?? storedConfig.cwd ?? process.cwd(),\n        };',
      'merged.cwd',
      'resume',
    ],
  ]) {
    const anchor = declaration + '\n        const goalsEnabled = await this.resolveGoalsEnabled();';
    const end = source.indexOf('        return session;', source.indexOf(anchor));
    if (source.indexOf(anchor) === -1 || end === -1) {
      throw new Error('Unexpected Codex session launch in LTCook policy patch');
    }
    const body = source.slice(source.indexOf(anchor), end);
    let updated = replaceOnce(
      body,
      anchor,
      `${declaration}
        const ltcookHistory = ${operation === 'resume' ? 'options?.purpose === "history"' : 'false'};
        const ltcookPolicy = ltcookHistory ? null : await readWorkflowPolicy(launchContext?.agentId, ${cwd}, "${operation}");
        if (!ltcookHistory && launchContext?.agentId && !ltcookPolicy)
            throw new Error("This Codex conversation has no managed binding. Start a new managed conversation.");
        const goalsEnabled = !ltcookHistory && !ltcookPolicy && await this.resolveGoalsEnabled();`,
    );
    updated = replaceOnce(
      updated,
      '            goalsEnabled,',
      `            goalsEnabled,
            ltcookPolicy,`,
    );
    updated = replaceOnce(
      updated,
      '        await session.connect();',
      `        session.ltcookLaunchPolicy = ltcookPolicy;
        if (ltcookPolicy) {
            session.ltcookPermissionProfiles = spawn.ltcookPermissionProfiles;
            const mcp = launchContext?.mcpServerOwners?.ltcook_workspace === "ltcook"
                ? launchContext.mcpServers?.ltcook_workspace : undefined;
            if (mcp?.type === "http") session.ltcookWorkspaceMcp = toCodexMcpConfig(mcp);
            session.setPlanMode(false);
            if (session.currentMode !== "read-only") session.currentMode = "auto";
        }
        await session.connect();`,
    );
    source = replaceOnce(source, body, updated);
  }
  source = replaceOnce(
    source,
    '        const args = [...launchPrefix.args, "app-server"];',
    `        const args = [...launchPrefix.args, "app-server"];
        const ltcookLaunch = options.ltcookPolicy ? managedCodexLaunch(launchPrefix, options.ltcookPolicy) : null;
`,
  );
  source = replaceOnce(
    source,
    `        return () => {
            this.logger.trace({
                agentId: options.agentId,
                provider: CODEX_PROVIDER,`,
    `        const spawn = () => {
            const ltcookConfig = ltcookLaunch;
            this.logger.trace({
                agentId: options.agentId,
                provider: CODEX_PROVIDER,`,
  );
  source = replaceOnce(
    source,
    '                command: launchPrefix.command,\n                args,',
    '                command: launchPrefix.command,\n                args: ltcookConfig ? [...args, ...ltcookConfig.args] : args,',
  );
  source = replaceOnce(
    source,
    `            assertChildWithPipes(child);
            return child;
        };
    }
    async startAppServer`,
    `            assertChildWithPipes(child);
            return child;
        };
        spawn.ltcookPermissionProfiles = ltcookLaunch?.profile;
        return spawn;
    }
    async startAppServer`,
  );
  source = replaceOnce(
    source,
    '                    baseEnv: options.environment,',
    '                    baseEnv: codexEnvironment(options.environment),',
  );
  source = addAtOpening(
    source,
    '    async establishConnection()',
    `        if (this.ltcookLaunchPolicy && this.client) await this.disposeClient();
        if (this.initialResumePurpose !== "history")
            await codexSessionPolicy(this, this.currentThreadId ? "resume" : "create");`,
  );
  source = replaceOnce(
    source,
    '            const slashCommand = await this.resolveSlashCommandInvocation(prompt);',
    `            if (this.ltcookLaunchPolicy) await prepareManagedCodexMcp(this);
            const slashCommand = await this.resolveSlashCommandInvocation(prompt);`,
  );
  source = replaceOnce(
    source,
    `        if (!this.currentThreadId) {
            await this.ensureThread();
        }
        const info = {`,
    `        if (!this.currentThreadId && !this.ltcookLaunchPolicy) {
            await this.ensureThread();
        }
        const info = {`,
  );
  source = replaceOnce(
    source,
    '            this.threadRollbackAvailable = codexServerHasThreadRollback(toObjectRecord(initialized)?.userAgent);',
    `            guardCodexRequests(this, client);
            if (this.ltcookLaunchPolicy) {
                this.ltcookHostConfig = managedCodexConfig(initialized, await client.request("config/read", {
                    cwd: this.config.cwd, includeLayers: true,
                }));
            }
            this.threadRollbackAvailable = codexServerHasThreadRollback(toObjectRecord(initialized)?.userAgent);`,
  );
  source = addAtOpening(
    source,
    '    async processNotification(method, params)',
    '        await this.ltcookBeforeNotification?.(method, params);',
  );
  source = addAtOpening(
    source,
    '    async setMode(modeId)',
    `        if (this.ltcookLaunchPolicy && modeId !== "read-only" && modeId !== "auto") {
            throw new Error("Managed Codex supports Full Access in Chat and Read-only.");
        }`,
  );
  source = addAtOpening(
    source,
    '    async getAvailableModes()',
    `        if (this.ltcookLaunchPolicy) {
            const readOnly = { id: "read-only", label: "Read-only", description: "Read the verified checkout." };
            return codexReadOnlyConfigured(this) ? [readOnly] : [
                readOnly,
                { id: "auto", label: "Full Access in Chat", description: "Use the host development environment in managed Chat. LTCook applies the permissions for the active Mode." },
            ];
        }`,
  );
  source = addAtOpening(
    source,
    '    async getCurrentMode()',
    `        if (this.ltcookLaunchPolicy && codexReadOnlyConfigured(this)) return "read-only";`,
  );
  source = replaceOnce(
    source,
    `            extra: this.resolvedCollaborationMode
                ? { collaborationMode: this.resolvedCollaborationMode.name }
                : undefined,`,
    `            extra: this.ltcookLaunchPolicy
                ? {
                    ...(this.resolvedCollaborationMode && { collaborationMode: this.resolvedCollaborationMode.name }),
                    ltcookCodexPermissions: {
                        observed: this.ltcookCodexPermissionObservation,
                        turnRequest: this.ltcookCodexPermissionRequest,
                    },
                }
                : this.resolvedCollaborationMode
                    ? { collaborationMode: this.resolvedCollaborationMode.name }
                    : undefined,`,
  );
  source = addAtOpening(
    source,
    '    async applyOptions(options)',
    `        if (Object.keys(options).some((name) => name !== "service_tier") &&
            await codexSessionPolicy(this, "turn")) {
            throw new Error("LTCook controls managed Codex permissions and Modes.");
        }`,
  );
  source = replaceOnce(
    source,
    '            return this.handlePlanPermissionResponse({ requestId, response, pending, pendingRequest });',
    `            if (await codexSessionPolicy(this, "turn")) {
                throw new Error("Use LTCook Plan approval for a managed Codex conversation.");
            }
            return this.handlePlanPermissionResponse({ requestId, response, pending, pendingRequest });`,
  );
  source = addAtOpening(
    source,
    '    async executeCompactCommand()',
    `        if (await codexSessionPolicy(this, "turn")) {
            return "Start a fresh turn to continue a managed LTCook conversation.";
        }`,
  );
  source = addAtOpening(
    source,
    '    async executeGoalSubcommand(subcommand)',
    `        if (await codexSessionPolicy(this, "turn")) {
            return "Use LTCook Goal Mode for this managed conversation.";
        }`,
  );
  source = addAtOpening(
    source,
    '    async revertConversation(input)',
    `        if (await codexSessionPolicy(this, "turn")) {
            throw new Error("Codex rewind is unavailable in a managed LTCook conversation.");
        }`,
  );
  const workflowPolicyUrl =
    options.workflowPolicyUrl ?? new URL('./workflow-policy.mjs', options.gateUrl).href;
  return `import { readWorkflowPolicy, codexSessionPolicy, codexEnvironment, managedCodexLaunch, managedCodexConfig, codexReadOnlyConfigured, guardCodexRequests, prepareManagedCodexMcp } from ${JSON.stringify(workflowPolicyUrl)};\n${source}`;
}

function patchAgentManager(source, options) {
  const { gateUrl } = options;
  source = addAtOpening(
    source,
    '    async createAgentInternal(config, resolvedAgentId, options)',
    `        const ltcookOpenReason = await this.requireRegistry().get(resolvedAgentId)
            ? "resume" : "create";`,
  );
  source = replaceOnce(
    source,
    '            reason: "create",\n            purpose: "interactive",',
    '            reason: ltcookOpenReason,\n            purpose: "interactive",',
  );
  source = replaceOnce(
    source,
    '        await this.deleteAgentState(resolvedAgentId);\n        const { storedConfig',
    '        if (ltcookOpenReason === "create" || !["pi", "codex"].includes(config.provider))\n            await this.deleteAgentState(resolvedAgentId);\n        const { storedConfig',
  );
  source = replaceOnce(
    source,
    '        const purpose = await resolveResumePurpose(record, resumeOptions?.purpose, mergedConfig.cwd);',
    `        let purpose = resumeOptions?.ltcookPassiveHistory
            ? "history" : await resolveResumePurpose(record, resumeOptions?.purpose, mergedConfig.cwd);
        if (purpose === "interactive" && resumeOptions?.purpose === "history" &&
            ["pi", "codex"].includes(handle.provider)) {
            // A timeline can load without an interactive binding. A prompt still upgrades via the open hook.
            const policy = await readWorkflowPolicy(resolvedAgentId, mergedConfig.cwd, "resume").catch(() => null);
            if (!policy) purpose = "history";
        }`,
  );
  source = replaceOnce(
    source,
    '        const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);\n        const createOptions = this.buildCreateSessionOptions(options);',
    `        if (launchContext.mcpServerOwners?.ltcook_workspace === "ltcook" &&
            launchContext.env.LTCOOK_WORKFLOW_FRESH_CODEX === resolvedAgentId) {
            options = { ...options, metadata: { ...options.metadata, "ltcook.workflowAgentId": resolvedAgentId } };
        }
        if (launchContext.env.LTCOOK_WORKFLOW_FRESH_PI === resolvedAgentId &&
            launchContext.env.LTCOOK_NATIVE_AGENT_ID === resolvedAgentId) {
            options = { ...options, metadata: { ...options.metadata, "ltcook.workflowAgentId": resolvedAgentId } };
        }
        delete launchContext.env.LTCOOK_WORKFLOW_FRESH_PI;
        delete launchContext.env.LTCOOK_WORKFLOW_FRESH_CODEX;
        const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
        const createOptions = this.buildCreateSessionOptions(options);`,
  );
  source = addAtOpening(
    source,
    '    resolveProviderLaunchConfig(launchConfig, launchContext)',
    `        const inspectGuidance = launchContext.mcpServerOwners?.ltcook_workspace === "ltcook"
            ? launchContext.env.LTCOOK_WORKSPACE_INSPECT_GUIDANCE
            : "";
        delete launchContext.env.LTCOOK_WORKSPACE_INSPECT_GUIDANCE;
        if (inspectGuidance) {
            launchConfig = {
                ...launchConfig,
                daemonAppendSystemPrompt: [launchConfig.daemonAppendSystemPrompt, inspectGuidance].filter(Boolean).join("\\n\\n"),
            };
        }`,
  );
  for (const declaration of [
    '    async createAgent(config, agentId, options)',
    '    createAgentFromRecord(agentId)',
    '    resumeAgentFromPersistence(handle, overrides, agentId, options, resumeOptions)',
    '    importProviderSession(input)',
    '    reloadAgentSession(agentId, overrides, options)',
    '    async reloadStalePluginSession(agentId)',
    '    streamAgent(agentId, prompt, options)',
  ]) {
    source = addAtOpening(source, declaration, '        idleRestart.assertOpen();');
  }
  source = addAtOpening(
    source,
    '    streamAgent(agentId, prompt, options)',
    `        if (teamTransitions.waitForAgent(agentId)) {
            return teamTransitions.waitThenStream(agentId, () => this.streamAgent(agentId, prompt, options));
        }`,
  );
  source = replaceOnce(
    source,
    '        return this.trackAgentRegistrationOperation(this.runLifecycleMutation(agentId, () => this.reloadAgentSessionInternal(agentId, overrides, options)));',
    '        return teamTransitions.run(agentId, () => this.trackAgentRegistrationOperation(this.runLifecycleMutation(agentId, () => this.reloadAgentSessionInternal(agentId, overrides, options))));',
  );
  source = addAtOpening(
    source,
    '    createAgentFromRecord(agentId)',
    `        const teamChange = teamTransitions.waitForAgent(agentId);
        if (teamChange) return teamChange.then(() => this.createAgentFromRecord(agentId));`,
  );
  source = addAtOpening(
    source,
    '    async createAgent(config, agentId, options)',
    `        let teamChange;
        while ((teamChange = teamTransitions.waitForAgent(agentId))) await teamChange;`,
  );
  source = addAtOpening(
    source,
    '    resumeAgentFromPersistence(handle, overrides, agentId, options, resumeOptions)',
    `        const teamChange = teamTransitions.waitForAgent(agentId);
        if (teamChange && resumeOptions?.purpose !== "history")
            return teamChange.then(() => this.resumeAgentFromPersistence(handle, overrides, agentId, options, resumeOptions));
        if (teamChange) resumeOptions = { ...resumeOptions, ltcookPassiveHistory: true };`,
  );
  source = addAtOpening(
    source,
    '    closeAgent(agentId)',
    `        const teamChange = teamTransitions.waitForAgent(agentId);
        if (teamChange) return teamChange.then(() => this.closeAgent(agentId));`,
  );
  source = replaceOnce(
    source,
    '                    if (!agent.persistence?.sessionId)\n                        return false;\n                    // Block prompt admission',
    '                    if (!agent.persistence?.sessionId || teamTransitions.waitForAgent(agent.id))\n                        return false;\n                    // Block prompt admission',
  );
  source = addAtOpening(
    source,
    '    async archiveAgent(agentId, archivedAt)',
    `        let teamChange;
        while ((teamChange = teamTransitions.waitForAgent(agentId))) await teamChange;`,
  );
  // Once queued, these registrations are counted by AgentManager's own tracking.
  // Upgrading history can await a record before it starts the provider reload.
  source = replaceOnce(
    source,
    '    async ensureInteractiveSessionUnlocked(agentId) {\n        const agent = this.requireSessionAgent(agentId);\n        if (this.historySessions.has(agent.session)) {',
    '    async ensureInteractiveSessionUnlocked(agentId) {\n        const agent = this.requireSessionAgent(agentId);\n        if (this.historySessions.has(agent.session)) {\n            idleRestart.assertOpen();',
  );
  for (const method of ['streamAfterRuntimeCollection', 'streamAfterHistoryLoad']) {
    const call = `this.${method}(agentId, prompt, options)`;
    source = replaceOnce(source, `return ${call};`, `return idleRestart.stream(() => ${call});`);
  }
  for (const declaration of [
    '    async tryRunOutOfBand(agentId, prompt, options)',
    '    async replaceAgentRun(agentId, prompt, options)',
    '    async steerOrReplaceActiveTurn(agentId, prompt, options)',
  ]) {
    source = trackAsyncBody(source, declaration, '', 'agentId');
  }
  source = addAtOpening(
    source,
    '    async buildLaunchContext(agentId, client, cwd, paseoToolPolicy, env, opening)',
    `        env = { ...env };
        delete env.LTCOOK_PASEO_TEAM_RESERVATION;
        const teamReservation = teamTransitions.activeRequest(agentId);
        if (teamReservation) env.LTCOOK_PASEO_TEAM_RESERVATION = teamReservation;`,
  );
  source = replaceOnce(
    source,
    '        return this.runLifecycleMutation(agentId, () => this.archiveSnapshotUnlocked(agentId, archivedAt));',
    '        return teamTransitions.run(agentId, () => this.runLifecycleMutation(agentId, () => this.archiveSnapshotUnlocked(agentId, archivedAt)));',
  );
  source = addAtOpening(
    source,
    '    async cascadeArchiveChildren(parent)',
    '        if (teamTransitions.activeRequest(parent.id)) return;',
  );
  const anchor = '    hasInFlightRun(agentId) {';
  source = replaceOnce(
    source,
    anchor,
    `    ltcookTeamTransitionBlocker(agentId) {
        const agent = this.agents.get(agentId);
        if (this.hasInFlightRun(agentId) || agent?.activeTurnId || agent?.pendingReplacement)
            return "A native turn is running or queued.";
        if (agent?.lifecycle === "initializing" || this.collectingRuntimes.has(agentId) ||
            this.lifecycleMutationTails.has(agentId) || this.sessionEventTails.has(agentId) ||
            this.foregroundMutationTails.has(agentId))
            return "Native conversation work is still settling.";
        if (agent?.pendingPermissions.size || agent?.inFlightPermissionResponses.size)
            return "Native permissions are awaiting a response.";
        if (this.backgroundWork.summary(agentId)?.count)
            return "Native background work is still running.";
        if (this.providerSubagents.list(agentId).some((child) => child.status === "running"))
            return "A provider subagent is still running.";
    }
    ltcookIdleRestartActiveTurns() {
        let activeTurns = teamTransitions.hasReservations() ? 1 : 0;
        for (const agent of this.agents.values()) {
            if (this.ltcookTeamTransitionBlocker(agent.id)) activeTurns++;
        }
        // These are asynchronous admissions or event ingestion, possibly without an agent yet.
        const pending = this.agentRegistrationTasks.size ||
            this.lifecycleMutationTails.size ||
            this.foregroundMutationTails.size ||
            this.sessionEventTails.size;
        return Math.max(activeTurns, pending ? 1 : 0);
    }
${anchor}`,
  );
  source = addAtOpening(
    source,
    '    async updateAgentMetadataUnlocked(agentId, updates)',
    '        updates = { ...updates, metadata: agentTitleMetadata(updates) };',
  );
  source = replaceOnce(
    source,
    '                await this.setTitle(agentId, updates.title);',
    '                await this.setTitle(agentId, updates.title, updates.metadata);',
  );
  source = replaceOnce(
    source,
    '    async setTitle(agentId, title) {',
    '    async setTitle(agentId, title, metadata) {',
  );
  const titleWrite = '        await this.persistSnapshot(agent, { title: normalizedTitle });';
  source = replaceOnce(
    source,
    titleWrite,
    `        if (metadata) agent.metadata = applyRecordPatch(agent.metadata, metadata);
${titleWrite}`,
  );
  const importedTitle = '        configTitle: config.title,\n        initialPrompt,';
  source = replaceOnce(source, importedTitle, `${importedTitle}\n        importedHistory: true,`);
  const rejected =
    '                if (options?.clientMessageId) {\n                    this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "rejected", {';
  source = replaceOnce(
    source,
    rejected,
    `                this.recordNamingPrompt(agent, prompt, options?.clientMessageId, false);\n${rejected}`,
  );
  const accepted =
    '            if (options?.clientMessageId) {\n                this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "accepted", {';
  source = replaceOnce(
    source,
    accepted,
    `            this.recordNamingPrompt(agent, prompt, options?.clientMessageId);\n${accepted}`,
  );
  source = addAtOpening(
    source,
    '    async recordAcceptedSteer(agent, prompt, clientMessageId, expectedTurnId, providerMessageId)',
    '        this.recordNamingPrompt(agent, prompt, clientMessageId);',
  );
  const outOfBand =
    '        if (options?.clientMessageId) {\n            this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "accepted");';
  source = replaceOnce(
    source,
    outOfBand,
    `        this.recordNamingPrompt(agent, prompt, options?.clientMessageId);\n${outOfBand}`,
  );
  const record = '    recordSubmittedPrompt(agent, prompt, clientMessageId, outcome, options) {';
  source = replaceOnce(
    source,
    record,
    `    recordNamingPrompt(agent, prompt, clientMessageId, accepted = true) {
        workspaceNaming?.recordPrompt(agent, projectAgentMessages({
            type: "user_message",
            text: submittedPromptText(prompt),
            clientMessageId,
        }), clientMessageId, accepted);
    }
${record}`,
  );
  const workflowPolicyUrl =
    options.workflowPolicyUrl ?? new URL('./workflow-policy.mjs', gateUrl).href;
  return `import { readWorkflowPolicy } from ${JSON.stringify(workflowPolicyUrl)};\n${importNaming(importGate(source, gateUrl), options)}`;
}

function patchAgentPrompt(source, { gateUrl }) {
  // Hold the work through the asynchronous drain and its stale-session retry.
  source = replaceOnce(
    source,
    '    void (async () => {\n        try {\n            try {\n                await drainAgentRunIterator(iterator);',
    '    void idleRestart.run(() => teamTransitions.run(agentId, async () => {\n        try {\n            try {\n                await drainAgentRunIterator(iterator);',
  );
  source = replaceOnce(
    source,
    '    })();\n    return { disposition: "turn_started" };',
    '    }));\n    return { disposition: "turn_started" };',
  );
  for (const declaration of [
    'export async function startAgentRun(agentManager, agentId, prompt, logger, options)',
    'export async function sendPromptToAgent(params)',
    'export async function sendPreparedPromptToAgent(params)',
    'export async function startCreatedAgentInitialPrompt(params)',
  ]) {
    const admissionAgent = declaration.includes('(params)') ? 'params.agentId' : 'agentId';
    source = trackAsyncBody(source, declaration, '', admissionAgent);
  }
  return importGate(source, gateUrl);
}

function patchWorkspaceArchive(source, { gateUrl }) {
  source = addAtOpening(
    source,
    'async function archiveByScopeWithPriority(dependencies, request)',
    `    const preserveDirectory = typeof request.requestId === "string" &&
        request.requestId.startsWith(workspaceArchiveRequestPrefix);
    if (preserveDirectory && request.scope.kind !== "workspace") {
        throw new WorkspaceArchiveBlockedError("Preserving archive requires workspace scope");
    }`,
  );
  source = replaceOnce(
    source,
    '    await stopWorkspaceSetups(dependencies, target.setupWorkspaceIds, request.requestId);',
    '    if (!preserveDirectory) await stopWorkspaceSetups(dependencies, target.setupWorkspaceIds, request.requestId);',
  );
  const archiveRecords =
    '        const { archivedAgents, archivedWorkspaceIds } = await archiveTargetRecords(dependencies, targetWorkspaceIds, { requestId: request.requestId, checkpoint, archivedAt });';
  source = replaceOnce(
    source,
    archiveRecords,
    `        if (preserveDirectory) {
            const activeTurns = dependencies.agentManager.ltcookIdleRestartActiveTurns?.();
            if (!Number.isFinite(activeTurns) || activeTurns !== 0) {
                throw new WorkspaceArchiveBlockedError("Paseo has active or pending agent work");
            }
        }
${archiveRecords}`,
  );
  // Skip the entire branch: worktree teardown hooks can delete files before
  // deletePaseoWorktree runs. File cleanliness is deliberately irrelevant.
  source = replaceOnce(
    source,
    '        if (target.backing !== null) {',
    '        if (!preserveDirectory && target.backing !== null) {',
  );
  return `import { WorkspaceArchiveBlockedError, workspaceArchiveRequestPrefix } from ${JSON.stringify(gateUrl)};\n${source}`;
}

export const patches = {
  'dist/server/server/file-explorer/service.js': {
    sha256: '947e1307d00b5fba821cf026f53b7ef985d8e341edaedabde0de3bb289bc874e',
    apply(source, { workflowPolicyUrl }) {
      const fileWrite = source.split('export async function writeExplorerFile(');
      if (fileWrite.length !== 2) throw new Error('Unexpected Paseo file writer');
      let body = replaceOnce(
        fileWrite[1],
        '    let currentMode = 0o600;',
        '    let currentMode = 0o600;\n    let previousDigest;',
      );
      body = replaceOnce(
        body,
        '                const current = await handle.readFile();',
        `                const current = await handle.readFile();
                previousDigest = managedFileDigest(current);`,
      );
      const temporaryPath =
        '    const temporaryPath = path.join(path.dirname(filePath.resolvedPath),';
      body = replaceOnce(
        body,
        temporaryPath,
        `    try {
        const managed = await writeManagedWorkflowFile(filePath.resolvedPath, content, previousDigest, expectedRevision);
        if (managed === "written") {
            const stats = await fs.stat(filePath.resolvedPath, { bigint: true });
            return { status: "written", modifiedAt: stats.mtime.toISOString(), size: Number(stats.size), revision: fileRevision(stats) };
        }
        if (managed === "conflict") {
            const version = await getExplorerFileVersion({ root, relativePath });
            return { status: "conflict", version };
        }
    }
    catch (error) {
        return { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
${temporaryPath}`,
      );
      return `import { createHash as workflowHash } from 'node:crypto';
import { writeManagedWorkflowFile } from ${JSON.stringify(workflowPolicyUrl)};
const managedFileDigest = (bytes) => workflowHash("sha256").update(bytes).digest("hex");
${fileWrite[0]}export async function writeExplorerFile(${body}`;
    },
  },
  'dist/scripts/supervisor-entrypoint.js': {
    sha256: '935ea7f386cb464f1aacd111901370b7c7b11ef4c9e6a1ce5fe378dee78cd3bb',
    apply(source, { registerUrl }) {
      const anchor =
        '    const workerExecArgv = resolveWorkerExecArgv(workerEntry, config.devMode);';
      return replaceOnce(
        source,
        anchor,
        `${anchor}\n    workerExecArgv.push("--import", ${JSON.stringify(registerUrl)});`,
      );
    },
  },
  'dist/server/server/bootstrap.js': {
    sha256: '5e3418aef47924bdcb1644e51e850ee52e86e29d71b0fdf25932c31ca7139713',
    apply(source, options) {
      const { gateUrl } = options;
      const terminalAnchor =
        '    applyTerminalAgentHookSetting({ store: daemonConfigStore, logger });';
      source = replaceOnce(
        source,
        terminalAnchor,
        `    const ltcookCreateTerminal = terminalManager.createTerminal.bind(terminalManager);
    terminalManager.createTerminal = (...args) => idleRestart.run(() => ltcookCreateTerminal(...args));
${terminalAnchor}`,
      );
      const setupAnchor = '    const workspaceSetupRuntime = new WorkspaceSetupRuntime();';
      source = replaceOnce(
        source,
        setupAnchor,
        `${setupAnchor}
    const ltcookStartWorkspaceSetup = workspaceSetupRuntime.start.bind(workspaceSetupRuntime);
    workspaceSetupRuntime.start = (...args) => {
        idleRestart.assertOpen();
        return ltcookStartWorkspaceSetup(...args);
    };`,
      );
      const workspaceNamingAnchor = '    const workspaceAutoName = new WorkspaceAutoName({';
      source = replaceOnce(
        source,
        workspaceNamingAnchor,
        `    configureWorkspaceNaming({
        registry: workspaceRegistry,
        agentManager,
        agentStorage,
        notify: emitWorkspaceUpdatesExternal,
        logger,
    });
${workspaceNamingAnchor}`,
      );
      const anchor =
        '    app.post("/api/terminal-activity", express.json(), createTerminalActivityRouteHandler(terminalManager));';
      source = replaceOnce(
        source,
        anchor,
        `${anchor}
    app.post(
        workspaceNamingPath,
        authorizeIdleRestart(isLoopbackRemoteAddress, process.env.LTCOOK_RUNTIME_USER_TOKEN),
        express.json({ limit: "4kb" }),
        (request, response, next) => workspaceNaming.handle(request, response, next),
    );
    app.post(
        idleRestartPath,
        authorizeIdleRestart(isLoopbackRemoteAddress, process.env.LTCOOK_RUNTIME_USER_TOKEN),
        express.json({ limit: "1kb" }),
        idleRestartHandler(
            () => Math.max(agentManager.ltcookIdleRestartActiveTurns(), wsServer?.agentMessages.hasAnyPending() ? 1 : 0, workspaceSetupRuntime.runs.size > 0 ? 1 : 0),
            config.onLifecycleIntent,
            { workspaceArchive: "preserve-directory-v1" },
        ),
    );
    app.post(
        teamTransitionPath,
        authorizeIdleRestart(isLoopbackRemoteAddress, process.env.LTCOOK_RUNTIME_USER_TOKEN),
        express.json({ limit: "32kb" }),
        teamTransitionHandler({
            available: () => !idleRestart.isReserved(),
            inspect: (id) => wsServer?.agentMessages.hasPending(id)
                ? "A native message is queued."
                : agentManager.ltcookTeamTransitionBlocker(id),
            archive: async (id) => {
                if (agentManager.ltcookTeamTransitionBlocker(id)) throw new Error("Native work is unsettled.");
                const record = await agentManager.archiveSnapshot(id, new Date().toISOString());
                if (record.id !== id || !record.archivedAt) throw new Error("Native archive is unverified.");
                return record.archivedAt;
            },
            reload: async (id, providerSessionId) => {
                const read = () => {
                    const agent = agentManager.getAgent(id);
                    if (!agent || agent.id !== id || !["pi", "ltcook"].includes(agent.provider) ||
                        agent.persistence?.sessionId !== providerSessionId)
                        throw new Error("The Pi conversation identity changed.");
                    return agent;
                };
                if (!agentManager.getAgent(id)) await agentManager.createAgentFromRecord(id);
                const before = read();
                await agentManager.reloadAgentSession(id);
                const after = read();
                if (before.config.model !== after.config.model ||
                    before.config.thinkingOptionId !== after.config.thinkingOptionId)
                    throw new Error("The native model or reasoning selection changed.");
                return { agentId: id, providerSessionId };
            },
        }),
    );
    app.post(
        workspaceArchivePath,
        authorizeIdleRestart(isLoopbackRemoteAddress, process.env.LTCOOK_RUNTIME_USER_TOKEN),
        express.json({ limit: "1kb" }),
        workspaceArchiveHandler({
            getWorkspace: (workspaceId) => workspaceRegistry.get(workspaceId),
            isSetupRunning: (workspaceId) => {
                if (!(workspaceSetupRuntime.runs instanceof Map)) {
                    throw new Error("Cannot inspect workspace setup state");
                }
                return workspaceSetupRuntime.runs.has(workspaceId);
            },
            listTerminals: async (workspaceId) => {
                if (terminalManager.getUnavailableError?.()) {
                    throw new Error("Cannot inspect workspace terminals");
                }
                const lists = await Promise.all(terminalManager.listDirectories().map(
                    (cwd) => terminalManager.getTerminals(cwd, { workspaceId }),
                ));
                return lists.flat().filter((terminal) => terminal.workspaceId === workspaceId);
            },
            countActiveTurns: () => Math.max(agentManager.ltcookIdleRestartActiveTurns(), wsServer?.agentMessages.hasAnyPending() ? 1 : 0, workspaceSetupRuntime.runs.size > 0 ? 1 : 0),
            archiveWorkspace: (workspaceId, requestId) => archiveWorkspaceByIdExternal(workspaceId, requestId),
        }),
    );`,
      );
      return importNaming(
        `import { authorizeIdleRestart, idleRestart, idleRestartHandler, idleRestartPath, teamTransitionHandler, teamTransitionPath, workspaceArchiveHandler, workspaceArchivePath } from ${JSON.stringify(gateUrl)};\n${source}`,
        options,
      );
    },
  },
  'dist/server/server/workspace-archive-service.js': {
    sha256: '62fff0b4eca1567103fb9a553cc52d71195b9851d749b7b4e57d306b9deccfdb',
    apply: patchWorkspaceArchive,
  },
  'dist/server/server/agent/agent-manager.js': {
    sha256: '9e448f74df5ac6bfcc273eef6dc553c9c751dc2aa0ed9f08f2804ac02d9b2751',
    apply: patchAgentManager,
  },
  'dist/server/server/agent/agent-prompt.js': {
    sha256: 'f9027ad7fce65accb4f8ee672a113c4ffab9a34b68d53ec42398b3057f1121fe',
    apply: patchAgentPrompt,
  },
  'dist/server/server/agent/agent-loading.js': {
    sha256: '6173536d63db0d59f2494fcc0f55e9fd5b363da00b085f62071061e5df65b8f8',
    apply(source, { gateUrl }) {
      return importGate(
        trackAsyncBody(source, 'export async function ensureAgentLoaded(agentId, deps)'),
        gateUrl,
      );
    },
  },
  'dist/server/server/agent/agent-response-loop.js': {
    sha256: 'c59d554bb5ae18eabbd20011f9f1e80ed09af27a9b8228c9b4c48281c37d7679',
    apply(source, { gateUrl }) {
      return importGate(
        trackAsyncBody(
          source,
          'export async function generateStructuredAgentResponse(options)',
          '',
          'options.agentId',
        ),
        gateUrl,
      );
    },
  },
  'dist/server/server/agent/agent-messages/delivery.js': {
    sha256: '1f0cf36c233fe0ab7fcdfd889c1b3e4ad3fe64bd587e364e5ceb7e1e5f9aeaf8',
    apply(source, { gateUrl }) {
      const anchor =
        '        hasPending: (recipientId) => pending.has(recipientId) || dispatching.has(recipientId),';
      source = replaceOnce(
        source,
        anchor,
        `${anchor}\n        hasAnyPending: () => pending.size > 0 || dispatching.size > 0,`,
      );
      source = addAtOpening(
        source,
        '        enqueue(message)',
        '            idleRestart.assertOpen();',
      );
      return importGate(source, gateUrl);
    },
  },
  'dist/server/server/agent/create-agent/create.js': {
    sha256: '09906c1c98f449ee23e14f01c08ee28e072a16b782c6f6e7f677b86d87bb16b6',
    apply(source, { gateUrl }) {
      return importGate(
        trackAsyncBody(source, 'export async function createAgentCommand(dependencies, input)'),
        gateUrl,
      );
    },
  },
  'dist/server/server/creation/index.js': {
    sha256: '087095b0de51a6467c88f15b3db5eca3285e06643839a8d0cbb0d24f375dc7c7',
    apply(source, { gateUrl }) {
      return importGate(trackAsyncBody(source, '    async create(input, observer)'), gateUrl);
    },
  },
  'dist/server/server/schedule/service.js': {
    sha256: '36adf70f1bfc87a903e14e6943e63c28e85bc14175d85619d3898e397a3106ad',
    apply(source, { gateUrl }) {
      // An automatic schedule remains due when admission pauses before its durable claim.
      return importGate(
        trackAsyncBody(
          source,
          '    async runSchedule(schedule, now, options)',
          '        if (options?.manual !== true && idleRestart.isReserved()) return;\n',
        ),
        gateUrl,
      );
    },
  },
  'dist/server/server/agent/tools/paseo-tools.js': {
    sha256: 'b9fdc3f09e998d671803efbb288e6c50ca1306be8d3a5fdf38372d1b3b14e436',
    apply(source, options) {
      source = replaceOnce(
        source,
        `        const existing = await options.workspaceRegistry.get(workspaceId);
        if (!existing) {
            throw new PaseoToolInputError(\`Workspace \${workspaceId} not found\`);
        }
        if (existing.archivedAt) {
            throw new PaseoToolInputError(\`Workspace \${workspaceId} is archived\`);
        }
        await options.workspaceRegistry.upsert({
            ...existing,
            title,
            updatedAt: new Date().toISOString(),
        });`,
        `        const updated = await workspaceNaming.serialize(workspaceId, () =>
            options.workspaceRegistry.update(workspaceId, (existing) => {
                if (existing.archivedAt) throw new PaseoToolInputError(\`Workspace \${workspaceId} is archived\`);
                return manualWorkspaceTitle(existing, title, new Date().toISOString());
            }));
        if (!updated) throw new PaseoToolInputError(\`Workspace \${workspaceId} not found\`);`,
      );
      return importNaming(source, options);
    },
  },
  'dist/server/server/agent/create-agent-title.js': {
    sha256: 'dbc6e6455698593208c69753f2774f13727b24f2d09c411308ec819110b26587',
    apply(source, options) {
      return importNaming(
        replaceOnce(
          source,
          '    const trimmedPrompt = options.initialPrompt?.trim();',
          '    const trimmedPrompt = !workspaceNaming || options.importedHistory ? options.initialPrompt?.trim() : undefined;',
        ),
        options,
      );
    },
  },
  'dist/server/server/workspace-auto-name.js': {
    sha256: '7e8f1e88ab8becd201b64aea59cdc0055e323f962a2c73b26ddf43816141f7ce',
    apply(source, options) {
      source = addAtOpening(
        source,
        '    scheduleForDirectory(input, context = {})',
        '        if (workspaceNaming) return;',
      );
      source = replaceOnce(
        source,
        '            if (!title || (input.promptTitle && title === input.promptTitle)) {',
        '            if (!workspaceNaming && (!title || (input.promptTitle && title === input.promptTitle))) {',
      );
      return importNaming(source, options);
    },
  },
  'dist/server/server/plugins/lifecycle/index.js': {
    sha256: '4ce6d45426e5017566a5e3503bac8b0b6c6197bb4164467ced2b514dc7f25d91',
    apply(source, options) {
      return importNaming(
        replaceOnce(
          source,
          '        metadata: workspace.metadata,',
          '        metadata: withoutNamingMetadata(workspace.metadata),',
        ),
        options,
      );
    },
  },
  'dist/server/server/session/workspace-provisioning/workspace-provisioning-service.js': {
    sha256: 'e67c66009afeb9bfdf57881efa5c2d00463bf5b6578233bf7cdcc5031e9a7a6b',
    apply(source, options) {
      source = replaceOnce(
        source,
        '                metadata: context?.metadata,',
        '                metadata: workspaceCreationMetadata(context?.metadata, title),',
      );
      source = replaceOnce(
        source,
        '            metadata: input.metadata,',
        '            metadata: workspaceCreationMetadata(input.metadata, input.title),',
      );
      source = replaceOnce(
        source,
        `        if (next)
            await workspaceRegistry.upsert(next);`,
        `        if (next) {
            next = await workspaceRegistry.update(workspace.workspaceId, (current) => ({
                ...next,
                title: current.title,
                metadata: current.metadata,
            })) ?? next;
        }`,
      );
      source = replaceOnce(
        source,
        `        await workspaceRegistry.upsert(update.workspace);
        return update.workspace;`,
        `        return await workspaceRegistry.update(workspace.workspaceId, (current) => ({
            ...update.workspace,
            title: current.title,
            metadata: current.metadata,
        })) ?? workspace;`,
      );
      return importNaming(source, options);
    },
  },
  'dist/server/server/websocket-server.js': {
    sha256: '5792cedb1e4e7cfebcf6bb206209fc5354ee23e8f90a0cca6355ff03de8feba8',
    apply(source, options) {
      const anchor = '        if (durationMs >= SLOW_REQUEST_THRESHOLD_MS) {';
      return importDiagnostics(
        replaceOnce(
          source,
          anchor,
          `${anchor}
            paseoDaemonDiagnostics.slowHandler(message.message.type, Math.round(durationMs), message.message.requestId);`,
        ),
        options,
      );
    },
  },
  'dist/server/server/agent/providers/codex-app-server-agent.js': {
    sha256: '399af7ff55536be3e818def9cd75717e9e50006147c54c7b7a013702bac60e73',
    apply(source, options) {
      const anchor = '    handleWarningNotification(parsed) {';
      return importDiagnostics(
        patchCodex(
          replaceOnce(
            source,
            anchor,
            `${anchor}
        paseoDaemonDiagnostics.instructionBudget(parsed.message, parsed.threadId);`,
          ),
          options,
        ),
        options,
      );
    },
  },
  'dist/server/server/agent/providers/pi/agent.js': {
    sha256: 'd5e929b72caf0dfdbd56e8fa76c14fe73c7e4aa3e1d52c900f62b8fafdd7c52a',
    apply(source) {
      for (const [anchor, environment, extension] of [
        [
          '        env: input.launchContext?.env,\n        session:',
          'input.launchContext?.env',
          'input.paseoExtension',
        ],
        [
          '                env: launchContext?.env,\n                mcpConfigPath:',
          'launchContext?.env',
          'paseoExtension',
        ],
      ]) {
        source = replaceOnce(
          source,
          anchor,
          anchor.replace(
            `env: ${environment},`,
            `env: { ...${environment}, LTCOOK_PASEO_TRUSTED_PI_EXTENSION: ${extension}?.path },`,
          ),
        );
      }
      const mcpServers =
        '            mcpServers: mcp?.kind === "builtin" ? mcp.servers : undefined,';
      for (const systemPrompt of [
        'composeSystemPromptParts(config.systemPrompt, config.daemonAppendSystemPrompt)',
        'composeSystemPromptParts(resumeConfig.config.systemPrompt, resumeConfig.config.daemonAppendSystemPrompt)',
      ]) {
        source = replaceOnce(
          source,
          `            systemPrompt: ${systemPrompt},\n${mcpServers}`,
          `            systemPrompt: ${systemPrompt},
            mcpServers: launchContext?.env?.LTCOOK_NATIVE_AGENT_ID && !launchContext.env.LTCOOK_EVAL_ARM
                ? undefined : (mcp?.kind === "builtin" ? mcp.servers : undefined),`,
        );
      }
      return source;
    },
  },
  'dist/server/server/agent/provider-snapshot-manager.js': {
    sha256: 'c53dcdc2281a3a3d7a4805c21c8be9976f1bf8bfb9e148a93eddbe5ea985ae35',
    apply(source, options) {
      const anchor =
        '                this.logger.warn({ err: error, provider, target: catalogOptions }, "Failed to refresh provider snapshot");';
      return importDiagnostics(
        replaceOnce(
          source,
          anchor,
          `${anchor}
                paseoDaemonDiagnostics.copilotMissing(provider, error, false);`,
        ),
        options,
      );
    },
  },
  'dist/server/server/session.js': {
    sha256: '481ddefa51e4e299c5094fb2ff934010cc7ac416fb3238febfbd5fb9912d2885',
    apply(source, options) {
      const { gateUrl } = options;
      source = trackAsyncBody(
        source,
        '    async prepareAgentMessage(agentId, text)',
        '',
        'agentId',
      );
      source = replaceOnce(
        source,
        `            const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
                ...existing,
                title: nextTitle,
                updatedAt,
            }));`,
        `            const updated = await workspaceNaming.serialize(workspaceId, () =>
                this.workspaceRegistry.update(workspaceId, (existing) =>
                    manualWorkspaceTitle(existing, nextTitle, updatedAt)));
        `.trimEnd(),
      );
      source = replaceOnce(
        source,
        `            const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
                ...existing,
                metadata: applyRecordPatch(existing.metadata, patch),
                updatedAt,
            }));`,
        `            const update = (existing) => {
                const { ["ltcook.naming"]: reserved, ["ltcook.autoRename"]: preference, ...other } = patch;
                const metadata = applyRecordPatch(existing.metadata, other);
                if (preference !== undefined && typeof preference !== "boolean") {
                    throw new Error("Auto-rename must be on or off.");
                }
                return { ...existing, updatedAt, metadata: preference === undefined
                    ? metadata : workspacePreference(metadata, preference) };
            };
            const updated = await workspaceNaming.serialize(workspaceId, () =>
                this.workspaceRegistry.update(workspaceId, update));`,
      );
      source = replaceOnce(
        source,
        '            metadata: workspace.metadata,',
        '            metadata: workspaceNamingMetadata(workspace.metadata),',
      );
      source = replaceOnce(
        source,
        '            metadata: result.workspace.metadata,',
        '            metadata: workspaceNamingMetadata(result.workspace.metadata),',
      );
      source = replaceOnce(
        source,
        '                    metadata: updated.metadata,',
        '                    metadata: workspaceNamingMetadata(updated.metadata),',
      );
      const delivery =
        '        void pending.catch((error) => this.sessionLogger.warn({ err: error }, "Failed to emit source frame"));';
      source = replaceOnce(
        source,
        delivery,
        `        void pending.catch((error) => {
            this.sessionLogger.warn({ err: error }, "Failed to emit source frame");
            paseoDaemonDiagnostics.sourceDelivery();
        });`,
      );
      const launchScope =
        '        let createdAgentId = null;\n        try {\n            const requestedCwd = resolve(config.cwd);';
      source = replaceOnce(
        source,
        launchScope,
        launchScope.replace('        try {', '        let diagnosticWorkspaceId;\n        try {'),
      );
      const launch = '            const resolvedCwd = resolve(resolvedIntent.config.cwd);';
      source = replaceOnce(
        source,
        launch,
        `            diagnosticWorkspaceId = resolvedIntent.intent.workspaceId;
${launch}`,
      );
      const created =
        '            createdAgentId = snapshot.id;\n            // `snapshot` predates the initial prompt;';
      source = replaceOnce(
        source,
        created,
        `            paseoDaemonDiagnostics.copilotLaunched(snapshot.provider, diagnosticWorkspaceId);
${created}`,
      );
      const launchFailure =
        '            await this.createAgentLifecycleDispatch.cleanupCreatedWorktreeAfterFailedAgentCreate({';
      source = replaceOnce(
        source,
        launchFailure,
        `            paseoDaemonDiagnostics.copilotMissing(config.provider, error, true, diagnosticWorkspaceId);
${launchFailure}`,
      );
      // The unkeyed WebSocket path can provision a worktree before createAgentCommand.
      source = trackAsyncBody(source, '    async createSessionAgent(msg, agentId, onAgentReady)');
      return importDiagnostics(importNaming(importGate(source, gateUrl), options), options);
    },
  },
};
