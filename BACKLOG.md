# Backlog

Use this file to organize actionable, issue-backed work into planned Passes in
execution order. Keep full issue details in GitHub and link every actionable
entry to its issue.

<br>

> [!CAUTION]
> This is git-tracked: Never record secrets, absolute paths, credentials, private host data, or speculative security claims. Use only relative paths.

> [!IMPORTANT]
> Follow the shared [Issues and backlog rules](CONTRIBUTING.md#issues-and-backlog)
> when creating, scheduling, updating, and completing work. Preserve this header,
> the table of contents, `## Ignore`, and the privacy rules above.

<br>

---

<br>

## Table Of Contents

1. [Backlog](#backlog)
   1. [Table Of Contents](#table-of-contents)
   2. [Ignore](#ignore)
   3. [Architecture follow-ups](#architecture-follow-ups)
2. [Planned Pass - Read-only Pi shell](#planned-pass---read-only-pi-shell)
   1. [P1 / E2 \[Feature\] - _Read-only Pi Bash_](#issue-242)
3. [Planned Pass - Pi command handles](#planned-pass---pi-command-handles)
   1. [P1 / E2 \[Feature\] - _Yield and resume Pi Bash commands_](#issue-243)
4. [Planned Pass - Implementation Suggestions](#planned-pass---implementation-suggestions)
   1. [P1 / E2 \[Feature\] - _Non-blocking Suggestions_](#issue-246)
5. [Planned Pass - Worktree status](#planned-pass---worktree-status)
   1. [P2 / E2 \[Feature\] - _Who still needs each worktree_](#issue-257)
6. [Planned Pass - Local browser and compaction view](#planned-pass---local-browser-and-compaction-view)
   1. [P2 / E1 \[Feature\] - _Packaged browser in managed Pi Chat_](#issue-253)
   2. [P3 / E1 \[Feature\] - _Pi compaction settings in Paseo_](#issue-252)
7. [Planned Pass - Tool-schema measurement](#planned-pass---tool-schema-measurement)
   1. [P2 / E2 \[Feature\] - _Measure before deferring tool discovery_](#issue-250)
8. [Deferred](#deferred)
   1. [P2 / E1 \[Code smell\] - _Give Pass progression one Core owner_](#issue-194)
   2. [P2 / E1 \[Code smell\] - _Run BugFix repairs as ordinary managed Passes_](#issue-195)
   3. [P2 / E1 \[Tooling\] - _Upgrade the Paseo pin when worth porting the patches_](#issue-128)
   4. [P3 / E3 \[Tooling\] - _Name the failed stage in hosted Agent Evals errors_](#issue-129)
   5. [P2 / E2 \[Bug\] - _Rewind and manual compaction in managed Codex Chat_](#issue-264)
   6. [P2 / E2 \[Feature\] - _Compatible Codex features in managed sessions_](#issue-275)

<br>

---

<br>

## Ignore

- `publications/`

## Architecture follow-ups

The [CSC report](code-smells.md) has the findings and verification evidence. The Explorer prerequisite shipped in [PR #62](https://github.com/markur4/LTCook/pull/62), and async workspace preparation shipped in [PR #75](https://github.com/markur4/LTCook/pull/75), recorded in [issue #99](https://github.com/markur4/LTCook/issues/99).

The earlier CSC coordination [#196](https://github.com/markur4/LTCook/pull/196) recorded three delivered Passes: [#199](https://github.com/markur4/LTCook/pull/199) closed #96, [#200](https://github.com/markur4/LTCook/pull/200) and [#201](https://github.com/markur4/LTCook/pull/201) closed #97 and #95. The successor findings CSC-19–22 below address specific remaining ownership problems; do not repeat delivered work. The approved CSC sequence is recorded in [PR #210](https://github.com/markur4/LTCook/pull/210). #194 and #195 remain deliberately deferred. [Paseo pin #128](https://github.com/markur4/LTCook/issues/128), [retrieval scaling #98](https://github.com/markur4/LTCook/issues/98) and Run #147 are outside this CSC Goal.

<a id="planned-pass-1--managed-tool-authorization"></a>
<a id="planned-pass-2--runtime-composition-and-coordination"></a>
<a id="issue-96"></a>
<a id="issue-97"></a>
<a id="issue-95"></a>
<a id="planned-pass-3--session-memory-and-model-contracts"></a>
<a id="p3--e3-code-smell---clarify-model-contract-and-documentation-ownership"></a>
<a id="issue-100"></a>
<a id="issue-187"></a>
<a id="native-workflow-modes"></a>
<a id="approved-csc-sequence-and-follow-up-queue"></a>

Previous CSC Passes 1–3 are historical. [#132](https://github.com/markur4/LTCook/pull/132) superseded the old production Memory decomposition and [#76](https://github.com/markur4/LTCook/pull/76), [#178](https://github.com/markur4/LTCook/pull/178) delivered model ownership (#100). [#192](https://github.com/markur4/LTCook/pull/192) and [#193](https://github.com/markur4/LTCook/pull/193) are merged. See [code-smells.md](code-smells.md) for all historical finding dispositions.

<a id="in-progress--managed-codex"></a>
<a id="issue-203"></a>

[PR #209](https://github.com/markur4/LTCook/pull/209) delivered native managed Codex conversations and closed [#203](https://github.com/markur4/LTCook/issues/203).

<a id="native-deliver-and-run"></a>
<a id="issue-144"></a>

Deliver shipped in [#145](https://github.com/markur4/LTCook/pull/145) and [#182](https://github.com/markur4/LTCook/pull/182). Run was retired. [#147](https://github.com/markur4/LTCook/pull/147) closed unmerged, and [#211](https://github.com/markur4/LTCook/pull/211) removed the active [#144](https://github.com/markur4/LTCook/issues/144) backlog entry.

<a id="issue-204"></a>
<a id="planned-pass--csc-follow-up-1-core-command-and-native-lifecycle-ownership"></a>

[PR #210](https://github.com/markur4/LTCook/pull/210) owns CSC-19 and closed [#204](https://github.com/markur4/LTCook/issues/204) when it merged. Run was retired in [#147](https://github.com/markur4/LTCook/pull/147), and [#211](https://github.com/markur4/LTCook/pull/211) removed the active #144 entry.

<br>

---

<br>

<a id="issue-205"></a>
<a id="planned-pass--csc-follow-up-2-managed-checkout-and-deliver-ownership"></a>

[PR #212](https://github.com/markur4/LTCook/pull/212) owns CSC-20 and closed [#205](https://github.com/markur4/LTCook/issues/205) when it merged.

<br>

---

<br>

<a id="issue-206"></a>
<a id="planned-pass--csc-follow-up-3-application-composition-and-transport"></a>

[PR #213](https://github.com/markur4/LTCook/pull/213) owns CSC-21 and closed [#206](https://github.com/markur4/LTCook/issues/206) when it merged.

<br>

---

<br>

<a id="issue-207"></a>
<a id="planned-pass--csc-follow-up-4-domain-contract-ownership"></a>

[PR #214](https://github.com/markur4/LTCook/pull/214) owns CSC-22 and closed [#207](https://github.com/markur4/LTCook/issues/207) when it merged.

<br>

---

<br>

<a id="planned-pass--detached-runtime-uninstall"></a>
<a id="planned-pass-4--detached-runtime-uninstall"></a>
<a id="issue-105"></a>

[PR #222](https://github.com/markur4/LTCook/pull/222) delivers authenticated runtime shutdown during uninstall for [#105](https://github.com/markur4/LTCook/issues/105).

<br>

---

<br>

<a id="planned-pass--native-conversation-team-transitions"></a>
<a id="issue-215"></a>

[PR #230](https://github.com/markur4/LTCook/pull/230) delivers verified Pi Team changes. [PR #233](https://github.com/markur4/LTCook/pull/233) completes [#215](https://github.com/markur4/LTCook/issues/215) with qualified stock Codex Team creation.

<br>

---

<br>

<a id="planned-pass-6--qualification-and-fixture-maintenance"></a>
<a id="planned-pass-7--agent-evals-reliability"></a>
<a id="planned-pass--local-evaluation-reliability"></a>
<a id="issue-106"></a>
<a id="issue-104"></a>
<a id="p2--e2-tools---improve-local-summarizer-fidelity-on-operational-notes"></a>

<a id="planned-pass-5--paseo-review-and-activity"></a>

<a id="planned-pass--effective-codex-permission-diagnostics"></a>
<a id="issue-94"></a>

<a id="planned-pass--editable-mode-documents"></a>
<a id="issue-202"></a>

<a id="planned-pass---read-only-pi-shell-and-codex-features"></a>

# Planned Pass - Read-only Pi shell

<a id="issue-242"></a>

## P1 / E2 [Feature] - _Read-only Pi Bash_

- **Problem:** Managed Pi rejects every Bash call under a read-only grant.
- **Expected outcome:** Run inspection pipelines and read-only Git commands in a read-only Bubblewrap mount.
- **Issue:** https://github.com/markur4/LTCook/issues/242


# Planned Pass - Pi command handles

<a id="issue-243"></a>

## P1 / E2 [Feature] - _Yield and resume Pi Bash commands_

- **Problem:** A long-running command occupies the Pi agent until it exits.
- **Expected outcome:** Return a handle to poll or kill, and kill leftovers when the turn ends.
- **Issue:** https://github.com/markur4/LTCook/issues/243



# Planned Pass - Implementation Suggestions

<a id="issue-246"></a>

## P1 / E2 [Feature] - _Non-blocking Suggestions_

- **Problem:** An agent can't invite a preference without stopping work.
- **Expected outcome:** Post a non-blocking card, apply the recommendation, and list unanswered ones in the Done message.
- **Issue:** https://github.com/markur4/LTCook/issues/246


# Planned Pass - Worktree status

<a id="issue-257"></a>

## P2 / E2 [Feature] - _Who still needs each worktree_

- **Problem:** Cleanup agents can't tell which Session owns a checkout and ask the user instead.
- **Expected outcome:** A read-only status tool and Activity list show owner, activity and unpublished work per checkout.
- **Issue:** https://github.com/markur4/LTCook/issues/257


# Planned Pass - Local browser and compaction view

<a id="issue-253"></a>

## P2 / E1 [Feature] - _Packaged browser in managed Pi Chat_

- **Problem:** Managed Pi skips the packaged browser extension.
- **Expected outcome:** Load it in managed Chat when the browser is enabled.
- **Issue:** https://github.com/markur4/LTCook/issues/253

<a id="issue-252"></a>

## P3 / E1 [Feature] - _Pi compaction settings in Paseo_

- **Problem:** Managed Pi's effective compaction settings aren't visible.
- **Expected outcome:** Show them and offer Compact now.
- **Issue:** https://github.com/markur4/LTCook/issues/252


# Planned Pass - Tool-schema measurement

<a id="issue-250"></a>

## P2 / E2 [Feature] - _Measure before deferring tool discovery_

- **Problem:** Optional tool schemas may inflate the initial prompt; nobody has measured it.
- **Expected outcome:** Measure, then enable Pi's tool_search only if it saves a meaningful share.
- **Issue:** https://github.com/markur4/LTCook/issues/250

# Deferred

<a id="issue-98"></a>
<a id="issue-103"></a>
<a id="issue-194"></a>

## P2 / E1 [Code smell] - _Give Pass progression one Core owner_

- **Problem:** Progression decisions are spread across `runtime.ts`, `pass-scheduler.ts`, `goal.ts` and `session-snapshot.ts`, so a stalled Pass is hard to trace.
- **Expected outcome:** One Core module owns eligibility, progression, completion and the blocker shown, with behavior unchanged.
- **Issue:** https://github.com/markur4/LTCook/issues/194
- **Revisit when:** A Pass stalls in a way that is hard to explain, or before changing progression behavior.

<a id="issue-195"></a>

## P2 / E1 [Code smell] - _Run BugFix repairs as ordinary managed Passes_

- **Problem:** BugFix keeps its own delivery path beside managed Passes and Deliver.
- **Expected outcome:** Repairs run as ordinary managed Pi Passes, and the BugFix delivery code is deleted.
- **Issue:** https://github.com/markur4/LTCook/issues/195
- **Revisit when:** BugHunter repair work is next touched.

<a id="issue-128"></a>

## P2 / E1 [Tooling] - _Upgrade the Paseo pin when worth porting the patches_

- **Problem:** Upgrading Paseo means porting LTCook's patches to its internals.
- **Expected outcome:** Upgrade to the latest release, port or retire each patch, keep the old build for rollback.
- **Issue:** https://github.com/markur4/LTCook/issues/128
- **Revisit when:** An upstream fix or feature is worth the porting work.

<a id="issue-129"></a>

## P3 / E3 [Tooling] - _Name the failed stage in hosted Agent Evals errors_

- **Problem:** Hosted Agent Evals report one generic error for several failure stages.
- **Expected outcome:** The saved report names the failed stage and HTTP status without credentials or prompts.
- **Issue:** https://github.com/markur4/LTCook/issues/129
- **Revisit when:** Before another hosted comparison is run or relied on.

<a id="issue-264"></a>

## P2 / E2 [Bug] - _Rewind and manual compaction in managed Codex Chat_

- **Problem:** Rewind and manual compaction are rejected in every managed Codex Mode, including Chat.
- **Expected outcome:** Allow them in Chat, rebind the rewound thread, and document the other Modes.
- **Issue:** https://github.com/markur4/LTCook/issues/264
- **Revisit when:** Codex is unfrozen ([Harness support policy](docs/Development.md#harness-support-policy)).

<a id="issue-275"></a>

## P2 / E2 [Feature] - _Compatible Codex features in managed sessions_

- **Problem:** Managed Codex disables 13 host features on every launch and refuses to start if one is enabled.
- **Expected outcome:** Keep only the flags that conflict with LTCook's own workflow disabled.
- **Issue:** https://github.com/markur4/LTCook/issues/275
- **Revisit when:** Codex is unfrozen ([Harness support policy](docs/Development.md#harness-support-policy)).
