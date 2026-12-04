---
name: ltcook-planning
description: Use LTCook’s registered Design and Plan operations, decisions and execution approval gates.
---

# LTCook planning

Start the Design in registered runtime storage. After Core verifies an
authorized preparation checkout, use the registered `agents/draft-pr/` paths
for the working documents. Preserve the presented Plan revision. Record
routine progress in the Tasks and Pass report.

In Paseo, the authenticated user can select Design or Plan in the LTCook Mode
selector. Design opens the working document and **Continue to Plan** advances
with the same Design. The user can also start
with `ltcook planning design --session SESSION
--title TITLE` or enter Planning with `ltcook planning start --session SESSION
--title TITLE`. When no Design exists, the Team prepares the minimum necessary
Design. An existing registered Design path can be supplied with `--design`.
Use `ltcook planning mode --session SESSION` to see the current Mode and revision.
Changing Mode requires the expected revision and grants no implementation
authority.
Use the returned Plan ID for `ltcook planning show` and `ltcook planning questions`.
Authorized preparation may include an exact checkout and explicitly scoped
validation file paths. Use `ltcook planning continue` to continue preparation
or revise a presented Plan. Agents use their bound `ltcook_team` operations.
In managed Codex, call `planning.show` with the Plan ID and
`workingDocument: "design"` or `workingDocument: "plan"` to read the assigned
working document. Use `ltcook_workflow_document_write` with the returned path
and digest when replacing its content. An absent document has no digest, while
a blank working file has the digest of empty content.
The user answers registered decisions in the Paseo conversation or through the
CLI. Ask concrete questions through `decision.create` and wait for the user’s
recorded response.

Adjutant prefills the Plan. Leader resolves feasibility and finalizes the work,
including the exact repository and checkout scope, Pass sequence, and Task
dependencies. Cover intent, design, scope, implementation, verification and
delivery. Resolve outstanding decisions and the runtime's mandatory question
categories. Only the user's actual answers resolve decisions.

In Paseo chat, use **Review Plan** to inspect the immutable Plan and its execution
scope before approving. A message such as “approved” does not record approval.
**Approve & Start Goal** also presents the linked Goal
revision, strategy and required evidence.

For CLI approval, use the revision and presentation identity displayed by
`ltcook planning show`
with `ltcook planning approve --session SESSION --plan PLAN_ID --revision SHA256
--presentation ID`. The presented content and authorized Pass scope remain
immutable.
Approval authorizes the agreed Passes together. Leader registers the Tasks for
each eligible Pass, and Core dispatches them through the selected Team's
assignment and review contract. Declare cleanup after its integration Task and
confirm worktree release before accepting cleanup. Continue to the next
eligible Pass after cleanup completes. Seek user approval for a material change
to Design, scope, or authorization.

When a Goal is linked, read the status and exact Goal revision with `goal.show`.
Keep the objective and stopping conditions in the registered `GOAL.md`. Refer
to the approved ordinary Plan for implementation and delivery authority.
Maintain current Task reports and acceptance evidence. An ended turn never
satisfies a Task report or the Goal completion criteria.

Use native permissions for read-only investigation, registered document
editing, explicitly authorized validation edits, and subsequent execution.
Use `ltcook_deliver` within the authorized preparation or Pass Task. Call
`status` to inspect the binding. Use `pr` for the draft and `publish-document`
and `publish-index` for managed records and their index. Publish only content
permitted for the repository's audience.

Use `integrate` for the reviewed candidate after its integration prerequisites
are satisfied. During the dependent cleanup Task, call `cleanup` after Deliver
confirms integration and the checkout is idle and safe to retire. Deliver
removes the eligible worktree and Pass branches and records the release. Report
cleanup success only after release is confirmed. Use `recover` with the
operation ID to reconcile an interrupted or uncertain operation before retrying.
