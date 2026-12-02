# Investigation plan — Native output interception

- **Goal** — Determine which native command paths can reduce model input while preserving execution and retrieval. Compare the smallest viable alternatives.
- **Status** — User-approved investigation. Production implementation awaits a decision.
- **Tracking** — [Goal plan](../Goal-Plan.md), [checklist](TODO.md), and [LTCook #168](https://github.com/markur4/LTCook/issues/168).
- **Snapshot** — `codex/output-interception-investigation` from `4fa700d3d54e160c8427cafd58827768ef569a79`.

## Experiments

| Task | Evidence required |
| --- | --- |
| I1 — Pi | Compare unmodified and projected completed native Bash results. Capture actual HTTP requests to a disposable provider, original output and structured payload, invocation and authority checks, terminal outcome, and any raw-marker exposure in later turns, resume and compaction. Check behavior of denied and exceptional calls separately. |
| I2 — Codex | Drive the pinned stock app server against a disposable provider. Observe the actual native command, approval, terminal output, and stock PostToolUse observation before the next request. Determine whether stock hooks can replace successful model-facing output and where the bounded original stops being available. Describe a minimal extension if useful. |
| I3 — Recorded output | Compare native output, deterministic bounding and qualified on-device `@local-tiny` extraction at a shared projection budget. Score exact diagnostic markers, omitted and unavailable content, output savings and processing time. Record cold and unavailable behavior. |
| I4 — Decision | Record both harness verdicts, supported scope, retention and authorization, measured losses and savings, and the smallest recommendation in the Goal plan. Stop for the production decision. |

Use approved synthetic or recorded non-sensitive outputs and new isolated
session state. The local provider plays scripted turns and records request
properties. It measures actual harness transport and leaves model quality
unmeasured. Record any simulated Pi authority separately from managed Core
authorization. Keep marker witness evidence and reproduction details. Avoid
storing credentials, host-specific configuration, or raw user transcripts.

Compare eligible cases at the same retained text and projection budget. Use
short, verbose, failure, warning, structured and recovery cases. Require
short and structured results to pass through in full when already within
native limits, native outcome to match exactly, and each required synthetic
diagnostic to survive the projection or be explicitly retrievable from the
available original. Measure immediate diagnostic recall separately. For any
later default, require matched live evidence of task and recovery success and
net cost savings with a user-agreed latency budget. This investigation alone
cannot qualify a default.

Prefer deterministic handling if local extraction is unavailable or provides
no meaningful diagnostic gain at the same or lower projected size. Resolve the
effective model and establish that the serving process actually ran it on-device
before use. Keep the fixture offline when local execution cannot be established.

All repository changes in this branch are investigation evidence. Preserve
[Run PR #147](https://github.com/markur4/LTCook/pull/147) and its existing work.
