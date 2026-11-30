# BugHunter diagnostic intake and scheduling

The Pass targets `main` through one shared branch, worktree, and draft PR.
It improves BugScan's existing intake and scheduling and extends the existing
Activity and Services views. Verification extends the Traditional Tests.

## Diagnostic evidence

Instrument LTCook's Paseo timeline callers and provider integration. Use the
pinned Paseo loader for timing and delivery observations available only in the
managed daemon. Forward a closed set of fields to the existing Telemetry stream
without blocking operations or depending on idle restart being enabled.

Preserve Paseo origin and keep its rows out of LTCook source analysis. Count
response timeouts at the authoritative client boundary. Correlate observations
only if both producers have the same request identity. Keep slow operations,
discovery failures for unused providers, uncorrelated delivery failures, and
BugHunter's own reads observational. Report an explicitly requested missing
provider as a configuration finding.

## Qualification and admission

Aggregate Paseo evidence by scope, build, operation, and code. Three distinct
timeline response timeouts in 30 minutes qualify. Preserve immediate critical
and indexing-stall triggers. Persist qualifying evidence in the existing hunt
queue with the telemetry cursor, even while another hunt occupies the scope.
Expiry applies to rolling counts. A started hunt retains its original evidence.

Recurring failures stay visible and available for manual investigations after
the associated hunt ends. A full 30-minute gap, verified recovery followed by
a new qualifying burst, or materially changed evidence can re-arm automatic
qualification. A gap alone carries no recovery claim.

Keep intake independent of the foreground inventory lookup. A queued hunt
starts only through a fresh eligibility result, with the existing execution
limits, authorization, and BugFix exclusion. Dismiss an unstarted automatic
hunt only on scoped, newer, operation-specific recovery evidence. Timeline
success on its own leaves the hunt queued.

## Activity and scope

Expose the reader's state, Paseo evidence coverage, rolling counts and
thresholds, and execution blockers from runtime state. Preserve details errors
as errors. Use the existing authenticated installation scope from a BugHunter
tab or the host-wide Services sidebar, without requiring a selected agent or
source checkout. Source and repair authorization remain repository-scoped.

## Verification and delivery

Exercise the warning burst and actual response timeouts through diagnostic
producers, Telemetry, and BugScan. Verify interruption at checkpoint
persistence, repeat evidence, queued recovery, fresh eligibility, and
installation-only UI controls. Run focused tests, `just check`, and
`just test`, and verify the pinned loader. A Code Reviewer checks the combined
tree before ordinary reviewed integration into `main`.

See the [active checklist](TODO.md).
