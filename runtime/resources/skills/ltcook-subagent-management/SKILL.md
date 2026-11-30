---
name: ltcook-subagent-management
description: Manage temporary subagent handoffs, release, cleanup, and recovery through authorized Team lifecycle operations.
---

# Subagent management

Use this skill when coordinating a temporary subagent or resolving an
uncertain subagent lifecycle. The runtime's authenticated Team operations and
the selected Team's delegation rules are authoritative. This skill explains
the evidence to preserve; it does not grant access to tools or authorize an
operation.

## Lifetime and responsibility

- A **persistent** subagent remains available across assignments. Never
  automatically release or archive it.
- A **reusable temporary** subagent can receive more assignments until its
  responsible coordinator explicitly releases that exact member binding.
- A **one-shot temporary** subagent is selected by Team policy for one
  assignment and can be cleaned up after that assignment's requirements pass.
- Inactivity, turn completion, elapsed time, and natural-language statements do
  not establish release. Do not infer that an agent has no further duties.
- The coordinator that owns the binding is responsible for collecting the
  result, preserving relevant evidence and unfinished work, and requesting
  cleanup when duties end. An agent may request that its coordinator do so;
  ordinary agents use only the lifecycle operations authorized for them.

## Finish the assignment before cleanup

For each assignment, confirm its durable outcome and disposition. Collect the
agent's result, applicable report and acceptance, and any evidence the
coordinator needs to continue. Record unresolved work as unresolved, with its
owner and next step. Do not interpret a sent message, a completed turn, or a
missing agent listing as proof that the coordinator received a durable
handoff.

For managed Team assignments, submit the required report and then use
`team.handoff` with the assignment ID and summary to store a durable,
assignment-linked handoff accessible to the Leader. `team.message` may notify
the Leader, but it is not a substitute for that durable handoff. Follow any
additional review or acceptance requirements of the assignment before release
or archival.

Before cleanup, verify a durable Session Memory checkpoint through the relevant
conversation position. A finalization attempt alone does not prove history was
ingested. Preserve the checkpoint evidence needed to distinguish a verified
position from a failed, incomplete, reset, rewound, or uncertain checkpoint.
When verification is unavailable or unclear, report the blocker and preserve
the agent.

Confirm that no assignments, pending permissions, queued work, running work, or
other known work remains. Check ownership and descendants where the runtime
provides those observations. Incomplete or unavailable required evidence is a
blocker; do not guess that cleanup is safe.

## Release, close, cancellation, and detachment

Release is the responsible coordinator's explicit, durable decision that a
reusable temporary binding should receive no further assignments. Use
`team.release` for the exact member key and agent ID only after deciding its
duties are finished. Release stops future assignments and queues eligible
cleanup; it does not cancel outstanding work or bypass report, handoff, Memory,
or pending-work checks. One-shot cleanup does not require a reusable-agent
release. Persistent agents are not released by automatic cleanup.

`team.close` explicitly requests archival by the coordinator. It remains
subject to the applicable evidence and pending-work protections. An authorized
cancellation records work as cancelled or abandoned and preserves unresolved
work; it does not make that work complete. Detachment disconnects a runtime
relationship and is not archival. Archiving removes an agent from active use
but is not runtime termination, worktree removal, or proof that work was
accepted. Treat these as distinct operations and report the actual outcome.

Automatic cleanup and bulk cleanup must not release reusable agents implicitly.
Use policy-aware individual or bulk operations, which apply the same evidence
checks. If cleanup is blocked, retain the agent and share the actionable reason
with its coordinator.

## Recovery and external lifecycle changes

When a cleanup request times out or its outcome is uncertain, do not blindly
repeat a native side effect. Reconcile the exact agent identity and durable
cleanup intent through supported runtime evidence. A successful archival
receipt or exact archived record can establish archival. Disappearance from a
list cannot: distinguish archived, closed, missing or hidden, unreachable,
and uncertain outcomes where evidence permits. Do not mark a handoff,
assignment, or acceptance successful just because Paseo archived an agent.

If an external Paseo action archives, closes, cancels, or detaches a managed
agent, preserve the LTCook assignment and Task state and reconcile what is
observable. Record missing evidence and expose a blocker rather than inferring
successful delivery. If Paseo state cannot be inspected, report the limitation
and leave dependent work unresolved.

LTCook serializes its own cleanup requests with its own assignment dispatch,
but the native APIs cannot make external Paseo actions atomic with that
serialization. Another native actor can race the operation, and a missed
notification can delay detection. Report this limitation; do not promise an
end-to-end guarantee the runtime cannot enforce.
