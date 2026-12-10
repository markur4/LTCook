# Repository conventions

Before making changes, read [Contributing](CONTRIBUTING.md) and follow its shared
conventions. Consult the relevant [Development](docs/Development.md) guides.

Repository work records have distinct roles. GitHub Issues retain durable work
and its details, `BACKLOG.md` orders planned Passes, and
`agents/draft-pr/TODO.md` holds the active execution checklist. `CHANGELOG.md` records notable
delivered changes. `CONTRIBUTING.md` owns the shared rules for maintaining these
records.

## Project stage

LTCook is a prototype with one user; `PROJECT_STAGE := "prototype"` in
`justfile` records this. Keep guards where access is actually restricted:
read-only Modes, Pass checkouts under Bubblewrap, and grants that separate Team
members. In Full Access Chat the agent already has a host shell, so extra
permission layers there protect nothing. Check a grant once, when the tool
runs, not again at discovery or exposure. Architecture cleanup that makes the
code easier to traverse remains worthwhile.

## Agent workflow

- Use the fixed [Pass and Task definitions](docs/Explanations.md#domain-terminology) in all LTCook instructions, skills, plans, and reports. Keep acceptance and requirements for reporting Done in the workflow.
- Use LTCook's [Design, Plan, and Goal guidance](docs/Development.md#stock-mode-guidance) for the applicable work. Mode selects a working context. Core records Phase, Goal and Task state, and execution authorization separately.
- Keep the working Goal at `agents/draft-pr/GOAL.md`, the exact approved multi-Pass scope in `PLAN.md`, and operational progress in `TODO.md`. Advance eligible Passes under that approval and preserve each Pass’s required acceptance and cleanup evidence.
- Follow the shared agent-workflow skill. Use one branch, worktree, and draft PR from Pass-Preparation through integration. Put linked worktrees at `$AGENT_WORKTREES/ltcook/<branch>` (`~/_WORKTREES` when unset), using the full branch name. Checkout-bound Tasks share that checkout. Keep blocked work available and perform eligible cleanup from a stable location outside the checkout.
- Follow the [Pi-first harness support policy](docs/Development.md#harness-support-policy) for product features. Codex is frozen: keep its integration code, but do not develop, test, or extend it, and do not use it as the target for developing and testing instructions and skills. That target is undecided; ask the user rather than choosing one. Settle the policy in guidance first. Defer new Pi runtime enforcement until the guidance is settled and the behavior still needs enforcement. See [prototype workflow](docs/Development.md#prototype-workflow).

## Release policy
- `RELEASE_PYPI` and `RELEASE_REQUIRE_CI` at the top of `justfile` gate PyPI publication and hosted CI. Both are `"false"`: never publish to PyPI, and treat hosted CI as advisory while local checks and artifact verification stay required.
- The manual asset-build workflow stages workflow artifacts. The explicit local release command publishes verified Linux artifacts to GitHub.
- Publishing requires separate explicit authorization; do not turn repository push permission into release permission.

## Repo routing and project rules
- Follow the [tool-registration policy](docs/Development.md#tool-registration-policy)
  when changing agent-facing tools.
- Follow [Working conventions](CONTRIBUTING.md#working-conventions) and the
  [repository layout](docs/Development.md#repository-routing).
- Apply the prototype replacement and previous-version migration policy in
  Contributing to formats, caches, APIs and installer paths.
- Use a fresh LTCook installation when replacing a local prototype. Remove
  the old program, installation authority, and runtime state. The uninstall
  choices can explicitly retain configuration and compatible native
  conversations, including referenced managed worktrees. Leave independent
  installations, shared services, and external workspaces alone.
- Inspect the existing owner and shared helpers before adding an implementation;
  warn the user when documented paths appear stale.
- Read [Issues and backlog](CONTRIBUTING.md#issues-and-backlog), including the
  issue details and current order in [BACKLOG.md](BACKLOG.md), before planning.
- Keep one authoritative active checklist beside its plan. Before closing a
  pass, transfer unfinished work according to the shared contribution rules.

## Documentation rules
- Follow the canonical [documentation rules](docs/README.md#documentation-rules),
  including component names, navigation, and
  [installation instructions](docs/How-To-User-Guides.md#install-from-a-checkout).

## README maintenance
- Adapt in place; never replace the README with a generic README. Before editing,
  follow [README maintenance](CONTRIBUTING.md#readme-maintenance), including the
  approval boundary for substantial redesign.

## Verification
- Review the diff for duplicate helpers, naming drift, unnecessary abstractions, and regressions.
- Use Pi for native end-to-end checks and model-backed Agent Evals. Add targeted provider-specific Traditional Tests when adapter behavior or permissions require them. Live cross-harness comparisons are explicitly opt-in.
- For routine model-backed Agent Evals, use the authorized hosted equivalent
  through `ltcook eval run` when the selected local model lacks usable GPU
  inference or cannot complete within its safeguard. Verify residency or actual
  GPU inference for that model. The default hosted model is Claude Haiku 5.5 high.
  Honor explicit evaluation model and reasoning settings. Keep the same agent
  model and reasoning across matched arms and report their selection. If no
  equivalent authorized route is available, mark the case pending. Keep
  explicitly local and CPU-only benchmarks separate from general model-backed
  qualification. Use established execution routes for Traditional Tests.
- Use the shared token estimator for inference budgets, context estimates,
  compression routing, metrics and reports. Count three Unicode code points
  per estimated token. Keep measured provider usage and hard byte limits, and
  identify historical estimates by their original method.
- Repository policy: keep pytest-xdist in the development dependency group and run Python tests with six workers by default. Do not remove the dependency or reduce this default without explicit user approval. A complete test-suite measurement includes both Traditional Tests and model-backed Agent Evals; report their times and outcomes separately and together.
- Repository policy: call the two categories Traditional Tests and Agent Evals. Use the established labels Instruction Audit, Behavior Evaluation, and Bottleneck Attribution in interfaces, documentation, and reports. Routine Agent Evals use full instructions in the selected setup, with one repetition by default. Behavior Evaluation and Bottleneck Attribution share the same executions; do not add reduced-instruction runs or repeated timing runs by default.
- Agent Evals safeguards use three times the slowest of the five most recent comparable successful attempts, with separate no-reasoning and low-reasoning histories. Preserve diagnostics before fallback, cancellation, or failure; failed attempts must not increase the safeguard. The 120-second safeguard applies only when there is no compatible successful history.
- Follow [Verification](docs/Development.md#verification) for the applicable
  pre-merge checks, including the narrow BACKLOG.md-only procedure and any
  model-backed Agent Evals required by the change.
- Before native installer work, follow the
  [integration and system procedures](docs/Development.md#integration-and-system-procedures).
- From WSL, never launch native Windows verification executables, directly or
  through helpers: this includes PowerShell, Windows Python/pytest, `cmd.exe`,
  and Windows `uv`. Use independent native Windows CI, not a Windows virtual
  environment or executable launched from WSL.
- For Unix installer changes, follow the same
  [integration and system procedures](docs/Development.md#integration-and-system-procedures).
  Preserve lifecycle link checks and distinguish actual installer proof from
  the generated direct-package smoke.

## User Decisions
- Ask only when an approval, an unresolved outcome, scope, or authorization needs the user's decision. Once asked, wait for the answer to that decision and continue independent work.
- Decide implementation details within the approved scope yourself, and list the consequential ones in the Done message.
