# Active checklist — Development workflow automation skill

See the [Pass plan](PLAN.md), [Goal plan](Goal-Plan.md),
[LTCook issue #168](https://github.com/markur4/LTCook/issues/168), and
[dotfiles issue #21](https://github.com/markur4/dotfiles/issues/21).

- [x] W0 — Prepare the shared Pass checkout in each repository and archive Pass 1 evidence.
- [x] W1 — Implement the canonical `dev-workflows` skill.
- [x] W2 — Implement and audit the maintained create-and-reuse evaluation.
- [ ] W3 — Verify the source, native discovery, live evaluation and Traditional Tests.
- [ ] W4 — Review both exact Pass snapshots and reconcile corrections.
- [ ] W5 — Integrate both reviewed PRs, deploy only the assigned skill, and verify cleanup.

Pass 1 has integrated. The output interception investigation follows Pass 2
integration. PR #147 and its local Run work remain preserved.

The canonical skill source is published in [dotfiles draft PR #22](https://github.com/markur4/dotfiles/pull/22).
Source validation, the one-target chezmoi preview and apply, byte parity,
and 36 maintained Unix tests passed. Fresh Pi found one skill command.
Codex's offline prompt preview found the skill name and description. The
model-free audit passed equivalent checks, RIED discovery, and failure
diagnostic preservation. The first hosted author created and ran a workflow
that checked both configurations, but changed an existing fixture input. The
baseline passed and the reuse arm stayed pending. The revised author prompt
names the read-only fixture files and the grader records changed input paths.
The second author preserved those files and invoked the saved workflow with
exit zero. No check receipts remained at session end, and the cause was
undetermined. The grader now distinguishes success markers from the specific
workflow invocation from the session's final state, compares the invoked script
with the saved version, and runs an independent valid and invalid fixture check.
Both incomplete samples are retained.
