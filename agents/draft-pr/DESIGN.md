# Design — Native preparation and multi-Pass planning

## Scope

LTCook Core owns the preparation record, exact approved Plan revision, repository and worktree bindings, and the Pass and Task graph. A single trusted approval can authorize several independently integrable Passes. The runtime shares the prospective checkout from authorized preparation through implementation. The existing coordination database and native permission boundaries govern these operations.

## Approval and execution

- Register and preserve the exact presented Plan and its executable scope. Bind trusted confirmation to the revision. Keep active Tasks and their evidence separate from the Plan text.
- Register permitted repositories and checkout identity. Allow explicit narrow preparation validations before execution authority. Reuse prepared worktrees and the existing document registration and verification mechanisms.
- Advance eligible Passes in dependency order. Use the existing Task dependencies for final review, verification, integration, and cleanup. An intermediate review can accept a completed batch. Final acceptance covers the current integration candidate.
- Allow authorized routine checkout release after confirmed integration without another approval. Start cleanup outside the retiring checkout. Pass completion waits for required delivery and cleanup.

## Adoption and verification

Preserve supported native Team behavior, external authority, and Session isolation. Test contracts and recovery using the existing TypeScript, CLI, Pi, and offline system suites. Follow-up Deliver and Paseo work adds end-to-end managed PR publication and document navigation through the existing product routes.
