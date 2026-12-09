# Feature support

Pi is LTCook’s primary harness. The bundled Paseo host supports managed Pi and
managed stock Codex on supported Linux hosts. Independent CLI sessions use
their own settings and integrations.

> [!IMPORTANT]
> Codex is frozen. The **Managed Codex** columns record support at the time of
> the freeze. LTCook keeps the integration, but no longer qualifies or maintains
> it, and default tests exclude it. See the
> [harness support policy](Development.md#harness-support-policy).

- **Supported** — Implemented, qualified and maintained.
- **Limited** — Supported with the restrictions shown.
- **Native** — The harness retains its native behavior without LTCook’s enhancement.
- **Unsupported** — The feature is unavailable in that scope.

## Essential workflow functionality

| Feature | Managed Pi | Managed Codex |
| --- | --- | --- |
| [Managed LTCook Sessions](How-To-User-Guides.md#pursue-an-approved-goal) | Supported · New Pi drafts start managed with No Team. | Limited · New Codex drafts start managed with No Team and offer qualified Teams. Requires compatible stock Codex and host permissions. |
| LTCook Modes, Plan approval, Goal pursuit and Pass execution | Supported | Limited · Requires the managed Linux path. Core governs each approved Pass. |
| [Working Mode documents](How-To-User-Guides.md#edit-working-mode-documents-in-paseo) | Supported · Bundled web editor with managed writer handoff. | Limited · Bundled web editor in a verified managed Session. |
| [Deliver](References.md#deliver) | Supported | Supported · Available with the applicable Core grant and workflow authority. |
| Native permissions | Limited · Full Access in writable Chat. Bounded Pass commands use Bubblewrap. Read-only Modes run Bash in a read-only Bubblewrap mount. | Limited · Full Access in writable Chat. Native profiles enforce bounded access, including an explicit Read-only selection. |
| [Workspace tools](How-To-User-Guides.md#use-workspace-tools-in-pi-or-codex) | Limited · Managed tools follow native registration and active authorization. | Limited · The managed workflow MCP grant supplies workflow tools and scoped repository search. |
| [Codex host MCP servers](How-To-User-Guides.md#use-workspace-tools-in-pi-or-codex) | — | Limited · Configured and enabled servers are available with Full Access in No-Mode. Restricted turns use LTCook’s scoped tools. |
| Autonomous browser | Limited · The packaged browser tools are offered in Full Access Chat when `runtime.browser_enabled` is on and its prerequisites are installed. | Unsupported · Managed Codex disables its native browser ([#275](https://github.com/markur4/LTCook/issues/275)). |
| Native Code Mode | Limited · Scripts can compose authorized managed repository tools. | Limited · Uses the pinned Codex native composition tool and current permissions. |
| [Search and Locate](Development.md#workspace-tool-guidance) | Supported · Uses managed repository registration. | Limited · Scope follows the verified managed checkout and configured retrieval. |
| [RIED](References.md#repository-inventory) | Supported | Limited · Requires the managed workflow grant and its current verified checkout. |

## Optional LTCook enhancements

| Feature | Managed Pi | Managed Codex |
| --- | --- | --- |
| Inspect | Limited · Managed Pi on Linux requires a current checkout file-read grant and Inspect enabled for that checkout. | Limited · Requires a current managed checkout file-read grant and Inspect enabled for that checkout. |
| Activity | Supported | Supported |
| Team selection at creation | Supported · Installed Teams or No Team | Limited · No Team and Teams with supported Leader guidance, including Default and Default Minimal. Teams that assign Team-owned skills to the Codex Leader are unavailable. |
| Team changes within a conversation | Supported · Activity applies compatible changes when native work settles. | Unsupported · Stock Codex retains earlier developer instructions in its native thread. |
| [User workflow profiles](How-To-User-Guides.md#configure-mode-guidance-and-github-follow-ups) | Limited · Qualified for Linux managed turns. The profile supplies stage guidance, and Core guards each configured GitHub follow-up. | Limited · Qualified for Linux managed turns and resume. The current turn receives its stage guidance, and Core uses the same publication controls. |
| Agent Evals Current Setup | Limited · Requires a Team | Limited · Requires a Team |
| [Catalog](How-To-User-Guides.md#browse-catalog-in-paseo) | Supported · Shows observed registration and active tools with evidence limits. | Limited · Shows matching scoped adapter offers. Native model exposure remains unknown. |
| [Instruction Audit](How-To-User-Guides.md#audit-written-instructions-in-paseo) | Supported | Supported |
| [Output Compression](References.md#tool-output-compression) | Supported · Qualified Bash, whole diagnostic log reads and single-text direct MCP results. | Native |

Activity uses available native events. Instruction Audit is a Paseo service
for authorized written instructions, with its own inference authorization.
See the [Catalog coverage and qualification details](Development.md#catalog-discovery-and-qualification)
for which claims the available evidence supports.

Update this matrix in the same Pass as any change to delivered harness
support. See the [harness support policy](Development.md#harness-support-policy).
