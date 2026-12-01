# Pass 1 — Catalog infrastructure and discovery

**Status:** Approved on December 1, 2026.

[Catalog Goal](Goal-Catalog.md) · [Goal plan](Goal-Plan-Catalog.md) · [Execution checklist](TODO.md) · [Issue #159](https://github.com/markur4/LTCook/issues/159)

## Outcome and scope

Deliver the normalized read-only inventory, passive global and scoped discovery, Pi and Codex evidence, verified file detail, and a representative packaged Paseo route. Full browsing, comparison, and Audit consumer changes follow in the approved dependent Passes. The authorized repository is LTCook. Use its pinned Paseo plugin and navigation mechanisms. Ask before an extension beyond the approved integration scope.

The shared branch is `codex/catalog-discovery`. Its immutable base is `923b6df3155252dcfd705235f52776ec015cd925` from `origin/main`. The user approved the separate worktree identified by its `ltcook-catalog-discovery` basename. The integration target is `main`.

## Design and implementation

1. Reuse the LTCook tool registry, installed Team metadata, authorized repository roots, existing Instruction Audit inventory, and scoped native harness interfaces. Extract source resolution from runtime startup so Audit and Catalog share that owner. Preserve existing workspace Audit behavior.
2. Keep Global passive. Use declarations and already available metadata. Display configured MCP servers that lack a reusable inspection result with an explanation and unknown tool contents. Discovery performs no inference.
3. Use independent claims for presence, exposure and authorization. Derive stable registration IDs from origin within the appropriate scope and keep provenance, restrictions, transport, source location, and applicable metadata. Carry claim-specific coverage and reason for unsupported claims in the shared wire contract.
4. Bind observations to capture time, provenance and the relevant native session and checkout. Refresh invalidates affected results while keeping historical metadata and evidence times. Return partial results on adapter failures. Revalidate file access and snapshot digests when opening details.
5. Connect authenticated runtime routes to both entry points in the existing Paseo plugin. Render the representative Global list, open a main detail screen, select agent scope from Activity, and use verified native range navigation. Pass 2 owns the full sidebar, filters, status presentation, and subagent controls.

## Ownership and acceptance

- The coordinator owns the wire schema, runtime composition, authorization routing, integration test, documentation, checks, Git and PR operations.
- The backend worker owns Catalog assembly, Audit source resolution, and unit tests. The harness worker owns Pi and Codex evidence, native snapshot adapters, and native tests. The Paseo worker owns plugin wiring, the representative UI, and the packaged acceptance fixture. Workers use this Pass's one shared checkout with disjoint paths. The coordinator freezes the writing batch before verification and Git commits.
- One Code Reviewer accepts the combined Pass-wide review Task on the frozen branch. The coordinator verifies any corrections and publishes the evidence on the draft PR.

## Verification and delivery

Use the existing test suites and isolated Linux Chromium fixture. Cover stable identity, scope and original provenance, configured but disconnected MCP without connections, opaque claims, historical and changed evidence, partial adapter failure, authorization and source access. Verify zero agents and no model calls during the Global flow, the selected native session in Activity, and the source range in another authorized worktree. Record the loaded packaged build.

Run focused cases during development, then `just check`, `just test`, `just test-integration`, and the applicable system tests after building the packaged browser assets. Run the full local Traditional Test suite before merge. Record the local outcomes separately from hosted CI under `RELEASE_REQUIRE_CI=false`. Discovery is deterministic and model-free.

Create one draft PR after the first meaningful commit. Use scoped commits with the configured signer and the documented fallback when applicable. Check authorized PR feedback, the clean target and expected revisions, and the current review before the merge commit into `main`. Reconcile the PR and safely clean up the worktree and branch after integration. Preserve them on a blocked integration. Final production distribution and publication use their separate approval.
