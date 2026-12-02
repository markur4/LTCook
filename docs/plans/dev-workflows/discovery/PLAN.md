# Pass 1 Plan — RIED development workflow discovery

- **Status** — Delivered on LTCook `main` in [PR #169](https://github.com/markur4/LTCook/pull/169).
- **Goal** — [Token-efficient development workflows and Output Compression](../Goal-Plan.md).
- **Tracking** — [Issue #168](https://github.com/markur4/LTCook/issues/168).
- **Checklist** — [TODO.md](TODO.md).

## Outcome and scope

An agent with a workspace file-read grant can ask `ltcook_ried` for development
workflows in its current checkout. The result reports bounded evidence and
separates known invocations from leads. An explicit on-demand section keeps
existing summary and metadata cache behavior stable and makes workflow edits
visible on the next request.

Support Just or other statically discoverable task runners, package scripts,
standalone scripts, development package and workflow conventions, relevant
documentation, and CI definitions. Reuse existing scoped readers and safe
inspection. Avoid arbitrary configuration evaluation, recipe execution, and
startup searches. Preserve existing workspace grants and native permission
boundaries. Add one concise instruction for repository-defined workflows.

## Expected file changes

```text
BACKLOG.md                                        [+12 −0] Track the approved Goal.
CHANGELOG.md                                      [+2 −0] Record the RIED feature.
docs/
├── How-To-User-Guides.md                          [+3 −0] Explain discovery use.
├── References.md                                 [+12 −2] Document the section and limits.
└── dev-workflows/
    ├── Goal-Plan.md                              [+158 −0] Persist decisions and progress.
    ├── PLAN.md                                    [+90 −0] Record the active Pass.
    └── TODO.md                                    [+15 −0] Track owned Tasks and evidence.
evals/tool-selection-fixtures.ts                   [+2 −2] Exercise workflow discovery selection.
runtime/src/
├── integrations/paseo.ts                          [+1 −0] Attach short reuse guidance.
├── repository/
│   ├── discovery.ts                               [+16 −0] Serve fresh workflow results.
│   ├── requests.ts                                [+4 −1] Expose the section.
│   └── providers/workflows.ts                     [+350 −0] Discover bounded workflows.
└── tools/ried.ts                                  [+3 −1] Describe discovery in tool help.
tests/runtime/
├── system/paseo-workspace-mcp.ts                  [+30 −1] Verify both native tool routes.
└── unit/ried-workflows.test.ts                    [+170 −0] Cover access, evidence and freshness.
Total: +868 −7 lines.
```

Estimates guide scope. Adjust final file evidence to the implemented consumers
and record material changes in the checklist.

## Implementation and ownership

| Task | Owner | Acceptance |
| --- | --- | --- |
| D0 — Preparation | Root | One Pass checkout from target `796061a08aa5e38206a9d1ca65244e1c362e0c2c`, durable Goal and Pass records, and issue #168. |
| D1 — Discovery provider | Senior worker | Static, scoped, compact detection across approved evidence sources, reliable origin and invocation fields, and bounded partial coverage where needed. |
| D2 — RIED route and coverage | Senior worker | Expose the same section through RIED's shared entry points. Cover a non-Just checkout, fresh current-worktree changes, grants and filters. |
| D3 — Guidance and references | Root | One short preference aligned with the canonical skills and accurate user documentation. |
| D4 — Verification | Root | Format and types, focused Traditional Tests, full local checks, and native tool availability under eligible sessions. Record any unmet scenario. |
| D5 — Combined review | Code Reviewer | Review the frozen combined candidate and return the exact verdict and any fixes for coordinator verification. |
| D6 — Integration | Root | Publish and reconcile the one draft PR for this Pass, verify the integrated target, and clean up only eligible Pass artifacts. |

D1 owns the new provider. D2 owns the RIED entry points and tests with the provider
contract as a dependency. Root owns the guidance, existing manifests, docs and
Git. Implementation owners freeze before combined review. Use the existing
verification setup. The approved scope includes meaningful regression tests,
bounded native fixture work, and the affected Tool-selection Behavior Evaluation.
No new framework, installer change, release or production deployment is needed.

## Verification and delivery

Verify that known invocations are literal and stay separate from leads, that
untracked and modified files and removals are observed in a warm checkout, and
that filter/authorization behavior matches the RIED route. Check bounded
output, symlink scope, and configuration with executable-looking syntax. The
compact preview interleaves source paths. The existing text and regex fields
select workflow names before the preview limit, independently of path scope.
Run focused RIED checks and the repository's `just check` and `just test`.
Use the existing offline native Paseo fixture for Pi and Codex exposure, and
run the updated `workspace-overview` Tool-selection Behavior Evaluation with
the normal catalog and guidance. The older case prompt measured repository
orientation and is a separate historical result. Report checks against the
actual candidate, including any gaps.

Use branch `codex/dev-workflow-discovery` and target `main`. Use the one
existing Pass checkout for all Tasks, attempt signed scoped commits, and use
the reviewed no-fast-forward integration route. The committed
`RELEASE_REQUIRE_CI` is false. Record local verification and hosted CI
separately. Preserve the draft branch and checkout if integration cannot
complete. Eligibility and authority to release software remain independent.
