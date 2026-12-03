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
   4. [Native Deliver and Run](#native-deliver-and-run)
   5. [Native workflow Modes](#native-workflow-modes)
2. [Planned Pass 1 — Managed tool authorization](#planned-pass-1--managed-tool-authorization)
   1. [P2 / E1 \[Code smell\] - *Give managed tool classification and bound-member lookup explicit owners*](#issue-96)
3. [Planned Pass 2 — Runtime composition and coordination](#planned-pass-2--runtime-composition-and-coordination)
   1. [P3 / E1 \[Code smell\] - *Separate runtime composition, transport and coordination*](#issue-97)
   2. [P3 / E2 \[Code smell\] - *Give LTCook Services and container deployment distinct homes*](#issue-95)
4. [Former Pass 3 disposition](#planned-pass-3--session-memory-and-model-contracts)
5. [Planned Pass 4 — Detached runtime uninstall](#planned-pass-4--detached-runtime-uninstall)
   1. [P1 / E1 \[Tooling\] - *Quiesce the detached runtime during uninstall*](#issue-105)
6. [Planned Pass 5 — Paseo review and Activity](#planned-pass-5--paseo-review-and-activity)
   1. [P2 / E2 \[Tooling\] - *Release Activity observation when native mobile hides a retained tab*](#issue-103)
   2. [P2 / E2 \[Tooling\] - *Make effective Codex approval settings visible in Paseo*](#issue-94)
7. [Planned Pass 6 — Qualification and fixture maintenance](#planned-pass-6--qualification-and-fixture-maintenance)
   1. [P2 / E2 \[Question\] - *Improve local summarizer fidelity on operational notes*](#issue-104)
8. [Planned Pass 7 — Agent Evals reliability](#planned-pass-7--agent-evals-reliability)
   1. [P1 / E1 \[Tooling\] - *Investigate intermittent Agent Evals retries*](#issue-106)
9. [Deferred](#deferred)
   1. [P3 / E1 \[Question\] - *Measure authorized conversation retrieval scaling*](#issue-98)
   2. [P2 / E1 \[Code smell\] - *Give approved Pass progression and recovery one Core owner*](#issue-194)
   3. [P2 / E1 \[Code smell\] - *Reuse managed Pass and Deliver operations for BugFix*](#issue-195)

<br>

---

<br>

## Ignore
- `publications/`

## Architecture follow-ups

The [CSC report](code-smells.md) has the findings and verification evidence. The Explorer prerequisite shipped in [PR #62](https://github.com/markur4/LTCook/pull/62), and async workspace preparation shipped in [PR #75](https://github.com/markur4/LTCook/pull/75), recorded in [issue #99](https://github.com/markur4/LTCook/issues/99).

[CSC coordination PR #196](https://github.com/markur4/LTCook/pull/196#pass-sequence)
tracks the order and dependencies of the architectural cleanup, including
where an implementation Pass may need a separate PR. This backlog retains the
scheduled Pass order. The new architectural follow-ups are listed under
[Deferred](#deferred). The [Paseo pin qualification](https://github.com/markur4/LTCook/issues/128)
retains its separate candidate and platform decision.

## Native Deliver and Run

<a id="issue-144"></a>

### P2 / E1 [Feature] - *Add native Deliver and Run tools*
- **Issue:** https://github.com/markur4/LTCook/issues/144
- **Area:** Core, the shared runtime tool catalog, native Pi and Codex adapters, and RIED.
- **Observed while:** Qualifying routine delivery and verification workflows.
- **Evidence:** [PR #182](https://github.com/markur4/LTCook/pull/182) qualifies Deliver for eligible managed preparation and execution. It records PR publication, merge, and checkout cleanup using the existing Core authority and journal.
- **Remaining work:** [Run PR #147](https://github.com/markur4/LTCook/pull/147), Run's trusted gating evidence, release asset verification, and the remaining matched Agent Evals.

## Native workflow Modes

<a id="issue-187"></a>

### P1 / E1 [Feature] - *Add native workflow Modes and Goal pursuit*

- **Issue:** https://github.com/markur4/LTCook/issues/187
- **Area:** Core, native Pi and Codex adapters, Deliver, and the bundled Paseo app.
- **Pass order:** Native Mode and preparation controls, Goal pursuit, Goal
  publication and Plan anchors, then the Paseo workflow controls.

<br>

---

<br>

# Planned Pass 1 — Managed tool authorization

<a id="issue-96"></a>

## P2 / E1 [Code smell] - *Give managed tool classification and bound-member lookup explicit owners*
- **Issue:** https://github.com/markur4/LTCook/issues/96
- **Area:** `runtime/src/tools`, `runtime/src/core`, `runtime/src/integrations/native-policy.ts`, and `runtime/src/integrations/runtime-api.ts`.
- **Observed while:** Reviewing managed authorization across native tool invocation.
- **Evidence:** [PR #66](https://github.com/markur4/LTCook/pull/66) consolidated
  managed HTTP classification and binding lookup. Core, MCP, Pi, and Codex
  still make related policy decisions. Native agent-to-Session discovery scans
  Session bindings.
- **Context:** Keep role, Pass approval, workspace grants and Memory peer scope separate. CSC-01/05/06A.
- **Suggested next step:** Establish shared policy decisions with each adapter's
  native enforcement. Verify scoped authority before
  [runtime decomposition](https://github.com/markur4/LTCook/issues/97).

<br>

---

<br>

# Planned Pass 2 — Runtime composition and coordination

<a id="issue-97"></a>

## P3 / E1 [Code smell] - *Separate runtime composition, transport and coordination*
- **Issue:** https://github.com/markur4/LTCook/issues/97
- **Area:** `runtime/src/main.ts`, `runtime/src/integrations/runtime-api.ts`, `runtime/src/integrations/mcp.ts`, and `runtime/src/core/runtime.ts`.
- **Observed while:** Tracing shared runtime construction and HTTP/MCP dispatch.
- **Why not fixed now:** The remaining Core boundaries and error propagation need focused work.
- **Evidence:** Shared construction and several route families shipped.
  RuntimeController still combines command policy, workflow and native lifecycle,
  delivery, authorization, and projection. Some backend contracts still live
  under the Paseo plugin, and some adapters lose actionable failure details.
- **Context:** Preserve startup, approval, review and uncertain-send boundaries.
  CSC-02/04/05/09/14.
- **Suggested next step:** Continue Core and transport extraction after
  [tool authorization](https://github.com/markur4/LTCook/issues/96). Coordinate
  boundaries with [progression](https://github.com/markur4/LTCook/issues/194)
  and [BugFix delivery](https://github.com/markur4/LTCook/issues/195).

<a id="issue-95"></a>

## P3 / E2 [Code smell] - *Give LTCook Services and container deployment distinct homes*
- **Issue:** https://github.com/markur4/LTCook/issues/95
- **Area:** `runtime/src/session-memory/`, `runtime/src/services/`, `runtime/src/repository/`, `services/`, and `docs/`.
- **Observed while:** Reviewing ownership of runtime Services and containers.
- **Why not fixed now:** The approved moves follow the next CSC milestone.
- **Evidence:** Services and external Compose deployment currently share ambiguous locations.
- **Context:** Keep runtime Services under the single runtime, separate from container deployment and repository indexing.
- **Suggested next step:** Coordinate the directory moves and affected packaging and docs with [runtime decomposition](https://github.com/markur4/LTCook/issues/97).

<br>

---

<br>

<a id="planned-pass-3--session-memory-and-model-contracts"></a>
<a id="p3--e3-code-smell---clarify-model-contract-and-documentation-ownership"></a>

<a id="issue-100"></a>

# Former Pass 3 disposition

[Tracker retirement PR #132](https://github.com/markur4/LTCook/pull/132)
superseded the old production Session Memory decomposition (CSC-03/07).
[Model contracts PR #76](https://github.com/markur4/LTCook/pull/76) and
[Paseo settings PR #178](https://github.com/markur4/LTCook/pull/178)
delivered the [model ownership work](https://github.com/markur4/LTCook/issues/100)
(CSC-08). The remaining planned Passes keep their existing numbers.

<br>

---

<br>

# Planned Pass 4 — Detached runtime uninstall

<a id="issue-105"></a>

## P1 / E1 [Tooling] - *Quiesce the detached runtime during uninstall*
- **Issue:** https://github.com/markur4/LTCook/issues/105
- **Area:** `src/ltcook_distr/payload/app_lifecycle/actions.py`, `src/ltcook/_runtime_client.py`, and AppRC uninstall authority.
- **Observed while:** Aligning uninstall with the AppRC lifecycle.
- **Why not fixed now:** Automatic shutdown needs authenticated listener and runtime identity.
- **Evidence:** Cleanup stops Compose. The detached Node runtime can remain live while uninstall removes managed state.
- **Context:** The removal guide requires explicit stop commands today.
- **Suggested next step:** Reuse the authenticated runtime stop path and fail safely when the recorded runtime cannot be confirmed stopped.

<br>

---

<br>

# Planned Pass 5 — Paseo review and Activity

The Activity visibility and Codex diagnostics items can proceed independently.
The [Paseo pin assessment](docs/paseo-consolidation/PLAN.md) records related
proposals that are waiting for scheduling decisions.

<a id="issue-103"></a>

## P2 / E2 [Tooling] - *Release Activity observation when native mobile hides a retained tab*
- **Issue:** https://github.com/markur4/LTCook/issues/103
- **Area:** `runtime/src/paseo-plugin/client/screens/ActivityPanel.tsx` and Paseo's Explorer panel contract.
- **Observed while:** Reviewing native mobile retained tabs.
- **Why not fixed now:** The hidden-tab observation lifecycle is separate work.
- **Evidence:** A retained tab can keep Activity observation while hidden.
- **Suggested next step:** Release observation on hide and restore it at the appropriate resume boundary.

<a id="issue-94"></a>

## P2 / E2 [Tooling] - *Make effective Codex approval settings visible in Paseo*
- **Issue:** https://github.com/markur4/LTCook/issues/94
- **Area:** Paseo's Codex app-server adapter and [LTCook's Paseo host configuration](runtime/src/integrations/paseo.ts).
- **Observed while:** Diagnosing a blocked default-branch integration.
- **Why not fixed now:** Diagnostic changes require separate scope.
- **Evidence:** A Paseo agent’s active mode can override the CLI defaults.
- **Context:** Expose the mode’s source alongside the effective approval and sandbox choices.
- **Suggested next step:** Trace fresh and resumed modes and expose their computed settings in existing diagnostics.

<br>

---

<br>

# Planned Pass 6 — Qualification and fixture maintenance

<a id="p2--e2-tools---improve-local-summarizer-fidelity-on-operational-notes"></a>
<a id="issue-104"></a>

## P2 / E2 [Question] - *Improve local summarizer fidelity on operational notes*
- **Issue:** https://github.com/markur4/LTCook/issues/104
- **Area:** `runtime/src/tools/summarize.ts` and the summarization evaluations.
- **Observed while:** Qualifying local summarizers with fixed operational passages.
- **Why not fixed now:** Candidate settings need comparison in the existing qualification suite.
- **Evidence:** Some attempts omitted operational identifiers or reversed a recovery decision.
- **Suggested next step:** Compare prompts or generation settings using the existing qualification before changing the default.

<br>

---

<br>

# Planned Pass 7 — Agent Evals reliability

<a id="issue-106"></a>

## P1 / E1 [Tooling] - *Investigate intermittent Agent Evals retries*
- **Issue:** https://github.com/markur4/LTCook/issues/106
- **Area:** `runtime/src/evals/` and `runtime/src/integrations/pi-extension.ts`
- **Observed while:** Verifying Agent Evals diagnostics.
- **Why not fixed now:** The evidenced retries need focused diagnosis.
- **Evidence:** Repeated runs varied in attempts and blocking behavior.
- **Context:** Use retained sanitized diagnostics.
- **Suggested next step:** Investigate recurring timeouts or tool loops before raising routine repetition.

<br>

---

<br>

# Deferred

<a id="issue-98"></a>

## P3 / E1 [Question] - *Measure authorized conversation retrieval scaling*
- **Issue:** https://github.com/markur4/LTCook/issues/98
- **Area:** `runtime/src/session-memory/conversation.ts` and `runtime/src/integrations/paseo-memory.ts`.
- **Observed while:** Measuring authorized retrieval on the local Paseo pilot.
- **Why not fixed now:** The current implementation met the measured deadlines and recall checks.
- **Evidence:** Exact lookup remained bounded while targeted broad search traversed more history.
- **Suggested next step:** Reassess indexing only when representative loads show missed deadlines or recall loss. CSC-06B.

<a id="issue-194"></a>

## P2 / E1 [Code smell] - *Give approved Pass progression and recovery one Core owner*
- **Issue:** https://github.com/markur4/LTCook/issues/194
- **Area:** Core workflow progression, Session projection, and approved Plan handoff.
- **Evidence:** Pass eligibility and Goal reconciliation are distributed, and
  the Leader translates approved scope into routine lifecycle dependencies.
- **Suggested next step:** Settle Task ownership and scoped recovery guidance
  with [runtime decomposition](https://github.com/markur4/LTCook/issues/97).
  CSC-11/13/17 and the scheduler part of CSC-06A.

<a id="issue-195"></a>

## P2 / E1 [Code smell] - *Reuse managed Pass and Deliver operations for BugFix*
- **Issue:** https://github.com/markur4/LTCook/issues/195
- **Area:** BugFix, managed Passes, and Deliver.
- **Evidence:** BugFix separately verifies checkouts and handles Git, GitHub,
  and recovery operations also owned by Deliver.
- **Suggested next step:** Compare both delivery contracts and share equivalent
  operations while preserving BugFix's narrow repair grant. CSC-12.
