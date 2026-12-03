# LTCook architectural code smell cleanup

**Scope.** The original architectural review covered `36f7702` and checked
affected paths on `58e951c`. This update records the December 3, 2026 scan
of [`main` at `5e414b8`](https://github.com/markur4/LTCook/commit/5e414b83da08f32389ad69c2cdc08d24f4fae91d),
including [Native Modes / Deliver PR #191](https://github.com/markur4/LTCook/pull/191).
The review covers major ownership, traversal, and primary workflows. The
optional deep edge-case scan was declined. GitHub Issues own actionable scope
and [BACKLOG.md](BACKLOG.md#architecture-follow-ups) owns Pass order.
[CSC coordination PR #196](https://github.com/markur4/LTCook/pull/196#pass-sequence)
tracks dependencies, execution PRs, and outstanding decisions.

- [Decisions and acceptance](#decisions-and-acceptance)
- [Original CSC sequencing decisions](#original-csc-sequencing-decisions)
- [Findings](#findings)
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

**Partially delivered.** The read-only Pi Explorer denial was fixed in
[PR #62](https://github.com/markur4/LTCook/pull/62). [PR #66](https://github.com/markur4/LTCook/pull/66) consolidated managed HTTP
classification and binding lookup. The cross-harness path still spans
[tool capabilities](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/tools/capabilities.ts),
[MCP](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/integrations/mcp.ts#L369-L453),
[Core](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L5489-L5797),
[Pi native policy](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/integrations/native-policy.ts), and
[Codex native workflow policy](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/paseo-patches/idle-restart/workflow-policy.mjs).
[#96](https://github.com/markur4/LTCook/issues/96) owns the remaining policy and bound-member work. Verify
shared decisions at each enforcement boundary and retain current authenticated
authority throughout.

### CSC-02 — HTTP constructs services also used by the tool catalog

**Delivered for shared construction and named HTTP route families.**
[Runtime startup](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/main.ts) now injects shared services,
and HTTP and MCP invoke through the shared catalog. Activity, tool, and Session
routes and Session activation have explicit owners. Further Core and transport
extraction belongs to [#97](https://github.com/markur4/LTCook/issues/97).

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

**Open, major architectural finding.**
[RuntimeController construction](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L180-L394)
still binds many subsystem callbacks back to the controller. It combines native
bindings, scheduling, Planning and Goal coordination, worktrees, Deliver,
BugFix, authorization, projections, and recovery. The file is about 6,000
lines at the scan revision. [Command handling](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L3579-L4553)
spans an outer set of scheduling, publication, and observation decisions and an
inner dispatch body of about 780 lines.

Give the existing owners their operations and state, retaining one runtime and
explicit cross-subsystem coordination. Preserve serialization, review and consent,
fresh reads around external actions, and recovery without replay of uncertain
actions. [#97](https://github.com/markur4/LTCook/issues/97) owns decomposition, with workflow policy in
[#194](https://github.com/markur4/LTCook/issues/194) and BugFix delivery in [#195](https://github.com/markur4/LTCook/issues/195).

### CSC-05 — Backend contracts sit under the Paseo plugin

**Partially delivered.** [PR #66](https://github.com/markur4/LTCook/pull/66) moved tool metadata to
runtime tools. Surviving examples include the
[conversation unit type](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/session-memory/units.ts#L1-L5)
and [Paseo history adapter](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/integrations/paseo-memory.ts#L1-L18)
depending on a plugin-owned timeline decoder, and
[Instruction Audit](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/services/instruction-audit/service.ts#L1-L20)
depending on plugin Catalog contracts. Move neutral contracts when a concrete
consumer needs them and verify installed plugin resolution. Track tool ownership
in [#96](https://github.com/markur4/LTCook/issues/96) and the remaining backend boundaries in
[#97](https://github.com/markur4/LTCook/issues/97).

### CSC-06A — Managed authorization repeats broad reads

**Partially delivered, additional cost unmeasured.** [PR #66](https://github.com/markur4/LTCook/pull/66)
removed broad projections from the managed HTTP authorization path. The
[native agent-to-Session lookup](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L1579-L1588)
still scans Sessions and bindings. The
[scheduler](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/pass-scheduler.ts#L115-L215)
repeatedly filters Session-wide Task reads by Pass. Qualify targeted lookups
and revision-aware queries in [#96](https://github.com/markur4/LTCook/issues/96) and [#194](https://github.com/markur4/LTCook/issues/194).
Prefer fresh authority reads. Retain the scheduler's post-send refresh.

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

**Open.** [RuntimeApi](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/integrations/runtime-api.ts#L1069-L1075)
maps uncaught request errors to HTTP 400. The
[Pi adapter](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/integrations/pi-extension.ts#L845-L865)
can reduce RIED failures to a status code. The
[publication path](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L1093-L1130)
can emit a generic pending event. [#97](https://github.com/markur4/LTCook/issues/97) owns transport
failure mapping. [#194](https://github.com/markur4/LTCook/issues/194) owns workflow recovery projection.
Use a small, caller-driven distinction among warning, degraded, retryable,
blocked, fatal, and unauthorized results. Preserve redaction, hard authority
gates, and unaffected work outside the failed scope.

### CSC-10 — Native Modes and Goal documents are missing from the workflow panel

**Confirmed on the reviewed main.** [Core Modes](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/workflow-api/commands.ts#L66-L72)
are Chat, Design, Plan, and Goal. [WorkflowStatus](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/paseo-plugin/client/screens/WorkflowStatus.tsx#L8-L27)
labels preparation, execution, and complete as Modes and omits the Goal
document action. Mode, workflow Phase, and Goal status are separate concepts.
[#187](https://github.com/markur4/LTCook/issues/187) already owns this feature. Its
[GUI draft #193](https://github.com/markur4/LTCook/pull/193) now implements separate
Mode, Phase, and Goal status and includes Goal document navigation in
[its reviewed draft revision](https://github.com/markur4/LTCook/blob/c166c870cfbe5aa817f74b90fdc12cc638d962b1/runtime/src/paseo-plugin/client/screens/WorkflowStatus.tsx).
Integration and packaged verification remain with that Pass.

### CSC-11 — Pass progression has multiple decision owners

**Open, major architectural finding.** Core's
[execution and Goal dispatch checks](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L3060-L3134),
[Goal reconciliation](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L3241-L3367),
and the [Pass scheduler](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/pass-scheduler.ts#L83-L215)
each contribute decisions about eligibility and completion. Give Core one
owner for progression. Planning supplies approved scope, Goal supplies pursuit
strategy, the scheduler dispatches, and Deliver supplies verified outcomes.
[#194](https://github.com/markur4/LTCook/issues/194)

### CSC-12 — BugFix uses a second delivery architecture

**Open, major architectural finding.** [BugFix delivery](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/services/bugfix-delivery.ts#L539-L730)
implements commit, push, PR, integration, and recovery operations alongside
[managed Deliver](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/operations/deliver-service.ts).
Core also has a [special BugFix Pass completion path](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L2766-L2786).
Make BugFix a consumer of common operations where the contracts agree,
preserving the narrow repair grant, exact review, and recovery evidence.
[#195](https://github.com/markur4/LTCook/issues/195) · [Related Deliver and Run scope](https://github.com/markur4/LTCook/issues/144)

### CSC-13 — Standard execution Tasks depend on Leader interpretation

**Open, behavior change to qualify.** After Plan approval, Core's
[scheduling handoff](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L5328-L5410)
asks the Leader to register execution Tasks and routine lifecycle dependencies.
Derive the standard lifecycle Tasks where the approved Plan supplies enough
structure. Leave implementation Task design with the Leader. Resolve optional
review, checkout, and Team-specific cases, then measure the effect with matched
Agent Evals. [#194](https://github.com/markur4/LTCook/issues/194)

### CSC-14 — Feature ownership is difficult to trace across runtime directories

**Open, incremental cleanup.** Deliver crosses Core, operations, tools,
workflow API, and adapters. BugHunter and conversation evidence also cross
multiple layers. The reverse dependencies in CSC-05 make the ownership problem
concrete. Co-locate domain operations and contracts as boundaries gain explicit
owners. Preserve the existing public Team, Guidance, and Workflow APIs where
they serve independent consumers. [#97](https://github.com/markur4/LTCook/issues/97) owns boundary work and
[#95](https://github.com/markur4/LTCook/issues/95) owns runtime Services and container deployment separation.

### CSC-15 — Paseo internals broaden the cost of host upgrades

**Deferred, upgrade risk.** The [patch inventory](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/paseo-patches/README.md)
records web patches and digest-bound native modifications for the installed pin.
Prefer supported host contracts when equivalent and keep necessary adaptations
at the Paseo boundary. Apply the inventory's retirement criteria to the exact
candidate, including installed plugin and native workflow checks.
[#128](https://github.com/markur4/LTCook/issues/128) owns candidate and platform selection and patch qualification.

### CSC-16 — The architecture backlog describes replaced implementations

**Reconciled in this update.** Historical CSC IDs and measurements remain
available. The report and backlog now distinguish merged prerequisites,
superseded production designs, deferred measurements, and open work. Use
[repository routing](docs/Development.md#repository-routing) for current owners.
[Draft PR #192](https://github.com/markur4/LTCook/pull/192) separately owns tracked legacy Plan retirement
and Deliver guidance. Its changes were outside the reviewed main.

### CSC-17 — Runtime state should provide consistent recovery guidance

**Open, shared with workflow progression.** The
[Session snapshot](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/session-snapshot.ts#L42-L115),
[Goal reconciliation](https://github.com/markur4/LTCook/blob/5e414b83da08f32389ad69c2cdc08d24f4fae91d/runtime/src/core/runtime.ts#L3241-L3367),
and GUI project different portions of blockers and progress. Define an existing
runtime projection that identifies the affected scope, reason, available next
action, and whether user action is required. Align the future projection with
the confirmed Mode UI work. [#194](https://github.com/markur4/LTCook/issues/194) · [Draft PR #193](https://github.com/markur4/LTCook/pull/193)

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

The original scan transcript available to this pass ends during the CSC-17
illustration. The report records the recoverable findings and independently
verified cleanup dispositions. The full historical report and prior
verification are linked below.

## Implementation evidence

| Finding | Verified disposition on the reviewed main |
| --- | --- |
| CSC-01, CSC-05, CSC-06A | Explorer correction and scoped managed HTTP lookup merged in [#62](https://github.com/markur4/LTCook/pull/62) and [#66](https://github.com/markur4/LTCook/pull/66). Cross-harness and remaining ownership work stays open. |
| CSC-02, CSC-04 | Shared construction, route extraction, Session activation, scheduler and projection merged in [#68](https://github.com/markur4/LTCook/pull/68), [#70](https://github.com/markur4/LTCook/pull/70), [#71](https://github.com/markur4/LTCook/pull/71), [#72](https://github.com/markur4/LTCook/pull/72), and [#74](https://github.com/markur4/LTCook/pull/74). Runtime coordination remains open. |
| CSC-03, CSC-07 | [#64](https://github.com/markur4/LTCook/pull/64) and [#77](https://github.com/markur4/LTCook/pull/77) verified recovery on historical production profiles. [#132](https://github.com/markur4/LTCook/pull/132) retired Tracker and superseded the old extraction. |
| CSC-06B, CSC-06C | See the measured workloads below. [#75](https://github.com/markur4/LTCook/pull/75) delivered the async preparation fix. |
| CSC-08 | Neutral contracts and routing shipped in [#76](https://github.com/markur4/LTCook/pull/76) and the editor in [#178](https://github.com/markur4/LTCook/pull/178). |
| CSC-10 | Core [#189](https://github.com/markur4/LTCook/pull/189), Goal [#190](https://github.com/markur4/LTCook/pull/190), and Deliver [#191](https://github.com/markur4/LTCook/pull/191) merged. Paseo [#193](https://github.com/markur4/LTCook/pull/193) was in draft. |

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
