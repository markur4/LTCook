# Pass 2 Plan — Agent-owned development workflows

- **Status** — Approved and in execution.
- **Goal** — [Agent-owned development workflows and Output Compression](../Goal-Plan.md).
- **Tracking** — [LTCook #168](https://github.com/markur4/LTCook/issues/168), [dotfiles #23](https://github.com/markur4/dotfiles/issues/23) and [checklist](TODO.md).
- **Checkouts** — `codex/agent-owned-dev-workflows` in each repository. LTCook base `a2bb32527f22c7ad4f64e9ec974d8b1e4f143b2e`. Dotfiles base `7fe73773d55e8480cbb959806856f35646af4f29`.

| Task | Owner | Acceptance |
| --- | --- | --- |
| P2.0 — Preparation | Root | One worktree and draft PR per repository. Record Pass 1 integration. |
| P2.1 — Canonical skill and retirement | Root | Rename the managed skill, retire only its old file, and verify exact targeted deployment. Fresh Pi and Codex each see one replacement. |
| P2.2 — Workflow guidance | Root | Separate Git-tracked workflows, official tooling, tests/evaluations and scratch. Cover maintenance, invocation and authorized promotion proposals. |
| P2.3 — RIED classification | Senior Worker | Category derives from evidenced location without granting authority. Preserve generic `src/*_dev/`, warm updates and bounded discovery. Test the narrow documented Bash and PEP 723 invocations needed for Buildben. |
| P2.4 — Verification | Root | Validate skill source, target parity, fresh native catalogs and affected tests. Verify RIED through existing tests and the pinned offline native fixture. |
| P2.5 — Review and integration | Code Reviewer and root | Review both exact scopes, reconcile findings, and merge through the normal route. |

Use the approved Goal's ownership table and promotion rules. Preserve earlier
evaluation evidence under its original skill name. The new managed target is
`~/.agents/skills/agent-owned-dev-workflows/SKILL.md`. Add an exact removal entry
for the old `SKILL.md`, leaving other files alone. Preview and apply only those
two targets with scripts excluded. The code review and both merges are shared
Pass acceptance. Buildben implementation follows those integrations.
