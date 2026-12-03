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
   4. [In progress — managed Codex](#in-progress--managed-codex)
      1. [P2 / E1 \[Feature\] - *Start regular Paseo Codex conversations as managed LTCook Sessions*](#issue-203)
   5. [Native Deliver and Run](#native-deliver-and-run)
      1. [P2 / E1 \[Feature\] - *Add native Deliver and Run tools*](#issue-144)
2. [Planned Pass — Detached runtime uninstall](#planned-pass--detached-runtime-uninstall)
   1. [P1 / E1 \[Tooling\] - *Quiesce the detached runtime during uninstall*](#issue-105)
3. [Planned Pass — Local evaluation reliability](#planned-pass--local-evaluation-reliability)
   1. [P1 / E1 \[Tooling\] - *Investigate intermittent Agent Evals retries*](#issue-106)
   2. [P2 / E2 \[Question\] - *Improve local summarizer fidelity on operational notes*](#issue-104)
4. [Planned Pass — CSC follow-up 1: Core command and native lifecycle ownership](#planned-pass--csc-follow-up-1-core-command-and-native-lifecycle-ownership)
   1. [P2 / E1 \[Code smell\] - *Give Core command families and native member lifecycle explicit owners*](#issue-204)
5. [Planned Pass — CSC follow-up 2: Managed checkout and Deliver ownership](#planned-pass--csc-follow-up-2-managed-checkout-and-deliver-ownership)
   1. [P2 / E1 \[Code smell\] - *Give managed checkout and Deliver coordination explicit state owners*](#issue-205)
6. [Planned Pass — CSC follow-up 3: Application composition and transport](#planned-pass--csc-follow-up-3-application-composition-and-transport)
   1. [P2 / E1 \[Code smell\] - *Move service lifecycle out of startup and make runtime transport failures actionable*](#issue-206)
7. [Planned Pass — CSC follow-up 4: Domain contract ownership](#planned-pass--csc-follow-up-4-domain-contract-ownership)
   1. [P2 / E1 \[Code smell\] - *Move Catalog and Instruction Audit domain contracts out of the Paseo plugin*](#issue-207)
8. [Planned Pass — Effective Codex permission diagnostics](#planned-pass--effective-codex-permission-diagnostics)
   1. [P2 / E2 \[Tooling\] - *Make effective Codex approval settings visible in Paseo*](#issue-94)
9. [Planned Pass — Editable Mode documents](#planned-pass--editable-mode-documents)
   1. [P2 / E1 \[Feature\] - *Editable Mode Documents in Paseo with live diffs and user-edit preservation*](#issue-202)
10. [Deferred](#deferred)
    1. [P3 / E1 \[Question\] - *Measure authorized conversation retrieval scaling*](#issue-98)
    2. [P2 / E1 \[Code smell\] - *Give approved Pass progression and recovery one Core owner*](#issue-194)
    3. [P2 / E1 \[Code smell\] - *Reuse managed Pass and Deliver operations for BugFix*](#issue-195)
    4. [P2 / E2 \[Tooling\] - *Release Activity observation when native mobile hides a retained tab*](#issue-103)

<br>

---

<br>

## Ignore`, and the privacy rules above.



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

The earlier CSC coordination [#196](https://github.com/markur4/LTCook/pull/196) recorded three delivered Passes: [#199](https://github.com/markur4/LTCook/pull/199) closed #96, [#200](https://github.com/markur4/LTCook/pull/200) and [#201](https://github.com/markur4/LTCook/pull/201) closed #97 and #95. The successor findings CSC-19–22 below address specific remaining ownership problems; do not repeat delivered work. The proposed four CSC Passes retain their relative order; the focused queue below supersedes the earlier scheduling proposal. #194 and #195 remain deliberately deferred. [Paseo pin #128](https://github.com/markur4/LTCook/issues/128), [retrieval scaling #98](https://github.com/markur4/LTCook/issues/98) and Run #147 are outside the executable CSC scope.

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

## In progress — managed Codex

<a id="issue-203"></a>

### P2 / E1 [Feature] - *Start regular Paseo Codex conversations as managed LTCook Sessions*
- **Issue:** https://github.com/markur4/LTCook/issues/203
- **Area:** Native Codex creation, checkout authority and bundled Paseo.
- **Observed while:** Integrating native Modes into regular Codex creation.
- **Evidence:** [PR #209](https://github.com/markur4/LTCook/pull/209) has its own approved Plan and ongoing verification.
- **Context:** Finish independently under its existing approval; no duplicate Pass.
- **Suggested next step:** Reconcile #94 and prepare #204–206 and #202 against the integrated authority and checkout contract.

## Native Deliver and Run

<a id="issue-144"></a>

### P2 / E1 [Feature] - *Add native Deliver and Run tools*
- **Issue:** https://github.com/markur4/LTCook/issues/144
- **Area:** Core, Deliver, Run and native execution authority.
- **Observed while:** Qualifying routine delivery and verification workflows.
- **Why not fixed now:** Awaiting a user disposition of the superseded Run candidate; not an executable Pass.
- **Evidence:** [#182](https://github.com/markur4/LTCook/pull/182) delivered managed Deliver; [#168](https://github.com/markur4/LTCook/issues/168) explicitly replaced the Run architecture and preserved [#147](https://github.com/markur4/LTCook/pull/147) until separate disposition.
- **Context:** The original Run pilot did not demonstrate sufficient execution benefit. Optional Codex parity is not required under the current harness policy.
- **Suggested next step:** [Decision](https://github.com/markur4/LTCook/issues/144#issuecomment-7386658026): retire remaining Run scope (recommended) or preserve it paused. No Run implementation, merge or retirement before disposition.

The following order is a coordination proposal, not an approved Plan. Complete technical Design and preparation before approving any implementation Pass. For conditional issues, close on sufficient evidence during preparation rather than inventing a code change. Every execution Pass uses a separate draft PR and one worktree; the umbrella does not authorize implementation.

<br>

---

<br>

<a id="planned-pass-4--detached-runtime-uninstall"></a>

# Planned Pass — Detached runtime uninstall

<a id="issue-105"></a>

## P1 / E1 [Tooling] - *Quiesce the detached runtime during uninstall*
- **Issue:** https://github.com/markur4/LTCook/issues/105
- **Area:** `src/ltcook_distr/payload/app_lifecycle/actions.py`, `src/ltcook/_runtime_client.py`, AppRC lifecycle.
- **Observed while:** Aligning uninstall with the AppRC lifecycle.
- **Why not fixed now:** Safe automatic shutdown needs saved installation authority.
- **Evidence:** Cleanup only stops Compose; the detached Node runtime can still own state.
- **Context:** Reuse authenticated instance-pinned shutdown; no independent config store or PID-based killing.
- **Suggested next step:** [Design direction](https://github.com/markur4/LTCook/issues/105#issuecomment-7386656421). Verify saved authority and fail safely if quiescence cannot be confirmed; test replacement and unavailable runtime. Preserve shutdown behavior in #206.

<br>

---

<br>

<a id="planned-pass-6--qualification-and-fixture-maintenance"></a>
<a id="planned-pass-7--agent-evals-reliability"></a>

# Planned Pass — Local evaluation reliability

Conditional implementation candidate. Inspect current evidence and complete bounded local qualification during preparation. If no actionable defect remains, close the respective issue without creating an implementation Pass. Share local setup where useful, but retain independent acceptance results.

<a id="issue-106"></a>

## P1 / E1 [Tooling] - *Investigate intermittent Agent Evals retries*
- **Issue:** https://github.com/markur4/LTCook/issues/106
- **Area:** `runtime/src/evals/` and native Pi evaluation.
- **Observed while:** Historical local-model timeout and delegation retries.
- **Why not fixed now:** No current reproducible defect established.
- **Evidence:** Current engine has history-based safeguards, attempt reporting and bounded retries.
- **Suggested next step:** [Triage](https://github.com/markur4/LTCook/issues/106#issuecomment-7386657202). Inspect recent sanitized evidence; target only a real remaining cause. Close as stale if no actionable failure; no routine extra repetitions or hosted calls.

<a id="p2--e2-tools---improve-local-summarizer-fidelity-on-operational-notes"></a>
<a id="issue-104"></a>

## P2 / E2 [Question] - *Improve local summarizer fidelity on operational notes*
- **Issue:** https://github.com/markur4/LTCook/issues/104
- **Area:** `runtime/src/tools/summarize.ts` and existing summarization qualification.
- **Observed while:** Comparing local summarizers.
- **Why not fixed now:** Most recent expanded qualification was blocked by invalid grading evidence.
- **Evidence:** Existing default and retry recovered required values; see `evals/summarization-baseline.md`.
- **Suggested next step:** [Triage](https://github.com/markur4/LTCook/issues/104#issuecomment-7386655436). Distinguish blocked grader from actual summary failure; close on a passing current qualification or fix only a demonstrated narrow defect.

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

<a id="planned-pass-5--paseo-review-and-activity"></a>

# Planned Pass — Effective Codex permission diagnostics

<a id="issue-94"></a>

## P2 / E2 [Tooling] - *Make effective Codex approval settings visible in Paseo*
- **Issue:** https://github.com/markur4/LTCook/issues/94
- **Area:** Native Codex permission/status surfaces.
- **Observed while:** Diagnosing a blocked integration.
- **Why not fixed now:** #209 already covers effective managed Chat permission display; remaining scope requires reconciliation.
- **Evidence:** Current preset mappings are documented; ordinary and resumed settings may differ from CLI configuration.
- **Suggested next step:** [Residual scope](https://github.com/markur4/LTCook/issues/94#issuecomment-7386653827). Close if #209 covers the complete original issue; otherwise expose only missing effective sandbox, reviewer, approval and provenance evidence, explicitly distinguish unknown values. No new permission engine.

<br>

---

<br>

# Planned Pass — Editable Mode documents

<a id="issue-202"></a>

## P2 / E1 [Feature] - *Editable Mode Documents in Paseo with live diffs and user-edit preservation*
- **Issue:** https://github.com/markur4/LTCook/issues/202
- **Area:** Managed document identity, Paseo file/editor tabs, approval and native writer ownership.
- **Observed while:** Designing direct user/agent collaboration on Mode documents.
- **Why not fixed now:** Pinned editor hooks, versioned saves and writer handoff require Design validation.
- **Evidence:** #193 delivered document navigation and immutable Plan review; no collaborative editor is delivered.
- **Context:** Prepare against #209 and #204–206; preserve exact-revision Plan approval and cooperative single-writer semantics.
- **Suggested next step:** [Design direction](https://github.com/markur4/LTCook/issues/202#issuecomment-7386658898). Prototype reuse of existing editor, tab focus, revision checks, conflict detection and restart-safe delivery of user-attributed diffs. No per-edit commits, filesystem locks or second editor service.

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

<a id="issue-103"></a>

## P2 / E2 [Tooling] - *Release Activity observation when native mobile hides a retained tab*
- **Issue:** https://github.com/markur4/LTCook/issues/103
- **Area:** Activity panel and native Paseo Explorer panel visibility.
- **Observed while:** Reviewing native retained tabs.
- **Why not fixed now:** The pinned panel contract lacks a retained native visibility signal.
- **Evidence:** Current web IntersectionObserver and native AppState are already implemented.
- **Suggested next step:** [Deferral rationale](https://github.com/markur4/LTCook/issues/103#issuecomment-7386654625). Reconsider on supported host visibility signal or material observed mobile impact. Do not reopen #128.
