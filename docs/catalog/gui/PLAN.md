# Pass 2 — Catalog GUI and Activity

**Status:** Approved with the three-Pass Catalog Goal on December 1, 2026.

[Goal](../Goal-Catalog.md) · [Goal plan](../Goal-Plan-Catalog.md) · [Execution checklist](TODO.md) · [Issue #159](https://github.com/markur4/LTCook/issues/159)

## Outcome

Deliver the full Catalog browser in the primary Paseo sidebar and use the same detail view for all scopes. People can choose a scope, search and filter the three categories, inspect coverage and provenance, and follow authorized file and skill references. Activity can open exactly one agent session and category from qualified counts or a subagent shortcut.

The shared branch is `codex/catalog-gui`, starting from the signed Pass 1 integration tree at `ecb502a1342aa93a9731c2bb488653733ee08418` on `main`. All work for this Pass uses the one `ltcook-catalog-gui` worktree. LTCook owns the changes in this Pass. Reuse the pinned Paseo plugin and file-navigation contract.

## Implementation Tasks

1. The coordinator adds passive scope choices from registered Paseo workspaces, recognized harnesses, installed Teams and roles, and known native sessions. Keep authentication, host identity and source lineage intact. A scope switch discards late results from an earlier request.
2. The Catalog UI worker builds the independent browser and main-pane detail path. Include Global by default, all three tabs, search over accessible metadata, source grouping, counts, filters, manual refresh, and expandable coverage. Keep the chosen scope, search, filters and expansion when an entry opens. Use the existing renderer for skill Markdown with authorized supporting-file and source actions.
3. The backend worker extends Catalog detail to authorized supporting files under the captured skill's directory. Keep paths relative and bounded, verify parent scope and file containment, and surface unavailable or changed history. Keep metadata only in the snapshot.
4. The Activity UI worker adds coverage-aware counts and direct subagent shortcuts. Counts open Catalog for the exact native agent and category. Unsupported and incomplete counts stay explicit. Retain the existing Catalog entry point for the session.
5. The coordinator extends the existing packaged browser scenario for Global, filtering and navigation state, skill support files, worktree scope, selected-agent counts and subagent navigation. Update user documentation and the existing changelog entry.
6. One Code Reviewer reviews the frozen combined tree in the same worktree. The coordinator runs the checks, publishes each commit, preserves the review and verification in one draft PR, and merges the accepted tree to `main`.

## Verification and delivery

Run focused Catalog access tests and the packaged Chromium scenario with wide and compact viewports. Verify zero-agent Global, retained browse state, actual native scope navigation, and the correct file and worktree. Check passive discovery for zero model calls. Run `just check` and the full local Traditional Tests before the reviewed merge. Report hosted CI separately under `RELEASE_REQUIRE_CI=false`.

Merge through the reviewed PR using the expected source and target commits. Release the worktree and branch after the merged tree matches the verified candidate. Pass 3 starts from this integration and owns comparison, session Instruction Audit and model-backed qualification.
