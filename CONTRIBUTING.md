# Contributing to `ltcook`

These conventions apply to human contributors and coding agents. Start here for
the normal contribution workflow; use [Development](docs/Development.md) for
detailed environment, packaging, and verification guidance.

<br>

---

### Table of Contents

1. [Before starting](#before-starting)
2. [Issues and backlog](#issues-and-backlog)
3. [Quick start](#quick-start)
   1. [Set up development](#set-up-development)
   2. [Run checks](#run-checks)
4. [Working conventions](#working-conventions)
5. [Documentation and generated files](#documentation-and-generated-files)
   1. [README maintenance](#readme-maintenance)
   2. [Generated files](#generated-files)
6. [Changelog](#changelog)
7. [Before submitting](#before-submitting)

---

<br>

# Before starting

Check [existing issues](https://github.com/markur4/LTCook/issues) and
[BACKLOG.md](BACKLOG.md) for overlapping work. Read the relevant component in
[Explanations](docs/Explanations.md), inspect its source and tests, and preserve
unrelated changes. Coding agents must also follow [AGENTS.md](AGENTS.md) and the
[Pi-first harness support policy](docs/Development.md#harness-support-policy).

---

<br>

# Issues and backlog

## Issue authoring

Read the target repository's [Work item form](.github/ISSUE_TEMPLATE/work-item.yml) before
publishing. For CLI, API, and BugHunter submissions, use its field labels as
Markdown headings in order. Supply concrete evidence and preserve useful
technical details and prior decisions below the required fields.

```markdown
### Problem

[What happens today, under what circumstances, and why does it matter?]

### Expected outcome

[What observable behavior, result, or decision would resolve this issue?]

### Evidence

[Give a concrete example, reproduction, observation, or source link.]
```

Fold Context into Problem and Observed while into Evidence. Keep Area and
Suggested next step where useful. Use **Blocked on** for the specific change
and link that block delivery. Use **Revisit when** for a deferred item's
observable trigger.

Below the required fields, keep the knowledge that saves the next agent from
repeating research: code locations, evidence links pinned to a commit, and
prior decisions. Then split the scope in two:

- **Acceptance:** the main path, plus failures that have actually happened or
  would lose user data. Each item becomes a required check.
- **Considered, not required:** other edge cases, guards, and risks found
  during research, each with its reasoning and links. Fold it in a
  `<details>` block. It is a record, not scope.

When revising an issue, move findings between these two parts rather than
deleting them. See [Project stage](AGENTS.md#project-stage) for how much to guard.

## Dependency triage

Use `Deferred` for repository-owned work deliberately postponed. Use
`waiting-on-upstream` for a committed integration blocked by a specific
dependency change. Keep that issue open with the blocker link and condition
for resuming. Keep it outside planned Passes and the ready view. During each
dependency upgrade, review both [Waiting on upstream](https://github.com/markur4/LTCook/issues?q=is%3Aissue%20is%3Aopen%20label%3Awaiting-on-upstream) and the
dependency-upgrade checklist. Record what cleared and what still blocks progress.

For a capability to watch, record the problem, expected outcome, evidence,
reopening condition, issue link, and last-check date and dependency revision in
the upgrade checklist. Verify the record and add its link to the original
issue before closing the issue as not planned.

[Ready](https://github.com/markur4/LTCook/issues?q=is%3Aissue%20is%3Aopen%20label%3Aaccepted%20-label%3ADeferred%20-label%3Awaiting-on-upstream%20-label%3A%22needs%20info%22) · [Waiting on upstream](https://github.com/markur4/LTCook/issues?q=is%3Aissue%20is%3Aopen%20label%3Awaiting-on-upstream)

## Backlog entry

```markdown
<a id="issue-NUMBER"></a>

## PRIORITY / EFFORT [TYPE] - _Short problem title_

- **Problem:** [What happens today and why it matters.]
- **Expected outcome:** [What would change, or what question would the investigation answer?]
- **Issue:** https://github.com/markur4/LTCook/issues/NUMBER
```

Use one or two plain sentences for each of the first two fields. Put full
evidence and implementation discussion in the issue. For Deferred entries,
append `- **Revisit when:**` with an observable event, threshold, or decision.
Preserve existing headings, classifications, Pass order, and published anchors.

## Record roles

| Record | Owns |
| --- | --- |
| GitHub Issues | Durable work and its details, evidence, scope, discussion, labels, and resolution. |
| `BACKLOG.md` | Concise issue summaries grouped into ordered planned Passes. Every actionable entry links to its GitHub Issue. |
| `agents/draft-pr/GOAL.md` | The objective, pursuit strategy, constraints, evidence, and stopping conditions for a managed Goal. |
| `agents/draft-pr/PLAN.md` | The scope and implementation approach of the active Plan, including every approved Pass. |
| `agents/draft-pr/TODO.md` | The active Pass's operational checklist for reproduction, implementation, tests, documentation, and delivery as applicable. |
| `CHANGELOG.md` | Notable delivered changes. |
| `CONTRIBUTING.md` | Shared rules for maintaining these records. |

Several TODO steps may implement one issue, and one Pass may address several
issues. Do not create an issue for each operational step. Keep one authoritative
active checklist rather than duplicating editable checkboxes across documents.

A multi-Pass Plan uses the first authorized repository's early draft PR as the
Plan anchor. Link the anchor from later Pass PRs when their readers have access.
Use the immutable approved Goal and Plan revisions in Deliver. Keep the
working Goal, Plan, and Tasks files protected from routine staging and preserve
the acknowledged publication links before retiring their checkout.

An orchestration PR records coordination, such as a Plan, proposed follow-ups,
or links to delivery evidence. Its merge settles that PR's documentation.
An implementation PR delivers a specific Pass to its agreed target after
the required verification and review. A PR can serve both roles, in which
case its merge supplies integration evidence only for the Pass it delivers.
Use ordinary issue references in coordination records and closing references
for the issue scope the implementation actually resolves.

Resume from the exact approved Plan and its Pass records. Account for each
approved Pass's acceptance, integration, and required cleanup, including work
with no open PR. Honor skips authorized by the approved strategy. Proposed
follow-ups remain proposals. After the Plan is complete, check the Goal's
success evidence and stopping conditions before recording Goal completion.

## Labels and focus

The workflow labels `accepted`, `needs info`, and `Deferred` coexist with
classification, other labels, and GitHub's native issue states.

| Label | Meaning |
| --- | --- |
| `accepted` | The issue belongs to the focused work. It does not assert that all information is available. |
| `needs info` | Specific missing information prevents the next step. State the unanswered question in the issue. |
| `Deferred` | Repository-owned work deliberately postponed. |

These labels are independent. `accepted` may coexist with `needs info`,
`Deferred`, or both. Adding `needs info` must not remove `accepted`. Remove
`needs info` when the information is supplied. Promote deferred work deliberately
when scheduling it. An issue in `BACKLOG.md` is accepted. New findings recorded as
issues do not automatically enter the focused backlog. If Actions is unavailable,
apply the required labels additively through the GitHub CLI or API.

## Classification

GitHub issue labels own Priority, Effort, and Type. At triage, assign exactly
one label in each of the following categories. Incoming reports can await
classification, including issues that already have `accepted`. Keep issue titles
concise and put evidence in the issue body.

| Category | Labels |
| --- | --- |
| Priority | `priority/P1`, `priority/P2`, `priority/P3` |
| Effort | `effort/E1`, `effort/E2`, `effort/E3` |
| Type | `type/bug`, `type/bug-risk`, `type/feature`, `type/code-smell`, `type/docs-drift`, `type/tooling`, `type/security`, `type/question` |

When reclassifying, read the current labels, add the intended classification,
and remove only the superseded labels in those categories. Confirm the result
and preserve unrelated labels. Use the confirmed values in the backlog heading
and TOC. Keep the entry anchored at `#issue-<number>` and retain published
anchors when changing headings would break existing links. Backlog placement
determines scheduling. Record incomplete writes in the active TODO and carry
them into the existing unfinished-work handoff if still pending.

## Schedule work

> [!CAUTION]
> These records can be published: Never record secrets, absolute paths, credentials, private host data, or speculative security claims. Use repository-relative source paths and complete GitHub issue URLs. 


> [!IMPORTANT]
> 
> ## Rules
> 1) Preserve the BACKLOG header and TOC. Follow the rules in this contribution guide.
> 1) Order planned Passes and their entries by intended execution. Group work by priorities, dependencies, shared implementation and checks, and effort. Keep `Deferred` last and preserve Ignore and other context before the queue.
> 1) Do not suggest issues for paths that are under `## Ignore`
> 1) Create or update a GitHub Issue for real, actionable, out-of-scope work. Add a concise, linked backlog entry when selected for scheduling. Reorder, batch, reconcile, or remove entries when useful.
> 1) Search open and closed issues and the backlog for the same outstanding scope. Reuse a matching issue, preserve relevant closed history, and reference related distinct issues from both records using complete issue URLs.
> 1) For a complete fix, use a closing issue reference in the pull request to `main` and remove the backlog entry in the same change. Use an ordinary reference for a partial fix and keep unresolved scope open. Follow this repository's [changelog rules](#changelog).
> 1) **Types:**
>       - **Bug**: Confirmed defect.
>       - **Feature**: New functionality.
>       - **Bug risk**: Potential defect with concrete evidence, not yet confirmed.
>       - **Code smell**: Implementation, architectural, maintainability or clarity issue that is not currently a defect.
>       - **Docs drift**: Documentation is stale, incomplete, or inconsistent.
>       - **Tooling**: Issue with build, test, lint, type-check, and general slowdown of developer workflow.
>       - **Security**: Evidence-backed security risk. Use Question for uncertainty.
>       - **Question**: Design, behavior, or ownership uncertainty needing investigation & maybe decision.
> 
> 1) **Priorities:**
>       - **P1**: Should be handled ASAP.
>       - **P2**: Should be handled before next release or milestone.
>       - **P3**: Useful cleanup for a later focused pass.
> 1) **Effort:**
>       - **E1**: Issue deserves its own focused pass.
>       - **E2**: Can be batched with a few other issues.
>       - **E3**: Can be batched with many other issues.
> 1) Use the [backlog entry format](#backlog-entry).



<br>

---

<br>

Agents may reorder the backlog to handle dependencies and blockers. When one item
cannot proceed, record its blocker on the existing issue and update the backlog
order when needed. Independent Tasks within an authorized Pass may continue. Do
not create an issue merely because work stalled. Create another issue only when
it represents separate actionable work. A `needs info` label does not
automatically defer the issue or remove it from the focus. Backlog organization
does not itself authorize a Pass to start.

## Create and maintain issues

Read this policy, the relevant backlog entries, and the issue's current body,
labels, state, and relevant comments before working. Search open and closed
issues before creating a record. Reuse an issue only when it covers the same
outstanding scope. Preserve relevant closed issues as history instead of
reopening them solely to avoid a similar title. After an uncertain creation
result, search for the created issue before retrying. Preserve source evidence
until the issue exists and covers its scope. Link related work in both issues
when useful.

Use the repository’s [Work item form](.github/ISSUE_TEMPLATE/work-item.yml) for findings. Keep the existing priority,
effort, and type format. Record concrete evidence and preserve useful detail. Do
not require new reproduction before transferring findings already supported by
recorded evidence. Create an issue only for real, actionable work not already
covered by another issue. Do not create issues for paths in the backlog's Ignore
section. Preserve existing content when updating an issue. Keep repository paths
relative in issue content, and follow the privacy rules above.
Link each scheduled issue using its canonical GitHub URL. Reference issues from
the active Pass plan, checklist, and implementing pull request when applicable.

Use the [issue-authoring guidance](#issue-authoring) for new submissions and editorial revisions.

If information blocks the next step, add `needs info` with the specific question
and keep `accepted` unchanged. Use issue comments for meaningful evidence,
questions, decisions, and delivery results. Avoid transcripts of routine agent
activity.

## Complete and hand off work

For a complete fix, link the issue to the pull request with a closing reference
such as `Closes #123` that closes it when merged to `main`. Remove its completed
backlog entry in the same change, finish the relevant TODO steps, and follow the
existing changelog policy. A partial fix uses an ordinary issue reference and
leaves unresolved scope open. A reopened issue needs a scheduling decision in
`BACKLOG.md`.

Before unfinished work leaves an active Pass, preserve its durable scope in an
existing or new issue and the appropriate backlog entry. Do not let the active
TODO become the only record of durable follow-up work.

Reconcile the issue, backlog, active plan, checklist, and pull request while
discovering, organizing, working, deferring, and completing work. If a GitHub
write fails, record the operation, source evidence, and current outcome in the
active TODO. Before retiring that TODO, carry any pending operation and its
evidence into the existing unfinished-work handoff. Do not claim a write
succeeded or discard the only copy of a finding. If GitHub is unavailable, keep
the finding locally as pending publication and continue independent authorized
work.

Use the [backlog entry format](#backlog-entry) and preserve issue-number
anchors and Ignore exclusions. Keep the heading classification and add the
canonical GitHub Issue URL to every actionable entry.
Keep full issue details in GitHub and concise summaries and planning context in
the backlog.

---

<br>

# Quick start

## Set up development

Use Python 3.13+, Bun 1.4.4+, Node matching `.node-version`, uv, and just. From
the project root:

```shell
uv venv --python 3.13 .venv
just sync
```

See [Maintainer environment](docs/Development.md#maintainer-environment) for the
locked setup, environment variables, and packaging details.

## Run checks

Run the normal checks from the project root:

```shell
just check
just test
```

See [Verification](docs/Development.md#verification) for check coverage,
prerequisites, and platform limits. Native and model-backed procedures are
documented there when a task requires them. Use the
[backlog-only procedure](docs/Development.md#backlog-only-bookkeeping) for
eligible bookkeeping merges.

---

<br>

# Working conventions

LTCook is a prototype. Prefer clean replacements and remove superseded code,
formats and caches. For each versioned persisted format, maintain only a migration
from its immediately preceding format version to the current version. Replace
that migration when the format changes again; do not retain migration chains or
compatibility readers. Preserve data on failure and reject older or otherwise
unsupported saved state unchanged with explicit recovery guidance. Do not add
aliases or dual implementations to maintain old APIs or installer paths.

Existing formats do not acquire a migration merely from this policy. Until a
migration is implemented, continue to reject incompatible saved state unchanged.

Reinstall local LTCook instances as clean installations. Retire the old
program, installation authority, and runtime state. Uninstall can explicitly
retain configuration and native conversations, including referenced managed
worktrees, for the current readers. The installation can start with empty
history when retained files are unreadable. Independent installations,
shared services, and external workspaces are outside the instance.

- Keep changes focused and follow the [repository layout](docs/Development.md#repository-routing).
  Ask before creating a top-level directory if an existing owner fits.
- AppRC is declared once in `ltcook.config.app.APP_RC`; settings belong in their
  registered classes under `ltcook.config.sections`, and `LtcookConfig` groups
  those declarations. Declare fields with `rc.field(...)`; register each new
  section with `APP_RC.config(...)` and include it in the bundle. Use
  `current_env_mapping()` when producing each workspace's child environment;
  preserve original shell provenance between workspace resolutions.
- Keep secret settings marked `secret=True`, and never log or document their
  values. Redaction controls display; it does not encrypt the AppRC-managed file.
- Follow the [tool-registration policy](docs/Development.md#tool-registration-policy) and
  honor [workspace tool support](docs/Feature-Support.md) and grants for each
  harness and Session. An authenticated launch workspace grant authorizes
  LTCook's project file reads.
  Native editors and shells use the harness's own permissions. See
  [Repository Core and RIED](docs/Explanations.md#repository-core-and-ried).
- Keep Python launch/configuration concerns in `src/ltcook`, lifecycle and
  installer ownership in `src/ltcook_distr`, and developer packaging helpers in
  `src/ltcook_dev`. The wheel's `BuildPy` step copies only a validated canonical
  `src/ltcook_distr/bundle.zip`.
- Runtime and team packages are Bun workspaces. Teams implement the current
  public `apiVersion: 3` interface in `runtime/src/team-api/index.ts`. Guidance
  and workflow contracts have separate purpose-named public entry points. Teams
  declare routing and optional assignee selection; Core owns consent and dispatch.
  Shared commands are defined once in `runtime/src/workflow-api/commands.ts`
  and inferred from its TypeBox schema; do
  not duplicate the command union or parameters. Do not add adapters for old
  prototype versions.
- Keep TypeScript coordination in the single runtime owner for its SQLite
  database. A persistent TeamInstance may back multiple Sessions, but native
  bindings and chat histories remain Session-specific. Pi/Paseo owns message
  history; LTCook records ordered Steps and Pass-level current-revision reviews.
  Preserve workspace/team identity and never replay an uncertain external action
  automatically.
- Use precise domain attributes and established helpers. Add abstractions only
  when they clarify a real shared responsibility. Preserve package initializer
  boundaries and use Sphinx-style docstrings for public Python behavior.

Follow [Issues and backlog](#issues-and-backlog) for durable issue records and
planned Pass order. Keep active preparation and execution documents under
`agents/draft-pr/`, temporary experiments under `agents/tmp/` and reusable
agent-owned development workflows under `agents/dev/`. Follow the shared
agent-workflow skill for PR publication and review. Keep working Plan and Tasks
files unstaged, and remove tracked preparation documents before verifying
the final integration candidate.

---

<br>

# Documentation and generated files

Update documentation when setup, commands, settings, public APIs, packaging, or
user-visible behavior changes. Preserve the existing design of the root README,
CONTRIBUTING, and six documentation pages. Follow the
[documentation rules](docs/README.md#documentation-rules), and update affected
incoming links and anchors in the same change.

## README maintenance

Adapt the root README in place. Read it completely before editing, preserve its
section order, HTML layout, useful content, and curated navigation. Replace stale
facts where they occur; do not replace it with generic boilerplate. A substantial
redesign requires an explicit request. Preserve CONTRIBUTING's established design
as well.

## Generated files

When an asset has a source builder, update that source and regenerate explicitly.
`just sync` and `just build` create the canonical runtime/team/service bundle ZIP.
`just build-native` snapshots committed source and its lock, then builds the Linux
native setup through AppRC. Native authoring needs uv 0.11.6 or newer and Rust/LLVM;
editable registration does not. Never hand-edit generated payloads or stage
incomplete assets into a distributable package. See
[asset packaging](docs/Development.md#asset-packaging).

---

<br>

# Changelog

> [!IMPORTANT]
> ## Rules
> This changelog follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) and
> [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0/).
>
> Keep one cumulative section per target version. Use `## [X.Y.Z] - YYYY-MM-DD`
> for stable and append `(b1)` or `(rc1)` for an optional preview. The notes
> describe what ships since the previous stable version.
> Link the section to that stable tag once one exists. Include only stable
> `X.Y.0` releases in the table of contents.
>
> Keep all six category headings under `[Unreleased]` and empty them before a
> release. Omit empty categories from versioned sections. Preserve the emojis
> and layout markers. Prefix breaking entries with `**Breaking:** 💥` in the
> applicable category. Describe the final shipped behavior under Added for a
> new feature. Use Fixed for defects in previously released behavior.

---

<br>

# Before submitting

Review the changed files and relevant links for stale facts, unsupported claims,
and unrelated edits. Run the relevant bounded checks; report exact commands and
observed outcomes, including unrun integration/system behavior. Documentation
examples are not evidence of successful execution unless they were actually run.

A pull request should explain the problem, intended behavior, verification, and
compatibility implications. Record relevant user-facing changes in
[CHANGELOG.md](CHANGELOG.md); state breaking changes and migration instructions
when applicable. Respect the user's commit, publication, and deployment permissions.
