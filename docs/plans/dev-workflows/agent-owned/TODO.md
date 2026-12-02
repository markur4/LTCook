# Completed checklist — Agent-owned development workflows

See the [Pass plan](PLAN.md) and [Goal plan](../Goal-Plan.md).

- [x] P2.0 — Prepare both shared checkouts and publish their draft PRs.
- [x] P2.1 — Rename the canonical skill and retire its exact former managed target.
- [x] P2.2 — Implement ownership, scratch, maintenance and promotion guidance.
- [x] P2.3 — Classify RIED workflow sources and verify documented invocations in fixtures.
- [x] P2.4 — Verify both repository scopes and fresh native discovery.
- [x] P2.5 — Review and integrate both PRs.

[Dotfiles #24](https://github.com/markur4/dotfiles/pull/24) carries the skill
rename. Source validation and 36 maintained Unix tests passed. The managed
preview showed two file changes. The replacement deployed with exact byte
parity, the old file is absent, and fresh Pi and Codex each exposed the
replacement once. The dotfiles merge was `b88b65b98c8aa5c0f86c4a37767d54b2280d4d3c`.

[LTCook #177](https://github.com/markur4/LTCook/pull/177) merged as
`b48c14c07c30bf262bec02412ff344af4232f9e7`. The final RIED tree passed
`just check` and `just test` (772 Bun, two optional skips, 310 Python).
The prior implementation snapshot passed the native Paseo workspace test,
and the final discovery corrections have focused Traditional Tests.
The model-free handoff audit passed with the replacement skill. The reviewer
accepted both exact trees, and the merge parents and trees were verified.
Packaged scaffold verification belongs to Pass 3.
