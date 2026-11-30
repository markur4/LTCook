# Managed temporary-subagent lifecycle

## Outcome

LTCook archives eligible temporary Team agents after preserving work, handoff,
and conversation evidence. Activity gives the coordinator a compact view of
lifetime, cleanup availability, blockers, and results. Paseo remains at the
existing pin and performs the native archive.

## Scope and decisions

- Ship one-shot and reusable temporary lifetimes. Existing temporary members
  remain reusable. Persistent members stay available. A release applies to
  the exact native binding and requires the bound coordinator.
- Store assignment-linked handoffs and reconcile cleanup intents after restart.
  Verify the durable Session Memory checkpoint before asking Paseo to archive.
  Keep pending assignments and explicit abandonment distinct from completion.
- Reuse existing Team commands, runtime storage, and Activity APIs. User
  Activity actions and agent actions use the same policy. Paseo archive,
  cancel, detach, and worktree removal keep their existing meanings.
- Preserve the production tool catalog, provider configuration, ordinary
  Paseo and standalone sessions, and BugHunter's distinct internal lifecycle.
- Use the pinned public Paseo API. No new Paseo patch or Core authorization
  shortcut. The API cannot atomically exclude a racing native client or
  enumerate every native queued prompt. Observe external changes without
  accepting the affected work on the coordinator's behalf.

## Implementation and acceptance

1. Validate and persist lifecycle choices through Team and workflow contracts.
   Reserve one-shot agents for one assignment. Serialize archive admission
   with LTCook messages and Task dispatch. Reject stale and unowned bindings.
2. Inspect exact native state, permissions, work, descendant inventory, and
   positive archive evidence. Recheck after asynchronous work. Preserve
   uncertain outcomes and reconcile without unauthenticated or blind replay.
3. Confirm stable canonical history and match the saved Memory cursor. Keep
   incomplete evidence actionable and preserve ordinary observation behavior.
4. Register Core lifecycle guidance and the Subagent Management skill.
   Expose verified Team lifetimes and actions in Activity. Exercise individual
   actions and show why bulk eligibility differs from individual eligibility.
5. Qualify combined behavior under bounded integration and native GUI checks.
   Run the full local Traditional Test suite and lint/type checks. Use the
   existing fixtures and runner. Live matched Agent Evals follow in Pass 2.

## Delivery

Use one shared worktree and one draft PR against `main`, with coordinator
ownership of Git and verification. Memory, native inspection, UI, and guidance
may be worked independently under assigned scopes. Run one combined Code
Review after implementation. Preserve scoped commits and merge only the
verified reviewed revision. Record actual verification, review, and integration
results in the PR and reconcile this Pass before starting Pass 2.
