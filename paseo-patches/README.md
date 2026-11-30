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

`session-worktrees.patch` updates **Changes** using the focused conversation's
worktree subscription from LTCook. The **Worktree** picker lets the user pin a
checkout or resume following. When the panel shows a linked checkout, the inline
diff uses its directory and provides read-only controls.

`workspace-auto-rename.patch` adds **Auto-rename** to the workspace menu in
the bundled web app. The managed daemon publishes the saved switch state and
applies automatic titles only while the workspace and agent tab are eligible.
The same pinned module loader used for idle restart installs the naming patch.
The runtime retrieves pending first prompts and submits title proposals through
the authenticated loopback workspace-naming endpoint.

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
