# Design — Native conversation Teams

**Status** — Settled scope for Plan revision 1  
**Base** — `f8db487c04c3f5306a3013587dcedd108e9d5318`  
**Intent** — Implement the uploaded Team API and GUI proposal with the user's follow-up decisions.

## Intent

The native conversation supplies the Team context. The first message uses Paseo's native creation flow. Established conversations show Team above Agent and Subagents in Activity. The current agent card describes the focused native agent. On a child tab, Team resolves to the owning LTCook Session, and the Agent card describes that child.

Scope includes the removal of the standalone TEAM surface, optional Team binding, verified same-conversation Pi transitions, and capability-based stock Codex support. Preserve current workflow controls in the task and workflow surfaces and preserve Agent Evals, native navigation, Catalog, call history, and skill inspection.

## Requirements

- New native Pi drafts start managed by default. Offer an explicit Unmanaged Pi choice. Preserve Managed and Unmanaged Codex creation. The Team control is independent of management status. No Team contributes zero Team instructions, roles, skills or automation and retains the managed Session's Modes, permissions and applicable tools.
- Show a Team selection in the new conversation composer and in Activity after creation. Default new managed drafts to No Team as in the interaction prototype. Resolve installed Team eligibility server-side by provider and by the requested operation.
- Show current agent identity, role, status, work and worktree. Keep native model and reasoning controls. Names of live subagents open their native chats. Chevrons expand details. Group persistent and temporary members. Show unstarted templates in Team details and expose checked Archive where eligible. Retired member transcripts remain reachable.
- Freeze each Pass's effective review requirement when its Plan is approved. Present the resolved requirement in the approval presentation and bind it to the approved revision. Store the obligation independently of member keys. Only an approved Plan revision can intentionally change that obligation. Expose a compatibility blocker before a switch would deprive an approved Pass of an eligible reviewer.
- Preserve Team-backed Current Setup and Synthetic Setup in Agent Evals. Keep the surface accessible with No Team and explain the Current Setup restriction.
- Apply same-conversation guarantees to the new coordination schema. Follow clean cutover and reject unsupported previous state with the project's established guidance.

## Specifications

Represent the Team selection as `{ kind: 'none' }` or `{ kind: 'team', teamId }`. Core owns Session identity, management, approved scope, review evidence, workflow routing and delivery. A No Team Session routes standalone work to its original user-facing agent. It has no TeamInstance reference. A real Team retains its v3 declaration, and a Session's selection can change without altering a shared TeamInstance or anyone else's binding.

A user-initiated switch identifies the owning Session by native agent ID, expected binding revision and request ID. Core returns the applied and pending selections, revision, transition state, precise blockers and target capabilities. The switching operation and pending cancellation are authenticated user operations. Cancellation remains available while queued. Native events and the backend snapshot determine displayed state.

An ordinary running turn can queue a change. Active or uncertain work, unsettled assignments, background activity and review incompatibility prevent application. An approved Plan with eligible future Passes can coexist with a switch. Acquire native admission for the affected conversation and prevent further dispatch during application. Verify prepared provider configuration and exact native identity before reporting application. Preserve existing messages, model and reasoning. Fence obsolete resources and grants by binding revision, and make retries of the same request idempotent. Record uncertain outcomes so recovery resolves native effects before retrying.

Compose native personal and project guidance and skills with identifiable Team resources. Report collisions. Rebuild Pi's Team-bound guidance and extension state, and reopen the same saved native conversation. Archive settled outgoing members in the affected Session after lifecycle checks, with verified receipts and revoked outgoing authority. Keep historical links and native transcripts. Returning to a Team creates eligible members as needed.

For Codex, qualify required resources using stock provider observations. Keep existing native permissions and user/project sources. Offer only creation and switching choices whose required contribution can be applied and, for switching, replaced. Report resource-specific limitations through the same authoritative capability state.

## Architecture

Core persists selections and approves review obligations. The Pass scheduler, Task commands, and delivery consult the same approved obligation. The Paseo adapter supplies native reload, turn admission, background and archive evidence. The Pi integration owns effective guidance construction. The stock Codex binding owns its supported launch and turn projection. Activity and the composer display Core-confirmed state and reuse Catalog, native conversation navigation, and lifecycle actions.

Keep the Team package format at v3. Use current Core and provider boundaries and a narrowly scoped extension to the existing pinned Paseo integration if required for atomic turn admission. Reuse the current system fixtures and loopback provider, and keep production state and paid inference out of preparation checks.

## Design validation

- **Pi** — The existing offline native Paseo fixture passed on base tree `4a4962` with 62 verified tool calls, including a reload that preserved the same Paseo agent and native Pi session. Its reload can cancel an active run, and the public turn hook delivers observations after admission. The current host patch already identifies prompt entry points, asynchronous admissions, active turns and background work. The pinned host also calls AgentManager directly for scheduled runs, and its structured-response loop can open a foreground stream outside the regular composer send. Cover these paths at host admission and avoid double entry when the public prompt paths and AgentManager call each other. The proposed design uses per-agent admission at that boundary, scoped to the Session being changed. A controlled native race with the proposed gate remains required to establish safety.
- **Stock Codex 0.171.0** — An isolated stock app-server with a loopback model completed two turns on the same thread. Personal and project instructions and skills appeared in both model requests. After reopening with replacement developer guidance, the captured request carried both the old and new Team developer guidance. An explicit reference to a fixture Team skill outside Codex's discovery roots yielded neither the skill name nor its body in the captured request. A separate stock app-server probe used `additionalContext` with application context. Both previous Team entries remained developer messages in the third effective request after the field was omitted. The tested routes support continuity and adding developer guidance, and lack proof of replacing a required Team contribution. Keep switching for those resources unavailable on this route. Any further supported route must pass the same effective-request checks before enabling its selector choice.
- **Existing work** — The earlier managed Codex creation path in PR #209 applies to newly created managed conversations. PRs #212, #213 and #214 landed after the prototype's source baseline. Their checkout, transport, Catalog and evaluation owners are the current extension points. Issue #194 remains deferred and overlaps Pass progression only. Consume the approved review obligation through the current scheduler.

## Design decisions

The user selected managed Pi by default with an explicit unmanaged choice, approval-time review pinning for all Passes, checked archival for settled outgoing members with reachable transcripts, clean cutover, and preservation of existing Agent Evals coverage. Pi safety and Codex capability evidence remain agent-owned. Return to the user if a new product tradeoff is required.

The proposed delivery sequence is native creation and optional Team binding, then verified Pi switching, then qualified Codex capabilities. Each integrated Pass must preserve existing managed paths and display only capabilities supported by that build.

## Expected file changes for Plan review

The agreed estimates cover the three proposed Passes. The bulky UI reductions are from retiring Team-first creation and moving the remaining inspection into Activity. The Codex estimate covers capability reporting and verified routes only. Preparation documents under `agents/draft-pr/` are working workflow records outside the integration candidate.

```text
├── CHANGELOG.md  [+26 −6] Record the user-facing changes and clean cutover.
├── docs/
│   ├── Development.md  [+30 −10] Document the admission boundary and qualification.
│   ├── Explanations.md  [+30 −20] Describe Session and Team ownership.
│   ├── Feature-Support.md  [+17 −10] Describe support by provider and operation.
│   ├── How-To-User-Guides.md  [+55 −35] Update native creation, Activity and Agent Evals.
│   └── References.md  [+24 −12] Document Team state and approval requirements.
├── paseo-patches/
│   ├── README.md  [+20 −3] Record the native admission patch and checks.
│   └── idle-restart/
│       ├── patch.mjs  [+105 −15] Guard the existing native admission paths.
│       ├── gate.mjs  [+30 −8] Share the existing host authorization and registration path.
│       ├── team-transition.mjs  [+155 −0] Own per-agent ordering for native sends and checked reload.
│       └── workflow-policy.mjs  [+35 −10] Project only verified stock Codex capabilities.
├── runtime/
│   └── src/
│       ├── workflow-api/
│       │   ├── index.ts  [+95 −40] Model optional Team selection and transition state.
│       │   └── commands.ts  [+38 −8] Add user operations to the authoritative command schema.
│       ├── storage/
│       │   └── coordination.ts  [+115 −55] Store Session ownership, exact approval evidence and member history.
│       ├── core/
│       │   ├── runtime.ts  [+155 −140] Route managed operations through complete or teamless Session state.
│       │   ├── session-team.ts  [+240 −0] Own Team change preparation, state and revision fencing.
│       │   ├── session-snapshot.ts  [+48 −24] Project authoritative Team and owner state.
│       │   ├── planning.ts  [+65 −28] Resolve and recheck Plan review obligations.
│       │   ├── planning-documents.ts  [+18 −10] Bind the approval presentation to the obligations it shows.
│       │   ├── native-workflow-authority.ts  [+55 −34] Decouple workflow authority and fence outgoing grants.
│       │   ├── native-member-lifecycle.ts  [+105 −60] Retire only outgoing members of the selected Session.
│       │   ├── subagent-lifecycle.ts  [+48 −14] Extend checked archival for Team replacement.
│       │   ├── pass-scheduler.ts  [+85 −65] Apply approved review obligations and route solo work.
│       │   ├── pass-commands.ts  [+22 −13] Guard Pass progression with the approved obligation.
│       │   ├── task-commands.ts  [+62 −55] Verify reviewer eligibility and accept valid reports.
│       │   ├── workflow-commands.ts  [+24 −8] Expose authorized Session Team operations.
│       │   ├── managed-checkout.ts  [+20 −15] Use the original Session owner for checkout authority.
│       │   └── managed-delivery.ts  [+26 −16] Read the approved review obligation for delivery.
│       ├── integrations/
│       │   ├── session-activation.ts  [+60 −45] Register native managed Pi and keep provider identity.
│       │   ├── runtime-session-routes.ts  [+72 −38] Expose creation, confirmed selection and transitions.
│       │   ├── runtime-eval-routes.ts  [+13 −8] Report the Current Setup limit for No Team.
│       │   ├── mcp.ts  [+30 −16] Fence stale agent grants during transitions.
│       │   ├── paseo.ts  [+88 −52] Use native bindings, verified reload and receipts.
│       │   ├── pi-rpc.ts  [+75 −47] Separate the native baseline from Team contributions.
│       │   ├── pi-extension.ts  [+37 −17] Initialize Core tools and guidance without a Team.
│       │   └── native-guidance.ts  [+62 −43] Compose personal, project, Core and optional Team inputs.
│       └── paseo-plugin/
│           ├── index.server.ts  [+180 −115] Validate native creation, project state and route Activity actions.
│           ├── index.client.tsx  [+43 −54] Register Activity, Tasks and Agent Evals surfaces.
│           ├── shared/
│           │   ├── activity.ts  [+58 −12] Describe current and owning agent projections.
│           │   ├── team-catalog.ts  [+52 −23] Expose valid options and resource-specific blockers.
│           │   ├── panel-snapshot.ts  [+28 −16] Support the optional Session Team in existing projections.
│           │   └── workflow.ts  [+24 −10] Carry Plan review requirements in the approval response.
│           └── client/
│               ├── explorer-panels.ts  [+8 −5] Retire the standalone Team panel.
│               ├── components/
│               │   ├── TeamComposerItem.tsx  [+82 −78] Show the same selection control for supported native drafts.
│               │   ├── ModeComposerItem.tsx  [+35 −14] Add the explicit Unmanaged Pi choice.
│               │   ├── ModelComposerItem.tsx  [+14 −24] Retain native provider model and reasoning controls.
│               │   └── ActivityAgentCard.tsx  [+94 −61] Show identity, current work and expandable details.
│               └── screens/
│                   ├── ActivityPanel.tsx  [+135 −85] Display Team and separate native navigation from expansion.
│                   ├── TeamStatus.tsx  [+60 −157] Keep the Tasks route and move Team presentation into Activity.
│                   ├── TeamsBrowser.tsx  [+0 −286] Remove the superseded Team-first creation surface.
│                   ├── Diagnostics.tsx  [+29 −14] Expose Agent Evals and distinguish setup availability.
│                   └── WorkflowStatus.tsx  [+23 −9] Display the approved review requirement for each Pass.
└── tests/
    └── runtime/
        ├── integration/
        │   ├── runtime-planning.test.ts  [+142 −35] Verify immutable per-Pass obligations and revised approval.
        │   ├── runtime-goal.test.ts  [+60 −15] Verify compatible Pass and Goal routing.
        │   └── runtime-recovery.test.ts  [+83 −10] Cover uncertain transition recovery and stale grants.
        ├── native/
        │   ├── paseo-leader.test.ts  [+108 −43] Cover native Pi and Codex creation and Session ownership.
        │   ├── paseo-agent-lifecycle.test.ts  [+96 −9] Verify checked archival and isolation of member bindings.
        │   ├── paseo-idle-restart.test.ts  [+74 −6] Exercise admission ordering and maintenance interaction.
        │   └── panel-rpc.test.ts  [+78 −18] Verify Activity, approval and evaluation tool projections.
        └── system/
            ├── paseo-workspace-mcp.ts  [+122 −32] Verify same Pi session, prompt ordering and resource replacement.
            ├── paseo-managed-codex-workflow.ts  [+87 −12] Verify effective stock Codex support and permissions.
            └── paseo-gui-workflow-controls.ts  [+101 −34] Verify native creation and Activity controls.
```

Total estimated change across 62 files is +4001 −2157 lines.
