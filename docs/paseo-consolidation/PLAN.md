# Consolidating the Paseo integration

## Outcome and scope

This Pass assessed five candidates against installed Paseo 0.16.0-beta.2 and
recorded permanent policy ownership in the [architecture](../Explanations.md#ltcook-and-paseo-ownership).
The integrated temporary-agent lifecycle and evaluation service already reuse
Paseo's native operations. This Pass retains the five remaining candidates
because their proposed replacements would lose guarantees or move maintenance
to a new patch, dependency, or state owner.

The implementation baseline is [Paseo 0.16.0-beta.2 at 23bae615](https://github.com/getpaseo/paseo/tree/23bae61535542a45ade7196a7b3c152705f16de3).
The comparison point for upgrade research is [v0.18.2 at 7762ce06](https://github.com/getpaseo/paseo/releases/tag/v0.18.2).
The latest release informs the proposals. All integration and verification in
this Pass use the installed pin.

## Five decisions

| Candidate | Current contract | Pinned alternative and feature parity | Patching and coupling | Decision |
| --- | --- | --- | --- | --- |
| Workspace labels | Seed the standard color catalog before the first workspace, without overwriting an existing catalog. Thereafter use typed native label mutations and retry missing entries after a usable workspace appears. | The public handle assigns a label to an existing workspace. The native catalog API reads and renames existing entries, and creating through assignment needs a workspace. That route cannot initialize the catalog at startup. | A public startup seed would require a daemon configuration and catalog initialization change. It would replace one pinned private storage dependency with a new maintained patch on this pin. | **Retain** the early create-if-absent seed and native mutations. |
| Turn Speed | Ship the plugin locally in the verified runtime artifact. Refresh the composer pill every two seconds and preserve its breakdown and calibration. | The upstream 1.4.1 file uses 500 ms. Its preferences have no refresh interval. A standard remote install needs successful acquisition or a staged cache, and would still need a cadence patch. | A small cadence patch is feasible. Fetching, caching, and verifying an additional artifact would add an installation or build obligation. | **Retain** the local copy and provenance until a measurable equivalent distribution path exists. |
| Daemon supervisor | Start the Paseo supervisor with the explicit Node entry and loader. Use exported daemon-control functions for readiness and stop only the instance LTCook spawned, including when startup fails. | The exported start function requires a command and arguments. Paseo's own CLI also locates the internal runner. Its managed CLI path does not replace LTCook's deployment-owned process and loader contract. | A public supervisor entry export is a plausible isolated upstream improvement. Local patching or shell indirection adds another dependency on startup, exit and signal behavior. | **Retain** one private entry resolution in the integration adapter. |
| Lifecycle metadata | Verify binding, lifetime, ownership, handoff, assignment, and native state. Activity consumes the authorized runtime result. | Native metadata can hold a discovery hint. Activity already has the needed verified information, and the stock composer has no consumer of LTCook's policy-aware hint. Metadata does not prove ownership or eligibility. | Writing the native metadata needs no patch on a capable host. Introducing a composer consumer needs a separate app capability. Duplicate state would add synchronization and privacy obligations. | **Retain** the authoritative LTCook record. Project minimal metadata only for a concrete consumer. |
| Other native compatibility and mechanics | Keep existing trusted host and lifecycle translation in the integration adapters. Core, Team/workflow and storage contracts carry no direct Paseo package imports. Core keeps the restart, authorization and evidence rules. | Paseo already performs the agent transport, inventory, workspace and archive primitives. Combining basic lookup with identity- and descendant-verification would weaken separate failure evidence. The current native capability probes protect against unsafe fallback. | Removing those checks would spread or weaken the existing dependency. A generic orchestration layer adds an owner without replacing a burden. | **Retain** the existing boundary. Address concrete compatibility work when a supported interface can remove it. |

Evidence for the decisions includes the [pinned workspace label client](https://github.com/getpaseo/paseo/blob/23bae61535542a45ade7196a7b3c152705f16de3/packages/client/src/index.ts),
the [pinned label service](https://github.com/getpaseo/paseo/blob/23bae61535542a45ade7196a7b3c152705f16de3/packages/server/src/server/workspace-labels/internal/service.ts),
the [Turn Speed 1.4.1 pill source](https://raw.githubusercontent.com/Drenalol/paseo-turn-speed/9e1d0130ecb137cfd04dd130f5028f69ac9bb200/client/pill.tsx),
the [pinned daemon-control implementation](https://github.com/getpaseo/paseo/blob/23bae61535542a45ade7196a7b3c152705f16de3/packages/server/src/server/daemon-instance.ts),
and [Paseo's launch path](https://github.com/getpaseo/paseo/blob/23bae61535542a45ade7196a7b3c152705f16de3/packages/cli/src/commands/daemon/local-daemon.ts).
Local reference points are the [workspace adapter](../../runtime/src/integrations/paseo-workspace-services.ts),
the [host adapter](../../runtime/src/integrations/paseo.ts),
the [Turn Speed composer source](../../runtime/src/paseo-plugin/turn-speed/client/pill.tsx),
and the [Core lifecycle](../../runtime/src/core/subagent-lifecycle.ts).

## Risks and patch disposition

Protect evidence and approval first. Direct native completion, archive, or a
metadata hint cannot establish LTCook assignment acceptance, correct checkout,
or a durable handoff. Preserve dirty and shared checkout directories and the
verified Session Memory cursor. Preserve offline plugin availability,
pre-workspace labels, the refresh cadence, and graceful process ownership.
Keep actual provider behavior and static conflicts separate while evaluating
any wider tool exposure.

All four web patches apply to the installed source. Read-only patch application
checks found that only the workspace activity patch applies unchanged to the
audited v0.18.2 source. The other three need work on upgrade. Application of
a patch does not establish feature parity. The [patch inventory](../../paseo-patches/README.md)
records each existing patch and its retirement criteria.

The newer release adds queued sends for plugin and UI callers, and its plugin
SDK describes worktree manager callbacks. These are potential mechanics for a
future pin. Queueing alone leaves cleanup and restart evidence to LTCook.
Worktree callbacks leave exact starting revision, Git integration, and release
to the approved workflow. [Paseo release notes](https://github.com/getpaseo/paseo/releases/tag/v0.18.2),
[worktree plugin contract](https://github.com/getpaseo/paseo/blob/7762ce06398a365a31befd507da9319d0175b6b6/packages/plugin/src/server/worktree.ts).

| Further candidate | Disposition |
| --- | --- |
| Policy-aware native composer | **Defer.** Reuse the Activity policy endpoint through a native composer contract. Confirm what older clients show for managed actions. [Issue #125](https://github.com/markur4/LTCook/issues/125) |
| Directory-preserving native workspace archive | **Defer.** Qualify an explicit preservation request keyed by the native workspace and guarded by the existing archive lock. [Issue #126](https://github.com/markur4/LTCook/issues/126) |
| Checkout-aware native Changes | **Defer** complete patch retirement. The accepted count discrepancy comes first. Its feasibility and retirement criteria are in the existing issue. [Issue #101](https://github.com/markur4/LTCook/issues/101) |
| Exact timeline reveal | **Defer.** Generalize the existing exact reveal implementation into a supported client API with explicit success. [Issue #127](https://github.com/markur4/LTCook/issues/127) |
| Workspace activity patch | **Retain.** Agent activity and panel subscriptions do not prove genuine human interaction with the selected Paseo workspace. Keep the visibility problem in its existing separate issue. [Issue #103](https://github.com/markur4/LTCook/issues/103) |
| Native workspace and agent naming | **Retain.** Require equivalent first-user-prompt selection, opt-out, manual title ownership, and obsolete proposal rejection before delegating more naming decisions. Review the exact interfaces during pin qualification. |
| Idle-restart loader | **Retain.** Require a reliable, blocking reservation across new turns, jobs and permission admission, and positive shutdown evidence. The package and loader checks belong to pin qualification. |
| Paseo version upgrade | **Defer.** Select an immutable release and platform scope before changing the pin. [Issue #128](https://github.com/markur4/LTCook/issues/128) |
| Native worktree provisioning | **Retain.** Workspace creation and worktree hooks can supply primitives. Verify exact start revision, path ownership, review integration, release, and failure recovery before delegating the established workflow. |
| Production native tools and skills | **Retain the current defaults.** The model-free audit verified tool controls and found two possible conflicts. Hosted inference failed before observable behavior in all three arms. Preserve diagnostic improvements as a separate follow-up before requesting a new matched run. [Issue #129](https://github.com/markur4/LTCook/issues/129) |

## Maintenance, sequencing, and rollback

This Pass retires no patch or runtime dependency. It identifies the few places
where upkeep currently has a verified purpose and avoids adding a second
orchestrator or reproducing admission policy in a plugin. The ongoing costs
are pin-specific source checks, the vendored Turn Speed delta, and native
acceptance. Pass 2 adds periodic review of the selected read-only tool catalog,
the instruction manifest seam, and bounded hosted transport. False catalog or
provider evidence must fail qualification.

Keep checkout and review correctness first in the existing Paseo backlog.
Before seeking approval for another live tool comparison, qualify the improved
failure evidence with scripted responses. Evaluate new composer or preserving
archive contracts one at a time. Keep Activity, the current preserving route,
and the pinned builds as rollback paths. Test alternate timeline and checkout
navigation against stale, missing, and restored state before removing a patch.
A separate version Pass needs agreement on the target and platforms, verifies
each patch and native capability, and retains the known-good build for rollback.

## Verification and delivery

Check patch application against immutable source with verification-only Git
commands. Use the full local Traditional Test suite and lint/type checks from
the single shared Pass worktree. Preserve the pinned native evidence already
recorded by the lifecycle and evaluation Passes. Record combined review,
issue states, and the exact integration snapshot in one draft PR. Keep future
issues outside the accepted backlog until the user accepts them for scheduling.
