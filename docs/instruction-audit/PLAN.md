# Instruction Audit Service Goal Plan

**Status:** Approved. The Goal is implemented through two consecutive Passes into
`main`. [Issue #136](https://github.com/markur4/LTCook/issues/136) tracks the
combined outcome. [TODO.md](TODO.md) tracks the active Pass.

## Goal and scope

Deliver a persistent, read-only Instruction Audit in the Paseo Services
sidebar. Pass 1 delivers Manual Audit and the shared infrastructure. Pass 2
requires a verified and merged Pass 1 and starts in a new worktree from the
updated target. Approval covers both Passes in that order. Bring forward any
required Paseo plugin contract extension for separate approval before applying
it. Preserve the current Paseo pin and the existing CLI Current Setup,
Synthetic Setup, local semantic inference, static-only operation, and existing
Agent Evals capture behavior.

LTCook owns discovery, scope, coverage, model and provider authorization,
analysis, durable settings and findings, scheduling, and telemetry. Paseo owns
workspace selection, controls, reports, and native navigation. Reuse existing
Agent Evals loaders, static checks, model infrastructure, and reports.

### Coverage and analysis

- Limit both modes to authorized, file-backed LTCook Core and global guidance,
  selected Team and role guidance, supported harness instructions, repository and
  worktree rules, skills, and authorized references. Track discovery,
  applicability, and observed loading independently. Report exclusions,
  inaccessible sources and unknown applicability with reasons. Include authority,
  role, harness, phase, conditions and exceptions in scope. Coverage is complete
  only within the declared set. Live conversation and effective prompt capture
  for the service are deferred.
- Run existing static checks first. Compare scope-compatible obligations using
  references, shared obligations or capabilities, and semantic evidence. Include
  cross-file and cross-batch comparisons, including candidates with low wording
  similarity. Accept structured source IDs and evidence from the tool-free
  model. Verify ranges against actual source bytes. Report skipped, cancelled,
  and over-limit comparisons as incomplete.
- Persist settings, grants, sanitized reports, source references and hashes,
  and findings in the runtime. Retrieve excerpts locally under current access.
  Bind runs to workspace and worktree, applicable scope, inventory revision,
  content hashes, configuration, resolved model, run generation and
  authorization revision. Recheck those identities before atomic publication.
  Cache only within matching evidence, scope, model, analyzer and authorization
  boundaries. An outdated result may be kept as sanitized history.
- Preserve finding identity across line moves and model wording or severity
  changes. Expose active, stale, disputed and resolved states with confidence
  independent of severity. Resolve only on conclusive removal or loss of
  applicability, or current targeted reanalysis that establishes resolution.
  Missing suggestions and incomplete, failed or cancelled runs preserve
  unresolved findings. Mark disagreement on unchanged evidence as disputed.

### Sidebar and authorization

Keep the approved compact Services layout with immediate Run and Continuous
on/off controls, three independently collapsed sections, visible model settings
and conflict count, compact progress and errors, and a last full report link.
Manual defaults to `@mid high`; Continuous defaults to `@smol high` and is off.
Use the existing registry and supported reasoning levels. Persist separate
workspace settings. Reconnecting reloads runtime state without duplicating work.
Show unknown count before an adequate baseline and label partial findings.

Require hosted consent separately for Manual and Continuous. Manual offers
**Allow this audit only** and **Remember for this workspace and source scope**.
Bind authorization to the resolved provider, endpoint, data-handling boundary,
workspace, source scope and audit mode. Changes within an authorized boundary may
reuse approval. Recheck before dispatch and publication. Revocation blocks
admission, removes queued work, attempts to cancel active work, and prevents late
publication. Retain previously valid findings subject to access and retention
rules. Keep local static checks available with incomplete semantic coverage.
Never substitute another provider. Keep credentials, secrets, unrelated code,
raw conversations and captured system prompts out of hosted requests and logs.

## Pass 1 — Manual Instruction Audit and shared infrastructure

1. **P1.0 Prepare.** Confirm the remote target, create the shared branch and
   worktree, establish issue and checklist, and prepare isolated pinned Paseo.
2. **P1.1 Prove navigation.** First technical Task. Start with supported plugin
   interfaces at Paseo 0.16.0-beta.2 and upstream revision
   `23bae61535542a45ade7196a7b3c152705f16de3`. Follow the active workspace when the
   contribution can access it, otherwise use a compact authenticated workspace
   selector. At click time verify access and relocate the original content in
   the authorized checkout before native file open. Demonstrate a workspace
   source, separate Git worktree, authorized external global source, moved
   instruction, and deleted or inaccessible source. Accessible evidence opens
   the correct file at the verified range. Invalid or ambiguously relocated
   evidence reports an unavailable target. If necessary bring forward the
   smallest reusable optional contract addition. Use the existing native
   editor, tab layout and source navigation.
3. **P1.2 Build inventory and analyzer.** Reuse static checks, source and
   scope evidence, cross-source comparisons, deterministic range verification,
   and preserve current CLI model selection and behavior.
4. **P1.3 Implement hosted authorization and atomic publication.** Test
   unauthorized, one-time, remembered, changed boundary, revoked, expired,
   concurrent, and stale results. Capture the authorization and inventory
   revision at the correct dispatch and publication boundaries.
5. **P1.4 Ship Manual Audit and detailed reports.** Bind the result and current
   operation to the selected workspace. Deduplicate Run and reconnect. While
   Continuous is off, Manual still revalidates findings and local observation
   may detect stale evidence without scheduling inference. Keep non-conflict
   findings in the report and conflicts in the compact sidebar.
6. **P1.5 Verify, review, integrate.** Prove native navigation, deterministic
   behavior, CLI compatibility and both model defaults. Run the combined
   Pass review Task. Merge the approved revision and clean up its checkout
   after recording the acceptance evidence.

### Manual Audit finding evidence

| Category | Evidence |
| --- | --- |
| Contradiction | Scope-compatible instructions impose incompatible requirements. |
| Ambiguity | Verified wording supports materially different plausible readings. Advisory. |
| Redundancy | Verified wording repeats obligations within compatible scopes. Advisory. |
| Verbosity | A verified passage can be shortened while preserving requirements, conditions and exceptions. Advisory. |
| Outdated guidance | A verified change to a referenced file, command, capability or policy makes the instruction outdated. |
| Unavailable tools | An explicit reference fails a check against the relevant agent tool registry. |
| Instruction delivery failure | Authorized observations show a discrepancy between intended applicability and loaded instructions; otherwise report Not assessed. |

Both defaults must reach 90% conflict precision, 85% conflict recall, detect all
designated critical contradictions, and provide verified attribution for every
published navigable finding. Use the same independently labeled synthetic set
separate from tuning fixtures. Include positive and negative cases, cross-file
and cross-batch conflicts, exceptions, intentional overrides, role differences,
and attempts to manipulate the model. Report size, resolved models, coverage,
false positives, false negatives and usage per model. Failed qualification
holds Pass 1 open. Changing the default requires a decision.

## Pass 2 — Continuous Instruction Audit

1. **P2.0 Prepare.** Confirm the merge and acceptance of Pass 1. Create Pass 2's
   shared branch and worktree from updated `main`; activate its checklist.
2. **P2.1 Observe and reconcile.** Start a conflict-only baseline when enabled.
   Use file and runtime events, durable dirty scopes and snapshot comparison at
   restart. Invalidate all affected scopes when a shared source or activation
   changes. Coalesce bursts and retain the latest dirty version. Compare
   changed evidence with applicable unchanged sources.
3. **P2.2 Admit and account.** Schedule fairly across enabled workspaces. Give
   Manual priority over queued automatic work and defer automatic admission
   while foreground agents are active. Use the defaults below for baselines
   and retries. Persist accounting before dispatch; failed and cancelled
   requests count. Record actual usage where available. Preserve dirty scopes
   at the budget limit and report the pause. Let a bounded in-flight request
   yield or cancel where supported. Foreground agents never wait for it.
4. **P2.3 Activate controls and lifecycle.** Require recurring hosted
   authorization before enabling. Disabling invalidates automatic publication
   authority, cancels queued automatic work and attempts to cancel active
   requests. Preserve Manual, findings and configuration. Expose idle,
   monitoring, queued, auditing, paused, budget-limited, incomplete and error.
5. **P2.4 Verify, review, integrate.** Run deterministic checks and targeted
   incremental `@smol high` Agent Evals. Run the combined Pass review Task and
   Goal acceptance on the integrated candidate, merge, verify the merged
   revision, and clean up.

| Default scheduling limit | Value |
| --- | ---: |
| Concurrent audit inference requests per runtime | 1 |
| Per-workspace cooldown between automatic dispatches | 60 seconds |
| Automatic requests per workspace per rolling hour | 6 |
| Automatic requests per runtime per rolling hour | 12 |
| Automatic requests per runtime per rolling 24 hours | 24 |
| Input tokens per automatic request | 16,384 |
| Requested output tokens per automatic request | 4,096 |

Make limits configurable and honor lower provider ceilings. Manual Audit
remains subject to its existing execution and cost safeguards.

Pass 2 must demonstrate a single edit conflicting with unchanged evidence in
another file without an unrelated full audit, followed by targeted resolution.
Demonstrate shared-source and activation invalidation, rapid and sustained
edits under the budget, fairness, foreground admission, restart recovery,
disable and late-result fencing, continued Manual operation, and explicit
model disagreement. Failures, cancellations, incomplete coverage and outdated
runs cannot incorrectly resolve findings.

## Goal verification and delivery

- Extend existing Traditional Tests and native Linux Paseo acceptance. Run
  `just check`, `just test` (including the six-worker Python default), and
  affected native acceptance before each merge. Keep hosted CI evidence separate
  under `RELEASE_REQUIRE_CI=false`.
- Run bounded Agent Evals through the supported Pi route using only synthetic
  fixtures, one repetition by default and existing safeguards. Approved maximum
  is 24 dispatched requests per default model in Pass 1 and 12 for
  `@smol high` in Pass 2, including retries, each capped at 16,384 input and
  4,096 requested output tokens or the lower provider limit. Record checks,
  coverage and usage. A route or budget blocker leaves the gate pending.
- Use one shared branch, worktree and draft PR per Pass. The root owns Git,
  task acceptance, verification and merge. Scoped workers share the checkout.
  One Code Reviewer reviews each frozen combined Pass. Record checked revisions,
  actors, review, verification, comments and synchronization in the PR. Use
  ordinary, signed scoped commits and the established no-fast-forward route.
  Preserve the branch and worktree on failure; clean up only after successful
  integration. Releases and remote deployment require separate approval.
- Complete the Goal only after both merges into `main` and integrated verification
  of the sidebar and defaults, native source navigation, CLI, both default
  model qualifications, authorization, scheduling, and finding lifecycle.
