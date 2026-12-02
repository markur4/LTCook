# Implementation plan for Model aliases

- **Design** · The agreed first-version design is reflected in the scope below.
- **Status** · Implementation, combined review, and local verification complete.
- **Delivery** · [PR #178](https://github.com/markur4/LTCook/pull/178)
- **Goal** · Make occasional model upgrades possible from LTCook and show which model each alias resolves to.
- **Issue** · https://github.com/markur4/LTCook/issues/176

## Overview

### Outcome and change scope

One LTCook Pass adds a **Model aliases** screen alongside **Teams** and a **Manage aliases** action in the LTCook new-conversation composer. The overview lists all ten built-in aliases grouped by their seven existing model settings. Show the provider, exact model ID, each alias's reasoning preset, and the source of the effective value. A user can edit a shared mapping, see all affected aliases before saving, and remove a saved user override with **Reset**.

The editor writes **User defaults**. An inspection view shows the effective value in a selected AppRC workspace when a corresponding Paseo workspace is available. Resolve its directory through the selected host's Paseo workspace identity. Use the existing AppRC marker and scope rules, including the global scope of the three Ollama mappings. Explain the active setting when an AppRC workspace or shell value wins. Use the exact ID field for new releases. Searchable provider discovery, custom aliases, editable presets, workspace writes, and changing the project's recommended model defaults are outside the approved first version.

The Pass changes LTCook only. The existing AppRC settings and environment keys remain the storage contract. Keep alias names, Team and Session reasoning precedence, CLI launches, and native model settings saved with existing conversations. Build for the repository's pinned Paseo integration. Keep the current checkout's docs reorganization and other Pass worktrees out of the implementation.

#### Acceptance criteria

- The overview shows all built-in aliases, grouping shared settings. Malformed or missing values surface on the affected row and remain editable. Other rows remain visible.
- Editing the `@smart` mapping previews the change for both `@smart` and `@plan`. An unsupported ID format or incompatible built-in reasoning preset yields an actionable error before a write. The exact ID path accepts a syntactically valid new model ID independently of provider discovery.
- Save and Reset persist through AppRC, preserve unrelated values, and report the resulting source. Distinguish the saved user value from a higher-precedence effective value. The editor displays only allowlisted model settings.
- A freshly opened or refreshed composer reads current defaults. When the draft lacks a known target, label its preview as a user-default preview. A new Session resolves current settings for its actual directory, including existing workspace and shell precedence. Reopening an existing Session keeps its saved model and reasoning.
- Only a user-authenticated runtime operation can save or reset. Agent-scoped attempts leave AppRC unchanged.

### Agreed expected file changes

```text
├── CHANGELOG.md [+1 −0] Record the new editor.
├── docs/
│   ├── Development.md [+8 −2] Describe settings ownership and verification.
│   ├── How-To-User-Guides.md [+24 −4] Explain editing, reset, and activation.
│   └── plans/model-aliases/
│       ├── PLAN.md [+100 −0] Record the approved Pass plan.
│       └── TODO.md [+28 −0] Track the active Pass checklist.
├── runtime/src/
│   ├── main.ts [+14 −2] Resolve fresh model settings for picker previews.
│   ├── integrations/
│   │   ├── runtime-api.ts [+25 −4] Route authenticated reads and edits.
│   │   └── model-alias-settings.ts [+85 −0] Validate mappings and invoke AppRC.
│   ├── models/
│   │   ├── aliases.ts [+38 −6] Expose shared mappings and preset validation.
│   │   └── contracts/index.ts [+38 −0] Define settings request and response types.
│   └── paseo-plugin/
│       ├── index.client.tsx [+22 −1] Register the screen and navigation.
│       ├── index.server.ts [+24 −0] Connect the editor to the Runtime API.
│       └── client/
│           ├── screens/ModelAliases.tsx [+145 −0] List, edit, and reset mappings.
│           ├── components/ModelComposerItem.tsx [+16 −2] Link to the editor and show the preview scope.
│           └── use-model-catalog.ts [+7 −2] Refresh the picker from saved settings.
├── src/ltcook/
│   ├── config/model_aliases.py [+80 −0] Read and update AppRC mapping fields.
│   └── launch.py [+24 −3] Expose the settings helper using launch provenance.
└── tests/
    ├── python/unit/test_launch_config.py [+65 −0] Cover scoped writes, reset, and precedence.
    └── runtime/
        ├── unit/model-aliases.test.ts [+36 −0] Cover grouped preset validation.
        ├── native/native-boundary.test.ts [+34 −0] Cover rejection of agent-scoped writes.
        └── system/paseo-gui-acceptance.ts [+65 −0] Exercise the editor and a fresh launch.
```

Total agreed estimate with verification extensions is **+879 −26 lines**. The estimates describe the anticipated scale. Use the repository's settled plans directory at kickoff.

### Implementation

- **Components and contracts** · The existing resolver owns alias-to-setting mapping, presets, ID parsing, and reasoning compatibility. Derive groups from that definition. Validate a candidate against every built-in alias in its group. Call the shared AppRC launch resolution from the settings helper so the editor and launcher agree on original shell values, workspace overlays, and global-only Ollama settings. Return only the seven nonsecret fields, their origins, and any per-row diagnostics. Use the existing settings declarations as the default values.
- **Persistence** · Use the pinned AppRC manager's scoped edit/removal planning and revision-checked application, targeting the user layer explicitly. Resolve saved and effective values again on success. A stale write or external edit should give the user a fresh read and a retryable error. A failed validation should leave the existing value in place. State when the user's AppRC configuration needs initialization using the established setup path.
- **Runtime and UI** · Add a narrow authenticated read and mutation boundary alongside the existing model selection routes. Resolve the saved setting key from the existing alias definition and enforce the allowlist at the AppRC helper as well. Use bounded structured requests, without passing arbitrary file destinations or the full environment to the client. A read of alias settings should inspect configuration without generating native Pi config files. Use the existing launch resolver for actual Session creation and its dependency tracking. Fresh picker reads replace the startup environment snapshot. Reuse the current browser and native plugin controls and handle loading, invalid values, success and save failures.
- **Activation** · A new Session uses fresh applicable AppRC settings without waiting for a runtime restart. Existing conversations use saved native settings. Workspace Organizer and Renamer use startup settings for `@tiny`. Explain their restart requirement when the relevant setting changes. The `@local-tiny` setting also supplies the summarizer model, so explain that relationship in the usage guide and verify when that consumer picks up the change.
- **Compatibility and cleanup** · Build on the existing persisted format and remove the startup-only model catalog source from production once the fresh read is connected. Keep one source of truth in AppRC. The change needs no migrations, new dependencies, generated tracked assets, or new test infrastructure.
- **Prerequisites** · A clean, shared checkout of the verified committed target, the locked repo environment, the pinned Paseo artifacts, and Linux Chromium for browser verification. Check Node against `.node-version` in the Pass checkout.

### Verification and validation

- **Agreed verification permission** · Extend the existing suite and run the offline Paseo browser fixture. Use existing unit, native, and browser facilities with disposable configuration and a loopback model provider.
- **Focused checks** · Run `uv run --locked --no-sync pytest tests/python/unit/test_launch_config.py` and `bun test tests/runtime/unit/model-aliases.test.ts tests/runtime/native/native-boundary.test.ts` as the respective owners freeze. Cover persistence across rereads, Reset revealing inheritance, preservation of unrelated settings, shell and workspace precedence, supported Ollama behavior, grouped preset validation, and user-only mutation.
- **Native acceptance** · Build the workspace packages with `bun run build` and use the established pinned web prerequisite from `just sync` or the documented build procedure. Run `uv run --locked --no-sync pytest -m system tests/python/system/test_paseo_gui_acceptance.py -k test_native_paseo_team_flows`. Seed disposable AppRC settings, exercise the current UI, change a shared mapping, reopen or refresh the composer, and launch a new native Session that selects the new model. Confirm the pre-existing Session retains its model and inspect the resulting AppRC setting. Keep the loopback provider and use the same AppRC values for the browser edit and the launch. Verify Reset and that workspace precedence appears in the read-only view. Cover compact layout in the existing browser run.
- **Before merge** · Run `just check` and `just test` on the reviewed tree, plus the scoped native acceptance above and applicable local Traditional Tests required by the repository. Treat target updates and review fixes as reasons to rerun affected checks. Capture the checked tree and actual result for each command.
- **Limitations** · The change is deterministic configuration and UI behavior. The verification scope uses a fake provider and establishes configuration and launch behavior. It does not qualify the quality of any actual model or provider rollout. Model-backed Agent Evals stay outside this Pass unless scope changes to a recommended model or model-dependent behavior.

### Integration and delivery

- **Git strategy** · After implementation approval, use a single clean Pass worktree and branch proposed as `codex/model-aliases`. Use supported runtime worktree handling where available and the established Git route otherwise. The remote `origin/main` observed during planning is `092e54364fff5aa1e99614eba312c116af40f53b`. Verify the current remote tip again at kickoff and record the actual base. Keep existing worktrees and the docs reorganization with their owners.
- **Work records** · Recheck GitHub issue matches at kickoff. Record the approved feature using the existing issue and scheduling conventions. [Issue #100](https://github.com/markur4/LTCook/issues/100) is nearby model-contract cleanup and remains separate. Put the active TODO beside the repository copy of this plan. Reconcile the issue, backlog, plan, checklist, and changelog at integration.
- **Commits and PR** · The coordinator makes signed scoped commits after owners release their paths. Apply the repository's explicit signing fallback only when a configured signer outage is confirmed and the target permits it. Publish the first meaningful commit and open one draft PR against `main`. Publish every later Pass commit and synchronize verified user comments after coding, before review and before merge. Report actual contributors, models, checked trees, review and synchronization evidence in the PR.
- **Merge and cleanup** · Require the single combined Code Reviewer Task, the observed local verification results, and expected source and target tips before the normal merge-commit route into `main`. The current committed `RELEASE_REQUIRE_CI` is `false`. Record hosted results independently and apply the effective committed policy at integration. Reconcile the PR and remove only the released Pass branch and worktree after successful integration. Preserve them on a failed integration. The delivery scope ends at reviewed integration and cleanup. Release and deployment require separate authorization.
- **User availability** · Obtain final approval of this plan before implementation. Raise consequential scope changes or integration authority issues if discovered. The verification scope and first-version compatibility decision are already agreed.

## Planned agents

- **Coordinator** · Own Git, work records, shared main/runtime/API routing seams, verification execution, final scope decisions and delivery. Announce dispatches and establish one shared checkout, branch and full revision before assignment.
- **Settings worker** · Use the managed Senior role for the Python helper, alias resolver, shared contracts, settings service, and their Python and runtime unit tests. Hand off uncommitted changes with the actual base, changed paths and acceptance evidence.
- **Paseo worker** · Use the managed Standard role for the plugin server and client files plus the browser fixture. Start after the shared contract is agreed. Coordinate the browser fixture's dependency on the settings helper with the Settings worker. Hand off uncommitted changes and release ownership before verification.
- **Code Reviewer** · Use the managed Batch Code Reviewer role for one review Task of the combined frozen snapshot in the same checkout. The coordinator owns all commands that change Git or run verification.

## Timeline

### Phase 1 · Preparation

**Objective** · Establish the approved target and a clean, reproducible Pass checkout. **Status** · Planned.

1. **T1 · Establish the Pass checkout and records.** Coordinator. Verify live target, checkout ownership, protected integration route, issue linkage, and record location. Create the shared branch and worktree once authorized.
2. **T2 · Check prerequisites and agree the boundary.** Coordinator, after T1. Confirm the pinned toolchain and browser prerequisite, settle the typed edit/read contract with the assigned owners, and identify the focused checks.

**Completion criteria** · The recorded checkout is uncontested, prerequisites have a supported route, and owned paths and contract are known.

### Phase 2 · Implementation and draft PR

**Objective** · Connect AppRC editing and the Paseo workflow against one contract. **Status** · Planned. **Dependencies** · T1–T2.

3. **T3 · Implement alias settings and persistence.** Settings worker. Implement read, validate, save and reset for mapped keys. Add focused precedence, save/reset and preset coverage.
4. **T4 · Implement the Paseo editor.** Paseo worker. Implement the overview, editor, workspace inspection and composer entry. Exercise the path in the existing fixture once the settings helper is available.
5. **T5 · Wire runtime handlers and publish the draft PR.** Coordinator. Own `main.ts`, `runtime-api.ts`, the native auth test and docs. Integrate both work streams, commit coherent paths as owners freeze, and open the draft PR after the first meaningful commit.

**Completion criteria** · The feature is wired through the normal entry points, implementation owners have released their paths, focused checks have evidence, and the draft PR reflects the published branch.

### Phase 3 · Native validation

**Objective** · Establish that editing the mapping changes a fresh launch for the expected scope. **Status** · Planned. **Dependencies** · T3–T5.

6. **T6 · Run the offline browser scenario.** Coordinator. Run focused checks and packaged Linux browser acceptance. Exercise a shared edit, precedence, new versus saved Session behavior, and Reset using disposable state. Record actual results in the PR.

**Completion criteria** · The browser result establishes the agreed user-facing behavior and source precedence.

### Phase 4 · Combined review and final verification

**Objective** · Review and check the tree that will be integrated. **Status** · Planned. **Dependency** · T6.

7. **T7 · Review the combined Pass.** Code Reviewer. Inspect the frozen combined tree, return the actual verdict and any scoped uncommitted corrections. Coordinator applies the repository's comment and review synchronization procedure.
8. **T8 · Verify the reviewed tree.** Coordinator. Commit and publish review or verification fixes as needed. Run full local checks and rerun affected browser and focused checks on the final tree. Reconcile the verdict and evidence after any relevant target synchronization.

**Completion criteria** · Required local verification passes on the eligible snapshot and the combined review gate is met.

### Phase 5 · Integration

**Objective** · Deliver the reviewed change to `main` and reconcile the Pass. **Status** · Planned. **Dependency** · T8.

9. **T9 · Integrate through the reviewed PR.** Coordinator. Confirm expected refs, reconcile unresolved feedback and check the clean committed target before merging. Record the actual target result and reconcile work records.
10. **T10 · Clean up the completed Pass checkout.** Coordinator. After verified integration, confirm ownership release and preserve useful local data before removing the Pass branch and worktree. Record any remaining blocking dependency if integration cannot complete.

**Completion criteria** · The reviewed change is on the agreed target, required evidence is in the PR, and work records and eligible cleanup are complete.
