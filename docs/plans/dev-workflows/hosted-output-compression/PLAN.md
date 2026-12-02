# Investigation plan — Hosted Output Compression

## Goal

Determine whether hosted extractive compression justifies a subsequent
implementation proposal. See the [Goal plan](../Goal-Plan.md) and
[prior native feasibility findings](../output-interception/Findings.md).

## Specifics

- I.1 — Capture native model-facing outputs and available retention on pinned
  Pi and Codex with the offline synthetic fixtures. Compare unchanged native
  output, deterministic head and tail, and tool-free hosted range selection.
  Keep actual native statuses and exact structured controls. Reuse the
  previous recorded fixtures and exercise 300/301, 499/500, and 5,000/5,001
  estimated tokens, plus an output clipped by the native harness.
- I.2 — Use the AppRC `@smol` hosted resolution. Check requested wire effort
  including off, compare equal inputs at adjacent efforts and retain measured
  usage and cache breakdown. The shared estimate uses three Unicode code
  points. Count shell text for routing and all tool-result text when estimating
  savings. Use at most 8,000 estimated extractor tokens across its instructions,
  framing and numbered lines, with a separate 32,000 UTF-8 byte limit. Report
  omitted input lines explicitly. Add no tools and bound each call to 45 seconds.
- I.3 — Screen for exact excerpt fidelity and exact structured passthrough,
  at least 90% immediate critical-line recall within each routed band with
  no missed failure cause or recovery action, and a positive estimated net
  token result versus native. A candidate for live qualification should add
  at most 2 s median and 5 s maximum per recorded request. Report cache,
  estimated cost where available and added retrieval needs separately.
  These are screening thresholds. Production default eligibility additionally
  requires repeated matched live-agent results at fixed model and effort.
- I.4 — Check the per-call model override and scoped original-output retrieval
  against the pinned Pi and Codex boundaries. No mutation of command,
  authorization, or native results. Record unsupported controls and exceptional
  paths separately. Document Activity occurrence and retention design.
- I.5 — Record the recommendation and close the Goal. An unfavorable result
  completes the investigation. Any subsequent implementation needs a new Plan.

Only disposable fixtures and synthetic output go to the evaluator. Previous
CPU Spark evidence stays historical. PR #147, production integration, default
enablement, and upstream patches are outside this investigation.
