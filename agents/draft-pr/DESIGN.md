# Design — Paseo workflow view

## Scope

Show the actual LTCook workflow in the existing Paseo Tasks pane. Display preparation or execution activity, pending approval, the active Pass and its position, Task progress, and concrete blockers. Use Core's existing coordination records and registered worktree and publication references.

Provide Design, Plan, Tasks, and Pull Request actions. Open registered local Markdown using the existing panel viewer while its working document is available. Use a verified published link when the document is retired. Show unavailable actions explicitly. Resolve by Session and Pass identity across resume and checkout changes. The view reflects native state rather than GitHub labels.

## Validation

Use the repository's existing projection, RPC, and offline packaged browser tests. Exercise preparation before checkout creation, pending approval, active Pass changes, restart, and local document retirement. Preserve existing Tasks and workspace navigation.
