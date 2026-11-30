# Evaluating Paseo tools and agent instructions

## Outcome

Extend Agent Evals to inspect the tools, guidance, and authorization visible in
disposable agents and compare the evidence across four controlled
configurations. Run a matched hosted A/B/C Behavior Evaluation only after
the model-free Instruction Audit verifies the controls.

## Scope and decisions

- Start from integrated Pass 1. Preserve the production tools and skill
  settings and use the installed Paseo 0.16.0-beta.2 pin.
- Fix the two host skill fixture failures in
  [issue #102](https://github.com/markur4/LTCook/issues/102). Preserve native
  deduplication, explicit shared roots, and different-owner conflicts.
- Reuse the authenticated Agent Evals service, sandboxed native Pi worker,
  persisted run history, Diagnostics, and CLI. Do not change production
  settings to generate an evaluation arm.
- A captures production defaults and skills already loaded. B enables
  selected read-only Paseo tools against that guidance. C exposes the same
  exact catalog with an additional model-visible selection of Paseo guidance.
  D assesses LTCook-controlled tools on comparable read operations. Evaluate
  wrapper-specific cleanup separately.
- Compare fresh and resumed catalog evidence and label unsupported capture
  fields. Inspect installed guidance, exact names, descriptions and schemas,
  provider mode and authorization at sources available to the harness. Keep
  private prompt content and credentials out of persisted reports.
- Run hosted A/B/C only when the isolated controls and authenticated
  `@smol` route are supported. Use one matched repetition per arm with one
  fixed model, reasoning level, scenario, and grading criteria. Allow three
  actual executions in 20 minutes, inclusive of failures, with no retries
  or live D. Behavior Evaluation and Bottleneck Attribution share these
  executions. Preserve incomplete results and distinguish textual conflicts
  from observed behavior.

## Acceptance

1. A default comparison run cannot spend hosted inference. The explicit
   hosted request uses the existing authorized service and disposable runner.
2. Native capture qualifies the expected tool changes and B/C equality.
   Missing, unexpected, or unverifiable tool exposure blocks the live
   comparison. Disabled production tools can coexist with loaded skills.
3. A model-free scenario and focused Traditional Tests preserve delegation,
   checkout selection, permissions, handoff, lifecycle evidence, and
   ambiguous outcomes where the worker can observe those signals.
4. Reports state when data comes from static analysis, an isolated run, or
   an unsupported launch path. Live outcomes use the approved limits.
5. Full local Traditional Tests, relevant lint/type checks, and one combined
   Code Review precede merge. Record the exact tested tree and any pending
   behavioral conclusions in the draft PR.

## Delivery

Use the single shared Pass checkout and one draft PR to `main`. Fix and close
#102 only through the verified PR. Keep unrelated follow-ups in their current
issues and carry pending publication through the existing checklist.
