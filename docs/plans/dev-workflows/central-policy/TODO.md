# Delivery checklist — Central LTCook policies

See the [Pass plan](PLAN.md) and [Goal plan](../Goal-Plan.md).

- [x] P1.0 — Prepare the shared checkout and publish the [draft PR](https://github.com/markur4/LTCook/pull/175).
- [x] P1.1 — Route routine `ltcook eval run` cases to authorized hosted inference when needed.
- [x] P1.2 — Apply the shared Unicode code-point token estimate to non-Turn Speed consumers.
- [x] P1.3 — Remove Turn Speed ratios and preserve measured usage.
- [x] P1.4 — Align policy, verify synthetic hosted and local selection, and run Traditional Tests.
- [x] P1.5 — Complete combined review and integration.

The focused INSPECT, Session Memory and conversation record checks passed.
INSPECT's serialized code-point paging and independent byte ceiling also
passed the multibyte and cursor recovery fixture. Synthetic `ltcook eval run
--setup synthetic --case no-op` passed through the normal isolated runtime on
the authorized GPT-6 Luna high route with Ollama unavailable. The earlier
read-only attempt reached hosted inference and returned provider usage, then
failed its task criteria. Earlier transport failures and that unsuccessful
sample remain in the private evidence record. Current Setup without an
applicable hosted workspace grant remains pending, as covered by tests.
Turn Speed checks passed for Unicode stream fragments, included versus
visible-only reported output and reported usage without a decode window.
Pinned Paseo can omit separate reasoning usage. Turn Speed labels that limit
and does not fabricate measured tokens. The historic CPU extraction report
retains its four-character estimate. Future recorded evaluator reports identify
the new code-point convention.

`just test` passed with 771 Bun tests, two optional skips, and 310 Python
tests. Three native offline system cases passed. Combined review accepted
code head `232f43a`, tree `9b80bd`. Hosted CI and branch integration are
recorded separately in the Pass PR.

LTCook #175 merged as `a2bb32527f22c7ad4f64e9ec974d8b1e4f143b2e`.
The merged parents and reviewed tree `0bd99b` were verified. The local main
checkout still contains the original user documentation move in progress.
Retain the merged Pass checkout until main can be synchronized and the normal
cleanup helper can establish local ancestry.
