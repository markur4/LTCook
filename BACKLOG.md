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
2. [Planned Pass — CSC follow-up 1: Core command and native lifecycle ownership](#planned-pass--csc-follow-up-1-core-command-and-native-lifecycle-ownership)
   1. [P2 / E1 \[Code smell\] - *Give Core command families and native member lifecycle explicit owners*](#issue-204)
3. [Planned Pass — CSC follow-up 2: Managed checkout and Deliver ownership](#planned-pass--csc-follow-up-2-managed-checkout-and-deliver-ownership)
   1. [P2 / E1 \[Code smell\] - *Give managed checkout and Deliver coordination explicit state owners*](#issue-205)
4. [Planned Pass — CSC follow-up 3: Application composition and transport](#planned-pass--csc-follow-up-3-application-composition-and-transport)
   1. [P2 / E1 \[Code smell\] - *Move service lifecycle out of startup and make runtime transport failures actionable*](#issue-206)
5. [Planned Pass — CSC follow-up 4: Domain contract ownership](#planned-pass--csc-follow-up-4-domain-contract-ownership)
   1. [P2 / E1 \[Code smell\] - *Move Catalog and Instruction Audit domain contracts out of the Paseo plugin*](#issue-207)
6. [Planned Pass 4 — Detached runtime uninstall](#planned-pass-4--detached-runtime-uninstall)
   1. [P1 / E1 \[Tooling\] - *Quiesce the detached runtime during uninstall*](#issue-105)
7. [Planned Pass 5 — Paseo review and Activity](#planned-pass-5--paseo-review-and-activity)
   1. [P2 / E2 \[Tooling\] - *Release Activity observation when native mobile hides a retained tab*](#issue-103)
   2. [P2 / E2 \[Tooling\] - *Make effective Codex approval settings visible in Paseo*](#issue-94)
8. [Planned Pass 6 — Qualification and fixture maintenance](#planned-pass-6--qualification-and-fixture-maintenance)
   1. [P2 / E2 \[Question\] - *Improve local summarizer fidelity on operational notes*](#issue-104)
9. [Planned Pass 7 — Agent Evals reliability](#planned-pass-7--agent-evals-reliability)
   1. [P1 / E1 \[Tooling\] - *Investigate intermittent Agent Evals retries*](#issue-106)
10. [Deferred](#deferred)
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

The earlier CSC coordination [#196](https://github.com/markur4/LTCook/pull/196) recorded three delivered Passes: [#199](https://github.com/markur4/LTCook/pull/199) closed #96, [#200](https://github.com/markur4/LTCook/pull/200) and [#201](https://github.com/markur4/LTCook/pull/201) closed #97 and #95. The successor findings CSC-19–22 below address specific remaining ownership problems; do not repeat delivered work. The proposed new CSC sequence is subject to Plan approval and preserves the relative order of unrelated queued Passes. #194 and #195 remain deliberately deferred. [Paseo pin #128](https://github.com/markur4/LTCook/issues/128), [retrieval scaling #98](https://github.com/markur4/LTCook/issues/98) and Run #147 are outside this CSC Goal.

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

Previous CSC Passes 1–3 are historical. [#132](https://github.com/markur4/LTCook/pull/132) superseded the old production Memory decomposition and [#76](https://github.com/markur4/LTCook/pull/76), [#178](https://github.com/markur4/LTCook/pull/178) delivered model ownership (#100). [#192](https://github.com/markur4/LTCook/pull/192) and [#193](https://github.com/markur4/LTCook/pull/193) are merged. See [code-smells.md](code-smells.md) for all historical finding dispositions.

## Native Deliver and Run

<a id="issue-144"></a>

### P2 / E1 [Feature] - *Add native Deliver and Run tools*
- **Issue:** https://github.com/markur4/LTCook/issues/144
- **Area:** Core, the shared runtime tool catalog, native Pi and Codex adapters, and RIED.
- **Observed while:** Qualifying routine delivery and verification workflows.
- **Evidence:** [PR #182](https://github.com/markur4/LTCook/pull/182) qualifies Deliver for eligible managed preparation and execution. It records PR publication, merge, and checkout cleanup using the existing Core authority and journal.
- **Remaining work:** [Run PR #147](https://github.com/markur4/LTCook/pull/147), Run's trusted gating evidence, release asset verification, and the remaining matched Agent Evals.

<br>

---

<br>

# Planned Pass — CSC follow-up 1: Core command and native lifecycle ownership

<a id="issue-204"></a>

## P2 / E1 [Code smell] - *Give Core command families and native member lifecycle explicit owners*
- **Issue:** https://github.com/markur4/LTCook/issues/204
- **Area:** Core command dispatch and native creation/reconciliation.
- **Observed while:** Second architectural CSC scan of main at `2e0b8d9`.
- **Evidence:** Controller still maintains command-side-effect lists, a ~780-line dispatcher, and native creation state.
- **Suggested next step:** Give real command family and lifecycle owners their operations and state; verify authorization, recovery and effect ordering. CSC-19.

<br>

---

<br>

# Planned Pass — CSC follow-up 2: Managed checkout and Deliver ownership

<a id="issue-205"></a>

## P2 / E1 [Code smell] - *Give managed checkout and Deliver coordination explicit state owners*
- **Issue:** https://github.com/markur4/LTCook/issues/205
- **Area:** Core managed checkout and delivery coordination.
- **Observed while:** Second architectural CSC scan of main at `2e0b8d9`.
- **Evidence:** Delivery binding/journal/publication and checkout preparation remain in the controller.
- **Suggested next step:** Separate the checkout and delivery owners, narrow ports and verify exact review, integration and recovery. CSC-20.

<br>

---

<br>

# Planned Pass — CSC follow-up 3: Application composition and transport

<a id="issue-206"></a>

## P2 / E1 [Code smell] - *Move service lifecycle out of startup and make runtime transport failures actionable*
- **Issue:** https://github.com/markur4/LTCook/issues/206
- **Area:** Application startup, service lifecycle, HTTP and native clients.
- **Observed while:** Second architectural CSC scan of main at `2e0b8d9`.
- **Evidence:** Startup contains BugHunter admission and Audit subscription logic; general HTTP failures map to 400.
- **Suggested next step:** Move service-specific state to owners and consolidate route authority and safe failure mapping. CSC-21.

<br>

---

<br>

# Planned Pass — CSC follow-up 4: Domain contract ownership

<a id="issue-207"></a>

## P2 / E1 [Code smell] - *Move Catalog and Instruction Audit domain contracts out of the Paseo plugin*
- **Issue:** https://github.com/markur4/LTCook/issues/207
- **Area:** Catalog, Instruction Audit, diagnostics and installed plugin.
- **Observed while:** Second architectural CSC scan of main at `2e0b8d9`.
- **Evidence:** Backend modules import plugin-owned schemas, metadata and redaction.
- **Suggested next step:** Move neutral contracts to domain owners and qualify installed plugin resolution. CSC-22.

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
  after explicit Core ownership is established in [#204](https://github.com/markur4/LTCook/issues/204) and [#205](https://github.com/markur4/LTCook/issues/205).
  CSC-11/13/17 and the scheduler part of CSC-06A.

<a id="issue-195"></a>

## P2 / E1 [Code smell] - *Reuse managed Pass and Deliver operations for BugFix*
- **Issue:** https://github.com/markur4/LTCook/issues/195
- **Area:** BugFix, managed Passes, and Deliver.
- **Evidence:** BugFix separately verifies checkouts and handles Git, GitHub,
  and recovery operations also owned by Deliver.
- **Suggested next step:** Compare both delivery contracts and share equivalent
  operations while preserving BugFix's narrow repair grant. CSC-12.
