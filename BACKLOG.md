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
2. [Deferred](#deferred)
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

# Deferred

<a id="issue-98"></a>

## P3 / E1 [Question] - _Measure authorized conversation retrieval scaling_

- **Problem:** Broad transcript retrieval walks many pages. At larger workloads, that can make historical evidence slow to recover.
- **Expected outcome:** Measure when retrieval latency or recall warrants an index on a representative workload.
- **Issue:** https://github.com/markur4/LTCook/issues/98
- **Revisit when:** Representative searches miss their deadlines or lose expected results.

<a id="issue-194"></a>

## P2 / E1 [Code smell] - _Give approved Pass progression and recovery one Core owner_

- **Problem:** Several components decide how approved work advances. A stalled Pass can therefore be hard to explain or resume.
- **Expected outcome:** Core owns progression and exposes a consistent blocker and next action for the affected scope.
- **Issue:** https://github.com/markur4/LTCook/issues/194
- **Revisit when:** After comparing the remaining responsibility split with the delivered Core ownership changes.

<a id="issue-195"></a>

## P2 / E1 [Code smell] - _Reuse managed Pass and Deliver operations for BugFix_

- **Problem:** BugFix has separate delivery and recovery operations, so repair behavior can diverge from ordinary Pass delivery.
- **Expected outcome:** Reuse shared delivery operations where they provide equivalent behavior and preserve the applicable repair grant.
- **Issue:** https://github.com/markur4/LTCook/issues/195
- **Revisit when:** The two routes can be compared on the same authorization and recovery contract.

<a id="issue-103"></a>

## P2 / E2 [Tooling] - _Release Activity observation when native mobile hides a retained tab_

- **Problem:** A hidden Activity panel can continue observing while Paseo stays in the foreground on native mobile.
- **Expected outcome:** Hiding Activity stops observation, and the agent's background work continues.
- **Issue:** https://github.com/markur4/LTCook/issues/103
- **Revisit when:** A supported native visibility signal is available on a selected Paseo pin, or measured mobile impact warrants a validated local host change.
