---
name: ltcook-planning
description: Use LTCook’s registered Design and Plan operations, decisions and execution approval gates.
---

# LTCook planning

Start the Design in registered runtime storage. After Core verifies an
authorized preparation checkout, use the registered `agents/draft-pr/` paths
for the working documents. Preserve the presented Plan revision. Record
routine progress in the Tasks and Pass report.

The actual user can start planning with
`ltcook planning start --session SESSION --design ABSOLUTE_DESIGN_PATH --title TITLE`.
Use the returned Plan ID for `ltcook planning show` and `ltcook planning questions`.
Authorized preparation may include an exact checkout and explicitly scoped
validation file paths. Use `ltcook planning continue` to continue preparation
or revise a presented Plan. Agents use their bound `ltcook_team` operations.
The authenticated user's CLI starts planning. Use the CLI or native dialogs to
record decisions and approval.

Adjutant prefills the Plan. Leader resolves feasibility and finalizes the work,
including the exact repository and checkout scope, Pass sequence, and Task
dependencies. Cover intent, design, scope, implementation, verification and
delivery. Resolve outstanding decisions and the runtime's mandatory question
categories. Only the user's actual answers resolve decisions.

Use the revision displayed by `ltcook planning show` with
`ltcook planning approve --session SESSION --plan PLAN_ID --revision SHA256`.
Approval authorizes the agreed Passes together. Leader registers the Tasks for
each eligible Pass, and Core dispatches them through the selected Team's
assignment and review contract. Declare cleanup after its integration Task and
confirm worktree release before accepting cleanup. Continue to the next
eligible Pass after cleanup completes. Seek user approval for a material change
to Design, scope, or authorization.

Use native permissions for read-only investigation, registered document
editing, explicitly authorized validation edits, and subsequent execution.
Use Deliver for the draft, managed Design and Plan records, Tasks and Pass
report, and the repository's approved GitHub integration. Use the existing
authorized Git commands for ordinary checkout operations. Publish only content
permitted for the repository's audience and use `recover` for uncertain
remote writes.
