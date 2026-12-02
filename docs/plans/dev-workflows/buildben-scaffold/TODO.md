# Active checklist — Buildben project scaffold

See the [Pass plan](PLAN.md) and [Goal plan](../Goal-Plan.md).

- [x] P3.1 — Generate agent-owned development workflows and accompanying guidance.
- [x] P3.2 — Verify full local checks, wheel-generated projects, and RIED discovery.
- [ ] P3.3 — Review and integrate both repository changes, then record the outcome.

[Buildben #13](https://github.com/HisQu/buildben/pull/13) carries the
shared scaffold change. The final tree passed Ruff checks, Pyright and
123 Traditional Tests with seven skips. The wheel installed under Python
3.12 and generated both Python-only and optional React projects.
Both Bash and offline uv commands passed in each generated project.
The RIED workflows tool on integrated Pass 2 evidence discovered all four
invocations with their literal arguments, root working directory and
agent-owned category. The Python example declares no dependencies.
