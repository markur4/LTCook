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
2. [Planned Pass — Native conversation Team transitions](#planned-pass--native-conversation-team-transitions)
   1. [P2 / E1 \[Feature\] - _Verify native conversation Team changes_](#issue-215)
3. [Planned Pass — Local evaluation reliability](#planned-pass--local-evaluation-reliability)
   1. [P1 / E1 \[Tooling\] - _Investigate intermittent Agent Evals retries_](#issue-106)
   2. [P2 / E2 \[Question\] - _Improve local summarizer fidelity on operational notes_](#issue-104)
4. [Planned Pass — Effective Codex permission diagnostics](#planned-pass--effective-codex-permission-diagnostics)
   1. [P2 / E2 \[Tooling\] - _Make effective Codex approval settings visible in Paseo_](#issue-94)
5. [Planned Pass — Editable Mode documents](#planned-pass--editable-mode-documents)
   1. [P2 / E1 \[Feature\] - _Editable Mode Documents in Paseo with live diffs and user-edit preservation_](#issue-202)
6. [Deferred](#deferred)
   1. [P3 / E1 \[Question\] - _Measure authorized conversation retrieval scaling_](#issue-98)
   2. [P2 / E1 \[Code smell\] - _Give approved Pass progression and recovery one Core owner_](#issue-194)
   3. [P2 / E1 \[Code smell\] - _Reuse managed Pass and Deliver operations for BugFix_](#issue-195)
   4. [P2 / E2 \[Tooling\] - _Release Activity observation when native mobile hides a retained tab_](#issue-103)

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

# Planned Pass — Native conversation Team transitions

<a id="issue-215"></a>

## P2 / E1 [Feature] - _Verify native conversation Team changes_

- **Issue:** https://github.com/markur4/LTCook/issues/215
- **Area:** Core Session Team binding and native Paseo provider integration.
- **Observed while:** Integrating native creation and Activity in [Pass 1](https://github.com/markur4/LTCook/pull/216).
- **Why not fixed now:** Same-conversation switching needs shared native turn admission and verified provider resource replacement.
- **Evidence:** Stock Codex retained outgoing developer guidance in an effective request after resume. Pi can resume the same identity and needs a guarded reload to avoid interrupting admitted work.
- **Suggested next step:** Complete the approved Pi switching Pass, then qualify and expose supported stock Codex operations.

<br>

---

<br>

<a id="planned-pass-6--qualification-and-fixture-maintenance"></a>
<a id="planned-pass-7--agent-evals-reliability"></a>

# Planned Pass — Local evaluation reliability

Use the existing local evaluation setup for both issues and report separate
results. Review current evidence and run bounded qualification during
preparation where needed. Close findings that no longer reproduce. Propose
implementation only for a demonstrated current defect.

<a id="issue-106"></a>

## P1 / E1 [Tooling] - _Investigate intermittent Agent Evals retries_

- **Issue:** https://github.com/markur4/LTCook/issues/106
- **Area:** `runtime/src/evals/` and `runtime/src/integrations/pi-extension.ts`
- **Observed while:** Verifying Agent Evals diagnostics.
- **Why not fixed now:** The historical retry variation predates current safeguards and does not establish a current defect.
- **Evidence:** The [triage record](https://github.com/markur4/LTCook/issues/106#issuecomment-7386657202) links the current safeguards and explains the limits of the older runs.
- **Suggested next step:** Inspect recent sanitized traces and run a bounded local reproduction if needed. Close as stale if no actionable failure remains. Keep the existing repetition and success criteria.


<a id="p2--e2-tools---improve-local-summarizer-fidelity-on-operational-notes"></a>
<a id="issue-104"></a>

## P2 / E2 [Question] - _Improve local summarizer fidelity on operational notes_

- **Issue:** https://github.com/markur4/LTCook/issues/104
- **Area:** `runtime/src/tools/summarize.ts` and the summarization evaluations.
- **Observed while:** Qualifying local summarizers with fixed operational passages.
- **Why not fixed now:** The latest overall qualification was blocked by an invalid source quotation from the grader.
- **Evidence:** The [triage record](https://github.com/markur4/LTCook/issues/104#issuecomment-7386655436) records a 17/17 baseline and distinguishes the grading failure from earlier summary omissions.
- **Suggested next step:** Verify grading and run bounded qualification on the current production profile. Close if it passes. Fix only a demonstrated omission, reversed decision, or cutoff.

<br>

---

<br>

<a id="planned-pass-5--paseo-review-and-activity"></a>

# Planned Pass — Effective Codex permission diagnostics

<a id="issue-94"></a>

## P2 / E2 [Tooling] - _Make effective Codex approval settings visible in Paseo_

- **Issue:** https://github.com/markur4/LTCook/issues/94
- **Area:** Paseo's Codex app-server adapter and [LTCook's Paseo host configuration](runtime/src/integrations/paseo.ts).
- **Observed while:** Diagnosing a blocked default-branch integration.
- **Why not fixed now:** [PR #209](https://github.com/markur4/LTCook/pull/209) delivered effective managed Chat permission display. The remaining scope is effective managed settings and provenance, including after resume.
- **Evidence:** A Paseo agent’s active mode can override the CLI defaults.
- **Context:** Expose the mode’s source alongside the effective approval and sandbox choices.
- **Suggested next step:** [Reconcile residual scope](https://github.com/markur4/LTCook/issues/94#issuecomment-7386653827). Close the issue if #209 covers the original request. Otherwise expose the missing managed settings and their provenance in existing diagnostics.

<br>

---

<br>

# Planned Pass — Editable Mode documents

<a id="issue-202"></a>

## P2 / E1 [Feature] - _Editable Mode Documents in Paseo with live diffs and user-edit preservation_

- **Issue:** https://github.com/markur4/LTCook/issues/202
- **Area:** Managed document identity, Paseo file tabs, approval, and native writer ownership.
- **Observed while:** Designing direct collaboration on Mode documents.
- **Why not fixed now:** Editor hooks, version-checked saves, and writer handoff need design validation.
- **Evidence:** [PR #193](https://github.com/markur4/LTCook/pull/193) delivered document navigation and immutable Plan review. User editing and edit delivery remain open.
- **Suggested next step:** [Validate the design](https://github.com/markur4/LTCook/issues/202#issuecomment-7386658898) against the integrated native lifecycle and checkout owners. Prototype editor reuse, conflict detection, and restart-safe delivery of user-attributed diffs while preserving exact-revision Plan approval.

<br>

---

<br>

# Deferred

<a id="issue-98"></a>

## P3 / E1 [Question] - _Measure authorized conversation retrieval scaling_

- **Issue:** https://github.com/markur4/LTCook/issues/98
- **Area:** `runtime/src/session-memory/conversation.ts` and `runtime/src/integrations/paseo-memory.ts`.
- **Observed while:** Measuring authorized retrieval on the local Paseo pilot.
- **Why not fixed now:** The current implementation met the measured deadlines and recall checks.
- **Evidence:** Exact lookup remained bounded while targeted broad search traversed more history.
- **Suggested next step:** Reassess indexing only when representative loads show missed deadlines or recall loss. CSC-06B.

<a id="issue-194"></a>

## P2 / E1 [Code smell] - _Give approved Pass progression and recovery one Core owner_

- **Issue:** https://github.com/markur4/LTCook/issues/194
- **Area:** Core workflow progression, Session projection, and approved Plan handoff.
- **Evidence:** Pass eligibility and Goal reconciliation are distributed, and
  the Leader translates approved scope into routine lifecycle dependencies.
- **Suggested next step:** Settle Task ownership and scoped recovery guidance
  after explicit Core ownership is established in [#204](https://github.com/markur4/LTCook/issues/204) and [#205](https://github.com/markur4/LTCook/issues/205).
  CSC-11/13/17 and the scheduler part of CSC-06A.

<a id="issue-195"></a>

## P2 / E1 [Code smell] - _Reuse managed Pass and Deliver operations for BugFix_

- **Issue:** https://github.com/markur4/LTCook/issues/195
- **Area:** BugFix, managed Passes, and Deliver.
- **Evidence:** BugFix separately verifies checkouts and handles Git, GitHub,
  and recovery operations also owned by Deliver.
- **Suggested next step:** Compare both delivery contracts and share equivalent
  operations while preserving BugFix's narrow repair grant. CSC-12.

<a id="issue-103"></a>

## P2 / E2 [Tooling] - _Release Activity observation when native mobile hides a retained tab_

- **Issue:** https://github.com/markur4/LTCook/issues/103
- **Area:** `runtime/src/paseo-plugin/client/screens/ActivityPanel.tsx` and Paseo's Explorer panel contract.
- **Observed while:** Reviewing native mobile retained tabs.
- **Why not fixed now:** The pinned native host does not expose a retained-panel visibility signal.
- **Evidence:** A retained tab can keep Activity observation while hidden.
- **Suggested next step:** Revisit when a supported visibility signal exists or material mobile impact justifies validated host changes.
