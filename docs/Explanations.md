# Explanations

[Documentation](README.md) · [How-to user guides](How-To-User-Guides.md) · [References](References.md) · [Examples](EXAMPLES.md) · [Development](Development.md)

- [Application and settings](#application-and-settings)
  - [Command-line application](#command-line-application)
  - [AppRC](#apprc)
  - [Config sections](#config-sections)
  - [ResolvedConfig](#resolvedconfig)
- [Files and paths](#files-and-paths)
  - [Configuration files](#configuration-files)
  - [Filesystem capabilities](#filesystem-capabilities)
- [Tools and package structure](#tools-and-package-structure)
  - [Configuration tools](#configuration-tools)
  - [Config bundle](#config-bundle)
  - [Package layout and dependencies](#package-layout-and-dependencies)
- [Agent runtime](#agent-runtime)
  - [Pi and Paseo](#pi-and-paseo)
    - [LTCook and Paseo ownership](#ltcook-and-paseo-ownership)
  - [Pi authentication](#pi-authentication)
  - [Domain terminology](#domain-terminology)
    - [Paseo and AppRC terminology](#paseo-and-apprc-terminology)
  - [Interchangeable teams](#interchangeable-teams)
  - [Guidance and planning](#guidance-and-planning)
    - [Instruction sources in Codex and Pi](#instruction-sources-in-codex-and-pi)
  - [Session Memory and conversation evidence](#session-memory-and-conversation-evidence)
  - [Coordination and recovery](#coordination-and-recovery)
  - [Workspace Organizer](#workspace-organizer)
  - [Web services and diagnostics](#web-services-and-diagnostics)

This page explains LTCook's configuration boundary and its native agent runtime.
Python resolves settings and launches components; TypeScript owns coordination.

<br>

# Application and settings

## Command-line application

The command-line application is the Typer `app` in
[`cli/app.py`](../src/ltcook/cli/app.py). Both the console script and
`python -m ltcook` run this object. AppRC mounts configuration and
installation-management commands in its Maintenance help panel. Installation
inspection, repair and uninstall preview remain available without starting
agents or the web-service stack.

The optional `launcher` uses one Textual event loop for management and the
installed application's command. It captures layout, workspace, dotenv, and
environment controls from the initiating CLI context. Application startup and
uninstall remain separate actions; the launcher does not recreate environments
or run business setup merely to show management.

## AppRC

`APP_RC` in [`config/app.py`](../src/ltcook/config/app.py) is the shared
`rc.AppRC` declaration. It identifies the application, independently enables
config and appdata paths, and optionally declares saved user dotenv support.
Installation state is recorded separately from these application resources.
The declaration enables only the capabilities the application uses; an
installation receipt cannot enable an undeclared path.

## Config sections

Config sections group settings by component and environment prefix. The
[`LtcookConfig`](../src/ltcook/config/bundle.py) exposes `app`, `runtime`,
`paseo`, `pi`, `workspace_organizer`, `renamer`, provider sections
(`anthropic`, `openai`, `google`, `openrouter`),
`context7`, `agent_browser`, and web-service sections (`web`, `searxng`,
`crawl4ai`, `podman`, `container`, `playwright`). The native environment names
remain those declared by each field; for example, `LtcookConfig` exposes
`config.crawl4ai.api_token` for `CRAWL4AI_API_TOKEN`, while the AppRC manager path
for that setting is `web.crawl4ai.api_token`.
TypeScript consumes the resolved startup configuration; it does not maintain a
second set of configuration defaults.

Field `title`, `explanation_short`, and `explanation_long` are reused by the
config editor. Use `secret=True` for redacted display of sensitive values; this
flag does not encrypt stored values.

## ResolvedConfig

A `ResolvedConfig` contains the values read for one invocation. The mounted CLI
calls `APP_RC.resolve()` and stores the result as `state.resolved`.
`resolved.build(LtcookConfig)` converts those inputs into the application's
[config bundle](#config-bundle).

Each result retains the values it read; a later environment change does not
mutate an earlier result or `os.environ`. A workspace-bound agent receives a
fresh resolution for its own repository, not the root workspace's settings
relabelled as shell exports. Deliberate shell exports still take precedence.
The [application-code guide](How-To-User-Guides.md#use-settings-in-application-code)
shows how to construct settings explicitly outside the CLI.

Server startup and native authentication explicitly use global inspection through
`ConfigManager.inspect(include_workspace=False)`, so a selected registry entry
cannot silently choose a project. Opening an existing project path uses normal
workspace resolution when its AppRC marker exists, otherwise global settings.
The project root remains the agents' working directory in either case.

<br>

# Files and paths

## Configuration files

Configuration layers include Python and packaged defaults, AppRC's saved user
and secret env files, optional initialized workspace settings and secrets,
explicit dotenv files, and the captured process environment. Project settings
can override user defaults; shell exports retain normal final precedence.
LTCook does not take ownership of arbitrary `.env` files or require a marker
merely to launch. Native application resource paths do not depend on project
registration.

`PASEO_HOME` must resolve inside the current deployment and outside its
immutable `<deployment>/app` tree; `PI_CODING_AGENT_DIR` must resolve inside
the deployment. An invalid path is rejected with its variable name. The Node
host is the sole writer of `<PASEO_HOME>/config.json`; it uses the final
AppRC-resolved `PASEO_HOME`, even when `LTCOOK_JS_ROOT` points to source.
Python's `write-native-config` command writes the private `models.json` and
`web-search.json` inside `PI_CODING_AGENT_DIR`. Native startup and web-tool
bootstrap use the same Python writer.

The mutable Paseo home defaults to `<LTCOOK_DEPLOYMENT_DIR>/paseo`, outside the
replaceable `<LTCOOK_DEPLOYMENT_DIR>/app` bundle. Pi homes default to
`<LTCOOK_DEPLOYMENT_DIR>/workspaces/<workspace-id>/pi`. Secret fields are
redacted in diagnostics; raw component environment mappings are launch inputs,
not material to print in logs or the status panel.

OpenAI authorization comes from the existing Codex sign-in. For other providers,
`runtime.pi_auth_dir` (`LTCOOK_PI_AUTH_DIR`) defaults to native Pi's
`~/.pi/agent`. Project runtimes share that directory's `auth.json` through
Pi's SDK. Workspace models, settings, and conversations stay project-local.

## Filesystem capabilities

AppRC declares config, appdata, cache, and state independently. Each enabled
resource has one captured absolute path in the installation placement; disabled
resources remain absent. A native layout uses platform locations. A
single-root layout uses `config/`, `appdata/`, `cache/`, and `state/` beneath
one absolute root. Reinstallation reuses recorded paths unless an explicit
layout override is supplied.

The fixed native `installation/` directory is separate from appdata and is
never a purgeable capability. It contains the authoritative installation
record and saved management support required for repair and recovery.

<br>

# Tools and package structure

## Configuration tools

`APP_RC.manage()` returns a `ConfigManager` that initializes declared files,
inspects settings, and plans edits. It provides the same operations to Python
code and the interactive interfaces. Creating a manager does not write.

The `config` group is mounted by AppRC. `config doctor` reports missing values
and source problems, `config set` saves a scoped override, and `config edit` opens
the Textual configuration editor. The
[editing guide](How-To-User-Guides.md#initialize-saved-preferences) shows how to
initialize and save settings.

The editor displays effective values and contributing layers. It can edit saved
user or workspace overrides, but it does not rewrite packaged defaults or the
parent shell's environment. Opening it writes nothing; setup and save are
explicit actions.

## Config bundle

A config bundle is a dataclass containing the registered config sections. The
[`LtcookConfig`](../src/ltcook/config/bundle.py) keeps those sections together
while preserving their separate declarations and paths. Typed bundle fields
include `config.runtime.api_token`, `config.crawl4ai.api_token`, and
`config.searxng.secret`. The corresponding AppRC setting paths are
`runtime.api_token`, `web.crawl4ai.api_token`, and `web.searxng.secret`.
For a programmatic user-scoped secret write, call
`manager.plan_update(ENV_NAME, value, scope='user')` with
`LTCOOK_API_TOKEN`, `CRAWL4AI_API_TOKEN`, or `SEARXNG_SECRET`, then save the
plan with `manager.apply_edit(plan)`. Update keys are environment names, not
dotted paths.

`@APP_RC.bundle` registers the dataclass. `resolved.build(LtcookConfig)`
constructs its section factories from the same `ResolvedConfig`. The
[settings example](EXAMPLES.md#resolve-settings-in-python) reads the existing
team setting without replacing application modules. Importing the bundle imports
its sections; there is no separate config catalog.

## Package layout and dependencies

Runtime source lives under `src/ltcook`. Package initializers stay small;
commands import the declaration and bundle directly from their modules. The
[project paths](References.md#project-paths) table identifies each source file,
and [Development](Development.md#repository-routing) explains where to add code.

The application uses AppRC core and terminal packages from the same pinned Git
commit. The local `dev` group supplies authoring and verification tools; it is
not required by the installed application. Runtime and team JavaScript packages
are separate workspaces, with versions resolved in the root dependency locks.

<br>

# Agent runtime

## Pi and Paseo

Paseo provides chat, connectivity and native agent identities. Its built-in Pi
provider uses LTCook's managed Pi SDK/RPC entry to select a shared authentication
store while retaining project-local services. Pi's public session/runtime APIs
own agent execution and the RPC lifecycle; LTCook does not implement another
OAuth provider or chat interface. Conversations remain in native Pi/Paseo storage.

The Python launch helper builds the component's environment from AppRC.
The TypeScript host connects native agent operations to the
[`RuntimeController`](../runtime/src/core/runtime.ts), keeping settings
resolution separate from scheduling and coordination.

Starting the server without a project opens only Paseo and the local runtime
API. Start a conversation in Paseo’s native composer. A managed Session binds
the Paseo-created agent as its owner, with supporting Pi agents attached to the
same native conversation. A Team contributes its declared roles, routing and
guidance when selected. A Session with No Team has an original native owner
and Core workflow authority without a TeamInstance. Plan approval pins each
Pass’s review requirement independently of the current reviewer assignment.

### LTCook and Paseo ownership

Use supported Paseo interfaces for native capabilities Paseo already owns.
LTCook owns the policy and the evidence required to authorize and verify its
operations. This lets independently launched Codex sessions continue to use
LTCook tools and guidance without a Paseo agent, host ID, or Paseo workspace
binding.

| Area | LTCook owns | Paseo can provide |
| --- | --- | --- |
| Team coordination | Hierarchy, delegation policy, Plans, Passes, Tasks, approvals, authorization and execution guarantees. | Native identities, parent relationships, message delivery, turn observation, and verified archive operations. |
| Workspace and checkout | Workspace classification and naming policy, Git and worktree workflow, chosen checkout, and directory preservation. | Paseo workspace records, labels, worktree primitives, and checkout-aware presentation where it can follow the LTCook selection. |
| Conversation evidence | Session Memory, handoff, and evidence requirements. | Canonical native timeline and the runtime observations LTCook checks before accepting evidence. |
| Models and guidance | Model aliases, user instruction management, effective guidance, and Agent Evaluations. | Provider and model discovery, native tool catalogs, skill loading, and diagnostics surfaces. |
| Repository tools and services | RIED, Search, Locate, Lookup, Explore, BugHunter, BugFix, internal services, and harness-independent tools. | Native process and agent execution, host-local UI and transport, and deployable plugin surfaces. |

Keep Paseo protocol types, host-local identities, and capability checks at the
[integration boundary](../runtime/src/integrations/paseo.ts) and its companion
adapters. Keep Core decisions in the workflow that owns them. For example,
the [subagent lifecycle](../runtime/src/core/subagent-lifecycle.ts) admits an
archive only after it verifies assignment disposition, handoff, Memory, and
native identity. Paseo supplies the archive mechanism and positive receipt.
Any projected metadata can help discovery. Runtime authority comes from the
verified LTCook binding and policy. Hooks that observe a change can support
reconciliation. An enforcement path needs a verified ability to block it.

Prefer supported configuration, public APIs and SDKs, and plugin interfaces.
Use a narrow LTCook adapter when policy needs a separate action or evidence
translation. Require feature parity, lower maintenance obligations, and
acceptable dependency coupling before replacing a working implementation.
An isolated Paseo patch can be worthwhile if it demonstrably reduces overall
cost or enables a valuable integration. Proceed with viable integrations even
when upstream might add equivalent features later. Defer work with substantial
engineering, costly patch upkeep, unresolved ownership, or feature regressions.

The [pin assessment](paseo-consolidation/PLAN.md) records why this Pass retained or
deferred each integration. The [Paseo patch inventory](../paseo-patches/README.md)
records what the bundled build relies on and the evidence required to retire
a patch.

## Pi authentication

`ltcook auth login`, `logout`, and `check` delegate OpenAI account management
to Codex. Managed Pi reads request authorization over the Codex app-server's
local stdio protocol and sends it only to the official provider endpoint.
Codex owns credential storage and refresh. The ChatGPT sign-in is used by
`openai-codex` models, and a Codex-managed Platform API key is used by
`openai` models. The credential stays in memory for each request.

For other providers, these commands run Pi's native authentication CLI.
Paseo creates Pi's `ModelRuntime` with a shared `authPath` and a workspace-local
`modelsPath`. Pi owns credential refresh and cross-process locking for those
providers. Project services use the workspace `PI_CODING_AGENT_DIR`, while the
shared auth home stays outside LTCook's removable application resources.

The [authentication guide](How-To-User-Guides.md#authenticate-with-pi) covers
headless login, API keys, and existing user-level Pi credentials. Provider login
is distinct from LTCook model-role selection and from the optional Paseo API/
WebSocket password.

## Domain terminology

These LTCook terms describe work, not ten separate workflow engines or database
tables. Qualify Project and Workspace with the component name when discussing
Paseo or AppRC; their meanings differ as described [below](#paseo-and-apprc-terminology).

| Term | Meaning |
| --- | --- |
| Project | A logical collection of declared roots, repositories, Sessions, and Goals. It is not a filesystem sandbox. |
| Session | A user-facing chat with its own native conversation history and bindings. |
| Discussion | A conversation between a user and an agent within a Session. |
| User>Agent Message Pair (UAMP) | A user message and its corresponding completed agent response. Native steering messages are additional sources. |
| Agent Action (AA) | An operation performed by an agent and recorded as an Action by native Pi or Paseo history. |
| Agent Action Batch (AAB) | Related AAs grouped for deterministic recording. Known Plan, Pass, Task, and Step identifiers apply to the AAB. |
| Request | The native initiating message for work; a Task may reference its native message identifier. |
| Design | What to implement, why, and whether it is feasible. |
| Plan | How to implement the Design autonomously, including foreseeable prerequisites, dependencies, and Passes. |
| Pass-Preparation | Design and Planning, including the investigations and validations needed before autonomous implementation. |
| Pass | A predefined, authorized and autonomous unit of changes, including implementation, verification, review, and integration. |
| Task | An assigned unit of work with an expected result. |
| Step | A logical part of a Task. |
| Action | An individual operation, such as a tool call. |
| Goal | A completion criterion spanning Passes and potentially multiple Sessions. |
| Phase | A classification of a Task or commit, not an independent scheduling engine. |

Chat, Design, and Plan are interaction activities. A Plan can also identify work
in the Plan → Pass → Task → Step → Action execution hierarchy. A Session may
start a Plan directly, and AAs can occur outside a Plan. Optional PPTSA
identifiers remain absent when no corresponding work record exists.

A TeamInstance is the persistent logical team for one selected team and canonical
workspace root. Several Sessions can share that TeamInstance while retaining
separate native agents and histories. Starting a chat does not create a new
logical workspace team, and sharing a team must not merge chats.

Pass and Task are reserved terms. Keep their meanings fixed across instructions,
skills, plans, reports, and runtime adapters. Map native record labels to these
terms. Never redefine them or treat a larger Task or checkpoint as a new Pass.
The workflow owns Task acceptance and the requirements for reporting Done.

Each Pass uses one shared branch and worktree per repository it changes. Its
Tasks, including review, share that checkout. A checkpoint or integration delay
leaves the Pass and its checkout in place. Phase names classify work rather than
orchestrate it: `implementation` changes intended behavior, `review` examines
work, `verification` runs checks, and `integration` combines completed changes.
The fix phases identify what prompted a correction: `review-fix` addresses review
findings, `verification-fix` addresses check failures, `integration-fix` resolves
integration differences, and `system-fix` addresses a failure observed in the
running system. These classifications do not grant approval or bypass review.

### Paseo and AppRC terminology

| Term | Meaning |
| --- | --- |
| Paseo project | A registered root and sidebar grouping, usually a repository, containing Paseo workspaces. An ordinary directory can also be a project. |
| Paseo workspace | A task container within a Paseo project. It references a working directory and can contain several agent sessions and supporting tabs. |
| Agent session | One agent's native conversation history, identity, and runtime state. An LTCook Session can bind several native agent sessions, including its Leader and supporting Team members. |
| Tab | A view inside a Paseo workspace, such as an agent or subagent conversation, terminal, browser, file, or diff. A tab is not necessarily an agent session. |
| Working directory | The filesystem directory used by a workspace or process. Several Paseo workspaces can share it. |
| Git worktree | An optional separate Git checkout with its own working directory. It isolates files; creating a Paseo workspace does not inherently require creating a worktree. |
| Host | The computer running a Paseo daemon and its agent sessions. Choose the host for the work; a project has no LTCook-assigned preferred host. |
| AppRC workspace | A selected working directory and its configuration scope. Registration can give that root a name and saved selection. This is not a Paseo workspace container. |

When AppRC selects a repository root, **the Paseo project's root and the AppRC
workspace's root are the same directory**. This is the common shorthand behind
“Paseo Project = AppRC Workspace”. It is not a universal identity: AppRC can
select a worktree directory instead, and several Paseo workspaces can share one
selected root. LTCook's logical Project and Session remain the concepts in the
table above.

The organizational default is **one Paseo workspace = one main user-facing
session**, with additional sessions when useful. Keep related subagents and
supporting views, such as plans, files, diffs, and summaries, in that workspace's
tabs. This is a working convention, not a session limit or an automatic
worktree-creation rule. A separate worktree follows the work's isolation needs
and the Pass checkout policy above.

See Paseo's [workspaces](https://paseo.sh/docs/workspaces) and
[worktrees](https://paseo.sh/docs/worktrees) documentation, and AppRC's
[workspace explanation](https://github.com/HisQu/apprc/blob/main/docs/Explanations.md#workspaces).
LTCook's [workspace terminology rule](../runtime/resources/rules/workspace-terminology.md)
supplies the same distinction to ordinary Paseo agents and managed Team members.

## Interchangeable teams

Each team exports `apiVersion: 3`, `definition` and optionally `selectAssignee`
through the [public Team API](../runtime/src/team-api/index.ts).
The host loads the selected package and uses its definition, not fixed role
names or a fixed member count.

The [default team](../teams/default) declares six persistent members and four
explicitly temporary specialist variants. The
[minimal team](../teams/default-minimal) declares exactly Leader and Adjutant.
Leader performs absent specialists' work in the minimal team; self-inspection is
not labelled an independent review. Team selection stays fixed for each Session; multiple Teams can share one runtime.

### Managed subagent lifetime

Persistent Team agents remain available across assignments. Temporary agents
are reusable by default. A Team can declare a temporary member as one-shot,
which reserves its native binding for one assignment. The coordinator releases
a reusable binding after its duties finish. A replacement binding needs its own
release. An individual archive request from the coordinator can also record
the intent to retire a reusable member.

LTCook owns the archive decision. It checks the binding, assignment outcomes,
durable handoffs, a verified Session Memory position, and available native
evidence of work, pending permissions and descendants. It records the archive
intent before making the native call. A lost response stays uncertain until an
exact native record proves the outcome or the coordinator can retry. A
conversation disappearing from a list proves neither archive nor completion.

Paseo can still handle lifecycle actions directly. LTCook reconciles observed
external archive or detachment and keeps outstanding work visible. The pinned
API cannot make LTCook's final observation and the native archive atomic
against other clients. It also exposes no exhaustive native prompt queue or
private-helper inventory. LTCook serializes its own work and uses supported
native observations. Archive alone does not remove a worktree.

## Guidance and planning

Core supplies functional planning guidance and research methods. LTCook owns
the [stock Design, Plan, and Goal methods](Development.md#stock-mode-guidance)
used in the relevant managed turns and available as files for standalone work.
Teams add member responsibilities and methods. Projects retain native
repository instructions and skills. Users add personal writing, coding
preferences and optional stage guidance. Rules enter applicable standing context. Native Pi
advertises skill descriptions and reads bodies/references when needed. Required
Core guidance and execution guards cannot be disabled by optional resource flags.
The [guidance inspector](References.md#guidance-api) reports sources, applicability,
conflicts and actual loading rather than assuming that discovered means loaded.

Core owns the planning sequence: Adjutant prefills, Leader investigates and finalizes,
then the user approves. Teams declare eligible members, default routes and an
optional selection hook. The hook receives work context and eligible members; it
cannot answer user questions, approve execution or operate a second scheduler.
Leader registers execution Tasks; the runtime schedules eligible work after Leader
completes the post-approval registration handoff. Both bundled Teams preserve their
existing member models, lifetimes, read-only settings and review policy.

The Team writes initial Designs through native file tools in registered runtime
storage. Core adopts the Design and Plan into `agents/draft-pr/` when an
authorized preparation checkout is ready. It preserves the exact presented
Plan text and structured Pass scope with the approved revision. The execution
checklist and Pass report record progress separately. One approval covers every
Pass in that revision, and dependencies govern transitions.
Material changes to Design, scope or authorization require a user decision.

Approval requires coverage of intent, design, scope, implementation, verification
and delivery, with no Unresolved topic. The mandatory question categories are
user intent; breaking changes, compatibility and migrations; and validation and
potentially lengthy verification. Applicable recorded answers can be reused.
Only authenticated CLI operations or correlated native user dialog responses can
answer or approve. Agent reports, recommendations, cancellation and timeouts do
not count as consent. Interrupted dialogs remain pending for CLI recovery.

Before approval, managed native tools permit read-only investigation and
writing designated preparation documents. The user can authorize edits to
specified validation paths in a verified preparation checkout. The runtime
checks the bound agent, checkout and file path before allowing these edits.
After approval, an active Pass permits execution within member restrictions.
The native tool and API boundaries continue to enforce repository and
platform permissions.

### Instruction sources in Codex and Pi

| Source | Concrete inputs and owner | Where it applies |
| --- | --- | --- |
| Project and shared skills | The repository's [`AGENTS.md`](../AGENTS.md) points to [`CONTRIBUTING.md`](../CONTRIBUTING.md) and the development guides. Native loaders discover project skills and shared user skills from `~/.agents/skills`. A skill's instructions live in its `SKILL.md` and linked references. | Both harnesses, according to their native discovery and trust rules. |
| Codex user guidance and overrides | Codex reads `AGENTS.md` or `AGENTS.override.md` in its home (usually `~/.codex`), then the applicable project instructions from the repository root through the launch directory. Codex resolves native command permissions from inputs including `config.toml` and the active session. | Stock Codex, including the managed Codex integration. |
| Paseo launch and LTCook workspace tools | LTCook's [Paseo integration](../runtime/src/integrations/paseo.ts) supplies `daemon.appendSystemPrompt` for workspace terminology and workspace-tool usage. Paseo's Codex adapter starts `codex app-server` and forwards launch guidance in `developerInstructions` along with mode overrides. The [LTCook plugin](../runtime/src/paseo-plugin/index.server.ts) attaches scoped workspace tools. | The daemon prompt and plugin apply to ordinary chats in LTCook's Paseo host. Codex resolves and enforces its command permissions. |
| Managed Pi guidance | [`NativeGuidance`](../runtime/src/integrations/native-guidance.ts) composes [Core rules and skills](../runtime/resources/catalog.json), the selected Team's `definition.resources` filtered by member, and AppRC User guidance from `guidance/rules` and `guidance/skills`. The [Pi RPC integration](../runtime/src/integrations/pi-rpc.ts) passes these to Pi's native loader alongside native project guidance. | Managed LTCook Team sessions in Pi. The [guidance inspector](References.md#guidance-api) shows applicable and loaded resources. |
| Managed workflow state | The [Pass scheduler](../runtime/src/core/pass-scheduler.ts) dispatches declared Tasks with acceptance criteria and checks dependencies and recorded user approvals. The [Pi tool-call hook](../runtime/src/integrations/pi-extension.ts) requests runtime authorization for guarded native tools. | Managed LTCook Team sessions in Pi. |

Core records one verified checkout per repository for a managed Git Pass.
Preparation verifies the approved repository, checkout, and starting revision.
Dispatch binds implementation and review to that checkout. Core reconciles the
record against Git after restart and releases it after confirmed integration
and cleanup.

Paseo uses that association to follow the focused agent. A manual review pin
chooses the checkout inspected in Changes and Query Repo. The native working
directory and the checkout authorized for an assignment are tracked separately.
The [worktree reporting tool](How-To-User-Guides.md#run-the-first-command)
supplies an optional checkout hint for unmanaged conversations.

### Repository Core and RIED

Repository Core is the internal, harness-independent subsystem in
`runtime/src/repository`. Runtime and MCP adapters establish workspace identity
and read permissions. Core opens that trusted workspace, resolves relative
paths, and rejects links and traversal for targeted discovery. Every
`RepositoryResult<T>` names its provider and records capture time, freshness,
partial results, truncation, and structured diagnostics next to the value.

RIED composes the `brief`, Git, and Just providers with host tool availability.
It caches repository metadata in AppRC and samples Git on summary and Git
requests. Session activation warms metadata in the background. Summaries
return a small briefing. Directory maps and source outlines run on demand.
`brief` reads a bounded staging directory of regular workspace files so its
own filesystem probes cannot follow workspace links. Detected developer
commands remain inventory data.

Managed Pi and Codex conversations share the discovery
service through their existing native or MCP adapters. Source outlines require
trusted file-read access. ColGREP remains a separate retrieval provider with its
own authorization and index lifecycle. The shared workspace and observation
types give providers a common boundary for future composition. See the
[RIED tool contract](References.md#repository-inventory).

The file explorer reads an authorized file snapshot and offers a format-specific
overview and targeted retrieval.
For a collection of repeated records, it can return a type and field overview
with counts and reusable paths. Exact retrieval and structural overview share
the same parser and read boundary. JSON, TOML, YAML, and CSV use a shared
tree model for selectors and profiles. XML keeps its namespaces, attributes,
and text order in an XML-specific adapter. Markdown uses heading levels and
section line ranges to navigate a document and retrieve the original text.
See the [file exploration contract](References.md#file-exploration).

Repository Core's ColGREP provider searches code locally with a managed
LateOn-Code-edge model and ONNX Runtime. The repository search tool forwards
authorized ranked requests to that provider. A runtime service schedules one
native build or refresh at a time for active, authorized worktrees. It checks
for changes periodically, including branch switches, and automatically resumes
after workspace authorization is restored. Closing or cancelling a search
releases that query's generation without cancelling indexing.

The AppRC cache keys compatible indexes by canonical worktree path and
directory incarnation. The runtime also checks live directory identity for
authorization. On filesystems with reliable directory birth time, an ordinary
update or WSL remount can reuse a compatible index. Where directory birth
time is unavailable, the cache can be reused within the owning process.
Repository refresh checks use Git ignore rules when ripgrep is available.
ColGREP applies its native file discovery and ignore rules when it builds an
index and runs on the host with LTCook's filesystem access.

The service builds a private candidate and publishes it after the native
command succeeds and ColGREP can search it. Search pins one completed
generation through native process exit. A refresh can seed its candidate from
the published generation, and a failed refresh leaves the published
generation searchable. A shared cache catalog coordinates publication,
reader lifetimes, and cleanup across the runtime and standalone Pi.

Repository Core verifies each candidate against its current workspace file
before returning an excerpt. A hit names a workspace-relative path and a
one-based, inclusive line range. Core checks either the provider's best-match
range or its enclosing unit range and returns the one that contains the exact
excerpt. It omits invalid candidates and retains verified hits in provider
order. The check reads regular UTF-8 files up to 2 MiB and compares text with
normalized CRLF line endings. A verified excerpt can be clipped after
verification. It reflects the source at the time of the check.

Source evidence and retrieval freshness answer different questions. ColGREP
can rank against a cached index even when every returned excerpt matches the
current file. A missing file or a source mismatch marks retrieval stale.
Verification cannot detect relevant source that the index omitted entirely.
See the [repository search response](References.md#repository-inventory).

Repository Core also provides an independent ripgrep scan through
`createRipgrepProvider().search(workspace, request, signal)`. `exact` matches a
case-sensitive whole word, `literal` matches a case-sensitive substring, and
`regex` uses ripgrep's default regex engine. Requests can select literal
workspace paths and set a limit of 1 to 100 matching lines in Core. The provider reuses
`rg` from the trusted executable path, uses ripgrep's hidden-file and
repository ignore rules during traversal, and has no index. `kind: "exhaustive"`
describes the bounded scan. A complete response has neither `partial` nor
`truncated` set. The provider is callable from Repository Core and used by the
[retrieval benchmark](Development.md#repository-retrieval-evaluation).

Managed Pi and Codex start with a native binding to Core. Core resolves a
read-only, checkout-write, or Full Access grant. The harness applies that grant
to native editors and commands and Core checks each workflow tool independently.
A writable Session Leader in No-Mode uses the host account. Design and Plan use
bounded
investigation and the exact preparation grants for registered files. An active
approved Task can use its assigned checkout. The managed repository tools
continue to scope their reads to the authorized workspace.

LTCook setup prepares ColGREP assets when its independent mode is enabled.
Indexing starts when a worktree is activated with repository search access.
ColGREP can run on a supported CPU or GPU independently of the local LLM
policy.

## Coordination and recovery

One runtime owns the SQLite coordination database. It records TeamInstances,
Sessions, explicit Passes, optionally Pass-associated Tasks, ordered Steps,
assignment attempts, Task dependencies and gates, reports, whole-Pass reviews,
scoped approvals, and native bindings.
It is not a configuration database or transcript mirror.

The runtime's `pass.create` record tracks a Pass and can reference a Plan
document through `planRef`. Review covers the current candidate. The full Team
requires independent review, and the minimal Team permits self-review.

Core records whether a report or exact Plan approval was saved before its
follow-up work ran. If scheduling fails after the write, recovery can read the
same report or approval and continue using its existing identity. A native
send with an uncertain outcome requires reconciliation before replay. The
native member lifecycle owns agent creation and binding reconciliation.
NativeWorkflowAuthority still checks live bindings, approved checkouts and
assignments for each authorization decision.

For an approved managed Pass with GitHub delivery, the Leader registers each
repository's integration Task and its dependent cleanup Task. When the Team
requires review or a final review Task is registered, the scheduler gates
integration on acceptance of the current candidate. The Leader uses Deliver for
approved integration and cleanup. The Pass waits for verified integration and
checkout release. A delivery blocker keeps the Pass open until resolved. A
completed record is final.

Deliver owns Pass-specific delivery evidence. A Plan anchor publishes approved
records and can also deliver the Pass bound to that PR. The publication record
alone confers no delivery credit. A repository-backed Pass needs verified
integration and its dependent cleanup in each declared repository.

Core calculates Plan completion over the Pass IDs of the approved Plan. An
accepted Pass or a skip authorized by the approved Goal strategy satisfies one
entry. A required cancelled Pass remains outstanding. The native workflow
view uses the same Plan completion rule as Goal reconciliation. Once the Plan
is complete, the Goal owner checks its separately approved evidence and
stopping conditions.

Core keeps one checkout record per repository in a managed Pass. The checkout
owner validates the recorded worktree and its incarnation. Deliver checks the
current approval and review before any release, records verified integration
evidence in its journal, and retires documents only for the authorized scope.

Scheduled Pass Tasks have stable request IDs, optional assignees, dependency IDs,
named verification requirements, and exact approval scopes. Dependencies may
change only while pending and unassigned. Self, cyclic, and cross-Pass edges are
rejected. The scheduler serializes dispatch decisions per Session and permits
parallel work across members, with one active assignment per member. Routing
choices and assignments persist before native sends; temporary members still
require Leader's explicit spawn.

A successful result completes a Task only when dependencies, required passed
verification entries with evidence, and exact user approvals hold. The runtime
validates the recorded structure and declared outcomes; it does not establish
whether an agent's technical conclusion is true. Failed prerequisites block
dependents. A linked correction followed by Leader's explicit retry creates a new
attempt at the original Task. Identical duplicate requests, results, retries, and
review responses are idempotent; conflicting repeats fail.

Requested changes can lead to a correction and another review attempt for the
same Pass. Independent review uses a declared eligible reviewer. The minimal
Team records its optional self-inspection as self-review. Standalone Tasks and
planning assignments retain their manual status and assignment behavior.

Only the requested Session is initialized. Concurrent requests for that Session
share initialization, and a transient initialization failure can be retried.
Recovery reconciles saved bindings with native agents before dispatching work.
An uncertain external outcome is a blocker, not permission to resend an action.
A restart does not mint approvals or silently replace the selected team.

Coordination schema version 5 migrates a schema 4 database when the runtime
starts. The migration holds the database ownership fence and commits as one
transaction; invalid data or a live owner prevents migration. Older and other
unsupported schemas are rejected unchanged. Existing Passes retain their prior
review behavior. Re-present an older pending Plan with
[`ltcook planning continue`](How-To-User-Guides.md#plan-work-and-answer-decisions)
so the current review requirement can be shown for approval. Native Pi/Paseo
histories and authentication remain separate from coordination state.

<a id="context-aware-session-memory"></a>

## Session Memory and conversation evidence

Paseo owns the original conversation. LTCook reads its canonical timeline and
records deterministic Agent Action Batches (AABs) with Task scope, tool
outcomes, and references to originals. AAB recording and authorized source
retrieval work independently of inference. The opt-in delegation handoff uses
bounded original evidence and reports when access is partial. Evidence links
identify the conversation epoch and original sequence.

## Workspace Organizer

Workspace Organizer runs in LTCook on each managed Paseo host. Its
[AppRC settings](References.md#workspace-service-settings) apply across that host.
The **Tagger**, **Renamer**, and **Auto-archive** sections show the status of
each capability.

Tagger maintains four standard Paseo labels.

| Label | Color | Purpose |
| --- | --- | --- |
| Feature | Blue | Add or change intended behavior. |
| Bugfix | Red | Correct unintended behavior. |
| CSC | Amber | Clean up code structure while preserving intended behavior. |
| Research | Violet | Investigate a question, compare options, or develop a design. |

It chooses one of these labels when a workspace first has conversation content.
After that it checks classification every 12 hours, and only when conversation
content or the observed Git revision has changed. If the first valid proposal
becomes stale while the conversation changes, it may retry once after at least
60 seconds while the workspace is idle. That retry keeps the original 12-hour
deadline. It preserves other labels. Renaming or relabeling a workspace does not
trigger another classification. The labels use
Paseo's existing label and filter controls; they do not create directories or
another sidebar hierarchy. Paseo's native default places newly created
workspaces first within a project. Existing client sorting preferences remain
in effect.

Renamer names a workspace from its first accepted user prompt and names each
agent tab from that tab's own first accepted user prompt. It starts while the
agent works and uses a short prompt-based title if inference fails. It asks for
complete words and limits workspace names to 25 visible characters and
agent-tab names to 20.

In the bundled Paseo web app, **Auto-rename** in the workspace menu defaults
to on. Turning it off pauses naming for the workspace and its agent tabs. A
manual workspace rename also turns the switch off. A manual agent-tab rename
protects only that tab. Re-enabling naming applies to targets still waiting
for a first prompt. Paseo saves the preference and overrides on the host and
checks them when it applies an automatic title.

Tagger and Renamer ask the configured `@tiny` model with low reasoning for
bounded proposals without project file contents or a persistent helper chat.
A failed classification leaves the current labels in place.

Workspace Organizer defaults to archiving after 7 days without meaningful use.
A workspace first discovered by the service, or restored after archival,
gets a fresh observation period at the configured length. Conversation activity,
observed Git revisions and tracked or untracked file changes, and interaction
in LTCook's bundled Paseo web app count as use. External-only edits in
ordinary-directory projects, changes only to ignored files, and service-generated
labels and titles do not. Other Paseo clients do not report focus-only use. Pin a
workspace if you use another Paseo client or edit files that the service does
not observe.

Pins, active or queued work, waiting for user input, live terminals, incomplete
activity information, and unavailable archive support prevent automatic archival.
Empty workspaces remain active because native History exposes conversations.
LTCook's automatic archive always keeps the working directory, including
modified, untracked, and ignored files, and skips project teardown commands.
This also applies to Paseo-owned worktrees; archival does not require a clean
checkout, a named branch, or a remote push. The runtime uses a dedicated HTTP
archive operation only after verifying that the connected daemon supports this
behavior. Missing support pauses automatic archival and reports that LTCook
needs a restart. Paseo's manual archive action retains its native behavior and
can remove a Paseo-owned worktree directory.

The archive is native Paseo state on the host, not another filesystem folder.
Archived conversations remain accessible through **History**. See the
[organization and recovery guide](How-To-User-Guides.md#organize-workspaces-and-find-the-archive)
for restoring a conversation and changing the service settings.

Open **Services → Workspace Organizer** in the sidebar for recent checks and
diagnostics, including reasons workspaces are protected from archival. Change
the inactivity period under **Auto-archive**. The same controls appear in
**Workspace Services** in the Explorer. The private
`workspace-organizer.json` under `LTCOOK_RUNTIME_STATE_DIR` holds the inactivity
setting and the activity records used to apply it. Paseo holds first-prompt
naming state with its workspace and agent records.

## Web services and diagnostics

Pi plans research and writes cited answers. pi-web-access searches only through
SearXNG and reads pages through HTTP or Crawl4AI. The selected routes do not
permit unconfigured hosted fallbacks or hidden answer/summary model calls.
Lookup and Explore are research instructions, not a separate state machine.

One Podman Compose project contains separate SearXNG and Crawl4AI services.
Prerequisites are prepared by explicit setup, never by status inspection or
directory entry. Cleanup targets LTCook's project, not shared Podman resources.

The Paseo status panel projects member names, Pass/Task titles, ordered Step
progress, assignment status, and issue counts. Tasks without a Pass are labelled
explicitly. Descriptions, acceptance text, reports, handoff content, and raw blocker
messages stay out of that projection; native UI remains the history authority.
Local logs and Perfetto traces correlate operations without recording secret
values or full prompts/transcripts by default. There is no observability server.
