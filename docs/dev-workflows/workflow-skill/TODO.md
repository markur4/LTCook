# Completed checklist — Development workflow automation skill

See the [Pass plan](PLAN.md), [Goal plan](../Goal-Plan.md),
[LTCook issue #168](https://github.com/markur4/LTCook/issues/168), and
[dotfiles issue #21](https://github.com/markur4/dotfiles/issues/21).

- [x] W0 — Prepare the shared Pass checkout in each repository and archive Pass 1 evidence.
- [x] W1 — Implement the canonical `dev-workflows` skill.
- [x] W2 — Implement and audit the maintained create-and-reuse evaluation.
- [x] W3 — Verify the source, native discovery, live evaluation and Traditional Tests.
- [x] W4 — Review both exact Pass code snapshots and reconcile corrections.
- [x] W5 — Integrate both reviewed PRs, deploy only the assigned skill, and verify cleanup.

Both Passes have integrated. The [output interception investigation](../output-interception/PLAN.md)
follows Pass 2. PR #147 and its local Run work remain preserved.

The canonical skill source is published in [dotfiles PR #22](https://github.com/markur4/dotfiles/pull/22).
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
Those samples and a third attempt in which authoring ended before any tool
calls or token usage remain in the private evidence directory.

The unchanged evaluator retry passed the author, baseline and reuse stages.
The author verified the saved script, and independent valid and invalid
fixtures confirmed correct effects, failure status and preserved inputs. A
fresh agent found the exact saved script through RIED and ran it with the
fixture shell. Both arms
passed using five tool calls. The comparison used one matched sample with
selected GPT-6 Luna high through native Pi and fixture-scoped tools. The
provider supplied no independently observed response model ID.

| Stage | Elapsed | Tool calls | Total tokens | Reasoning tokens |
| --- | ---: | ---: | ---: | ---: |
| Authoring | 39.34 s | 5 | 13,265 | 318 |
| Baseline | 21.00 s | 5 | 7,256 | 42 |
| Reuse | 25.65 s | 5 | 8,152 | 364 |

Independent saved-script validation took 0.12 s. Both arms passed the task.
Reuse required no separately issued checker command. The sample found no net
tool, token or elapsed-time savings. Uncached input was 1,524 tokens lower
and cached input was 2,048 tokens higher in the reuse arm. The evaluation
does not establish cost savings or longer-term maintenance cost.

Combined review accepted the corrected LTCook tree `d45970` and dotfiles
tree `25c40c`. The maintained audit and hosted retry use the same evaluator
fingerprint `e66d59d9c85b392db332ba16a04ed01c3c4022ede9fd8208f949b0e1f9fabfa7`.

LTCook `just check` and `just test` passed on the reviewed code. Traditional
Tests reported 760 Bun passes, two optional skips, and 309 Python passes
with six workers. The [dotfiles PR](https://github.com/markur4/dotfiles/pull/22)
merged as `7fe73773d55e8480cbb959806856f35646af4f29`. Its parents and tree
matched the reviewed scope, the applied skill matched the merged source,
and the linked dotfiles issue, Pass branch and worktree were reconciled.

[LTCook #170](https://github.com/markur4/LTCook/pull/170) merged as
`4fa700d3d54e160c8427cafd58827768ef569a79`. The expected parents, reviewed
tree `34423d`, local target, and Pass branch and worktree cleanup were verified.
