# Pass 1 Plan — Central LTCook policies

- **Status** — Merged in [LTCook #175](https://github.com/markur4/LTCook/pull/175).
- **Goal** — [Agent-owned development workflows and Output Compression](../Goal-Plan.md).
- **Tracking** — [LTCook #168](https://github.com/markur4/LTCook/issues/168) and [checklist](TODO.md).
- **Checkout** — `codex/central-evaluation-policy` from `092e54364fff5aa1e99614eba312c116af40f53b`.

## Tasks and acceptance

| Task | Owner | Acceptance |
| --- | --- | --- |
| P1.0 — Preparation | Root | Use one LTCook worktree and draft PR. Carry the approved Goal record and its existing relocation within this scope. |
| P1.1 — Hosted evaluation fallback | Senior Worker | Use the normal `ltcook eval run` path. Select based on usable GPU inference of the selected model, use authorized hosted equivalents when needed, and retain explicit local benches. Exercise missing-hosted authorization without CPU fallback. |
| P1.2 — Central estimator | Senior Worker | Share the three Unicode code-point convention across estimation owners. Preserve bytes, provider counts, and the historical method. |
| P1.3 — Turn Speed | Senior Worker | Remove per-model and manual estimate ratios, preserve measured reasoning semantics, and cover included, separate and missing reasoning. |
| P1.4 — Policies and verification | Root | Align the Development guide and `AGENTS.md` with the actual runner. Run affected existing-suite and synthetic hosted qualification, then `just check` and `just test`. |
| P1.5 — Combined review and delivery | Code Reviewer and root | Review the combined Pass on the same checkout. Integrate the reviewed PR, reconcile records, verify the exact merge, and clean up only the completed Pass checkout. |

## Scope and dependencies

Own the evaluation CLI, runtime evaluator selection, supported hosted routes,
central token estimation, Turn Speed, affected estimate consumers, and existing
test/synthetic-evaluation extensions. Preserve approved provider boundaries,
ordinary Traditional Test routes, historical estimates, and byte-based caps.
The recorded-output evaluator can adopt the estimator here. The hosted
compression comparison and any new extraction behavior belong to the separate
investigation. PR #147 and its checkout remain outside the Pass.

The shared estimator is `runtime/src/paseo-plugin/shared/token-estimation.ts`,
so the packaged Turn Speed plugin and the runtime use the same source. Run authorization
and actual execution evidence is maintained by the coordinator. Keep worker
file ownership disjoint, and record actual review, verification and integration
in the draft PR. Pass 2 follows verified integration without further approval.
