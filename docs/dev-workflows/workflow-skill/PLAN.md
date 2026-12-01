# Pass 2 Plan — Development workflow automation skill

- **Status** — Integrated in [LTCook #170](https://github.com/markur4/LTCook/pull/170) and [dotfiles #22](https://github.com/markur4/dotfiles/pull/22).
- **Goal** — [Goal plan](../Goal-Plan.md).
- **Tracking** — [LTCook issue #168](https://github.com/markur4/LTCook/issues/168)
  and [dotfiles issue #21](https://github.com/markur4/dotfiles/issues/21).
- **Checklist** — [TODO.md](TODO.md).

## Outcome and scope

An eligible new session can load the shared `dev-workflows` skill and decide
whether a recurring development procedure merits maintained automation.
A fresh agent can discover and reuse an artifact previously created and
validated by an agent. The existing permission, release, and verification
policies continue to govern both sessions.

The skill lives in the chezmoi-managed shared dotfiles skillbook. The LTCook
changes consist of reversible disposable Agent Eval fixtures and Goal records.
Use prior RIED discovery from merged Pass 1 at
`15de4c381369911d2fe5a30427abbe70674fe020`. Preserve the existing Run PR and
defer all Output Compression work until after this Pass.

## Expected file changes

```text
markur4/dotfiles/
└── home/dot_agents/skills/dev-workflows/SKILL.md  [+42 −0] Add the shared workflow skill.
markur4/LTCook/
├── docs/dev-workflows/
│   ├── Goal-Plan.md                             [+12 −8] Record Pass 1 and active Pass 2.
│   ├── PLAN.md                                  [+76 −0] Record the skill Pass.
│   ├── TODO.md                                  [+15 −0] Track skill, proof and delivery.
│   └── discovery/
│       ├── PLAN.md                              [move only] Archive Pass 1 plan with status and link updates.
│       └── TODO.md                              [move only] Archive the verified Pass 1 checklist with its merge.
└── evals/
    ├── dev-workflows-live.ts                    [+230 −0] Run the author and matched reuse cases.
    └── dev-workflows-fixtures.ts                [+110 −0] Supply bounded fixtures if separate.
Total estimated direct additions and deletions excluding archive edits: +485 −8 lines.
```

## Tasks and acceptance

| Task | Owner | Acceptance |
| --- | --- | --- |
| W0 — Preparation | Root | One worktree and branch per repository. Record Pass 1 integration and preserve the original Run checkout. |
| W1 — Shared skill | Root | Canonical concise skill with reuse criteria, existing placement, `agents/dev/` fallback, Python dependencies, invocation discoverability, and correct permission boundaries. |
| W2 — Create and reuse Agent Eval | Senior worker | Use the existing native Pi hosted route and disposable execution safeguards. A first session authors and validates a workflow. A fresh session discovers it with RIED and reuses it with independently checked task effects. |
| W3 — Verification | Root | Verify the skill source and selected deployed target, fresh offline native discovery, live evaluation, and applicable Traditional Tests. Record actual verification and provenance. |
| W4 — Combined review | Code Reviewer | Review both repositories' exact Pass snapshots and the acceptance evidence. |
| W5 — Integration | Root | Merge the reviewed draft PRs to their agreed `main` targets, verify both, reconcile the records and remove eligible Pass artifacts. |

The create-and-reuse evaluation uses a bounded authoring case and a matched
reuse task with and without the saved workflow. Keep the same native Pi
model and reasoning, tools and prompt for the matched reuse arms. Measure
creation and validation separately. Record calls, tokens, reasoning where
available, elapsed time, verified task effects and actual RIED adoption.
One repetition supports descriptive evidence and leaves general savings
unqualified. Maintenance effort is a separate observed count or an explicitly
unmeasured longer-term cost. The fixture cannot confer product authority.

Run the evaluation from the LTCook checkout with its locked dependencies and
the canonical skill file from the reviewed dotfiles checkout. The hosted run
requires Linux Bubblewrap, Python 3, and an authorized Codex sign-in.

```bash
bun evals/dev-workflows-live.ts --skill "$dev_workflows_skill_source" --audit
bun evals/dev-workflows-live.ts --skill "$dev_workflows_skill_source" --live \
  --output "$dev_workflows_report"
```

Set `dev_workflows_skill_source` to the canonical
`home/dot_agents/skills/dev-workflows/SKILL.md` absolute path. Set
`dev_workflows_report` to an unused path in an existing private directory.

Use the native offline Pi and Codex skill discovery procedures and the
applicable existing checks. On LTCook run `just check` and `just test` before
integration. Use a normal reviewed draft PR per repository. Dotfiles base is
`8dc28b07cc2c489238c1c7e3a476a1ba9020251e`. Both Pass branches are
`codex/dev-workflow-skill` in their respective repositories. A successful
targeted chezmoi preview and apply affects only the assigned skill. No release
or production deployment is part of this Pass.
