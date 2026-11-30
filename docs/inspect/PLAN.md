# Inspect structured files by default

## Outcome and scope

Make `ltcook_inspect` the preferred first tool for unfamiliar structured data in
eligible sessions. An unset configuration enables Inspect. An explicit opt-out
disables the tool and its discovery cue. Existing workspace file-read grants
continue to determine eligibility.

This Pass covers the LTCook AppRC default, workspace tool catalog and guidance,
Inspect processing and help, its Traditional Tests and Agent Evals, and the
associated documentation. The earlier product work and measurements are
recorded in [issue #139](https://github.com/markur4/LTCook/issues/139) and
[PR #143](https://github.com/markur4/LTCook/pull/143). This Plan reconstructs
the follow-up from the user's approved requirements.

### Expected file changes

The approved scope is approximately 1,245 additions and 331 deletions, plus
any backend-module changes determined by benchmarking.

```text
src/ltcook/config/sections/runtime.py
runtime/resources/rules/structured-file-inspection.md
runtime/src/integrations/{mcp,paseo,pi-rpc}.ts
runtime/src/repository/evidence.ts
runtime/src/repository/inspect/{adapters,advanced,engine,json,worker}.ts
runtime/src/tools/{inspect,workspace-tools}.ts
evals/inspect-behavior-{fixtures,live,report}.ts
tests/fixtures/inspect-matcher.ts
tests/python/unit/test_launch_config.py
tests/runtime/integration/shared-mcp.test.ts
tests/runtime/native/{native-guidance,standalone-ried}.test.ts
tests/runtime/system/paseo-workspace-mcp.ts
tests/runtime/unit/{inspect,inspect-evaluation,inspect-report}.test.ts
docs/inspect/{PLAN,TODO}.md
docs/{Development,How-To-User-Guides,References}.md
CHANGELOG.md
```

The model-facing transport fixture found that MCP initialization text does
not reach both harnesses. The Pass also updates
`runtime/src/integrations/runtime-api.ts`, `runtime/src/paseo-plugin/index.server.ts`,
and `paseo-patches/idle-restart/patch.mjs` to deliver the authorized cue through
Paseo's existing launch instructions for new and resumed sessions.

Combined review found that a host-wide catalog could ignore a workspace AppRC
override. The Pass also updates `runtime/src/main.ts` and `src/ltcook/launch.py`
so the authenticated MCP grant resolves Inspect for the selected workspace.

## Tasks and acceptance

### T1. Establish fixture and processing evidence

Use a generated PersoDB-style JSON fixture with 612 people, 3,060 nested
candidate scores, heterogeneous records, and large raw text. Compare bounded
in-memory processing with incremental scanning on representative data. Record
latency, peak memory, and whether each route preserves malformed-input and
duplicate-key diagnostics, exact numbers, source locations, and selector
semantics. Prefer established tools or libraries where they satisfy the
contract. Remove replaced code when the new route makes it redundant.

### T2. Support large-file exploration and score aggregation

The file-only call must identify the main collection, report exactly 612
people, expose reusable selectors for candidates and scores, and separate
sampled structural observations from verified counts. It must report the size
of large raw-text fields without returning their contents.

Subsequent calls must retrieve a page of scores, filter candidates, and
aggregate the matching scores without returning complete records. Preserve
selector semantics and source evidence. Limit input, computation, worker
memory and concurrency, and response size. Preserve workspace containment,
file identity checks, cancellation, and cursor invalidation.

Measure repeated queries to investigate lightweight caching. Add a cache only
if the measurements justify it and authorization, invalidation, and memory
bounds can be verified.

### T3. Make the tool discoverable

Use the shared LTCook catalog alongside Search and Locate. Include a short
Core discovery cue when the session can actually call Inspect. Keep examples
in the tool help and compress the model-facing schema while preserving
validation and supported operations. Cover inherited defaults and explicit
opt-outs. Update the user guidance, references, and changelog.

### T4. Verify behavior and transports

Use the existing test and evaluation suites. Add deterministic regression
coverage for the fixture, exact results, diagnostics, permission boundaries,
and bounded behavior. Verify both the cue and callable functionality in
offline Pi and Codex in Paseo. Use natural requests in the Behavior Evaluation
without naming Inspect. Retain the no-tool control and a case suited to direct
`jq`. Use matched settings and existing safeguards. Report correctness, total
tokens, latency, tool errors, and Task completion, with first tool choice as a
diagnostic. Use the results to improve Inspect while honoring the settled
default.

### T5. Review and integrate

The coordinator owns the shared checkout, fixture, shared tool boundary,
checks, docs, and Git operations. Workers own nonoverlapping paths in the same
checkout and hand them back before checks and commits. One Code Reviewer
reviews the combined frozen revision and returns any scoped corrections.

Use one branch from the verified `main` tip and one draft PR opened after the
first meaningful commit. Run lint, type checks, the full local Traditional
Test suite, the native transport fixture, and the agreed Agent Evals. Report
the exact checked tree and results. Hosted CI is governed independently by the
committed `RELEASE_REQUIRE_CI` setting. Merge through the normal reviewed PR
route with history preserved. Verify the target and remove the eligible Pass
branch and checkout after successful integration. Release and deployment are
outside the Pass.

Track execution in the [Pass checklist](TODO.md).
