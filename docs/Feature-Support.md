# Feature support

Pi is LTCook’s primary harness. Stock Codex is an independently usable
fallback. The tables describe delivered behavior on LTCook’s Paseo host.
An ordinary agent session uses its native workflow and any LTCook workspace
grants it receives. A managed LTCook Session also binds its agent to Core.
Independent CLI use follows its native settings and explicitly configured
integrations.

- **Supported** — Implemented, qualified and maintained.
- **Limited** — Supported with the restrictions shown.
- **Native** — The harness retains its native behavior without LTCook’s enhancement.
- **Unsupported** — The feature is unavailable in that scope.

## Essential workflow functionality

| Feature                                                                     | Ordinary Pi                                                        | Managed Pi                                                                   | Ordinary Codex                                                         | Managed Codex                                                                                                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [Managed LTCook Sessions](How-To-User-Guides.md#pursue-an-approved-goal)    | Unsupported                                                        | Supported                                                                    | Unsupported                                                            | Limited · Regular creation starts managed in the bundled app on supported Linux hosts with stock Codex. The draft offers Unmanaged Codex.    |
| LTCook Modes, Plan approval, Goal pursuit and Pass execution                | Unsupported                                                        | Supported                                                                    | Unsupported                                                            | Limited · Requires the managed Linux path. Core governs each approved Pass. Native Codex Plan mode in an ordinary agent session is separate. |
| [Deliver](References.md#deliver)                                            | Unsupported                                                        | Supported                                                                    | Unsupported                                                            | Supported · Available with the applicable Core grant and workflow authority.                                                                 |
| Native permissions                                                          | Native                                                             | Limited · Linux checkout enforcement with Bubblewrap for shell execution.    | Native                                                                 | Limited · Chat honors Read-only or verified-checkout writes. Native Linux profiles enforce workflow and checkout authority.                  |
| [Workspace tools](How-To-User-Guides.md#use-workspace-tools-in-pi-or-codex) | Supported · Requires the workspace grant.                          | Limited · Managed tools follow native registration and active authorization. | Supported · Requires the workspace MCP grant.                          | Limited · The managed workflow MCP grant supplies workflow tools and scoped repository search.                                               |
| [Search and Locate](Development.md#workspace-tool-guidance)                 | Supported · Requires the workspace grant and configured retrieval. | Supported · Uses managed repository registration.                            | Supported · Requires the workspace MCP grant and configured retrieval. | Limited · Scope follows the verified managed checkout and configured retrieval.                                                              |
| [RIED](References.md#repository-inventory)                                  | Supported                                                          | Supported                                                                    | Supported · Requires the workspace MCP grant.                          | Unsupported · Absent from the managed workflow MCP grant.                                                                                    |

## Optional LTCook enhancements

| Feature                                                                        | Ordinary Pi                                                      | Managed Pi                                                                                 | Ordinary Codex                                                          | Managed Codex                                             |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------- |
| Inspect                                                                        | Supported · Requires the workspace grant.                        | Unsupported · Managed Pi has no file explorer read grant.                                  | Supported · Requires the workspace MCP grant.                           | Unsupported · Absent from the managed workflow MCP grant. |
| Activity                                                                       | Supported                                                        | Supported                                                                                  | Supported                                                               | Supported                                                 |
| [Catalog](How-To-User-Guides.md#browse-catalog-in-paseo)                       | Limited · Coverage follows available source and native evidence. | Supported · Shows observed registration and active tools with evidence limits.             | Limited · Passive discovery omits effective prompt and native exposure. | Limited · The same Codex evidence limits apply.           |
| [Instruction Audit](How-To-User-Guides.md#audit-written-instructions-in-paseo) | Supported                                                        | Supported                                                                                  | Supported                                                               | Supported                                                 |
| [Output Compression](References.md#tool-output-compression)                    | Native                                                           | Supported · Qualified Bash, whole diagnostic log reads and single-text direct MCP results. | Native                                                                  | Native                                                    |

Activity uses available native events. Instruction Audit is a Paseo service
for authorized written instructions, with its own inference authorization.
See the [Catalog coverage and qualification details](Development.md#catalog-discovery-and-qualification)
for which claims the available evidence supports.

Update this matrix in the same Pass as any change to delivered harness
support. See the [harness support policy](Development.md#harness-support-policy).
