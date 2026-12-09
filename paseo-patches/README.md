# LTCook patches for Paseo

`timeline-navigation.patch` applies to Paseo `v0.16.0-beta.2` at immutable revision
`23bae61535542a45ade7196a7b3c152705f16de3`. It adds the optional
`navigation.revealTimelineItem` capability to the Plugin Client API supplied by
LTCook's Paseo web app. Activity uses it for **Show in Chat**. The capability is
available only from hosts that implement the action. [Pinned Paseo source](https://github.com/getpaseo/paseo/tree/23bae61535542a45ade7196a7b3c152705f16de3)

The action takes the Paseo host and native agent IDs and an event target with
`epoch`, `position`, `kind`, `id`, `at`, and optional `turnId`. `at` is the event's
timestamp in milliseconds. The epoch and sequence locate the entry, and the
native message or call ID plus any supplied turn ID verify its identity.

The web app reveals the agent through Paseo's workspace navigation. It uses the
same history-window planner and viewport scrolling as Chat Outline and Chat Find.
If the exact row is in a folded turn, it opens that turn. If the selected call
belongs to a tool group, the call appears as an individual row at its position in
the transcript. The action resolves after that row comes into view. A replaced
timeline, unavailable host, or missing event rejects the action with an error.

`session-worktrees.patch` gives **Changes**, the chat diff count, and its review
view the same focused conversation's checkout and comparison. The **Worktree**
picker lets the user pin a checkout or resume following. The last verified
selection is marked stale during transport interruption, and linked checkouts
keep inline, read-only review controls. A scoped client projection gives
Activity the review selection for repository browsing.

`workspace-auto-rename.patch` adds **Auto-rename** to the workspace menu in
the bundled web app. The managed daemon publishes the saved switch state and
applies automatic titles only while the workspace and agent tab are eligible.
The same pinned module loader used for idle restart installs the naming patch.
The runtime retrieves pending first prompts and submits title proposals through
the authenticated loopback workspace-naming endpoint.

`workspace-activity.patch` reports foreground use of the selected Paseo
workspace to LTCook's organizer. The embedded web client coalesces visible
workspace opens, focus and input events, including use of file and diff tabs.
Each report identifies the workspace that received the activity. A clock
tick generates no activity.

The file navigation patch exposes the optional `openFileAtRange` action
on sidebar items and navigable plugin surfaces. The action is scoped to the
plugin's host and opens a native workspace file tab with an inclusive,
one-based range. Instruction Audit resolves the authorized checkout and
revalidates the source and evidence before calling it.

`workflow-controls.patch` places LTCook's Goal status pill above the focused
conversation timeline in the bundled web app. The SDK's composer pill
registration stays mounted on desktop and compact web layouts. Clients with
the standard Paseo layout can show the same status in the composer or Tasks
and Activity panels. For Codex
conversations identified as managed by Core, the bundled web app hides the
provider's Plan toggle in the composer and Command Center. The LTCook Mode
selector controls Chat, Design, Plan, and Goal.

## Patch retirement criteria

The installed pin uses the web patches above. The native loader below
also gates idle-restart admission, preserves files during workspace archive,
implements first-prompt naming and its opt-out, and forwards bounded native
diagnostics. Its exact module digests are part of the pin's qualification.

| Surface | Evidence required before changing ownership |
| --- | --- |
| File navigation | Native verified file ranges open from the plugin sidebar in the target workspace and checkout. |
| Timeline reveal | Exact historical event identity across folded turns, grouped tool calls, stale epochs, and restored navigation. |
| Changes and worktrees | Follow and pin use the same checkout and base in Changes and in the code-review path. Read-only controls and checkout removal work as today. |
| Workspace naming | An eligible first human prompt, durable user opt-out, and a manual title win over delayed proposals. |
| Workspace activity | Actual human interaction carries the active workspace identity across desktop and mobile. Background output and idle clocks leave last-human activity alone. |
| Workflow controls | The focused managed conversation shows one Goal status pill above its timeline. Check managed launch in No-Mode, Full Access, and bounded preparation after a Mode change. |
| Native loader | Restart reservation blocks new work while draining and rechecks before shutdown. Directory-preserving archive keeps shared and dirty checkouts. Naming and diagnostics retain their existing dispatch and failure behavior. |

The [Paseo pin assessment](../docs/paseo-consolidation/PLAN.md) links the
deferred proposals and describes the remaining private interfaces.

## Build the web assets

Run the builder from the LTCook repository with Node, npm, curl, tar, Git, and
network access to GitHub and the npm registry.

```sh
node paseo-patches/build.mjs
```

The builder verifies the pinned source archive's SHA-256 and applies the patches
in a temporary directory. It installs the upstream lockfile, generates Paseo's
protocol validators, and runs the upstream `build:daemon-web-ui` script. The
default output is `runtime/dist/paseo-web`. Pass an output directory as the first
argument to stage elsewhere. The build marker identifies the upstream revision,
source archive, patches, and builder. Re-running with a matching build marker and
web entry point reuses the staged directory.

LTCook packages these generated assets with its runtime and points the embedded
Paseo server at them through `PASEO_WEB_UI_DIST_DIR`. The native installer
consumes the prebuilt runtime payload.

## Idle restart

`idle-restart/` guards the embedded daemon's work admission during idle
restart. The loader verifies the installed Paseo version and original module
digests before applying the patch, then forwards itself to the supervisor's
worker. LTCook ships the loader with the runtime and enables it when launching
its own Linux or WSL daemon.

The local control route accepts the runtime owner credential. It temporarily
reserves an idle daemon, rechecks observed work at commit, and requests
Paseo's graceful supervisor shutdown. An abandoned reservation expires after
30 seconds.

The managed worker also forwards a bounded sample of slow Paseo handlers,
source frame delivery failures, and missing Copilot discovery or launch
observations to LTCook Telemetry. The forwarding hooks run independently of
idle restart settings. They preserve tagged request identity when the client
and daemon share it and leave handler duration separate from client reply
outcome. The worker never waits for a diagnostic receipt.

The managed loader also observes the pinned Codex app-server instruction-budget
notification before Paseo deduplicates its timeline copy. Forwarding accepts the
known warning shape and exports byte counts plus a validated native thread ID
when present. The native ID identifies the observation only. It grants no
checkout or instruction-source access.

## Native Pi Team admission

The Team transition control uses the same authenticated loopback transport.
Reservations cover the named agents and leave unrelated Sessions available.
The worker checks admitted turns, pending deliveries, native permissions,
background work and provider subagents before reserving. Prompt admission and
the reservation check run before either path can await. A prompt arriving
during a reservation waits for the runtime to release it.

The guarded reload checks that Paseo, the Pi session, the native model and its
reasoning selection still match. Core owns the binding revision and decides
when the staged guidance is verified. The native process keeps the admission
reservation until Core publishes the binding or confirms recovery.

## Managed native workflow policy

The pinned daemon loader also applies Core workflow permissions before a
managed Codex thread or turn starts. It resolves the host-verified binding over
the existing authenticated loopback API and checks the named filesystem profile
reported by Codex. Managed sessions use the authorized checkout and scoped
LTCook MCP binding. Provider shortcuts cannot start a second managed Goal or
choose a broader native permission profile.

The managed route requires a directly executable Linux Codex app-server with
named permission profiles and their acknowledgement. The host rejects a
managed admission if it cannot verify that policy. Unrelated native sessions
continue through the pinned provider's ordinary route.

The loader marks Paseo's generated Pi integration extension when it opens or
resumes a Session. Managed Pi admits that exact host-provided file outside
the bound checkout. It retains the native timeline and history bridge while
using LTCook's guarded tool routes. Managed MCP startup uses HTTP servers
from the operator's Pi configuration.
