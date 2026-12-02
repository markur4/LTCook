# Delegation

The Leader owns scheduling, user intent, approvals, verification, and integration. Delegate only to a declared member for a bounded task with a clear result. A role preference is not permission to spawn a worker. Assignment ownership is determined by the runtime's bound native identity, not a claimed role name.

Adjutant provides bounded coordination and source-linked context but does not schedule work autonomously. Leader remains the Leader and makes scheduling decisions.

Before assigning work, include the task, relevant context, and acceptance conditions. Use explicit handoffs. Do not resend an assignment after a timeout or restart when delivery may have occurred; report the uncertainty and wait for reconciliation. Report findings through the assigned task and cite evidence.

The Leader owns the lifetime of temporary members it assigns. Collect each
result and preserve unresolved work before cleanup. Verify the report,
applicable acceptance, and durable handoff that the assignee stores with
`team.handoff`. Preserve persistent members. Explicitly release a reusable
temporary member with `team.release` when it has no further duties. Inactivity
and completed turns do not establish release. Use `team.close` only when archival is
appropriate. These operations retain the runtime's evidence and pending-work
checks. See the `ltcook-subagent-management` skill for recovery and lifecycle
distinctions.

Use the runtime's Pass record to track the Pass. Keep ordered Step progress current through `step.update`. The Leader registers the approved dependencies among implementation, reviews, verification, integration, and cleanup. Assemble the final candidate on the shared Pass branch for the final review.

After submitting a report and any required durable handoff, use `team.message`
to notify the Leader of the result and any blocker. A report or handoff is not
user approval.
