# Development

[Documentation](README.md) · [Explanations](Explanations.md) · [How-to user guides](How-To-User-Guides.md) · [References](References.md) · [Examples](EXAMPLES.md)

Use [Contributing](../CONTRIBUTING.md) for shared repository rules, issue
reporting and backlog order, TODO's purpose, changelog writing, and the short
contribution quick start. Follow its links to the technical procedure relevant to
your task. This page owns detailed environment setup, project navigation,
packaging internals, verification limits, troubleshooting, and release procedures.

- [Work in the project](#work-in-the-project)
  - [Prototype workflow](#prototype-workflow)
  - [Maintainer environment](#maintainer-environment)
  - [Repository routing](#repository-routing)
    - [Paseo service navigation](#paseo-service-navigation)
  - [Mode packages](#mode-packages)
    - [Stock Mode guidance](#stock-mode-guidance)
  - [Workspace tool guidance](#workspace-tool-guidance)
    - [Tool-registration policy](#tool-registration-policy)
  - [Shared personal skill discovery](#shared-personal-skill-discovery)
- [Document the project](#document-the-project)
  - [Documentation authoring](#documentation-authoring)
- [Verify and release](#verify-and-release)
  - [Verification](#verification)
    - [Backlog-only bookkeeping](#backlog-only-bookkeeping)
  - [Catalog discovery and qualification](#catalog-discovery-and-qualification)
  - [Operational diagnostics](#operational-diagnostics)
  - [Local Ollama and Agent Evals](#local-ollama-and-agent-evals)
    - [Tool-selection Behavior Evaluation](#tool-selection-behavior-evaluation)
    - [Conversation evidence verification](#conversation-evidence-verification)
  - [Repository retrieval evaluation](#repository-retrieval-evaluation)
  - [Asset packaging](#asset-packaging)
  - [Integration and system procedures](#integration-and-system-procedures)
  - [Releases](#releases)

---

<br>

# Work in the project

## Harness support policy

Pi is LTCook’s primary harness and the first target for new product features.
The bundled Paseo host supports managed Pi and managed stock Codex. Core owns
the access grant for both harnesses. No-Mode allows Full Access for
a writable leader on a compatible host. Preparation and approved Pass work
use their respective grants.

LTCook forbids compiling or recompiling Codex from source for LTCook
purposes. LTCook must never maintain, build, package or distribute a modified
Codex executable. Prefer officially distributed stock binaries and supported
integration interfaces.

Invasive hooks, indirect interception, extra service layers, protocol
proxies and workarounds involving Codex internals require prior Design
validation. Establish feasibility, actual benefit, maintenance implications,
compatibility and security. Check whether a substantially simpler design
can meet the need. Feature parity alone cannot justify an invasive integration.

Maintain regression tests for essential workflows. Codex-specific regression
tests remain available but are excluded by default while Codex is frozen. Pi remains the primary harness for model-backed Agent Evals.
Feature parity alone does not require duplicate Agent Evals.

Keep the [feature support matrix](Feature-Support.md) current in the same Pass
that changes delivered support.

> [!IMPORTANT]
> Codex is frozen and unmaintained. LTCook keeps its Codex integration, tests,
> fixtures and diagnostics, but receives no further Codex investment. Default
> local runs and CI exclude Codex-specific tests; see [Verification](#verification).
> The Codex-first prototype workflow below is suspended. Its replacement harness
> for developing and testing instructions and skills is an open decision.

## Prototype workflow

> [!WARNING]
> Suspended while Codex is frozen. The Codex-first steps below describe the
> previous workflow and are not maintained. Ask the user which harness to use.

For instruction and skill changes, keep the Codex-first prototype workflow. Use managed Codex
chats in Paseo to check that the project and personal guidance, shared skills,
and LTCook workspace tools reach the agent together. Keep the policy in its
owning instructions or skill and use the fixed
[Pass and Task definitions](Explanations.md#domain-terminology). Pi is the
target for additional runtime enforcement after the policy is settled and the
behavior still needs enforcement. Existing Pi qualification and the
[verification commands](#verification) continue to apply.

Use one shared branch, worktree, and draft PR for each Pass that changes
LTCook. Review is a Task on that checkout. A denied integration action leaves
the integration Task and its dependents pending in the same Pass. Preserve the
checkout and report the denied action, the reason, and the relevant user
authorization. Leave the Pass open until the agreed integration succeeds.

Use No-Mode to verify the normal development entry point. Managed Codex
uses the grant from Core with command approval set to `never`. Confirm the
effective profile and behavior after resume or a Mode change. Use isolated
scripted native fixtures to qualify command, filesystem, and network behavior.

The Codex command approval flow and the Team's code review Task have separate
criteria and authority. In Codex 0.171.0, the app-server entry point supplies
`vscode` as the thread source label even when Paseo launches it. Check the mode
and approval settings to identify which reviewer resolved a request.
[Codex app-server entry point](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/cli/src/main.rs#L1361-L1369) · [Instruction sources](Explanations.md#instruction-sources-in-codex-and-pi)

## Maintainer environment

Use Python 3.13+, Bun 1.4.4+, the Node version in `.node-version`, uv, and just.
The root [sync recipe](../justfile) is the supported locked full setup. Create the
checkout's virtual environment explicitly when selecting an interpreter:

```shell
uv venv --python 3.13 .venv
just sync
```

`just sync` creates the environment when it is absent. It runs `just build-assets`
to install Bun's frozen dependencies, build the TypeScript packages, and archive
the production assets. It then installs the locked Python application and
development groups into that same environment. `UV_PROJECT_ENVIRONMENT`
defaults to this checkout's `.venv`; set it explicitly for an isolated environment.
Directory entry does not create or activate a virtual environment.
To refresh the build Paseo serves, use the
[registered editable update](How-To-User-Guides.md#install-from-a-checkout).

Root `package-lock.json` is used by installed production deployment; `bun.lock`
locks JavaScript development, and `uv.lock` locks Python and authoring tools.
`just lock` also exports `pylock.toml`; this export does not replace `uv.lock`.
Set `BUN` to an absolute Bun executable path if it is not on PATH.

The restored scaffold recipes remain available alongside LTCook's runtime module:

| Commands | Purpose |
| --- | --- |
| `just sync`, `just install` | Prepare the complete locked, asset-aware development environment. |
| `just reset-venv`, `just py-switch VERSION` | Recreate the environment or select another Python interpreter, then run the full sync. |
| `just lock`, `just upgrade`, `just upgrade-repos`, `just uprep` | Intentionally update locks or Git-based dependencies; upgrades run the full sync afterward. |
| `just run -- COMMAND ...`, `just tree`, `just diagnose` | Run a command in the locked environment or inspect dependencies and interpreter state. |
| `just worktree-create BRANCH DESTINATION BASE`, `just worktree-remove DESTINATION` | Prepare a separate locked checkout or remove an eligible, merged checkout. |
| `just clean` | Remove project-local build artifacts and caches without deleting the environment or lockfiles. |
| `just clean-uv-cache` | Explicitly prune the globally shared uv cache. |
| `just format`, `just format-check` | Format authored TypeScript with Prettier and Python with Ruff, or check without rewriting. |

> [!WARNING]
> `reset-venv`, `py-switch`, and `clean` change local environment or cache state.
> Lock and upgrade recipes intentionally change dependency resolutions. These
> commands are not part of an ordinary verification loop.

### Dependency upgrade checklist

Before selecting a dependency upgrade, review the [Waiting on upstream](https://github.com/markur4/LTCook/issues?q=is%3Aissue%20is%3Aopen%20label%3Awaiting-on-upstream)
view and the corresponding checklist entries. Record the candidate revision,
what became possible, and what still blocks progress. Coordinate Paseo
qualification in [#128](https://github.com/markur4/LTCook/issues/128).

<a id="paseo-directory-preserving-archive"></a>

#### Paseo — Directory-preserving workspace archive

- **Problem:** LTCook maintains a separate archive route to preserve the Git worktree when archiving a Paseo workspace.
- **Expected outcome:** A supported typed action archives workspace records, retains the directory, and returns preservation evidence.
- **Evidence:** The [pinned archive service](https://github.com/getpaseo/paseo/blob/23bae61535542a45ade7196a7b3c152705f16de3/packages/server/src/server/workspace-archive-service.ts) and the [LTCook preserving route](../paseo-patches/idle-restart/gate.mjs) explain the current split. Keep dirty, untracked, shared, nested, and active checkouts safe. Preserve fail-closed behavior on busy or uncertain outcomes.
- **Reopen when:** A selected pin offers an equivalent typed route, or preserving archives break during a rebase.
- **Tracking issue:** https://github.com/markur4/LTCook/issues/126
- **Last checked:** 2026-12-04, pinned 0.16.0-beta.2. LTCook supplies the preserving route. Compare its guarantees on the next candidate.

<a id="paseo-exact-timeline-reveal"></a>

#### Paseo — Exact timeline reveal

- **Problem:** Opening a conversation can land away from the cited tool event. LTCook carries a web patch to reveal the exact event.
- **Expected outcome:** A supported client action reveals and confirms the exact event in historical and folded content, and reports a stale or invalid target.
- **Evidence:** The [v0.18.2 client contract](https://github.com/getpaseo/paseo/blob/7762ce06398a365a31befd507da9319d0175b6b6/packages/plugin/src/client/contracts.ts) was compared with the [local patch](../paseo-patches/timeline-navigation.patch). The patch supplies exact reveal on web.
- **Reopen when:** A selected pin supplies equivalent support, an additional supported client needs exact reveal, or rebasing the patch becomes materially costly.
- **Tracking issue:** https://github.com/markur4/LTCook/issues/127
- **Last checked:** 2026-12-04, pinned 0.16.0-beta.2 and audited v0.18.2 contract. Recheck the selected upgrade candidate.

Project registration is optional. `uv run ltcook workspace add ltcook . --yes`
initializes AppRC project settings when wanted; an existing unregistered directory
can also be launched without creating a marker.

For source-runtime development, use `just runtime dev` or `just runtime watch`.
Both recipes call `ltcook_dev.runtime`, which resolves AppRC for the selected
workspace before starting Bun against `runtime/src/main.ts`. The helper requires
`--root CHECKOUT`, accepts optional `--workspace WORKSPACE`, `--bun EXECUTABLE`,
and `--watch`, then forwards application arguments after `--`. The recipes set the
source root to the checkout; `LTCOOK_JS_ROOT` points there during development,
while installed launches resolve it to `<deployment>/app`. Put arguments for the
TypeScript entry after the recipe's `--`, for example `just runtime dev -- --help`.
The watch recipe enables Bun watch mode; these commands run source, not the
installed production bundle.

Root quick checks are `just runtime check`, `just runtime test`, `just check`,
and `just test`. `just runtime test` includes the in-memory runtime integration
contracts; these tests use fake agents and do not call models or require services.
Python integration/system tests remain separately selectable. See
[verification](#verification). A Python-only environment may be installed with
standard Python package tooling, but do not replace the committed locks for
normal project work. `uv` is the project's dependency manager, not a runtime
requirement imposed on users of the application.

## Repository routing

| Change | Location |
| --- | --- |
| Python application, configuration, CLI, launcher | `src/ltcook` |
| Authored installer/lifecycle and maintenance behavior | `src/ltcook_distr/payload/app_lifecycle` |
| Committed-source native builder | `src/ltcook_distr/build_native.py` |
| Developer packaging and asset-staging helpers | `src/ltcook_dev/packaging` |
| AppRC-aware TypeScript development launcher | `src/ltcook_dev/runtime.py` |
| TypeScript runtime, native integrations, panel | `runtime/src` |
| Bundled teams and Markdown resources | `teams/default`, `teams/default-minimal` |
| Compose definitions and templates | `containers` |
| Traditional Tests, including tests of Agent Evals | `tests` |
| Checkout-only Agent Evals recipes and live runner | `evals` |
| Agent Evals implementation and bundled scenarios | `runtime/src/evals`, `runtime/resources/evals` |
| User and maintainer documentation | `docs` |

LTCook Services run inside the LTCook runtime. Their implementations live in
`runtime/src/services`. External container definitions and templates live in
`containers`, and the [container integration](../runtime/src/integrations/containers.ts)
controls the local Compose stack. The packaged deployment uses
`app/containers/compose.yaml`. Reinstall an older local prototype to use this
layout.

The Python application resolves settings through AppRC. Keep native component
translation in LTCook-owned paths and avoid a second hidden settings layer. The
TypeScript runtime owns coordination; team packages use its public Team API v3.
Runtime startup constructs the ColGREP provider and its indexing service,
Activity preferences, and the worktree resolver. Core persists managed checkout
associations in the coordination database and validates them against Git.
The worktree observation route streams changes to the Paseo plugin and
rechecks Git inventory while observed. Repository indexing uses verified
checkout leases. The HTTP listener starts before the native host and Core
controller are ready.

For a managed Git Pass, the finalized Plan specifies each affected repository's
canonical root and checkout. Each checkout identifies its `kind` (`create` or
`adopt`), canonical `path`, `branch`, full `startRevision`, and
`targetBranch`. Planning guidance places a created checkout at
`$AGENT_WORKTREES/<repo>/<branch>` by default, using `~/_WORKTREES` when the
variable is unset. `<repo>` is the basename of the canonical main checkout, and
a branch such as `feat/x` becomes a nested directory. Git creates missing
directories below the nearest existing canonical ancestor. A later Pass can base a checkout on the verified integration
revision of an earlier Pass in that repository. Approval binds the Plan text
and ordered repository scope to a SHA-256 revision.

An explicitly authorized preparation checkout can be created or adopted
through Planning before approving execution. Core registers the working
documents in that checkout and transfers the association to the Pass. The
Leader assigns cleanup as a Task with its repository's integration Task as a
dependency. The approved Leader can acknowledge verified worktree removal with
`pass.worktree.release` during that Task. Core records the confirmed
integration revision, waits for cleanup to finish, and schedules any eligible
Passes.

The Activity HTTP routes live in `runtime/src/integrations/runtime-activity.ts`.
The native tool routes, including the dedicated Session RIED operation, live in
`runtime/src/integrations/runtime-tool-routes.ts`. RuntimeApi authenticates the
caller and parses the request before delegating to these handlers.
Session open, prepare, list, snapshot, Team catalog, and command requests
use `runtime/src/integrations/runtime-session-routes.ts`. The
`session-activation.ts` service owns active workspace registration and pending
Session opens. Core owns the durable Sessions and native bindings.
[NativeWorkflowAuthority](../runtime/src/core/native-workflow-authority.ts)
owns launch reservations and computes native execution policy from current
bindings, verified checkouts, and active assignments. Runtime startup creates
one tool catalog. Attaching its Workspace MCP transport makes that same catalog
available to authenticated HTTP tool calls. The listener can still return a
readiness response before the runtime is attached.

The Session Memory domain owns its timeline message types and text
processing. The Paseo integration translates canonical host events into
those message types and preserves the existing runtime dispatch provenance.

Core command families declare their handlers and ordered follow-up effects
together in `runtime/src/core`. The command dispatcher coordinates those
effects and carries the saved record's identity when follow-up work fails.
`native-member-lifecycle.ts` owns the native inventory, in-flight binding
creation, and member reconciliation. It uses the current checkout authority
and the existing subagent archive lifecycle.

The Pass scheduler in `runtime/src/core/pass-scheduler.ts` owns each
Session's scheduling queue and selects scheduled assignments. It delegates
native delivery to RuntimeController. The Session projection in
`runtime/src/core/session-snapshot.ts` uses the same dependency and approval
rules as the scheduler and controller, from `runtime/src/core/task-gates.ts`.

Managed Pass checkout preparation, identity, and release are owned by
`runtime/src/core/managed-checkout.ts`. The managed Deliver owner provides the
binding, verification and journal operations used by the Deliver integration.
`workflow-publication.ts` owns the pending publication updates and uses those
operations to publish documents and indexes.

Native workspace preparation calls AppRC asynchronously from
`runtime/src/integrations/paseo.ts`. The preparation cache bounds reusable
workspace entries and checks recorded dependency fingerprints and generated
output hashes before reuse. The shared Python writer in
`src/ltcook/config/pi_config.py` serializes updates by canonical Pi home for
native, web, and CLI callers. For reusable installations, AppRC first discovers
the input paths, then resolves settings again after the helper captures their
file versions. The runtime verifies those versions and the generated outputs
before caching the result. An input change during preparation or a wait for the
writer lock makes the next request resolve configuration again.

Model alias policy and strict runtime validation live in
`runtime/src/models/aliases.ts`. The `@ltcook/model-contracts` workspace
owns the shared model fields, reasoning values, catalog, and settings schemas.
`runtime/src/integrations/model-alias-settings.ts` validates grouped edits and
calls the AppRC settings helper through the launch CLI. The authenticated Runtime
API exposes the seven shared model mappings and their sources. AppRC owns
user-scope writes and the effective setting for each launch. Asset
staging includes the package and its compiled entry so the installed Paseo
plugin can resolve it. The plugin projects native model changes onto that
shared contract.

The Linux Paseo GUI acceptance exercises model alias editing with disposable
AppRC settings and a loopback model provider. It checks new and saved Session
settings independently.

Purpose-named contracts live in `runtime/src/team-api`, `guidance-api` and
`workflow-api`. Core guidance lives in `runtime/resources`; imported bodies and
notices retain their provenance. Design/Plan Markdown lives in global AppRC state,
with coordination metadata and user decisions in SQLite.
The `src/ltcook_distr/bundle` destination is generated production input for the
wheel and installer, not general build debris. See
[asset packaging](#asset-packaging).

### Paseo service navigation

Put installation-wide controls in the left **Services** sidebar. BugHunter
uses the current LTCook installation, including its registered editable
checkout when present. Workspace Organizer uses the connected Paseo host.
**Instruction Audit → Check global** runs a local static check of authorized
installation-wide instruction sources.

Put workspace-specific trackers under **Activity → Workspace Services**.
They inherit the active Paseo workspace and its authorized context. Service
panels must not add workspace selectors. The Instruction Audit tracker uses
this workspace context for its reports, controls, and source navigation.

## Mode packages

Add a direct directory under `modules/modes/`. Its `package.json` declares an
`ltcookMode` manifest that follows the `ModeManifest` type exported by
`@ltcook/runtime/mode-api`. The directory and manifest ID match. Choose a stable
machine ID and a display name for the Paseo selector. `no-mode` and the legacy
aliases `chat`, `design`, `plan` and `goal` are reserved.

Declare the guidance file, skills under `skills/`, templates under `templates/`,
and named workflow actions. The optional `harnesses` field limits selection and
activation to its listed managed harnesses. Resource paths are relative to the
package. Keep
them outside `.cache`, `.git` and `node_modules`. The build and runtime check
each manifest and its declared resources. Bundle assembly stages those resources
and the installed runtime discovers Modes from its verified build. The root
workspace glob includes new Mode packages. Refresh `bun.lock` and
`package-lock.json` when adding or removing a package.

Core validates authenticated selection against the active catalog and Session
revision. Use the existing Mode selector or `ltcook planning mode` to exercise a
package through the normal entry point. A stock document template named
`DESIGN.md`, `PLAN.md` or `GOAL.md` seeds its newly registered working document.
Core supplies applicable guidance and skills with the admitted native turn. While
a Goal is preparing, its registered Design or Plan contributes its own
instructions. No-Mode contributes no Mode resources or access restrictions
of its own. Existing Core and native harness permissions still apply.

`mode.show` exposes the configured actions. `mode.action` validates the current
Mode revision, the declared action, and the authenticated user. Core routes
Design settlement, continuation and Goal control through their existing records.
Plan presentation follows an assigned agent's valid final submission. A
standalone execution approval returns the session to No-Mode.

### Stock Mode guidance

Edit the reusable methods in the [Design](../modules/modes/ltcook-design/skills/design.md),
[Plan](../modules/modes/ltcook-plan/skills/plan.md), and
[Goal](../modules/modes/ltcook-goal/skills/goal.md) packages. Maintain the
[scope checklist](../runtime/resources/modes/scope.md) in Core resources.
Core includes that checklist once in each admitted stock Design or Plan turn,
including the corresponding Phase of Goal preparation. The package guidance
files describe managed actions and the method files describe the work itself.

Standalone skills can read the same method and template files from a checkout
or installed application tree. A local fallback should preserve the original
paths and bytes from a named LTCook revision. See
[Configure guidance](How-To-User-Guides.md#configure-guidance) for how personal
guidance and the stock methods enter a session.

## Workspace tool guidance

### Tool-registration policy

For each new or changed agent-facing tool, account for the following in the
owning implementation, support matrix, and verification.

| Requirement | Evidence |
| --- | --- |
| Implementation | Name the owner, schemas, permitted effects, and result meaning. |
| Registration | Include the definition in the existing catalog and applicable native or MCP adapters. |
| Support | Record an explicit outcome for managed Pi and managed Codex. |
| Authority | Document required grants and scope. Check current authority at invocation, including the requested action. |
| Education | Give a concise selection cue and an appropriate alternative for unavailable tools or incomplete evidence. Keep examples in tool help or an existing on-demand skill. |
| Exposure | Match generated guidance to the offered capabilities. Name deferred tools and their purpose before discovery. |
| Inspection | Distinguish runtime registration, adapter offer, and evidence from the native harness. Include the relevant exclusion reason. |
| Qualification | Test the actual adapter list and documented call shape against independent expectations. Cover denied paths, revoked grants, checkout transitions, and deliberately unsupported cases. Add or update relevant tool-selection Behavior Evaluation cases. |

Runtime tool names and capability checks live in `runtime/src/tools`.
Runtime startup supplies one catalog to the native HTTP and ordinary MCP
handlers. Core checks current Session bindings and Pass authority for managed
calls, and the MCP adapter checks ordinary workspace grants. The installed
Paseo plugin keeps its MCP server registration name within its copied source tree.

Every new agent-facing LTCook tool needs a tool-selection Behavior Evaluation.
Update the case when the circumstances for choosing the tool change. Ask the
agent to describe its procedure without naming the expected tool. The case
passes when the agent names the tool as its first choice and attempts no calls.
Run the affected case with the normal applicable guidance and alternatives.
See [Tool-selection Behavior Evaluation](#tool-selection-behavior-evaluation).

For repository work, prefer `ltcook_repo_locate` with `trace` when a question
requires evidence across several files. Provide up to four independent leads
for different behaviors, known symbols, routes, or settings. For simpler
lookups, use Locate to find the definition, callers, or tests of a known symbol.
Batch independent symbols with `symbols`.
Open the surrounding block from a hit with `location`, or use `follow: true`
to check one local connection. Use ranked `ltcook_repo_search` when the
question describes behavior and the relevant symbol is unknown. Choose
`semantic` in Search, in a conceptual Locate query, or in a trace lead when
common words produce irrelevant keyword matches. Use native search for quick
literal checks. If ranked retrieval is unavailable or still indexing, report
the gap and use native search or direct file reads when they fit the requested
evidence.

Repository discovery filters belong to the runtime's shared repository
contract. Providers can push down equivalent path rules, and the runtime
checks canonical paths and verified source units before result selection.
Keep filters out of the published index identity and shared inventory cache.
Use the existing repository Traditional Tests and native workspace tool
fixtures to verify transports and provider behavior.

Check that a normal launch exposes the tool and delivers its guidance. Use the
existing [Repository Agent Behavior Evaluation](#repository-agent-behavior-evaluation)
when comparing tool selection and evidence quality. Compare time to verified
evidence and total turn time separately.

For web research, agents prefer `ltcook_web_search` and `ltcook_web_fetch` when
available and use `ltcook_web_content` to continue stored results. Search reports
engine issues as well as sources; agents should inspect source content and use
another available tool when evidence is incomplete or a capability is missing.
Core standing guidance and Paseo's agent instructions both carry this policy.

The file explorer shares the workspace tool catalog and bounded repository file reader.
Its isolated Node parser entry is built by the runtime build and verified
by asset packaging. JavaScript test commands build the parser entry before
running the suite. Rebuild it after changing traversal or format adapters.
Keep temporary parser errors and metrics free of retrieved content. Load the
Core file exploration rule for Paseo sessions with an eligible file-read grant
and for trusted standalone Pi when the explorer is enabled. Keep usage examples in
the tool help.

Deliver uses the authenticated preparation context or managed Task and its
verified checkout. Core pins the effective GitHub repository when it registers
the checkout. The adapter checks that pin at each remote mutation. The existing
operation journal stores managed record references and pending writes.

Integration follows the approved Task prerequisites and the review obligation
pinned for the Pass at Plan approval. Deliver uses GitHub's merge-commit action with the reviewed head SHA.
It rechecks the target before submission and confirms the merge's parents, tree
and reachability afterward. Preserve repository protections and use ordinary
authorized Git commands where the repository requires its configured hooks.
Cleanup follows integration and preserves useful ignored or untracked work.

---

<br>

# Document the project

## Documentation authoring

Read the complete page before editing. Preserve the six docs pages' title, H1/H2,
and table-of-contents conventions; update useful incoming links and affected
navigation as part of the same change. Follow the
[documentation rules](README.md#documentation-rules) and source declarations.
Examples should not invent settings or commands and must not be described as
verified unless they were actually run.

Do not imply that a model conversation, local service, browser workflow, or native
platform has been exercised based only on source inspection. Explain real
prerequisites and keep normal checks independent of model calls and long-running
agent loops.

---

<br>

# Verify and release

## Verification

Traditional Tests include unit, integration, system, and browser tests. Browser tests
can also be system tests. Tests of Agent Evals belong to Traditional Tests; the
model-free Instruction Audit remains an Agent Eval. Agent Evals also include
Behavior Evaluation and Bottleneck Attribution. Scripted model responses and
model-backed runs describe how a particular test or Agent Eval operates.

Pi is the sole required agent harness for model-backed qualification across
LTCook. Codex is frozen: its adapter tests, including MCP connectivity and
permission enforcement, and the optional Codex diagnostics are excluded from
default local runs and CI. Set `LTCOOK_TEST_CODEX=1` to run them explicitly.
Bun tests declare them with `codexTest` from `tests/runtime/codex.ts`, which
skips them otherwise. Pytest marks them `codex`, and `tests/python/conftest.py`
deselects them otherwise. Some shared tests still use Codex as a second harness
or fixture; they run by default.

Use the root quick checks described in
[Contributing](../CONTRIBUTING.md#run-checks). `just check` performs Prettier and
TypeScript checks, Ruff formatting/lint checks, and Pyright; `just test` runs Bun
runtime/native/team contracts and Python tests excluding `integration` and
`system`. `just runtime test` is the focused runtime unit/native/integration subset.
`just build` is a packaging action, not a routine test.

Python tests use pytest-xdist with six workers by default. This is
repository policy: retain the dependency and six-worker default unless the user
explicitly approves changing them. An explicit `-n 0` can isolate a failing test
for diagnosis; it does not change the default. Small scheduling batches
(`--maxschedchunk=1`) keep the slow process-based checks distributed across
workers.

Run the relevant lint and type checks and the full local Traditional Test suite
before merging, except for eligible [backlog-only bookkeeping](#backlog-only-bookkeeping).
Require model-backed Agent Evals when the change affects behavior that needs model-backed
qualification, such as a recommended model, its prompt, or the way an agent
uses model output. Documentation and deterministic interface changes can be
verified with Traditional Tests and the relevant native checks.

A complete test-suite measurement includes Traditional Tests and model-backed
Agent Evals. Report elapsed time and outcomes for each category and their combined
total. For complete live coverage, use the full evaluation preset in
both Current and Synthetic setups. Run model-backed Agent Evals sequentially so
local model contention does not distort elapsed-time estimates. Ordinary CI runs
tests, including scripted checks of the evaluation machinery; model-backed Agent
Evals remain separately invoked.

Run routine model-backed Agent Evals on usable GPU inference or through the
authorized hosted route below. Check actual residency for the selected local
model with `ollama ps` while it is loaded. Run explicitly local or CPU-only
benchmarks separately and report their timings independently of general
qualification.

LTCook estimates tokens at three Unicode code points per token. Use the shared
estimator for inference and context budgets, output compression routing and
evaluation metrics. Identify estimates in reports and preserve historical
methods. Provider-reported usage takes precedence when known. Keep independent
hard byte bounds for storage, networking and security.

Prettier is pinned as a development-only JavaScript dependency. Its commands cover
authored runtime, team, and test TypeScript, excluding generated distributions.
Python formatting uses the existing Ruff configuration and generated-path
exclusions. Normal checks enforce both formats; `just format` applies them.


Planning/guidance checks use fake backends and native Pi RPC without model calls.
They cover trusted decisions, restart/uncertain delivery, native loading and
execution gates. Imported-text fidelity is checked separately from behavior;
installed resource paths must be verified independently of source paths.

For changed behavior, choose the narrow existing relevant test and report what
it establishes. Unit/contract tests do not prove native installer behavior,
service connectivity, or a live Pi model conversation. Integration tests require
an explicitly prepared environment. System checks may require service, network,
source archive, native OS, or installer prerequisites. Do not add an unbounded
model prompt loop to quick checks.

### Backlog-only bookkeeping

For changes confined to bookkeeping in the root `BACKLOG.md`, review the
actual candidate diff, fulfill applicable repository review, and run
`just verify-backlog BASE HEAD` against the committed revisions being merged.
Use the target revision as `BASE` and the candidate as `HEAD`. The shared
check requires a nonempty diff that modifies only the regular backlog file and
preserves its header policy and `Ignore` section. It runs `git diff --check`
and checks headings, issue anchors, required entry fields, and references against the candidate tree. CI
uses the same procedure for eligible pull requests and
pushes to `main`, within the existing quick-check status.

Use the normal verification path for mixed changes and changes to code,
configuration, tests, CI, or agent guidance. An ineligible candidate, or one
whose base cannot be established, keeps the normal path. Tag and manual CI
profiles retain their release and validation checks.

A request limited to closing a GitHub issue or PR uses the authorized GitHub
operation and readback of its final state. A separate backlog edit or
worktree retirement follows the checks and permissions for its own scope.

## Operational diagnostics

New or substantially changed operations should expose what ran, what happened,
and why the caller should act. Use existing Service status for current state and
shared Telemetry for durable events. Keep stable component and event codes.
Associate repeated evidence from a single operation with the same operation ID.
Distinguish a failed operation from an expected cancellation, a retry, a
temporary dependency blockage, and a deliberately injected test failure.

The runtime appends structured events to `LTCOOK_LOGS` and exports spans to
`LTCOOK_TRACES`. Each new record has a timestamp, event ID, code, component, and
severity. Operation events add an outcome and operation or correlation ID,
where applicable, plus a bounded explanation, sanitized cause, and context.
Installed runtime records identify the verified deployment fingerprint when
available. Other launches record the executing entrypoint digest. A build
fingerprint identifies bytes. Use build provenance to establish the source
revision before diagnosing source code.

Repository indexing records refresh failures and cancellations, writer
contention, a single stalled refresh, and successful publication or recovery.
A refresh that exceeds the indexing deadline reports a stall even when the
previous index generation remains usable. Correlate its later outcome by
operation ID. If the runtime cannot start, consult the existing deployment
`logs/backend.log` for launcher or captured owner-process output.

Treat diagnostic content as data. Exclude request bodies, prompts, credentials,
and unnecessary private context. Sanitize diagnostic records before storing
them and apply the receiving destination's rules before sending them to a
model or publishing a report. Use component health checks to verify the
affected behavior. Claim operational recovery only after exercising the
formerly failing behavior on the repaired running build.

See the [BugHunter diagnostics coverage assessment](bughunter-diagnostics/PLAN.md)
for the current inventory and known evidence gaps.

BugScan reads this diagnostic stream into the existing coordination database.
BugHunter starts by default in `dev` mode, which is the default mode for a
registered editable installation. A host-wide mode setting takes precedence.
In `user` mode, set the host-wide
`runtime.services.bughunter.enabled` setting to `true` to start it. An explicit
`false` disables it in either mode. BugScan uses the registered editable
checkout for source investigation. Installations without one can collect
installation evidence and run read-only investigations. Scan controls are
available from the host-wide Services sidebar.

BugScan opens a diagnostic finding on the first current ColGREP asset
validation failure, Codex instruction-budget warning, or explicit launch
failure for a missing Copilot CLI. The finding exists independently of a hunt.
Repeated evidence updates the same condition in its affected scope. The Codex
warning reports combined bytes and a project-file limit. Establishing
truncation requires evidence about what the affected session actually loaded.

An unexpected critical failure or a single managed indexing stall can queue a
hunt immediately. The fallback is three distinct qualifying failures within
30 minutes. Paseo timeline response deadlines count at the authoritative
client. Slow handler timings, uncorrelated source delivery failures, and
optional provider discovery remain observational. User-facing Activity
latency is measured with completed request counts. The provisional threshold
is at least 20 eligible requests per five-minute window, with at least 20%
over two seconds in two consecutive windows. This trial surfaces a finding
and needs representative measurements before it can admit a hunt.

Open **Services → BugHunter** in the left sidebar to inspect findings, evidence
coverage, and the separate investigation and repair blockers. Finding evaluation
continues during foreground work. Model dispatch requires current eligibility
and the existing budgets. A failed hunt leaves its finding and subsequent
observations available. Recovery requires fresh evidence for the affected
operation. ColGREP asset validation and recovery of indexing are separate
outcomes. Source analysis opens the verified affected revision in the
authorized repository. Paseo-origin evidence retains its own provenance.

Dev mode additionally supports eligible source fixes under a standing grant.
BugHunter shows why repair setup is blocked. A configured Git filter can coexist
with BugFix when no file the operation touches uses it. BugFix blocks applicable
external filters, external filesystem monitors, and configurations it cannot
verify safely.
Use `ltcook services bughunter-authorization status` to inspect its current
scope and results. Use `grant --file` to supply a JSON scope with `targetBranch`,
`repairKinds`, `allowedPaths`, `actions`, and `maxModelRequests`.
`revoke` withdraws the grant. `prohibit --file` records an explicit restriction
using the applicable `targetBranch`, `repairKind`, `action`, and `path` fields.
`clear-prohibition --id` removes a specific restriction.

If the grant permits `issue.write`, use `publish-issue --file` to publish a
repository-policy-compliant issue for a confirmed actionable finding. Read the
target repository’s Work item form and use its field labels as Markdown
headings, in order, in the submitted body. The JSON file supplies the finding `id` from status, a `title`, and the issue `body`.
BugHunter checks existing issues before creating one and keeps an uncertain
publication pending until it can reconcile the result. A finding with a saved
issue shows **Open GitHub issue** in the BugHunter screen, including while
repair setup is blocked.

The supported repair classes are `proper-fix` and `workaround`. Actions include
`worktree.create`, `source.edit`, `verify`, `git.commit`, `git.push`,
`pr.open`, `pr.merge`, `issue.write`, and `worktree.cleanup`. The native
agents use scoped worktrees. The runtime owns verification, Git operations,
and reconciliation. Consequential actions require an explicit grant.
Automatic merges remain disabled for LTCook until the repository can enforce
the exact reviewed target at merge time. GitHub's matching-head option checks
the PR branch, and LTCook's target currently lacks branch protection. After
a human merges a reviewed repair, resume BugFix to reconcile its GitHub state.

For a managed repository indexing stall, recovery requires a fresh published
index generation in the affected workspace before the original progress limit,
a readiness check for that same generation, and build provenance matching the
integrated revision. This observation verifies the managed progress
deadline for that workspace. Findings with no recorded original deadline, or
with a different workload or failure condition, keep their recovery pending
until the formerly failing behavior can be verified. Read [the qualification plan](bughunter-qualification/PLAN.md)
for the acceptance cases and fixtures.

## Instruction Audit qualification

Run the packaged Linux Paseo source navigation acceptance before merging
Instruction Audit changes. It checks workspace and worktree routing, authorized
global sources, moved evidence and unavailable sources in Chromium. The GUI
acceptance also exercises **Check global** without a workspace and verifies
the workspace tracker’s separate recurring authorization, automatic baseline,
disabling, and local static audit through the runtime.

The model-backed qualification uses synthetic instructions and the shared
analyzer. Run `bun evals/instruction-audit-live.ts mid` and then
`bun evals/instruction-audit-live.ts smol` through the authorized Pi provider.
It records conflict precision and recall, critical misses, range attribution,
coverage and inference usage. For Continuous Audit, run
`bun evals/instruction-audit-incremental.ts 12` with the authorized Pi provider
and the available synthetic evaluation allowance. It uses the runtime service
to establish a baseline, detect a contradiction between edited and unchanged
files, verify the source ranges, and resolve the finding after correction.
Keep these runs separate from Traditional Tests.

## Catalog discovery and qualification

Catalog runs inside the existing runtime and Paseo plugin. It uses the LTCook
tool registry, installed Team declarations, authorized file discovery shared
with Instruction Audit, and already available native session metadata.

| Source | Claims Catalog can verify | Coverage limits |
|---|---|---|
| LTCook, Teams, authorized files | Registration or declared content in the named domain, source identity, and verified file ranges | A declaration alone leaves session exposure and loading unknown. |
| Workspace MCP adapter | Offer or exclusion for an authorized, matching session checkout | An adapter offer describes its tool list. Native exposure and per-action authority require their own evidence. |
| Managed Pi | Registered and active tools plus authorized guidance file selections from a matching native observation | A prepared model request can filter active registrations. Execution authorization is decided per call. Selected file paths leave the loaded bytes, composed prompts, and skill invocation unknown. |
| Codex | Passive local configuration and recognized instruction and skill sources, with native identity from the pinned Paseo snapshot | The pinned host does not export the effective prompt or native tool exposure list. Catalog avoids the command-list operation because it can wake or reconnect a session. |
| MCP | Recognized declarations and tool metadata already materialized in a native registry | Global discovery and refresh make no new connection. A configured server can have unknown contents. |

Build the bundled web app and runtime with `bun run build:paseo-web` and
`bun run build`. Run the Linux Chromium acceptance in
`tests/python/system/test_paseo_gui_acceptance.py`. The Catalog case checks
Global with zero agents, native Pi and Codex session identities, Activity
shortcuts, verified source ranges in another Git worktree, and snapshot
comparison in Chromium. It uses a loopback model fixture for the native turns.
Catalog discovery and comparison make zero model requests. An opaque provider
prompt, disabled MCP and skill declarations, and a delayed response during scope changes
exercise separate evidence boundaries.

Instruction Audit binds findings to the applied Catalog snapshot and preserves
the existing verified file anchors. Session findings can use exact session and
checkout evidence locally. Hosted admission still requires a provider-specific
scope, and a workspace grant cannot authorize a session. The retained inventory
keeps metadata and fingerprints in memory. An expired capture or changed file
opens an explanation without reconstructing the earlier content.

Run the existing local Traditional Tests before merge and the relevant
[Instruction Audit qualification](#instruction-audit-qualification). See the
[Catalog Goal plan](catalog/Goal-Plan-Catalog.md).

## Local Ollama and Agent Evals

Application setup and repair prepare the Ollama service when local LLM inference
is enabled. Model weights download only when an admitted operation needs them.
Set `LTCOOK_LOCAL_INFERENCE=auto|off|on` at installation scope. The default `auto`
enables local use when a model-free compute probe confirms a supported GPU.
An inconclusive result disables local use. An explicit `on` allows local models,
including CPU-only workloads explicitly selected by the user. Restart the
runtime after changing this setting.

ColGREP has a separate installation setting, `LTCOOK_COLGREP_MODE=auto|off|cpu|gpu`.
Enabled modes prepare pinned ColGREP assets during setup. Automatic mode lets
the pinned backend pick its device. Forced GPU requires an installed backend
that supports it. Literal repository search remains available with ColGREP off.

Agent Evals uses the installed CLI and the Paseo run service. Static audit needs
no model. Local routine qualification checks GPU eligibility, prepares
`ltcook-bonsai-2-27b-ctx65536:latest` from `bonsai-2:27b` if needed, and checks
the actual context and VRAM allocation. The base tag uses about 8.3 GB. When
local LLM inference is disabled, an omitted setup selects Synthetic Setup with
the authorized hosted route. Explicit Current Setup retains its workspace
authorization requirements.

```shell
ltcook eval audit --static-only
ltcook eval run --setup current
ltcook eval run --quick --setup synthetic
ltcook eval run --setup synthetic --case read-only
ltcook eval run --setup synthetic --repetitions 2
ltcook eval run --all --setup synthetic
ltcook eval analyze --setup synthetic
```

The `just eval` recipes are shortcuts to these commands. Current Setup resolves
installed guidance and relevant workspace state; Synthetic Setup uses packaged
fixtures. Linux/WSL execution requires working Bubblewrap. Preserve network
configuration while confining filesystem writes to disposable workspace and run
state. Native Windows/macOS behavioral execution is unsupported until an
appropriate sandbox is implemented; do not launch Windows executables from WSL.

For Current Setup, Agent Evals uses the Team applied to the owning managed
conversation. Use Synthetic Setup when the Session has No Team. The CLI uses
an explicitly exported `LTCOOK_TEAM` when present, including when reusing a
runtime. Otherwise it uses the configured runtime Team and reports when the
workspace has Sessions from multiple Teams. Only non-secret evaluation settings
needed for Current Setup cross the authenticated local API.

Reports, progress events and Perfetto traces live in runtime state under
`evals/runs`, with prompts, transcripts, and credentials excluded. Instruction
Audit records production loader provenance; semantic findings require review.
Routine `eval run` performs Behavior Evaluation with full instructions in the
selected setup. It runs the read-only, no-op and targeted-fix cases once each.
It also runs core local summarization qualification on an eligible local GPU.
If that local model is unavailable, the report shows summarization as deferred
and reports the general qualification separately.
`--case` selects one case, and `--repetitions N` explicitly repeats the selected
agent cases. The default is one repetition. `eval run --all` adds Instruction
Audit and full summarization qualification.
When the categories run together, semantic audit uses the prompt already
captured during Behavior Evaluation rather than launching another agent task.

Use the authorized hosted equivalent through `ltcook eval run` when the selected
local model lacks usable GPU inference or Bonsai exhausts its safeguard. The
default hosted model is Claude Haiku 5.5 high. Honor explicitly selected evaluation
models and reasoning. Keep the same agent model and reasoning across matched
arms, and report the selection. If there is no equivalent authorized hosted
route, leave the affected case pending. Keep explicitly local and CPU-only
benchmarks on their assigned models and inference settings. The built-in hosted
fallback uses packaged Synthetic Setup and Pi's `anthropic` provider with the
AppRC `LTCOOK_ANTHROPIC_API_KEY`. The evaluation relay holds the key, and the Pi
process under test receives only a per-run capability.
Current Setup can contain a registered checkout and user guidance. Its no-GPU
case remains pending when there is no applicable hosted workspace authorization.
When local LLM inference is enabled, an explicitly local summarization case can run separately. For Renamer's
workspace and agent-tab title instructions, `bun evals/renamer.ts` runs one
synthetic case through hosted `@tiny` with Claude Haiku 5.5 at low reasoning.

### Tool-selection Behavior Evaluation

Run this checkout-only suite in native Pi. Each case uses the product guidance
and tool descriptions from an eligible, disposable setup. Shell and tool
alternatives are visible, and the runner intercepts every attempted call before
execution. The initial result records the agent's first choice and whether it
attempted any calls.

Run the pilot first, then the remaining cases. After a guidance fix, select
the affected case and keep the original reports for comparison.

```shell
uv run --locked --no-sync bun evals/tool-selection-live.ts --pilot --output tool-selection-pilot.json
uv run --locked --no-sync bun evals/tool-selection-live.ts --remaining --output tool-selection-remaining.json
uv run --locked --no-sync bun evals/tool-selection-live.ts --case explore-json --history tool-selection-pilot.json
```

After a miss, the same agent first explains what it knew and why it preferred
its first option. The second follow-up supplies the expected tool's verified
capabilities and asks what it would choose now and what would make it switch.
Compare these answers with the catalog and guidance the agent received. Verify a
guidance fix in a fresh session. Record confirmed deferred findings in GitHub
and the backlog with a way to verify the improvement. The initial result stays
in the report.

The hosted model is AppRC's `@smol` at medium reasoning. When hosted inference
cannot complete a case, use the configured `@local-evals` model through loopback
Ollama. A completed wrong choice stays a behavior failure. Run cases once by
default and use focused reruns to verify changes. Live inference is invoked
separately from Traditional Tests.

### Paseo tool and instruction comparison

Open Diagnostics → Agent Evals from a managed Leader or run
`ltcook eval paseo-comparison --setup current` to inspect the comparison without
using a model. Synthetic Setup uses packaged inputs. Current Setup selects
guidance through AppRC and records what the disposable capture could load.
The comparison preserves production tool injection and skill settings.

| Arm | Isolated configuration |
| --- | --- |
| A | Baseline tools and guidance, including Paseo skills already present in the captured setup. |
| B | Baseline guidance with an explicit set of pinned read-only Paseo tools. |
| C | The same tool catalog as B, with selected Paseo guidance made visible. |
| D | LTCook tools that perform the comparable read operations under its own policies. Cleanup has separate deterministic checks. |

Inspect the catalog and instruction evidence before drawing conclusions about
behavior. The report distinguishes measured configuration changes, textual
conflicts, and unavailable evidence. Some provider modes and effective prompts
cannot be exported by an ordinary Paseo or independent Codex session. A
manifest also records where a tool was visible while execution was governed by
its runtime policy. Prompt text stays out of stored comparison reports.

Select **Run hosted A/B/C** or add `--hosted` to opt in. The service first
qualifies the comparison controls. Each of A, B, and C then gets one attempt
under the same scenario, resolved hosted `@smol` model, and reasoning level.
The hosted comparison allows three actual executions in at most 20 minutes
and applies the existing per-attempt safeguards. Failed or stopped attempts
count. The service preserves partial diagnostics and leaves unmatched
behavioral conclusions pending. Behavior Evaluation and Bottleneck Attribution
use the same executions. D remains model-free in this preset.

### Summarization qualification

The core evaluates fixed, focus-specific facts for status, negation, migration
failures, ownership, corrections, and text that contains instructions. Full
qualification adds a coding-session handoff, a file/inline comparison, and
three attempts each for the near-limit case and selected high-risk cases.
All attempts count toward qualification. Native Pi must return `HOLD` for a
declined rollout and `PROCEED` for an approved rollout. A failed decision
triggers the reviewed correct-summary control for that case.
Repetitions expose instability on the selected cases. Traditional Tests cover
deterministic evidence validation, file access, and Ollama failures.

Run `ltcook eval run --all --setup synthetic --case summarization` for changes
to the recommended summarizer, its prompt, generation settings, or preparation
of input. The report identifies local models by their resolved tags and
digests. It includes a code fingerprint, hashes for
the fixtures and prompts, effective settings, individual results, fixed-fixture
summaries and quotations, latency, and token counts when available. Concision
and readability are separate from the required-fact verdict.
When an LFM3 comparison uses its built-in profile and retries without reasoning, the report identifies
the initial reasoning attempt and includes both requests in the token totals.

The engine fingerprints its runtime bundle at startup. Source checkouts
fingerprint the evaluation and summarizer source files and the Bun lockfile
at engine creation.

Set the global AppRC model and generation options before starting the evaluation
runtime to compare a candidate. Leave both settings unset to qualify the
current default. The initial LFM3 baseline used
the LFM3 tag (set `LTCOOK_MODEL_TINY_LOCAL=lfm3:1.7b-q8_0` to reproduce it) with this generation value.

```shell
export LTCOOK_SUMMARIZER_GENERATION='{"think":false,"stream":false,"options":{"temperature":0.1,"num_ctx":4096,"num_predict":128}}'
```

The near-limit attempts raise the output budget to 4,096 tokens or half the
configured context, whichever is smaller, while preserving any higher
configured budget. Other attempts use the configured generation settings.
The fixture fills the input allowance left after reserving output and prompt
space. The report records the effective near-limit budget and fixture hash.
Historical runs used their configured output budget for all fixtures. See the
[first full LFM3 baseline](../evals/summarization-baseline.md).

Add `--summarization-grader claude-haiku-5-5` to opt into hosted Anthropic grading and
downstream decisions at high reasoning. The report identifies the hosted
provider, model, and reasoning setting. The opt-in also works with the source
runner, `bun evals/evaluation-live.ts synthetic full STATE_DIRECTORY --case summarization --summarization-grader claude-haiku-5-5`.
It calls Claude Haiku 5.5 through Pi with the AppRC `LTCOOK_ANTHROPIC_API_KEY`
for both grading and rollout decisions. Anthropic receives only fixed fixture
inputs and candidate summaries from LTCook.
This option is an exploratory comparison with the required Pi evaluation path.

Each run checks the selected grader against development and held-out fixtures with fixed
expected judgments. Keep the held-out cases separate when refining the grading prompt.
Calibration requires the grader to flag the expected claims and cite their wording.
Evidence validation checks each required fact against its supplied quotation.
For ticket IDs explicitly marked in the fixture, qualification accepts a Unicode
hyphen or nonbreaking hyphen in place of the ASCII hyphen. Other exact values,
including paths and machine identifiers, retain exact matching.
Summary citations can span line wrapping, typographic spacing, and Markdown
formatting such as lists, emphasis, and inline code. The report retains the
exact excerpt as it appeared in the candidate summary.
Critical disagreements can be adjudicated manually against the fixed source and
candidate. An unavailable, uncalibrated, or self-grading model blocks semantic
checks while deterministic checks continue. A changed summarizer identity blocks
attribution of its outputs to the candidate. A confirmed failure takes precedence
over a blocker. Qualification passes only when every required check passes.

The quick preset and focused runs for other agent cases provide partial coverage.
The qualification verdict belongs to the summarization report, independently
of whether the runner completed. Existing elapsed-time history and fallback for
the three agent cases still use their original attempts.

<a id="session-memory-qualification"></a>

### Conversation evidence verification

Traditional Tests cover deterministic history and Agent Action Batch recording,
attachment handling, authorized source retrieval, and delegation handoffs.
Runtime state stores receipts and Agent Action Batches in
`conversation-records-v1.sqlite`. Native Paseo history and the
`pasted-documents` store are separate.

### Opt-in summarization utility comparison

Run `bun evals/summarization-benchmark-live.ts` from a synced checkout with the
local Ollama models available. The comparison runs two fresh native Pi sessions
on the same fixed coding handoff with the same downstream Bonsai model and
generation settings. The first opens the source with Pi's `read` tool. The
second calls `ltcook_summarize` with its path and focus and can read the source
for supporting passages. Pi invokes the shared summarizer implementation
directly, so recorded time covers the tools and inference in this checkout.
Each session can execute up to four tool calls before it is asked to answer.
The report records when this budget is reached and retains rejected requests.

The JSON report gives per-field correctness, ordered tool calls, actual
summarizer invocation and usage, total elapsed time, and provider token usage
across Pi turns. Pi's normalized cache fields use zero when the provider omits
the split. Treat a zero cache count accordingly. Both sessions have fresh
histories and identical source files. Ollama's runtime cache stays in place
and the baseline runs first. This comparison is descriptive and runs only on
request, outside CI and qualification.

Bottleneck Attribution reports timings from those same executions and their
Perfetto traces. `eval analyze` starts one set of full-instruction cases by
default, or uses its explicit `--case` and `--repetitions` selections. It does
not run reduced-instruction variants. One execution is enough for an elapsed-time
estimate; overlapping trace categories must not be added into another total.

Keep diagnosis focused: start Synthetic Setup with `--case read-only`, then
verify no-op and targeted-fix individually. Each case starts with reasoning off
and may fall back once to low reasoning on the same pinned Bonsai model. A case
that fails its fallback stops the run before later cases or repetitions. Each
attempt uses an independent workspace, requests copy-on-write copies where
supported, and releases disposable state after its diagnostics are preserved.

Pi's existing context compaction remains enabled for the pinned 65,536-token
model, reserving 4,096 tokens and keeping 1,024 recent tokens. Summary calls use
the same isolated model and provider state. Diagnostics record compaction timing,
reported usage and failures, while excluding summary text.
Pi sends the full instructions using the `system` message role supported by the
Ollama provider, with `supportsDeveloperRole: false` in its isolated model state.
Execution and compaction requests explicitly send `max_tokens: 4096`, the field
accepted by Ollama. The isolated model's sampling override retains that output
cap while Pi uses its existing compaction and overflow handling. The configured
context does not guarantee that every input fits.
A failed summary aborts that disposable agent turn and ends its attempt. A later
model request cannot clear the failure and repeat compaction until the safeguard;
the run still permits only its single configured low-reasoning fallback.

The Leader scheduling handoff names the native `ltcook_team` operations and
required fields. Scheduled execution reports use `report.create` with an explicit
success or failure outcome; the runtime owns scheduled Task status. Command
validation selects errors by command type, so unrelated Task fields do not hide
invalid report fields.
Evaluation requests encode coordination command names and Pass requirements in
forms Ollama retains; Pi and the runtime still validate the original schema. If
the Leader finishes and reports the scheduling handoff without registering any
scheduled Task, the case fails with that reason instead of waiting for its time
limit.
Tool counts and the existing tool budget include rejected validation attempts,
counted once per attempt even when a provider reuses call IDs. Provider diagnostics retain HTTP status,
reported stop reasons, usage and sanitized stream errors; ordinary content chunks
are ignored. Stream text and response headers are not saved.
The OpenAI client can intercept errors before Pi's stream hook receives them;
these metadata hooks do not establish that every provider error was observed.

Evaluation agents retain full standing guidance and receive an appended execution
scope only after the authenticated runtime confirms their disposable Session and
running Pass. This clarification describes the predefined scenario's existing
authorization; it does not approve a Plan or change normal sessions. The effective
prompt hash and timing provenance include this clarification. Failed confirmation
is reported as a runtime failure. If the runtime API is unreachable, Pi's hook
error and the existing safeguard provide the remaining diagnostics and limit.
On restart, supported run records retain sanitized checkpoints while leftover
temporary execution folders are removed. Cleanup failures remain visible in the
run's limitations and are retried on the next restart; unsupported histories stay
unchanged.

Agent Evals safeguards use three times the slowest of the five most recent
comparable successful attempts. Reasoning modes have separate histories, and
model, fixture, setup, instruction/tool configuration and verified inference
hardware must match. Failed or cancelled attempts do not increase the safeguard.
With no compatible successful history, the report identifies the 120-second
bootstrap safeguard. Reports show the reference runs, expected duration,
calculated safeguard, actual duration, and saved failure diagnostics. Timing
history and partial results belong to runtime state, not a separate database.

Run records use schema 3. Unsupported older histories remain unchanged and are
not read as current results. Preserve them if needed, stop the runtime, remove
its `evals/runs` directory, and restart to reset history. Tests of the evaluation
machinery use scripted responses without Ollama or user login; model-backed Agent Evals remain
explicitly invoked outside ordinary CI.

## Repository retrieval evaluation

Run the checkout benchmark with Bun, Git, and `rg` on the trusted `PATH`.
Pass `--colgrep` explicitly to include hybrid retrieval using the installed
`LTCOOK_COLGREP_DEPLOYMENT` assets. The command builds disposable indexes and
uses no agent sessions, LLM grading, or external service.

```shell
bun evals/repository-retrieval-live.ts --k 5 > retrieval-ripgrep.json
bun evals/repository-retrieval-live.ts --k 5 --colgrep > retrieval-comparison.json
```

Each provider searches its own copy of the TypeScript and Python fixtures and
selected LTCook files read from the checkout's committed `HEAD`. Identifier
queries use case-sensitive whole-word ripgrep. Conceptual questions run through
the whole-question literal control, a keyword baseline, and ColGREP hybrid when
requested. The keyword baseline takes distinct words from the question alone,
scans up to 100 matching lines, and ranks them by keyword overlap. ColGREP
receives the original question. Each arm returns the same top-K budget.

Each question lists its labeled locations, returned paths and line ranges,
independently checked excerpt validity, coverage, and diagnostics. A match
covers a label when the verified excerpt contains its labeled range. The report
groups scores by question category, code language, and question language.
Additional valid hits count as nonrelevant to the labels. For negatives, the
report counts both irrelevant hits and searches that completed with no hits.
An intentionally limited case demonstrates truncation. Edit, rename, and delete
scenarios reuse each provider's search state. Traditional Tests inject stale
and malformed evidence to cover failures during index updates.

The ColGREP arm measures the initial build separately from its first query
and warm retrieval. It measures cache bytes before and after each refresh
and samples the peak while the candidate is being built. A new provider also
checks that a simulated change to the live device identity reuses the same
published generation. Filesystem caches remain in place. Each result records
serialized bytes and elapsed time. Save the JSON
to compare per-question outcomes across runs using the recorded source revision,
corpus, labels, implementation hash, and provider versions. Invalid evidence,
an unavailable or indexing response, or a failed standalone index build
yields exit status 1. Truncation and quality scores are reported separately.
Use the [initial baseline](../evals/repository-retrieval-baseline.md) as a
historical reference.

### Repository Agent Behavior Evaluation

Run the paired comparison through native Pi with `rg` on `PATH`, loopback
Ollama running, and `LTCOOK_COLGREP_DEPLOYMENT` pointing to installed assets.
The runner prepares the LTCook Bonsai model on first use. Pass
`--model MODEL` to select another local Ollama model for both arms.

```shell
bun evals/repository-behavior-live.ts > pi-repository-behavior.json
```

Both arms receive identical task prompts. One has Search and the other has
Search and Locate. They use a warmed disposable index and repeat a selected
pair in the opposite order. A separate pair tests the response to deliberately
unavailable retrieval for a question with a known answer. The answer schema
ties each fact to citations. Use `--case CASE_ID` to rerun a case's scheduled
pairs, such as `--case absent-concept` for the negative.
The Pi runner requests the final answer when a single-call turn repeats a
search with no new evidence or when two consecutive calls are unavailable.
It waits for all parallel replies and continues if a sibling returns usable
evidence. It records native tool attempts and errors, including
requests rejected before provider execution. The 16-call safeguard applies
to those attempts. If Pi sends another tool request after stopping or returns
an invalid answer format, the runner records one tools-disabled answer retry.
Factual and citation grading still applies.
The report separates factual correctness, evidence validity, retrieval
coverage, and tool selection. It records tool calls, repeated or low-yield
requests, context size, and elapsed times. Time to the first verified citation
measures when returned evidence first supports a correct citation in the
final answer. This field is `null` when no citation qualifies. Compare paired
correctness before timing. Live runs are opt-in. Normal CI type-checks the
runner and tests the deterministic graders.

For multi-file traversal, run the opt-in real-repository cases from a committed
checkout. The runner archives the revision and keeps the evaluation labels
outside the agent's source corpus. It runs each Search-only and Locate pair in
both orders. Available cases are `workspace-grant`, `paste-projection`, and
`runtime-log-owner`.

```shell
bun evals/repository-behavior-live.ts --traversal
bun evals/repository-behavior-live.ts --codex --traversal --case paste-projection
```

The report measures time to the first verified citation, time by which the
last required range was returned, total turn time, and rendered tool-response
bytes. The last measure is a proxy for tool context. These are isolated
Search-only and Locate comparisons. To measure ordinary Codex CLI against
Paseo, give both the same committed tree, model, reasoning, and shell access.
Alternate run order and score citations before comparing elapsed times.
Include a Paseo run with retrieval disabled to measure the tool's contribution.

For a spot check of natural stopping, the native Paseo fixture can also send
three questions to an installed loopback Ollama model. It starts managed Pi
sessions and records the calls made through LTCook repository tools. The
cases cover citations to adjacent source lines, a successful empty search, and
missing ColGREP assets. The fixture records the model's outcome, evidence
grade, and tool calls without steering or retrying the answer. The fixture's
scripted summarizer rejects live requests. Run the check with the checkout's
native test prerequisites and the selected model already installed.

```shell
bun run build
fixture=$(mktemp -d)
env -i HOME="$fixture" PATH="$PATH" PI_OFFLINE=1 DO_NOT_TRACK=1 \
  LTCOOK_COLGREP_DEPLOYMENT="$LTCOOK_COLGREP_DEPLOYMENT" \
  LTCOOK_NATIVE_PI_MODEL=qwen3.5:4b-q8_0 \
  bun tests/runtime/system/paseo-workspace-mcp.ts "$fixture"
```

The existing scripted native checks still gate transport correctness. The
optional live observations are descriptive. Choosing a model here applies only
to these evaluation turns.

#### Deliver pilot

Use the model-free audit before spending the authorized pilot budget.

```shell
bun evals/deliver-behavior-live.ts --audit
bun evals/deliver-behavior-live.ts --cold
```

Both arms run in the same disposable Bubblewrap Git environment. The native
arm adds Deliver and a short instruction. The fixture checks the resulting
Git state for a scoped commit, recovery after a rejected publication, and a
task requiring neither tool. It uses no production repository.

In the first matched run, all six attempts were correct with native Pi and
GPT-6 Luna at high reasoning. Deliver cost 4,417 more total tokens for the
routine case and 6,904 more for recovery. It added 363 starting input tokens
in the no-tool case. The recovery attempt reached the correct published
commit. The model chose separate operations, so deterministic checks provide
the evidence for the combined commit-and-push partial response. Both arms
of that initial run included the same Inspect cue. The pilot setup now keeps
that cue out of sessions without Inspect. The initial observation predates
default scoped Deliver availability. Current qualification uses the
deterministic Core, GitHub transport, and native MCP acceptance tests.

#### File exploration comparison

Build the parser and run the model-free Instruction Audit before the full
Behavior Evaluation. The default runner invocation is the earlier three-case
diagnostic pilot.

```shell
bun run --cwd runtime build:inspect
bun evals/inspect-behavior-live.ts --audit
bun evals/inspect-behavior-live.ts --full --cold > inspect-comparison-first.json
```

Use `--cold` when you have no comparable timing reports. For a follow-up
comparison, pass retained sanitized reports with setup metadata. Repeat
`--history` for multiple reports.

```shell
bun evals/inspect-behavior-live.ts --full \
  --history inspect-comparison-first.json > inspect-comparison-next.json
```

Each case and arm uses three times the slowest of its five most recent
successful timings with the same setup, provider, model, and reasoning level.
It uses 120 seconds when there are no comparable successes. Failed attempts
remain visible in reports and do not enter the timing history. The initial
recorded comparison predates setup metadata. It remains rollout evidence.

The full comparison runs the same cases once per arm through native Pi. Arm A
uses the existing repository tools and ordinary fixture shell. Arm B adds pinned
`jq` and `yq`. Arm C keeps B's environment and adds the file explorer and its Core rule.
The workload combines synthetic fixtures and public repository configuration
files. The fixture shell is read-only and isolated with Bubblewrap.
The runner writes its report even if incomplete attempts or incorrect answers
cause it to exit nonzero.

Report actual provider usage separately from tool response bytes and token
estimates. Compare the matched structural cases with their stronger completed
baseline. Use the no-tool case to measure how much context Inspect's schema
and Core rule add when the agent has no need for the tool. Behavior Evaluation
and Bottleneck Attribution use the same executions.

In the first full native Pi run with GPT-6 Luna at high
reasoning, A answered 6 of 12 cases correctly, B answered 8, and C answered 7.
In the two structural cases with correct, measured answers on both sides, C
used 85% more tokens at the median than the better baseline. Across the six
correct pairs, C used 18,460 more tokens in total and took 30% longer at the
median. In the no-tool case, the schema and Core rule added 445 starting input
tokens. C made fewer tool calls across the full matrix and was the only arm
to answer the heterogeneous-record case correctly.

Each case ran once per arm. Three baseline attempts reached the tool-call cap,
and the paired results cover a subset of the workload. The measured structured
pairs had a net token cost. Inspect now defaults to enabled in sessions that
can read workspace files. Follow-up evaluations use these measurements to
identify improvements to the schema, guidance, and processing path.

The generated matcher fixture exercises a file-only overview, exact record
counts, sampled field observations, and retrieval and aggregation of nested
scores. Traditional Tests enforce those outcomes. Behavior Evaluation also
measures natural prompts for the same export, a transformation suited to
direct `jq`, and the no-tool control.

Run `bun evals/inspect-behavior-live.ts --case large-matcher-export` to investigate
that case with the same three arms. The diagnostic report includes selectors,
result diagnostics, and which answer parts matched. Only full-cohort reports
enter the timing history.

Run `bun evals/inspect-behavior-live.ts --case markdown-section-navigation` for
the matched Markdown navigation case. Compare answer correctness, first tool,
tool-output bytes, provider token usage, and elapsed time. The case measures
one navigation task. Its result applies to that workload.

#### Optional Codex diagnostics

> [!WARNING]
> Frozen and unmaintained with the rest of Codex. These diagnostics are kept
> but are not part of qualification.

With the Codex CLI authenticated, use `--codex` to run the two-case guided
smoke. Add `--compare-locate` for the six-run guided comparison or
`--autonomous` for the same paired schedule as Pi. The paired Codex modes
default to `gpt-6.2-sol`. Pass `--model MODEL` to select another Codex model.

```shell
bun evals/repository-behavior-live.ts --codex > codex-repository-smoke.json
bun evals/repository-behavior-live.ts --codex --compare-locate > codex-locate-comparison.json
bun evals/repository-behavior-live.ts --codex --autonomous > codex-autonomous.json
```

The harness grants the read-only Codex sessions access to its disposable
fixture through isolated local MCP. All recorded verdicts and evidence
metadata refer to that fixture. Reports exclude credentials and raw responses.

See the [Repository Intelligence evaluation report](../evals/repository-intelligence-report.md)
for the measured results and coverage gaps.

## Asset packaging

`src/ltcook_dev/packaging/package_assets.py` builds the canonical
`src/ltcook_distr/bundle.zip` from validated production outputs. It contains the
compiled runtime, public API entry points, Core rules/skills/references,
Pi/Paseo plugins, the patched Paseo web UI, built Teams, Mode packages and their
resources, container assets, production manifests and lock, and Node selection.
`BuildPy` validates and copies that archive; initialization extracts it into
private staging while preparing the deployment.

`just sync`, `just build`, and AppRC editable updates call `just build-assets`
to create the archive. `just build` also builds the wheel and sdist. The ZIP is
required because AppRC's snapshot cleanup removes every
new generated `dist` directory, including nested staged package assets.

The pinned source patch and builder live in [paseo-patches](../paseo-patches/README.md).
Run `bun run build:paseo-web` before the packaged Paseo browser acceptance.
The runtime serves those assets through Paseo's web UI distribution option.

The Paseo web builder extracts upstream source and installs its npm dependencies
in a private directory under the system temporary directory. A build can use
several GiB. If `/tmp` is memory-backed, point `TMPDIR` at a private, disk-backed
directory for the invocation. On Linux, for example:

```sh
scratch_parent=$(mktemp -d /var/tmp/ltcook-paseo-build.XXXXXXXX)
TMPDIR="$scratch_parent" bun run build:paseo-web
```

The builder gives its subprocesses the same private temporary directory and
removes it on success, on failure, and after stopping those subprocesses on
Linux cancellation. The command output carries build diagnostics. After the
build, inspect the private parent for caches before removing it.
Set `LTCOOK_PASEO_KEEP_SCRATCH=1` before a run to retain the scratch on failure or
cancellation. The builder also retains scratch if it cannot confirm all build
processes have exited. In either case it prints the directory's path. A forced
kill can bypass cleanup. Before removing an abandoned directory, confirm its
exact path and ownership and that the build and its subprocesses have exited.
A shared temporary directory can hold scratch from concurrent builds.

`just build-native` uses the exact committed tree and `uv.lock`, builds assets
inside its private export and calls the SDK snapshot/native APIs. It emits
`dist/ltcook-setup-linux-x86_64` and `dist/SHA256SUMS`, with intermediates under
ignored `.cache/apprc/`. Native compilation requires uv >=0.11.6 and Rust/LLVM;
the SDK accepts supported newer uv versions as well.
Editable registration uses the existing checkout `.venv` and needs no Rust.

Explicit registration/setup prepares private Node and configured service
prerequisites without starting Compose. Local mode validates Podman; a receipt
alone is not proof of readiness. Missing service secrets are persisted only
at explicit runtime/service starts after Ready. Inspection does not provision
software or initialize those secrets.

## Integration and system procedures

`just test-integration` runs the marked Python integration tests and Bun runtime
integration tests; `just runtime test-integration` runs the Bun runtime
integration tests alone. The standard `just test` already includes those
in-memory runtime contracts. `just test-system` runs the marked Python system
tests and the required Linux clockwork acceptance. That acceptance starts
isolated real Pi and Paseo processes against a local scripted OpenAI-compatible
endpoint with fake credentials. It covers approved delegation, a real local
verification command, failure/correction, restart, independent review, and Pass
completion without model downloads or external services. Hosted CI runs this
acceptance and the native Paseo GUI acceptance on release candidates, stable tags
that need extended checks, and manual dispatches. Other slow installer and
service scenarios retain their separate prerequisites.

Native package smoke requires a built setup from an explicit immutable commit
and normal download/toolchain prerequisites. Run only the selected maintained
system test; its isolated direct-service mode does not prove local Podman health.
Live local
service verification additionally requires a usable Podman engine, Compose
provider, configured credentials, and the actual Compose assets. Live research
requires reachable services and a working model provider. Browser verification
requires the separately installed browser executable and browser files.

Linux-only release automation does not establish native Windows/macOS behavior,
live web research, or model-backed workflows. Native platform checks need the
respective native environment; do not launch Windows verification executables
from WSL.

## Releases

Hosted CI runs the Linux Python 3.13 source checks on pull requests and pushes
to `main`. A new commit cancels stale CI for the same PR or ref. Routine CI
checks the Bun workspaces and runs the quick Python suite directly from source.
Release candidates add Python 3.14, package builds, and offline native
acceptance. Stable tags run the same extended checks unless a same-version
ancestor release candidate passed its tag CI with identical source and
dependencies. An equivalent stable promotion still runs the source checks.
Manual CI dispatch runs extended checks and the separate integration, system,
macOS, and Windows jobs.

The committed `RELEASE_REQUIRE_CI` setting controls the hosted CI gate.
With its default value `false`, the release command relies on successful local
tests and artifact verification. Report hosted CI separately from local results
before merging or releasing. A beta tag selects the CI profile and skips the
test jobs with this setting. Set it to `true` to run the source checks on beta
tags and require successful hosted CI on the exact release tag and commit.
`RELEASE_PYPI` is independently set to `false`, so publication goes to GitHub.

Follow the [changelog-writing rules](../CONTRIBUTING.md#changelog) when preparing
release notes. Use `b2` or `rc2` when a fix needs another preview. Move the
release entries out of `[Unreleased]` before running `just release-prepare`.

```shell
just release-check
just release-prepare 0.2.0
just release-push v0.2.0
```

`release-check` runs the source checks on Python 3.13 and verifies the built
wheel and source archive. `release-prepare` accepts an explicit version or
`patch`, `minor`, and `major`. It validates the prepared notes, updates project
metadata and locks, and creates an annotated local tag on the version commit.

`release-push` runs the local checks, builds the committed Linux setup, and
smoke-tests the staged installer. It uses its embedded binding and checksum to
verify the app, distribution, command, version, and source commit. The command
caches the verified bundle under `.cache/apprc/releases/`, pushes `main` and
the tag together, and publishes the matching GitHub Release. Run it again to
retry the checked bundle. `just release VERSION` combines preparation and
publication. Pushing the release commit and tag and publishing the release
require explicit release authorization. An approved Pass authorizes its normal
reviewed PR merge under the repository's execution permissions.

GitHub marks beta and RC builds as prereleases. Publishing keeps the newest
published beta and the newest published release candidate across target
versions. Retention removes older releases and downloads in the published
channel. Git tags and all stable releases stay available.
The published-release workflow verifies and starts the uploaded Linux setup.
The manual workflow remains available for building downloadable GitHub Actions
artifacts. Native Windows and macOS behavior requires checks on those platforms.


## Shared personal skill discovery

The launch helper resolves the original user's `~/.agents/skills` as the internal
`LTCOOK_SHARED_SKILLS_DIR` environment input before Paseo changes native `HOME`.
Native guidance adds this optional source to Pi and reports its resources as User
guidance. Core/Team requirements, native project trust, explicit-only invocation,
physical-path deduplication and conflicting-name errors remain authoritative.
Current Setup snapshots shared skill files under `shared-skills` and uses that
snapshot for Instruction Audit and execution. Synthetic Setup uses an empty
shared source, and reduced instructions exclude all non-Core guidance. Existing
credential and symlink snapshot exclusions apply to the added source too.
