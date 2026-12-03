# LTCook architectural code smell cleanup

**Scope.** The original architectural review covered `36f7702` and checked
affected paths on `58e951c`. This update records the December 3, 2026 scan
of [`main` at `5e414b8`](https://github.com/markur4/LTCook/commit/5e414b83da08f32389ad69c2cdc08d24f4fae91d),
including [Native Modes / Deliver PR #191](https://github.com/markur4/LTCook/pull/191).
The review covers major ownership, traversal, and primary workflows. The
optional deep edge-case scan was declined. GitHub Issues own actionable scope
and [BACKLOG.md](BACKLOG.md#architecture-follow-ups) owns Pass order.
[CSC coordination PR #196](https://github.com/markur4/LTCook/pull/196#pass-sequence)
tracks the earlier three Passes. The follow-up below examines [main at `2e0b8d9`](https://github.com/markur4/LTCook/commit/2e0b8d92ee330e553b89a867c642715c3f327324) after all three merged. This document reconciles the stranded #196 report with current main and records remaining ownership issues without undoing completed work.

- [Decisions and acceptance](#decisions-and-acceptance)
- [Original CSC sequencing decisions](#original-csc-sequencing-decisions)
- [Findings](#findings)
- [Second CSC scan and remaining architecture](#second-csc-scan-and-remaining-architecture)
- [Coverage and existing backlog](#coverage-and-existing-backlog)
- [Implementation evidence](#implementation-evidence)

## Decisions and acceptance

- One TypeScript runtime owns coordination and SQLite. Core owns dispatch and
  consent. Teams declare routing and assignee selection. AppRC owns
  configuration and installation. Pi and Paseo own native history. Session
  Memory records derived conversation evidence. Paseo projects confirmed state.
- Preserve intended workflows, GUI navigation, approval and review boundaries,
  same-version recovery, and uncertain-send handling. Internal APIs and
  persistence can change with the repository's prototype reset policy. Public
  API changes require versioning, caller updates, and representative package
  verification. Actual installation resets require separate authorization.
- Preserve the managed Session binding, ordinary MCP workspace grant, and
  Session Memory peer scope as distinct authority checks. Keep policy ownership
  explicit while retaining provider-specific enforcement.
- Keep supported historical evaluation baselines identifiable. Verify behavior
  changes through Traditional Tests and the applicable Pi Agent Evals. See the
  [original decisions](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/code-smells.md#decisions-and-acceptance).

<a id="execution-order"></a>

## Original CSC sequencing decisions

The original order established the Explorer fix, tool authorization, then
runtime composition and coordination. It allowed independent Session Memory
recovery coverage and put measurement before optimization. The merged and
superseded outcomes below replace the old prerequisites. See the
[original sequence](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/code-smells.md#original-csc-sequencing-decisions)
and the [current backlog](BACKLOG.md).

## Findings

### CSC-01 — Tool classification and authorization disagree

**Delivered for the authorized binding/classification scope.** [#62](https://github.com/markur4/LTCook/pull/62) and [#66](https://github.com/markur4/LTCook/pull/66) corrected Explorer and managed HTTP authorization. [#199](https://github.com/markur4/LTCook/pull/199) supplies indexed native binding lookup, rejects stale/ambiguous bindings and consolidates managed tool classification; [#200](https://github.com/markur4/LTCook/pull/200) establishes [NativeWorkflowAuthority](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/native-workflow-authority.ts). Keep distinct native enforcement, ordinary workspace grants and conversation peer scopes. Further command/lifecycle and Deliver ownership is tracked in CSC-19/20, not a redo of #96.

### CSC-02 — HTTP constructs services also used by the tool catalog

**Partially delivered.** Shared construction, route families and Session activation were established by the earlier passes. [#200](https://github.com/markur4/LTCook/pull/200) makes HTTP and MCP share one catalog. Startup still owns service admission/subscriptions and RuntimeApi still owns many route families and generic failure handling. CSC-21 / [#206](https://github.com/markur4/LTCook/issues/206) owns this residual scope.

### CSC-03 — Session Memory concentrates recording, inference, retrieval, and handoff

**Superseded in its original form.** The old Session Memory service concentrated
recording, model inference, retrieval, and handoff. [PR #132](https://github.com/markur4/LTCook/pull/132)
retired Tracker and removed those production inference paths with
[#131](https://github.com/markur4/LTCook/issues/131). The current
[ConversationRecords](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/session-memory/conversation.ts)
and [conversation evidence documentation](docs/Explanations.md#session-memory-and-conversation-evidence)
describe the surviving behavior. Recheck current recovery and evidence contracts
when changing them. The original decomposition prescription is historical.

### CSC-04 — RuntimeController concentrates coordination responsibilities

**Partially delivered.** [#74](https://github.com/markur4/LTCook/pull/74) established scheduler/task gate sharing; [#200](https://github.com/markur4/LTCook/pull/200) moved native workflow authority into an explicit owner. RuntimeController still has 5,925 lines, an approximately 780-line command dispatcher, and substantial checkout, delivery and native lifecycle state and operations. CSC-19 / [#204](https://github.com/markur4/LTCook/issues/204) and CSC-20 / [#205](https://github.com/markur4/LTCook/issues/205) own specific residual responsibilities. Workflow progression and BugFix delivery consolidation remain deliberately deferred under [#194](https://github.com/markur4/LTCook/issues/194) and [#195](https://github.com/markur4/LTCook/issues/195).

### CSC-05 — Backend contracts sit under the Paseo plugin

**Partially delivered.** [#66](https://github.com/markur4/LTCook/pull/66) moved tool metadata to runtime tools. [#200](https://github.com/markur4/LTCook/pull/200) assigns [timeline decoding](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/integrations/paseo-memory-source.ts) to the Paseo integration and the [message contract](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/session-memory/message.ts) and text to Session Memory. Catalog and Instruction Audit still import plugin-owned domain schemas and redaction. CSC-22 / [#207](https://github.com/markur4/LTCook/issues/207) owns the residual dependency inversion; verify actual installed plugin resolution.

### CSC-06A — Managed authorization repeats broad reads

**Binding lookup delivered; performance unmeasured.** [#199](https://github.com/markur4/LTCook/pull/199) adds [native identity indexes and scoped queries](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/storage/coordination.ts#L1034-L1061). Preserve fresh authority reads; do not introduce persistent authority caches. Broader Pass-scoped scheduling reads remain under deferred [#194](https://github.com/markur4/LTCook/issues/194). No measured latency improvement is claimed.

### CSC-06B — Broad Memory search walks original history

**Measured and deferred.** The [pilot](#retrieval-measurements) met its
deadlines and recall checks. The current conversation evidence implementation
still distinguishes exact lookup, broad discovery, and handoff. Revisit
indexing when representative load exposes deadline or recall issues. Preserve
epoch, workspace and peer scope, citations, and truthful partial results.
[#98](https://github.com/markur4/LTCook/issues/98)

### CSC-06C — Live workspace preparation uses synchronous I/O

**Delivered.** [PR #75](https://github.com/markur4/LTCook/pull/75) shipped async AppRC preparation, bounded
reuse, fingerprint checks, and shared Pi-home serialization.
[Workspace preparation measurements](#workspace-preparation-measurements)
qualify the tested workload. Installed cold overhead and hit rates remain
unmeasured. [Closed issue #99](https://github.com/markur4/LTCook/issues/99)

### CSC-07 — Production Memory carries historical evaluation strategies

**Superseded in production.** [PR #64](https://github.com/markur4/LTCook/pull/64) first added recovery
coverage for the then-current Markdown inference path. [PR #132](https://github.com/markur4/LTCook/pull/132)
then removed the Tracker runtime and its Agent Evals. Current Session Memory
retains conversation evidence. Earlier summary qualification results describe
their recorded revisions. The old production-strategy extraction is obsolete.

### CSC-08 — Model and documentation contracts have split ownership

**Delivered.** [PR #76](https://github.com/markur4/LTCook/pull/76) introduced `@ltcook/model-contracts`
with packaged plugin verification. The
[current model composer](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/paseo-plugin/client/components/ModelComposerItem.tsx)
consumes it and [repository routing](docs/Development.md#repository-routing)
documents the package, alias validation, AppRC settings, and deployment.
[PR #178](https://github.com/markur4/LTCook/pull/178) shipped the Paseo settings editor under
[#176](https://github.com/markur4/LTCook/issues/176). [#100](https://github.com/markur4/LTCook/issues/100) records the original scope.

### CSC-09 — Adapters discard actionable failure detail

**Partially delivered.** [#200](https://github.com/markur4/LTCook/pull/200) improves RIED failure mapping, with distinct denied, changed-checkout, unavailable and unexpected results. [RuntimeApi](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/integrations/runtime-api.ts#L1201-L1206) still maps general uncaught failures to HTTP 400; [publication](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/runtime.ts#L1093-L1130) still reports a generic pending event. [#206](https://github.com/markur4/LTCook/issues/206) owns residual transport/error semantics; [#205](https://github.com/markur4/LTCook/issues/205) owns delivery-specific outcomes and [#194](https://github.com/markur4/LTCook/issues/194) retains deferred workflow recovery projection. Preserve redaction, hard authority gates and unaffected work outside failed scope.

### CSC-10 — Native Modes and Goal documents are missing from the workflow panel

**Delivered.** [Core #189](https://github.com/markur4/LTCook/pull/189), [Goal #190](https://github.com/markur4/LTCook/pull/190), [Deliver #191](https://github.com/markur4/LTCook/pull/191) and [Paseo GUI #193](https://github.com/markur4/LTCook/pull/193) are merged. #193 exposes distinct Mode, Phase and Goal state, Goal document navigation and workflow controls. [#187](https://github.com/markur4/LTCook/issues/187) owns the original feature. New managed Chat and editable document work are independently scoped under [#203](https://github.com/markur4/LTCook/issues/203) and [#202](https://github.com/markur4/LTCook/issues/202).

### CSC-11 — Pass progression has multiple decision owners

**Deliberately deferred for this Goal.** Do not promote or implement this finding during the follow-up.

**Open, major architectural finding.** Core's
[execution and Goal dispatch checks](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L3060-L3134),
[Goal reconciliation](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L3241-L3367),
and the [Pass scheduler](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/pass-scheduler.ts#L83-L215)
each contribute decisions about eligibility and completion. Give Core one
owner for progression. Planning supplies approved scope, Goal supplies pursuit
strategy, the scheduler dispatches, and Deliver supplies verified outcomes.
[#194](https://github.com/markur4/LTCook/issues/194)

### CSC-12 — BugFix uses a second delivery architecture

**Deliberately deferred for this Goal.** Do not promote or implement this finding during the follow-up.

**Open, major architectural finding.** [BugFix delivery](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/services/bugfix-delivery.ts#L539-L730)
implements commit, push, PR, integration, and recovery operations alongside
[managed Deliver](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/operations/deliver-service.ts).
Core also has a [special BugFix Pass completion path](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L2766-L2786).
Make BugFix a consumer of common operations where the contracts agree,
preserving the narrow repair grant, exact review, and recovery evidence.
[#195](https://github.com/markur4/LTCook/issues/195) · [Related Deliver and Run scope](https://github.com/markur4/LTCook/issues/144)

### CSC-13 — Standard execution Tasks depend on Leader interpretation

**Deliberately deferred for this Goal.** Do not promote or implement this finding during the follow-up.

**Open, behavior change to qualify.** After Plan approval, Core's
[scheduling handoff](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L5328-L5410)
asks the Leader to register execution Tasks and routine lifecycle dependencies.
Derive the standard lifecycle Tasks where the approved Plan supplies enough
structure. Leave implementation Task design with the Leader. Resolve optional
review, checkout, and Team-specific cases, then measure the effect with matched
Agent Evals. [#194](https://github.com/markur4/LTCook/issues/194)

### CSC-14 — Feature ownership is difficult to trace across runtime directories

**Partially delivered.** [#201](https://github.com/markur4/LTCook/pull/201) moves the Compose tree to `containers/` and the controller to `runtime/src/integrations/containers.ts`, preserving runtime Services and verifying the package layout. [#95](https://github.com/markur4/LTCook/issues/95) is complete. Further subsystem co-location should follow real ownership changes under CSC-19–22, not a generic directory shuffle. Preserve public Team, Guidance and Workflow API boundaries where they serve consumers.

### CSC-15 — Paseo internals broaden the cost of host upgrades

**Deferred, upgrade risk.** The [patch inventory](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/paseo-patches/README.md)
records web patches and digest-bound native modifications for the installed pin.
Prefer supported host contracts when equivalent and keep necessary adaptations
at the Paseo boundary. Apply the inventory's retirement criteria to the exact
candidate, including installed plugin and native workflow checks.
[#128](https://github.com/markur4/LTCook/issues/128) owns candidate and platform selection and patch qualification.

### CSC-16 — The architecture backlog describes replaced implementations

**Reconciliation required on main.** [#192](https://github.com/markur4/LTCook/pull/192) retired legacy plans and improved Deliver guidance. The documentation-only branch of [#196](https://github.com/markur4/LTCook/pull/196) never merged, so main at the second scan still carried the older CSC report, obsolete Session Memory/model backlog work and omitted the documented deferrals. This draft carries forward the earlier report and reconciles the current backlog without undoing #199–201. Retain the original and new finding IDs and evidence.

### CSC-17 — Runtime state should provide consistent recovery guidance

**Deliberately deferred for this Goal.** Do not promote or implement this finding during the follow-up.

**Open, shared with workflow progression.** The
[Session snapshot](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/session-snapshot.ts#L42-L115),
[Goal reconciliation](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L3241-L3367),
and GUI project different portions of blockers and progress. Define an existing
runtime projection that identifies the affected scope, reason, available next
action, and whether user action is required. Align the future projection with
the confirmed Mode UI work. [#194](https://github.com/markur4/LTCook/issues/194) · [Draft PR #193](https://github.com/markur4/LTCook/pull/193)

### CSC-18 — Oversized integration tests mirror the controller architecture

**Improved in #200 and #201.** The original scan identified large planning, native boundary, GUI and workspace MCP integration tests. Dedicated Goal and workspace-tool suites and extracted managed Codex/browser workflow scenarios now coexist with the original system acceptance entry points. See [#200](https://github.com/markur4/LTCook/pull/200) and [#201](https://github.com/markur4/LTCook/pull/201). At the reviewed tree, runtime-planning.test.ts is 67,636 bytes (92,344 before the approved Passes), and native-boundary.test.ts is 70,387 (79,709 before). The GUI acceptance and workspace MCP drivers remain large but have extracted scenarios. No lost coverage was demonstrated; the Pass reports retain the system flows and 823 Bun passes. Keep tests aligned with actual ownership during new changes; do not require another isolated file-size refactor.

## Second CSC scan and remaining architecture

**Revision:** [`2e0b8d92ee330e553b89a867c642715c3f327324`](https://github.com/markur4/LTCook/commit/2e0b8d92ee330e553b89a867c642715c3f327324). **Scope:** primary architecture, traversal, efficiency, documentation, errors, UX, and cleanup, excluding optional edge-case bugs. Breaking changes for clarity may be proposed; this is investigation/documentation only. The previous approved scope landed in [#199](https://github.com/markur4/LTCook/pull/199), [#200](https://github.com/markur4/LTCook/pull/200) and [#201](https://github.com/markur4/LTCook/pull/201); #96, #97 and #95 closed. Keep those delivery records closed and track distinct residual scopes below rather than reopen the entire historical Pass. The earlier baseline was `0d95f4786905d95a079e0f6192e28873fd623663`.

| Production file                         | Before (bytes) | After (bytes) |
| --------------------------------------- | -------------: | ------------: |
| runtime/src/core/runtime.ts             |         244905 |        241067 |
| runtime/src/main.ts                     |          46757 |         46739 |
| runtime/src/integrations/runtime-api.ts |          48855 |         48897 |

File sizes screen for possible coupling; acceptance is actual ownership, not LOC reduction. NativeWorkflowAuthority (186 lines) and targeted binding lookup are genuine improvements. Composition and HTTP responsibilities have changed little since the first scan.

### CSC-19 — Core command families and native member lifecycle lack cohesive owners

**Open / P2 E1 / Code smell.** [#204](https://github.com/markur4/LTCook/issues/204). The [controller state](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/runtime.ts#L180-L403) still combines creation, reconciliation, delivery, and execution. [execute](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/runtime.ts#L3483-L3552) separately enumerates command names for scheduler, publication and observation after [executeCommand](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/runtime.ts#L3679-L4459). [Native member recovery](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/runtime.ts#L4813-L4948) maintains agent inventory and binding creation beside SubagentLifecycle. Changing one command or agent lifecycle operation requires traversing several controller regions.

**Required correction:** Route commands to actual family owners with a single explicit declaration of their effects; keep effect order and fresh authorization. Move native inventory, creation and reconciliation state to a lifecycle owner. Preserve serialization, approval, role checks and uncertain-action recovery. Verify dispatch/rejection, normal creation, uncertain creation/send and restart. No workflow progression or Task-generation changes (#194), no BugFix delivery consolidation (#195).

**Implementation candidate.** [PR #210](https://github.com/markur4/LTCook/pull/210) gives command families their registrations and ordered effects. The native member lifecycle owns inventory and binding creation. Core records the durable report and exact approval before follow-up, and focused recovery checks exercise a rejected scheduler attempt after each write. The accepted revision and full verification evidence belong to the Pass report.

### CSC-20 — Managed checkout and Deliver coordination remain controller-owned

**Open / P2 E1 / Code smell.** [#205](https://github.com/markur4/LTCook/issues/205). [Delivery binding/journal/publication/cleanup](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/runtime.ts#L420-L1578) spans about 1,160 lines. [Checkout preparation and resolution](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/runtime.ts#L1684-L2086) add another large section. The controller owns in-flight preparation and publication maps. [Deliver service](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/operations/deliver-service.ts#L139-L172) uses narrow ports, but [the integration](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/integrations/deliver-runtime.ts#L176) still depends on the controller.

**Required correction:** Give checkout identity/preparation/reconciliation and managed delivery journal/publication/retirement explicit operations and state owners. Reuse existing primitives; keep one journal and checkout record, and narrow Deliver's integration ports. Preserve exact reviewed revision, checkout and repository identity, one worktree per Pass, safe cleanup and uncertain mutation recovery. Verify prepare/adopt through publication and release, stale denial, recovery and multi-Pass evidence. Do not change Goal progression or reuse BugFix delivery yet.

**Implementation candidate.** [PR #212](https://github.com/markur4/LTCook/pull/212) moves checkout identity, preparation and release, Deliver evidence and records, and workflow publication into explicit owners. The Deliver adapter has a narrow port for those operations. Verification and accepted revision are recorded by the Pass.

### CSC-21 — Application composition and HTTP transport own service behavior and coarse errors

**Open / P2 E1 / Code smell.** [#206](https://github.com/markur4/LTCook/issues/206). [Startup and shutdown](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/main.ts#L190-L268) maintain individual handles and timers; [Audit subscriptions](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/main.ts#L670-L748) and [BugHunter admission](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/main.ts#L765-L885) put service behavior in startup. [RuntimeApi wiring](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/integrations/runtime-api.ts#L230-L385) holds numerous setters; its [handler](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/integrations/runtime-api.ts#L465) owns both route admission and service-specific operations. [General failure handling](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/integrations/runtime-api.ts#L1201-L1206) collapses unexpected failures into 400 despite the more useful [RIED mapping](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/integrations/runtime-tool-routes.ts#L128-L173).

**Required correction:** Service owners own admission, polling, subscriptions and teardown. Composition connects dependencies and readiness. Declare route method, caller authority and handler together at the owning boundary. Use small safe failure classes based on actual callers; distinguish invalid, forbidden, conflict, unavailable, unexpected and uncertain outcomes. Preserve redaction, one listener, distinct MCP authority and startup-before-ready. Verify optional service absence, start/stop, foreground admission, failure mapping and affected native clients. Coordinate delivery-specific outcomes with CSC-20; defer #194 workflow-wide recovery projection and #129 hosted inference diagnostics.

**Implementation candidate.** [PR #213](https://github.com/markur4/LTCook/pull/213) moves BugHunter admission and polling and Audit observations to lifecycle owners. HTTP dispatch uses route declarations and distinguishes known command outcomes and rejected requests from unexpected errors. A saved Session read can request its exact native Leader identity without activating the Session. Verification and accepted revision are recorded by the Pass.

### CSC-22 — Catalog and Instruction Audit domain contracts depend on Paseo RPC modules

**Open / P2 E1 / Code smell.** [#207](https://github.com/markur4/LTCook/issues/207). [Audit service](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/services/instruction-audit/service.ts#L1-L20), [Catalog](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/services/catalog/service.ts#L1-L36) and [harness adapters](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/services/catalog/harnesses.ts#L1-L30) import plugin-owned schemas, registry metadata or redaction. [Catalog schemas](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/paseo-plugin/shared/catalog.ts#L7-L158) and [Audit schemas](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/paseo-plugin/shared/instruction-audit.ts#L1-L147) are co-located with Paseo RPC declarations. The installed model-contracts package and the conversation ownership extraction demonstrate alternatives.

**Required correction:** Put neutral schemas, types, relevant metadata and diagnostic redaction in actual domain owners; keep Paseo RPC and UI DTOs at the adapter. One schema owner, no duplicate compatibility definitions. Verify installed plugin imports, Catalog discovered/applicable/observed distinction, audit scope, redaction, freshness and representative native/GUI flows. No general shared-module dumping ground.

**Implementation candidate.** [PR #214](https://github.com/markur4/LTCook/pull/214) gives Catalog, Instruction Audit and shared diagnostic redaction purpose-specific exports in the inspection-contracts workspace. Service and Paseo consumers use those exports. Bundle staging checks the source and compiled package entry points. Verification and accepted revision are recorded by the Pass.

### Primary operation traces and coverage

- **Managed native tool:** adapter -> current bound identity -> Core tool policy -> NativeWorkflowAuthority native policy -> provider enforcement. [Core call path](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/core/runtime.ts#L5395-L5533), [indexed lookup](https://github.com/markur4/LTCook/blob/2e0b8d92ee330e553b89a867c642715c3f327324/runtime/src/storage/coordination.ts#L1034-L1061). Preserve the distinct ordinary MCP grant and peer scope. No new primary-path bug or authority bypass was established.
- **Command:** authenticated Session/agent -> controller command family -> durable mutation -> scheduling/publication/worktree/observation effect lists. Ownership and the duplication are observed; no lost effect is asserted without a reproduction.
- **Delivery:** bound scope and checkout -> existing Deliver service -> journal/review/integration evidence -> Core publication/cleanup. Do not merge the separate BugFix engine in this Goal.
- **Efficiency:** targeted native identity lookups landed; no new timings. Existing bounded Catalog snapshots and parallel discovery remain good precedents. Broader Pass-scoped reads and conversation indexing remain deferred; no speculative caching framework.
- **Errors/UX:** RIED distinction is delivered; remaining generic HTTP/publication failures are source-observed, not a confirmed live regression. Scope and safe recovery semantics matter more than formatting. No exhaustive logging-level or edge-case scan.
- **Cleanup/traversal:** container separation and test extraction landed. No demonstrated unused module or test suitable for deletion; remove obsolete paths only when callers and package verification prove replacement.
- **Verification:** This is a static GitHub review of named primary paths, not a local execution or full source census. [Pass 3 report](https://github.com/markur4/LTCook/pull/201#issuecomment-7384808164) records 823 Bun passes, two existing skips, 312 Python unit and five integration passes plus package, Compose and offline native/GUI qualification. Five hosted CI failures reproduced on the baseline per the reports. Re-establish current local baseline and test exact candidates during Pass-Preparation. No new tests, live Agent Evals, native execution or performance measurement were performed here.

### Proposed execution order

Design the target ownership and operation traces across all four proposed Passes before approval. Then implement independently integrable changes in this order: (1) #204 command/member lifecycle; (2) #205 checkout and delivery; (3) #206 composition/transport; (4) #207 domain contracts and packaging. Where source evidence requires adjusting dependencies, revise the Plan before approval. Tests, documentation and obsolete-path cleanup belong with their owning Pass. Keep #194, #195, #128, #98 and Run #147 outside this Goal, and coordinate separately owned #197, #202, #203. One overall Plan approval; one worktree/branch/draft PR per implementation Pass. No implementation authorized by this report.

## Coverage and existing backlog

The scan traced primary failures, architecture and traversal, efficiency,
documentation, errors, messages, and cleanup candidates. The follow-up
compared current source, issue dispositions, and the changed files of the Mode
GUI draft. It is a static review. It does not establish installed behavior,
live model results, or the performance of proposed changes. The Catalog's
[bounded snapshots](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/services/catalog/service.ts#L1023-L1036),
[in-flight deduplication](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/services/catalog/service.ts#L782-L818),
and [parallel adapter discovery](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/services/catalog/service.ts#L946-L975)
are existing mechanisms to preserve.

The first coordination export ended during CSC-17; CSC-18 is reconstructed from the original scan, test tree and the merged Pass reports above. Earlier findings are historical and the second scan records their current disposition. The previous report remains available on [#196's original branch](https://github.com/markur4/LTCook/blob/210f90af25828c9701f07c46cb758d04dc82aded/code-smells.md).

## Implementation evidence

| Finding                 | Verified disposition on the reviewed main                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CSC-01, CSC-05, CSC-06A | Explorer correction and scoped managed HTTP lookup merged in [#62](https://github.com/markur4/LTCook/pull/62) and [#66](https://github.com/markur4/LTCook/pull/66). [#199](https://github.com/markur4/LTCook/pull/199) delivered indexed bindings and shared classification; [#200](https://github.com/markur4/LTCook/pull/200) delivered native authority and conversation contract ownership. CSC-22 remains open.                                                                                |
| CSC-02, CSC-04          | Shared construction, route extraction, Session activation, scheduler and projection merged in [#68](https://github.com/markur4/LTCook/pull/68), [#70](https://github.com/markur4/LTCook/pull/70), [#71](https://github.com/markur4/LTCook/pull/71), [#72](https://github.com/markur4/LTCook/pull/72), and [#74](https://github.com/markur4/LTCook/pull/74). [#200](https://github.com/markur4/LTCook/pull/200) delivered native policy and shared transport ownership; residual CSC-19–21 are open. |
| CSC-03, CSC-07          | [#64](https://github.com/markur4/LTCook/pull/64) and [#77](https://github.com/markur4/LTCook/pull/77) verified recovery on historical production profiles. [#132](https://github.com/markur4/LTCook/pull/132) retired Tracker and superseded the old extraction.                                                                                                                                                                                                                                    |
| CSC-06B, CSC-06C        | See the measured workloads below. [#75](https://github.com/markur4/LTCook/pull/75) delivered the async preparation fix.                                                                                                                                                                                                                                                                                                                                                                             |
| CSC-08                  | Neutral contracts and routing shipped in [#76](https://github.com/markur4/LTCook/pull/76) and the editor in [#178](https://github.com/markur4/LTCook/pull/178).                                                                                                                                                                                                                                                                                                                                     |
| CSC-10                  | Core [#189](https://github.com/markur4/LTCook/pull/189), Goal [#190](https://github.com/markur4/LTCook/pull/190), and Deliver [#191](https://github.com/markur4/LTCook/pull/191) merged. Paseo [#193](https://github.com/markur4/LTCook/pull/193) merged.                                                                                                                                                                                                                                           |
| CSC-14, CSC-18          | [#201](https://github.com/markur4/LTCook/pull/201) delivered container separation and system scenario organization; [#200](https://github.com/markur4/LTCook/pull/200) extracted Goal/native workspace suites.                                                                                                                                                                                                                                                                                      |

The [historical implementation record](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/code-smells.md#implementation-evidence)
holds the original candidate-specific verification, including the offline
clockwork and recovery runs and their limits.

### Retrieval measurements

The pilot used fixture Pi histories, the pinned Paseo daemon over loopback,
and disposable SQLite state. Exact lookup took one page at 96, 960, and 9,600
messages and found its expected source in every run. Targeted broad search
read 2, 20, and 200 pages at those sizes. Its 9,600-message median was
71.13 ms. A four-peer search read 422 pages and about 1 MB of decoded message
text, with a median of 51.64 ms. It found all four labeled sources in each
sample.

Current-context handoff used one page with a median of 0.80 ms. Handoff with
original recovery used 200 pages with a median of 63.11 ms and found both
expected sources. The measured search and handoff paths stayed inside their
5-second and 500-ms deadlines. These warm loopback results show the scaling
of small fixture messages. Installed latency under load and recall on other
corpora remain open questions.
See [Measure authorized conversation retrieval scaling](https://github.com/markur4/LTCook/issues/98).

### Workspace preparation measurements

Five disposable helper runs per path measured a median Node timer delay of
203.09 ms with synchronous preparation and 1.64 ms with the async draft. Total
helper time remained close to 200 ms on both paths. The original cache retained
2,001 distinct synthetic entries. The replacement retains up to 128 completed
entries and checks generated outputs after concurrent writes to the same Pi
home. Earlier timing evidence predates the source-version check.

The regression tests reproduced stale reuse in the earlier implementation after
a same-size edit or a transient workspace marker. The corrected fixture verifies
Python-emitted guards through the TypeScript parser and cache. Stable input
still reuses the prepared environment. Installed cold overhead and hit rates
remain unmeasured. [Workspace preparation](https://github.com/markur4/LTCook/pull/75)

See [Measure live workspace preparation and cache growth](https://github.com/markur4/LTCook/issues/99).
