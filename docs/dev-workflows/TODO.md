# Active checklist — RIED development workflow discovery

See the [Pass plan](PLAN.md), [Goal plan](Goal-Plan.md), and
[issue #168](https://github.com/markur4/LTCook/issues/168). Pass evidence is
published in [draft PR #169](https://github.com/markur4/LTCook/pull/169).

- [x] D0 — Open the Goal and tracking issue. Create the shared Pass checkout.
- [x] D1 — Implement the bounded development workflow provider.
- [x] D2 — Expose the RIED section and add invocation, freshness and scope regressions.
- [x] D3 — Add the concise reuse guidance, public references and native exchange fixtures.
- [ ] D4 — Verify the candidate and record exact results.
- [ ] D5 — Complete combined review and verify any corrections.
- [ ] D6 — Integrate the reviewed candidate, reconcile the draft PR, and clean up eligible artifacts.

Pass 1 is in progress. The prior Run PR and checkout are preserved. Pass 2
follows verified integration of this Pass.

The locked Pass environment is prepared. D2 has handed off its shared route
and Traditional Tests. D4 owns executing the checks and recording the outcomes.

The first candidate passed lint and types, 758 Bun and 309 Python tests,
the native Paseo Pi and Codex fixture, and the workflow tool-selection case.
Review found source starvation at the preview cap and a compound Just
attribute that could be misclassified. Reverify the corrections before
integration.
