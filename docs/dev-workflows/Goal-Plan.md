# Goal Plan — Token-efficient development workflows and Output Compression

- **Status** — Both implementation Passes are integrated. Output interception has been investigated. A production decision is pending.
- **Goal** — Reduce tokens, tool calls, repeated operational reasoning, and recovery effort while preserving native execution authority.
- **Tracking** — [LTCook issue #168](https://github.com/markur4/LTCook/issues/168).
- **Current decision** — [Findings](output-interception/Findings.md), [plan](output-interception/PLAN.md) and [checklist](output-interception/TODO.md).

## Table of contents

- [Outcome and boundaries](#outcome-and-boundaries)
- [Approved sequence](#approved-sequence)
- [Architecture and decisions](#architecture-and-decisions)
- [Investigation and qualification](#investigation-and-qualification)
- [Delivery and recovery](#delivery-and-recovery)

# Outcome and boundaries

Make development procedures easier to discover and reuse, and measure whether
compact command output improves actual coding sessions. Support existing
repository conventions across languages and environments without requiring a
LTCook task format. Git stores reusable workflows through ordinary commits and
reviews.

The user approved the first two Passes and the investigation in succession.
No production Output Compression integration or upstream patch is authorized
before the investigation is presented and the user decides. Subsequent Pi and
Codex integrations require independent justification and approval.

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

# Approved sequence

| Stage | Status | Acceptance and dependency |
| --- | --- | --- |
| Pass 1 — RIED development workflow discovery | Integrated | Delivered bounded discovery, evidenced invocations and leads, warm edits, and reuse guidance in [PR #169](https://github.com/markur4/LTCook/pull/169). See the [archived checklist](discovery/TODO.md). |
| Pass 2 — Development workflow automation skill | Integrated | Canonical skill and live handoff were verified. The one matched sample did not demonstrate net savings. See the [archived checklist](workflow-skill/TODO.md). |
| Investigation — native output interception | Evidence recorded | Pi context edits project text across resume and compaction while preserving native results. Stock Codex hooks observe limited text and have no successful-output replacement seam. The on-device extractor timed out on five eligible cases. See [findings](output-interception/Findings.md). |
| Decision gate | Pending user decision | Keep native defaults. Consider only an opt-in, deterministic Pi pilot bounded by accessible native retention and a matched live evaluation. Defer extractor and Codex development. |
| Subsequent integration Passes | Unapproved | Implement and qualify supported paths for Pi and Codex independently where justified. Require matched live-agent results before any default enablement. |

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

## Development workflow automation skill

Teach when to consolidate recurring procedures into maintained automation and
how to make it discoverable. Keep existing repository owners such as
`scripts/`, `src/self_dev/`, or `src/<project>_dev/`. Use `agents/dev/`
when a suitable owner is absent. Reuse shell, task runners, standalone Python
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
consumers keep their native behavior. Establish any request for uncompressed
output before execution through a supported harness control.

Distinguish native-retained content, redacted extraction input and bounded
retrieval output. Reuse native retention where suitable and avoid durable
duplicates. Specify a session-scoped authorization, storage budget and cleanup
policy. Publish a lookup reference only after retention succeeds. Represent
native gaps, unavailable retention and expiry separately. A failure to retain or
compress output never triggers command replay. Evaluate reuse of #147 search
and paging independently of its storage and supervision contracts.

The extractor receives authorized command context and redacted, untrusted output.
It selects available line ranges. Deterministic code validates ranges, copies
excerpts, marks omissions and retains native metadata. Qualify the resolved
`@local-tiny` model as running on-device before sending output. Loopback alone
cannot establish this because the serving daemon can use cloud models. Use
deterministic bounding when local inference is unavailable, cold beyond budget,
times out or yields invalid output. Hosted extraction needs separate approval.

# Investigation and qualification

1. Establish effective pins and execution routes before each experiment. The
   reviewed sources were Pi 1.5.2 and Codex 0.171.0. Pi can transform tool
   results, and Codex PostToolUse receives truncated output and omits active
   process results in the pinned native path.
2. Use isolated deterministic marker commands and inspect actual provider-bound
   requests. Verify original available output, compact replacement, absence of
   omitted raw markers, unchanged invocation and approval, and unchanged native
   outcome. Repeat relevant observations on a subsequent turn, resume and
   compaction. Track UI, telemetry, conversation persistence and native buffers
   separately. Report streaming and exceptional paths as unsupported until shown.
3. Give stock Pi and Codex independent verdicts. For Codex, prove the
   accessible behavior and report any unavailable replacement seam. Avoid hook
   rejection or stop semantics as a replacement mechanism. Describe the smallest
   native output change if warranted and stop before implementing it.
4. Agree on meaningful diagnostic recall, total cost, latency, success and
   recovery thresholds before qualification. Compare native output, deterministic
   bounding, and cheap local extraction on recorded short, verbose, failed,
   warning, structured and recovery cases. Include cold and unavailable
   extraction. Prefer deterministic bounding when the benefit is comparable.
5. Before default enablement, run matched live-agent cases that measure input,
   output, reasoning and extractor tokens, cache usage, inference cost, wall
   time, diagnostic recall, retrieval calls, task success and recovery success.
   Record model, reasoning, eligibility and limits. A recorded-output result
   or one live repetition cannot establish a general default.

# Delivery and recovery

Maintain this file as the Goal record and keep one active checklist beside its
Pass plan. Record actual verification, findings, decisions, blockers, remaining
work, and links to the issue and reviewed PR here as stages advance. Preserve
historical Pass evidence before retiring its active checklist.

Use one branch, worktree and draft PR per changed repository per Pass. The root
owns Git integration and scoped commits. Review the combined Pass on its shared
checkout, run the relevant checks and full local Traditional Tests before
merging, and verify exact integration through the repository's normal route.
Use maintained native fixtures and matched Agent Evals within their authorized
scope. Separate hosted CI and local results. Releases, production deployment and
the upstream Output Compression patch decision are outside this authorization.

## Current checkpoint

- The user approved the sequence and the four refinements, with a required
  decision after the investigation.
- The native Goal is active. Issue #168 tracks the replacement work.
- Pass 1 started from LTCook `main` at
  `796061a08aa5e38206a9d1ca65244e1c362e0c2c`. Its branch is
  `codex/dev-workflow-discovery`.
- The Pass checkout has its locked environment. The static provider, RIED entry
  point, guidance and regression fixtures are in place in
  [draft PR #169](https://github.com/markur4/LTCook/pull/169).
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
- The separate investigation uses branch `codex/output-interception-investigation`
  from `4fa700d3d54e160c8427cafd58827768ef569a79` and is recorded in
  [PR #171](https://github.com/markur4/LTCook/pull/171). It uses disposable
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
  No live end-to-end Output Compression cost, success or recovery claim is
  established. The next step is the user's decision on whether to authorize
  a narrow Pi pilot or retain native output handling.
