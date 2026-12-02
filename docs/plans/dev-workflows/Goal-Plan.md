# Goal Plan — Agent-owned development workflows and Output Compression

- **Status** — Passes 1–3 are integrated. The hosted investigation recommends
  deferring production Output Compression and retaining native handling.
- **Goal** — Reduce tokens, tool calls, repeated operational reasoning, and recovery effort while preserving native execution authority.
- **Tracking** — [LTCook issue #168](https://github.com/markur4/LTCook/issues/168).
- **Prior investigation** — [Native interception findings](output-interception/Findings.md) and [historical checklist](output-interception/TODO.md).
- **Active Pass** — [Agent-owned development workflows plan](agent-owned/PLAN.md) and [checklist](agent-owned/TODO.md).

## Table of contents

- [Outcome and boundaries](#outcome-and-boundaries)
- [Follow-up sequence and acceptance](#follow-up-sequence-and-acceptance)
- [Architecture and decisions](#architecture-and-decisions)
- [Investigation and qualification](#investigation-and-qualification)
- [Delivery and recovery](#delivery-and-recovery)

# Outcome and boundaries

Make development procedures easier to discover and reuse, and measure whether
compact command output improves actual coding sessions. Support existing
repository conventions across languages and environments without requiring a
LTCook task format. Git stores reusable workflows through ordinary commits and
reviews.

The initial delivery and native interception investigation are complete. One
approval of this finalized follow-up Plan covers all three implementation Passes
and the hosted investigation in order. There are no additional user approvals
between those stages. Production integration and upstream changes are outside
this Plan. Any resulting implementation proposal remains separate and requires
approval. An unfavorable completed evaluation or unsupported integration path
can support deferral and completion of the Goal.

Preserve [PR #147](https://github.com/markur4/LTCook/pull/147), its
`codex/run-core` branch, its worktree, and local evaluation work until the user
decides their disposition. Deliver shipped independently in
[PR #145](https://github.com/markur4/LTCook/pull/145). The Run pilot found no Run
execution calls in the three matched cases. A CLI helper reduced verbose-case
tokens by 836 and increased elapsed time by 11.21 seconds. The pilot modeled
authorization and used one sample per condition.

Keep native command execution, sandboxing, approvals, cancellation, and process
supervision with Pi and Codex. The original Run execution bridge, universal task
runner, recipe registry, procedural memory service, independent executor, and
the existing Run file-watcher defect are outside this Goal.

# Follow-up sequence and acceptance

| Stage | Repositories and dependencies | Acceptance |
| --- | --- | --- |
| Pass 1 — Central LTCook policies | LTCook | Hosted fallback works through `ltcook eval run`. Shared three-code-point estimation covers affected clients, budgets and evaluators while preserving measured usage and hard limits. |
| Pass 2 — Agent-owned development workflows | LTCook and canonical dotfiles, after Pass 1 | Location classification preserves current bounded discovery. The replacement skill is the sole managed workflow skill in fresh Pi and Codex sessions, with the old managed target retired. |
| Pass 3 — Buildben project scaffold | Buildben, after Pass 2 | Generate a project from a packaged scaffold, execute both documented examples, and discover the examples through the shipped RIED with no additional configuration. |
| Investigation — Hosted Output Compression | LTCook, after Pass 3 | Compare native output, deterministic bounding and hosted extraction. Record independent harness feasibility, Activity and model controls, and a justified recommendation or deferral. |

## Pass 1 — Central LTCook policies

- **P1.1 — Hosted selection.** Update `docs/Development.md` and applicable
  `AGENTS.md` together with the actual runner and agent guidance. Use the normal
  `ltcook eval run` entry point to dispatch an authorized hosted equivalent
  whenever the selected local model lacks usable GPU inference. Check actual
  inference or model residency for the selected model within the existing
  safeguard, including a GPU that is present but unusable for the model. Reuse
  the authorized hosted route and default GPT-6 Luna high where applicable.
  Honor explicitly specified models and effort, and keep the main agent model
  and effort fixed across matched arms. If no equivalent authorized hosted
  route can run a case, report it as pending with the specific cause. Keep
  explicitly local and CPU-only benchmarks separate from general qualification.
  Routine model-backed qualification uses GPU or authorized hosted inference.
  Traditional Tests stay on their established routes.
- **P1.2 — Central estimate.** Add a shared TypeScript utility for both runtime
  and client or evaluation consumers. Set `CHARS_PER_TOKEN` to `3`, return
  `Math.ceil(characters / CHARS_PER_TOKEN)` from `estimateTokens`, and return
  `tokens * CHARS_PER_TOKEN` from `estimateCharacters`. Count Unicode code
  points in the complete representation being estimated, including when
  aggregating stream fragments. Migrate LTCook estimation for inference budgets,
  context, compression routing, metrics and reports. Inventory existing owners,
  including Turn Speed, Session Memory and the recorded evaluator. Retire manual
  and calibrated estimation ratios and their obsolete preference paths. Preserve
  provider usage, authoritative quotas and independent hard byte limits. In Turn
  Speed, handle measured reasoning according to the provider usage contract and
  verify totals with included, separate and missing reasoning. Keep original
  historical values and label their original method, including the prior
  interception report's four-character estimate. Do not recast historical
  estimates as provider measurements.
- **P1.3 — Verify.** Extend the existing suite for normal-runner dispatch on
  usable GPU, no usable GPU, and missing hosted authorization, plus explicitly
  local cases. Confirm the normal entry point actually uses the authorized hosted
  provider on a representative synthetic case, with no routine CPU inference.
  Cover Unicode, threshold rounding, hard byte limits and measured usage in
  affected estimation consumers. Record the checked tree and verification route.

## Pass 2 — Agent-owned development workflows

| Location | Ownership convention and purpose |
| --- | --- |
| `agents/dev/` | Maintained Git-tracked agent-owned development workflows with meaningful expected reuse |
| `src/*_dev/`, `scripts/`, repository task runners | Official repository development workflows, including `src/self_dev/` |
| `tests/`, `evals/` | Persistent tests and evaluations |
| `/tmp/` or the repository's scratch location | Disposable probes, one-off experiments, temporary scripts and intermediate artifacts |

- **P2.1 — Skill and managed retirement.** Rename the canonical dotfiles skill
  and current references to `agent-owned-dev-workflows`. Preview and apply only
  the affected managed targets, retire the old managed target, and check that
  fresh Pi and Codex sessions each expose exactly one replacement and no old
  skill. Preserve historical evaluation names and artifacts where they record
  the skill used at the time.
- **P2.2 — Guidance.** Inspect, reuse and extend existing workflows. Use
  descriptive names and document purpose, invocation, working directory and
  prerequisites. Validate before reuse, preserve useful errors and exit codes,
  and consolidate or remove redundant workflows within authorized change scope.
  Keep generated artifacts, credentials, private host configuration and
  temporary data out of Git. Favor scratch for one-offs and promote a scratch
  procedure into `agents/dev/` when recurring use warrants maintenance. Support
  task runners, Bash and suitable standalone PEP 723 Python scripts. Prefer the
  standard library where practical, and account for uv dependency resolution and
  interpreter installation without making uv a new runtime prerequisite.
- **P2.3 — RIED classification.** Derive ownership category from the evidenced
  workflow source location, independently of document provenance. An official
  guide may document a script under `agents/dev/`. Leave ambiguous leads with
  only the classification the evidence supports. Classification grants no trust,
  authorship, installation or execution authority. Reuse the existing bounded
  workflow surface, preserve its invocation evidence and generic `src/*_dev/`
  discovery, and cover warm edits. Do not introduce a registry or another
  discovery process.
- **P2.4 — Promotion and verification.** The skill may instruct agents to file a
  proposal when repeated agent-owned workflow use exposes an official tooling
  gap. Follow the repository's issue, TODO and backlog rules. Include the gap,
  the existing workflow, demonstrated usefulness, the official integration
  benefit, and the proposed destination. A proposal grants no implementation
  authority. Preserve the existing author-to-reuse proof as historical evidence
  and verify the current skill and RIED consumers. There is no automatic
  promotion, usage tracking or procedural memory service.

## Pass 3 — Buildben project scaffold

- **P3.1 — Scaffold.** Use Buildben's existing transfer mapping in
  `src/buildben/init_proj.py` and packaged `_templates_proj` assets to generate
  `agents/dev/README.md` and two small useful scripts. Choose a Bash example and a
  standalone Python example with dependency-free PEP 723 metadata and a documented
  `uv run --script` invocation. Keep them useful, read-only and runnable without
  downloading packages. Document an available supported Python interpreter for
  an offline verification. Add the location, scratch guidance, maintenance and
  promotion convention to the scaffold's applicable agent instructions and
  development documentation. Keep existing scaffold variants and layout.
- **P3.2 — Verify.** Build or install the packaged scaffold with the established
  Buildben verification route and generate a temporary project. Check generated
  file placement and documentation, run both examples from the documented working
  directory, and use the shipped RIED to find the scripts and their evidenced
  invocations, with the agent-owned category, without project-specific setup.
  Exercise scaffold variants affected by the common transfer mapping.

## Prior delivery

| Stage | Status | Acceptance and dependency |
| --- | --- | --- |
| Pass 1 — RIED development workflow discovery | Integrated | Delivered bounded discovery, evidenced invocations and leads, warm edits, and reuse guidance in [PR #169](https://github.com/markur4/LTCook/pull/169). See the [archived checklist](discovery/TODO.md). |
| Pass 2 — Development workflow automation skill | Integrated | Canonical skill and live handoff were verified. The one matched sample did not demonstrate net savings. See the [archived checklist](workflow-skill/TODO.md). |
| Investigation — native output interception | Evidence recorded | Pi context edits project text across resume and compaction while preserving native results. Stock Codex hooks observe limited text and have no successful-output replacement seam. The on-device extractor timed out on five eligible cases. See [findings](output-interception/Findings.md). |
| Prior production recommendation | Superseded as the next step | The local study favored retaining native defaults. This follow-up adds the hosted comparison before any production recommendation. |

# Architecture and decisions

## RIED development workflow discovery

Use the existing authenticated RIED surface and repository path constraints. A
known invocation includes its source, a literal invocation and working directory
when the evidence supports them. A lead gives a precise source and name or
observed purpose where available. CI jobs, development packages and unverified
scripts can remain leads. Use descriptive repository names. Neither discovery
nor an invocation grants execution, installation, or release authority.

Cover task runners and static recipes, package scripts, standalone scripts and
local conventions including `agents/dev/`, `scripts/`, `src/self_dev/`, and
other `src/*_dev/` packages. Surface bounded evidence from testing, lint, build,
environment and release documentation and CI. Avoid dynamic configuration
evaluation, repository subprocesses for discovery, broad parser coverage, and
expanding the prompt with a full automatic inventory. Use on-demand bounded reads
so warm metadata does not hide edits. Preserve the existing repository APIs.

The accompanying instruction asks agents to reuse evidenced repository
procedures for testing, building, linting, environment preparation, and
releasing. Higher-priority repository policies and current approvals govern
what can run.

## Agent-owned development workflow skill

Teach when to consolidate recurring procedures into maintained automation and
how to make it discoverable. Keep existing repository owners such as
`scripts/`, `src/self_dev/`, or `src/<project>_dev/`. Keep maintained
agent-owned workflows in `agents/dev/` and disposable work in scratch. Reuse shell, task runners, standalone Python
or existing development packages. Prefer standard-library-only Python where
practical. PEP 723 is available when appropriate, with explicit dependency
resolution and installation cost, and uv stays optional for project use.

Reuse shared dotfiles policies for verification permissions, repository
ownership, secrets and releases. Keep durable verification code in established
test or evaluation areas. Scripts preserve meaningful failures and exit status.
Measure creation and validation cost, maintenance, subsequent reuse tool calls,
reasoning, tokens, and correctness across representative repositories.

## Output interception boundary

Compress only eligible model-facing text. Preserve Pi Bash's existing
structured result even when modifying the text projection, and prove that
programmatic consumers receive their original payload. Native execution owns
exit status, cancellation, timeouts, command identity and the approval outcome.
Start with completed interactive Bash in Pi. Unsupported execution paths and
consumers keep their native behavior. Use Pi's demonstrated `turn_end`
context projection where appropriate. Preserve original native UI events,
structured results, programmatic consumers, and execution metadata. Treat Pi
and Codex independently. Qualify the actual model-facing path before proposing
production integration, using stock seams and isolated feasibility fixtures.
The earlier Pi proof used a user-side one-shot toggle. It does not qualify
invocation-specific bypass by the model.

1. **Before execution.** Give the model a minimal, invocation-specific way to
   request native output for exact structured data, patches, hashes or other
   exact input to later operations. Bind the bypass to the intended command
   invocation before authorization. Preserve normal native execution,
   permission checks and output limits. Prove with parallel calls that only
   the intended call bypasses compression. Avoid any global, persistent, or
   next-call flag.
2. **After execution.** Give the model direct access to the original available
   output, with bounded full retrieval, line ranges and pattern search. Resolve
   the exact native tool-call occurrence within authorized agent-session and
   workspace scope. Preserve native truncation indicators and return retrieved
   text without recompression. Retrieval never repeats the command. Reuse an
   existing mechanism where it satisfies these requirements.

Distinguish native-retained content, redacted extraction input and bounded
retrieval output. Reuse native retention where suitable and avoid durable
duplicates. Specify a session-scoped authorization, storage budget and cleanup
policy. Publish a lookup reference only after retention succeeds. Represent
native gaps, unavailable retention and expiry separately. A failure to retain or
compress output never triggers command replay. Evaluate reuse of #147 search
and paging independently of its storage and supervision contracts.

The extractor receives authorized command context and synthetic or sanitized,
untrusted output. It selects available line ranges. Deterministic code validates
ranges, copies excerpts, marks omissions and retains native metadata. The
extractor has no command execution authority and never determines execution
status, failure or recovery state. The hosted evaluation is explicitly
authorized for synthetic and appropriately sanitized data. That authorization
does not extend to live repository output or production provider routing.
If a later candidate uses local inference, verify that the resolved model
actually runs on-device. A loopback endpoint alone does not establish that.

Automatic compression is the objective for qualified text paths. Route by
budget and choose the extractor in infrastructure. Preserve exact structured
or unsupported results through native handling. On compression failure, return
bounded native output and an original-output reference only when retention was
verified. Keep native defaults until matched live-agent results demonstrate a
meaningful net benefit and acceptable task and recovery success.

## Activity integration design

Use the existing **Activity → Open Details → Tool Call Details** surface.
Place Output Compression directly below command input and output in
`ToolCallDetails.tsx`, reusing the existing details RPC and occurrence identity.
Key metadata to the exact native tool-call occurrence, agent and workspace.
Retain the exact committed projection for each occurrence so a historical call
shows its own result. Use native storage for original available output where
possible, without another output store or Activity sidebar service. Define how
records and native references survive resume and compaction, when they expire,
and how each unavailable, omitted and expired range is represented.

Show compressed, unchanged, bypassed, fallback, failed or unsupported status,
with reason where applicable. Show original and compressed token counts,
ratio, estimated main-model input savings, extractor model and reasoning,
extractor token consumption, duration and retention availability. Provide the
original available output and the exact committed projection. Distinguish gross
estimated input savings from net inference savings including extraction. Show
prepared or committed projection separately from confirmed model input. Claim
confirmed delivery only from evidence already available through a suitable
native boundary. Avoid provider instrumentation added solely for statistics.

# Investigation and qualification

Use the shared estimator from Pass 1 and record the representation counted.
The initial routing for otherwise eligible text is:

| Estimated CLI output tokens | Handling |
| ---: | --- |
| 0–300 | Pass through unchanged |
| 301–499 | Hosted `@smol`, reasoning off |
| 500–5,000 | Hosted `@smol`, low reasoning |
| Above 5,000 | Hosted `@smol`, medium reasoning |

1. **Prepare the comparison.** Extend the existing recorded evaluator and
   fixtures. Verify the resolved provider and model, and the actual requested
   reasoning mapping including off. Record unsupported settings and report
   actual response model or usage only when observed. Use a separate bounded
   extractor input budget above the 5,000-token routing boundary. Select and
   record the ceiling and treatment of numbering, framing and instructions
   before the hosted run. Record precisely which ranges the ceiling excludes.
   Keep independent hard byte bounds. Preserve the CPU Spark findings as a
   hardware-specific historical result without rerunning that benchmark.
2. **Run matched recorded cases.** Compare actual native model-facing output,
   deterministic bounding and hosted extraction on identical fixtures. Use
   the baseline for each harness after native truncation, and keep more complete
   available original output as a distinct retention source. Cover short text,
   verbose tests, compilation errors, warnings with exit zero, arbitrary scripts,
   exact structured output and failure recovery. Include adjacent values around
   300/301, 499/500 and 5,000/5,001, and compare the same eligible output at
   adjacent reasoning levels. Include deterministic and unchanged controls in
   the 301–499 band to check whether any extraction pays for itself. Preidentify
   critical diagnostics and measure exact excerpt fidelity against original
   line ranges. Record timeout, invalid result and unavailable-provider behavior
   using existing fixtures where appropriate.
3. **Attribute results.** Report original and compressed counts, distinguishing
   estimates from measured provider usage. Separate gross main-model input
   savings, extractor input, output and reasoning, net token savings, estimated
   and actual cost where available, cache effects, latency, diagnostic recall,
   information loss and retrieval overhead. Identify known retrievable, omitted,
   and unavailable ranges. Account for requests and additional turns where
   observed. Recorded output supports projected effects and retrieval needs.
   Matched live sessions establish actual end-to-end effects. Define exactness,
   diagnostic, latency and net-benefit thresholds before qualification. Carry
   forward the simplest competitive behavior.
4. **Update independent feasibility evidence.** Reuse the pinned native Pi
   and Codex marker fixtures. Verify any proposed override and retrieval against
   the actual native authorization path and exact invocation. For supported
   projections, inspect the immediate model input, subsequent turns, resume and
   compaction for raw marker leakage, and track UI, telemetry, conversation
   persistence and native buffers separately. Preserve denial, timeout,
   cancellation and programmatic behavior. Document unsupported streaming,
   background and exceptional paths. A negative stock Codex verdict leaves Pi
   qualification and hosted extraction independent. Neither enabling a new
   production path nor patching a harness is needed to finish this investigation.
5. **Record the recommendation.** Record benefit by band and effort, the
   simplest justified projection, Activity retention and authorization, and
   actual availability of both model controls for each harness. Defer paths
   whose capability or gains are insufficient. Any recommendation to enable
   automatically requires matched live-agent data for main and extractor usage,
   cache and cost, latency including retrieval, diagnostic recall, and confirmed
   task and recovery success. Keep main-agent model and effort fixed across
   arms and avoid a default recommendation from one matched sample. Close
   this Goal with a justified positive or negative recommendation after the
   authorized work. Production changes belong to a separate proposal.

# Delivery and recovery

Maintain this file at `docs/plans/dev-workflows/Goal-Plan.md`. The Pass sections
above carry the common scope and acceptance for the single approval. At the
start of each Pass, maintain its `PLAN.md` and `TODO.md` together with one active
checklist. Record actual verification, findings, decisions, blockers, remaining
work, and links to the issue and reviewed PR here as stages advance. Preserve
historical Pass evidence before retiring its active checklist.

Use one branch, worktree and draft PR per changed repository per Pass. The root
owns Task coordination, scope, verification, Git integration and scoped commits.
Use the required combined Code Reviewer on the shared Pass checkout, including
the two repositories in Pass 2. Capture actual contributors, review verdicts,
checked heads or trees, and corrective work in the draft PRs. Run the relevant
checks and full local Traditional Tests according to repository policy before
merging. Verify exact integration and clean up only eligible completed Pass
branches and worktrees. Separate hosted CI and local results. Extend the existing
verification suites and the authorized recorded and native fixtures as scoped
above. Follow the established targeted managed apply for the skill and the
Buildben package smoke route. Releases, production deployment and upstream
Output Compression changes are outside this Plan.

## Current checkpoint

- The user approved execution of the original discovery and skill Passes and
  native interception study. Issue #168 retains that delivery history.
- The user accepted seven refinements and approved execution of the complete
  follow-up Plan. Central policies merged in [LTCook #175](https://github.com/markur4/LTCook/pull/175)
  as `a2bb32527f22c7ad4f64e9ec974d8b1e4f143b2e`. See the [Pass 1 checklist](central-policy/TODO.md).
  The normal CLI passed the packaged no-op on hosted GPT-6 Luna high while Ollama
  was unavailable. The shared estimator and Turn Speed changes passed local
  checks. The user's existing local document move was preserved. The merged Pass
  checkout remains eligible for the repository helper once local main can sync.
- Pass 2 merged through [dotfiles #24](https://github.com/markur4/dotfiles/pull/24)
  and [LTCook #177](https://github.com/markur4/LTCook/pull/177). Both native
  catalogues showed the replacement exactly once. RIED distinguishes literal
  script invocations from documentation leads without assigning authority.
  See the [Pass 2 checklist](agent-owned/TODO.md).
- Pass 3 follows the [Buildben scaffold plan](buildben-scaffold/PLAN.md).
  [Buildben #13](https://github.com/HisQu/buildben/pull/13) passed the final
  local suite. Both wheel-generated variants ran their documented examples
  and exposed them through RIED. Both reviewed PRs merged. See the
  [completed checklist](buildben-scaffold/TODO.md).
- The [hosted investigation plan](hosted-output-compression/PLAN.md) records
  the prespecified comparison budget and evaluation criteria.
- The [hosted findings](hosted-output-compression/Findings.md) show that
  deterministic bounds lost important diagnostics and hosted extraction
  missed each band's latency screen. The Pi fixture proved invocation-specific
  bypass and original retrieval with its native tool gate. The managed Core
  path remains unqualified for those controls. Stock Codex remains unsupported.
  No production implementation or upstream patch is justified by this Goal.
  The [investigation PR](https://github.com/markur4/LTCook/pull/180) retains
  exact verification, review and integration evidence.
- Pass 1 started from LTCook `main` at
  `796061a08aa5e38206a9d1ca65244e1c362e0c2c`. Its branch is
  `codex/dev-workflow-discovery`.
- The Pass checkout has its locked environment. The static provider, RIED entry
  point, guidance and regression fixtures are in place in
  [merged PR #169](https://github.com/markur4/LTCook/pull/169).
- Pass 1 implementation `e701d787a618e7e9b45bfae3edc4ac36fa31377f` passed
  `just check`, `just test` (760 Bun, two optional skips, 309 Python),
  the offline Paseo Pi and Codex fixture, and the workflow tool-selection
  case. Combined review accepted the corrected preview sampling and Make,
  Just and CI evidence handling. The [archived checklist](discovery/TODO.md) and
  [PR #169](https://github.com/markur4/LTCook/pull/169) carry the evidence.
- Pass 1 merged as `15de4c381369911d2fe5a30427abbe70674fe020`. The two
  parents, merged tree, local target and cleanup were verified.
- Pass 2 used one checkout for the canonical [dotfiles skill](https://github.com/markur4/dotfiles/issues/21)
  and one for the LTCook evaluation and records. See the [archived checklist](workflow-skill/TODO.md).
- The canonical skill was merged in [dotfiles PR #22](https://github.com/markur4/dotfiles/pull/22)
  as `7fe73773d55e8480cbb959806856f35646af4f29`.
  Its source validation, targeted apply and fresh Pi and Codex automatic
  discovery passed. A first Pi session authored and validated the workflow.
  A fresh Pi session found it through RIED and ran the exact script. Both
  comparison arms passed. Reuse used five tool calls, as did the baseline,
  and added 896 total tokens and 4.65 s in one sample. The sample demonstrates
  the handoff and leaves productivity savings unproven. [PR #170](https://github.com/markur4/LTCook/pull/170)
  merged as `4fa700d3d54e160c8427cafd58827768ef569a79`. Both Pass checkouts
  and their merged branches were cleaned up.
- PR #147 remained draft on `7a1dd634237837cecde20d2db8e268b250d65e69`
  when checked. Its two local evaluation edits are preserved.
- The prior investigation was merged as `7304203144a41d5d2e707dfb5cd9c2836f79815c`
  in [PR #171](https://github.com/markur4/LTCook/pull/171). It used disposable
  local provider fixtures, synthetic recorded text, and the configured local
  model. There is no production wiring, upstream patch or further Run work.
- Stock Pi's `turn_end` context edit passed across ordinary provider calls,
  resume and native manual compaction. Stock Codex rejected successful
  output replacement in a trusted PostToolUse hook and kept the native
  approvals and output. Its native terminal item retained more than the hook
  or model result. The smallest possible Codex body-projection extension is
  described in the findings for a future decision.
- Deterministic bounding cut bytes by 91.3% on five eligible synthetic cases
  and left ten of fifteen diagnostics outside the immediate projection.
  The on-device CPU extractor fell back after 30 seconds in every long case.
  Its smaller warm control selected both diagnostics in 8.70 seconds.
  Those local findings do not establish hosted extraction capability or live
  end-to-end cost, success or recovery. The hosted investigation replaces the
  prior pending production choice as the next architectural evidence step.
