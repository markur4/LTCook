# Active checklist — RIED development workflow discovery

See the [Pass plan](PLAN.md), [Goal plan](Goal-Plan.md), and
[issue #168](https://github.com/markur4/LTCook/issues/168). Pass evidence is
published in [draft PR #169](https://github.com/markur4/LTCook/pull/169).

- [x] D0 — Open the Goal and tracking issue. Create the shared Pass checkout.
- [x] D1 — Implement the bounded development workflow provider.
- [x] D2 — Expose the RIED section and add invocation, freshness and scope regressions.
- [x] D3 — Add the concise reuse guidance, public references and native exchange fixtures.
- [x] D4 — Verify the candidate and record exact results.
- [x] D5 — Complete combined review and verify the corrections.
- [ ] D6 — Integrate the reviewed candidate, reconcile the draft PR, and clean up eligible artifacts.

Pass 1 is in progress. The prior Run PR and checkout are preserved. Pass 2
follows verified integration of this Pass.

Exact reviewed and checked implementation `e701d787a618e7e9b45bfae3edc4ac36fa31377f`,
tree `0ddf91311be601a3ea6d73caeb81bdb957870098`.

- `just check` passed. `just test` passed with 760 Bun tests, two optional
  skips, and 309 Python tests across six workers.
- The offline native Paseo fixture passed in 40.60 seconds and observed
  workflow evidence and guidance in both Pi and Codex.
- The workflow tool-selection case selected `ltcook_ried` first with no calls.
  The selected model was GPT-6 Luna at medium reasoning through native Pi.
- The Code Reviewer accepted the combined candidate after corrections for
  source sampling, compound Just attributes, Make comments and CI labels.
- D6 requires the reviewed no-fast-forward integration, target verification
  and cleanup. The draft PR holds the exact delivery evidence.
