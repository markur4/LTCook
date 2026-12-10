# References

[Documentation](README.md) · [Explanations](Explanations.md) · [How-to user guides](How-To-User-Guides.md) · [Examples](EXAMPLES.md) · [Development](Development.md)

- [Project and commands](#project-and-commands)
  - [Project paths](#project-paths)
  - [Command reference](#command-reference)
  - [Instruction Audit service](#instruction-audit-service)
  - [Installer reference](#installer-reference)
  - [Uninstaller reference](#uninstaller-reference)
  - [Installation placement](#installation-placement)
  - [Lifecycle and deployment assets](#lifecycle-and-deployment-assets)
- [Configuration and public interfaces](#configuration-and-public-interfaces)
  - [Environment variables](#environment-variables)
    - [Workspace service settings](#workspace-service-settings)
  - [Configuration files](#configuration-files)
  - [Team API](#team-api)
  - [Guidance API](#guidance-api)
  - [Workflow API](#workflow-api)
- [Development reference](#development-reference)
  - [Dependency and lock files](#dependency-and-lock-files)
  - [Task commands](#task-commands)

<br>

# Project and commands

## Project paths

| Path | Responsibility |
| --- | --- |
| [README.md](../README.md) | Project overview, installation entry points, and curated navigation. |
| [justfile](../justfile) | Root environment, checks, build, and runtime module tasks. |
| [runtime/justfile](../runtime/justfile) | Grouped TypeScript runtime development, check, test, and build tasks. |
| [pyproject.toml](../pyproject.toml) | Python package metadata, AppRC integration, and development tools. |
| [package.json](../package.json) | Bun workspaces, root scripts, and JavaScript development dependencies. |
| [src/ltcook/config/app.py](../src/ltcook/config/app.py) | The single AppRC application declaration. |
| [src/ltcook/config/sections](../src/ltcook/config/sections) | Registered settings declarations grouped by owning component and environment prefix. |
| [src/ltcook/config/pi_config.py](../src/ltcook/config/pi_config.py) | Writes the private Pi `web-search.json` and `models.json` configuration. |
| [src/ltcook/launch.py](../src/ltcook/launch.py) | Global server settings, optional project overrides, and native process launch commands. |
| [runtime/src/team-api](../runtime/src/team-api) | Team API v3 definitions and routing. |
| [runtime/src/guidance-api](../runtime/src/guidance-api) | Guidance discovery, selection and inspection contract. |
| [runtime/src/workflow-api](../runtime/src/workflow-api) | Planning, decisions, approvals and coordination contract. |
| [runtime/resources](../runtime/resources) | Required Core rules and shared native skills/references. |
| [runtime/src/integrations/containers.ts](../runtime/src/integrations/containers.ts) | Internal local Compose controller used by the service commands. |
| [runtime/src/services/workspace-organizer.ts](../runtime/src/services/workspace-organizer.ts) | Standard workspace classification and guarded automatic archive. |
| [runtime/src/services/renamer.ts](../runtime/src/services/renamer.ts) | Scheduled workspace and agent-session naming. |
| [teams](../teams) | Bundled team packages and Markdown resources. |
| [containers](../containers) | External Compose definitions and templates. |
| [src/ltcook_distr/payload/app_lifecycle](../src/ltcook_distr/payload/app_lifecycle) | Authored installation, preparation, and maintenance behavior. |
| [src/ltcook_dev/packaging](../src/ltcook_dev/packaging) | Asset archive, package and native-release staging helpers. |
| [src/ltcook_dev/runtime.py](../src/ltcook_dev/runtime.py) | Resolves workspace AppRC settings before starting Bun against checkout source. |
| [tests](../tests) | Python and TypeScript quick, integration, and system tests. |

## Command reference

Use `ltcook --help` for AppRC's mounted configuration commands. These implemented
commands provide launch operations and diagnostics:

| Command | Result |
| --- | --- |
| `ltcook`, `ltcook serve` | Start/reuse the local runtime, open Paseo in the host default browser, and follow backend logs; Ctrl+C detaches. |
| `ltcook stop` | Gracefully stop the matching local runtime; does not stop Compose containers or close browser tabs. |
| `ltcook restart` | Stop the matching local runtime and reopen Paseo. Add `-u` or `--update` on Linux or macOS to apply the registered AppRC update before starting. |
| `ltcook restart --last-result [--json]` | Show the most recent completed registered restart, including the verified build and separate update and runtime outcomes. |
| `ltcook --help` | Show application and mounted AppRC command help. |
| `ltcook --version`, `ltcook -V` | Print the installed package version before runtime preparation. |
| `ltcook app doctor --verbose --json` | Include package/interpreter metadata, paths, configuration and resource diagnostics. |
| `ltcook config setup --yes` | Initialize declared configuration files; it does not install Node or prepare services. |
| `ltcook config show --json` | Show app settings, paths, and selected workspace. |
| `ltcook app paths` | Show recorded AppRC resource paths. |
| `ltcook app doctor --json` | Diagnose installation/configuration without writing. |
| `ltcook config edit` | Open the AppRC terminal configuration editor. |
| `ltcook workspace add NAME ROOT --yes` | Optionally register a project and initialize its AppRC settings marker. |
| `ltcook launch runtime [--workspace ROOT]` | Browser-free foreground server, or explicit project activation; reuse does not take over the owner. |
| `ltcook launch model HARNESS @ALIAS [--reasoning EFFORT] [--workspace ROOT] [-- NATIVE_ARGS]` | Start a native Pi or Codex conversation with the resolved model alias. |
| `ltcook auth login PROVIDER [--api-key \| --no-browser]` | Use the installed Codex CLI for OpenAI sign-in and the installed Pi CLI for other providers. |
| `ltcook auth logout PROVIDER` | Sign out the shared Codex account for OpenAI, or the shared Pi credential for another provider. |
| `ltcook auth check [--provider PROVIDER] [--model MODEL] [--json] [--no-refresh]` | Report credential readiness without printing credentials. Exit statuses are 0 ready, 1 not ready, and 2 invalid. `--no-refresh` applies to Pi credential checks. |
| `ltcook launch write-native-config --workspace ROOT` | Write the private Pi settings and model registration under `PI_CODING_AGENT_DIR`; the Paseo config is not written by this command. |
| `ltcook planning mode --session SESSION [--set MODE --expected-revision REVISION [--plan PLAN_ID]]` | Show the current Mode, revision, available selections, and actions. Select a Mode by ID. When several drafts are eligible, use the displayed Plan ID with `--plan`. The legacy `chat`, `design`, `plan` and `goal` selections remain valid. |
| `ltcook planning mode-action ACTION --session SESSION --expected-revision REVISION` | Run an action declared by the selected Mode. Design and Plan actions require `--plan`. Use `--expected-digest` to finish an exact working Design revision and `--presentation` to open a frozen Plan. Goal actions require `--goal` and `--expected-version`. |
| `ltcook planning design --session SESSION --title TITLE` | Register a Design for Pass-Preparation. |
| `ltcook planning open-codex --session SESSION --workspace ROOT` | Open an LTCook Session with a managed Codex Leader. |
| `ltcook planning start --session SESSION --title TITLE [--design PATH]` | Start Planning directly or with a registered Design. |
| `ltcook planning show --session SESSION --plan PLAN_ID [--json]` | Read current Plan Markdown and workflow state, or raw state with `--json`. |
| `ltcook planning questions --session SESSION` | Inspect the Session's durable Questions and confirmed answers. Add `--plan PLAN_ID` to inspect legacy Plan decisions. |
| `ltcook planning answer-question QUESTION --session SESSION --expected-revision REVISION` | Answer the current Question using `--option OPTION` or `--text TEXT`. |
| `ltcook planning scope --session SESSION --plan PLAN_ID` | Inspect the expected file changes and whether the user agreed to the proposed scope. |
| `ltcook planning answer --session SESSION --plan PLAN_ID --decision ID --answer TEXT` | Persist an explicit authenticated user answer. |
| `ltcook planning continue --session SESSION --plan PLAN_ID` | Continue authorized preparation or revise a presented Plan. |
| `ltcook planning approve --session SESSION --plan PLAN_ID --revision SHA256 --presentation PRESENTATION_ID` | Approve the exact Plan presentation after coverage and decision gates pass. |
| `ltcook planning reject --session SESSION --plan PLAN_ID --revision SHA256 --presentation PRESENTATION_ID` | Reject execution for the displayed Plan presentation. |
| `ltcook planning goal register --session SESSION --title TITLE [--markdown PATH] [--plan PLAN_ID]` | Register the working Goal document and optionally link a compatible Plan. |
| `ltcook planning goal show --session SESSION [--goal GOAL_ID]` | Read current Goal state and its reviewed revision when available. |
| `ltcook planning goal pause\|resume\|abandon --session SESSION --goal GOAL_ID --expected-version VERSION` | Apply an authenticated transition to the current Goal state. |
| `ltcook guidance inspect --session SESSION [--agent ID]` | Inspect actual native loading and guidance diagnostics. |
| `ltcook services start [--workspace ROOT]` | Start the LTCook Compose project in local mode. |
| `ltcook services stop [--workspace ROOT]` | Stop the SearXNG and Crawl4AI containers in local mode. |
| `ltcook services status [--workspace ROOT]` | Show local Compose status or the configured remote-service mode. |
| `ltcook services logs [--workspace ROOT]` | Show recent local service logs. |
| `ltcook app doctor --json`, `ltcook app paths` | Inspect installation health and recorded resource placement. |
| `ltcook eval audit [--static-only] [--setup current|synthetic]` | Run Instruction Audit; static-only needs no Ollama. |
| `ltcook eval paseo-comparison [--setup current\|synthetic] [--hosted]` | Compare effective tool and guidance manifests in isolated Paseo agents. `--hosted` opts into the three-attempt A/B/C Behavior Evaluation. The same preset is available in Diagnostics → Agent Evals. |
| `ltcook eval run [--quick\|--all] [--setup current\|synthetic] [--case read-only\|no-op\|targeted-fix] [--repetitions N]` | Run full-instruction Behavior Evaluation once by default; `--all` includes Instruction Audit and timings use the same executions. |
| `ltcook eval analyze [--setup current\|synthetic] [--case read-only\|no-op\|targeted-fix] [--repetitions N]` | Report Bottleneck Attribution from one set of full-instruction case executions by default. |
| `ltcook eval report RUN_ID` | Show a persisted evaluation report. |
| `ltcook eval list`, `watch`, `status`, `cancel`, `delete` | Manage shared Agent Evals runs and history. |
| `ltcook eval run --all --setup synthetic --case summarization` | Run full summarization qualification for the configured local summarizer. A failed or blocked verdict exits with status 1. |
| `ltcook eval run --case summarization --summarization-grader claude-haiku-5-5` | Opt into Claude Haiku 5.5 with high reasoning for grading and, with `--all`, the rollout decisions. Requires `LTCOOK_ANTHROPIC_API_KEY`. |
| `ltcook eval report RUN_ID --json` | Print the structured Agent Evals report, including fixed-fixture summaries and evidence when summarization ran. |
| `python -m ltcook.launch runtime [--workspace ROOT]` | Internal module entry point for the same global or project launch. |
| `python -m ltcook.launch environment --workspace ROOT` | Emit raw workspace-specific child environment JSON; may contain secrets. |
| `python -m ltcook.launch write-native-config --workspace ROOT` | Internal entry point for the private Pi configuration writer. |

`--workspace` accepts an existing project directory without registration or an
AppRC marker. An existing marker enables normal project settings and secret
layers. Otherwise, launch uses global user settings and does not create project
configuration files or registry entries. Global startup and auth commands ignore
the registry's selected-workspace fallback.

The launch command requires a prepared deployment and an AppRC runtime token.
Without a project it starts or reuses the idle host without creating agents.
An explicit project opens a Session through the current runtime when available,
otherwise starts the runtime and opens that project. Opening a project starts the Compose project in `local` mode; idle startup
does not start containers.
The service commands also use the internal
[`ContainerController`](../runtime/src/integrations/containers.ts). In `direct` and
`paseo-tunnel` modes, operate remote services on their host; local commands do
not control them or verify their health. Successful startup is not a health
check for the services or proof that live research works.

The local runtime control boundary uses master-bearer authentication.
`GET /v1/status` reports readiness and the running instance's UUID, team,
deployment/database paths, actual Paseo listener, and log paths.
`POST /v1/runtime/stop` accepts `{"instanceId":"<observed UUID>"}`; a stale UUID
is rejected rather than stopping a replacement. Agent-scoped credentials cannot
stop the runtime. These endpoints do not provide network-wide discovery.

## Instruction Audit service

The **Services** sidebar stores Manual and Continuous settings, grants, and
findings by Paseo workspace.
The default Manual model is `@mid high`. The Continuous configuration defaults to
`@smol high` with automatic work disabled.

A report records discovered and assessable sources, settings, model, audit status
and findings. A missing baseline yields an unknown conflict count. A partial
report may still contain verified findings. Finding states are active, stale,
disputed and resolved. Runtime and provider failures are audit status messages.

Hosted permission is checked independently from local file access. A remembered
Manual or recurring grant applies to its actual provider, endpoint, data
boundary, source scope and audit mode. Revocation prevents further dispatch and
current publication for the affected mode. Source navigation resolves evidence against current authorized
roots when the reference is selected.

Continuous Audit checks changed instructions against potentially conflicting
unchanged instructions. It reconciles current file evidence after restart and
tracks pending changes while paused. Automatic requests count at dispatch,
including baseline requests, failures and retries. Accounting survives a
restart. Lower model limits take precedence.

Configure host limits in AppRC under `runtime.services.instruction_audit` or
use their `LTCOOK_INSTRUCTION_AUDIT_` environment keys.

| Setting | Default |
| --- | ---: |
| `concurrent_requests` | 1 shared audit inference slot |
| `cooldown_ms` | 60,000 per Paseo workspace |
| `workspace_requests_per_hour` | 6 automatic requests |
| `runtime_requests_per_hour` | 12 automatic requests |
| `runtime_requests_per_day` | 24 automatic requests per rolling 24 hours |
| `max_input_tokens` | 16,384 per automatic request |
| `max_output_tokens` | 4,096 per automatic request |

## Installer reference

The Linux `ltcook-setup-linux-x86_64` contains an SDK manager, committed project
snapshot and exact lock. Install with `--yes --skip-setup`; updates use a newer
setup. AppRC owns managed runtime slots, not a `uv tool` environment.
No adjacent wheel, generated Python installer or shell wrapper is required.
The manual workflow builds assets only; no release has been published.

For editable registration, synchronize the checkout and run
`uv run --locked ltcook app install -e --yes --skip-setup`. Its `.venv` remains
developer-owned. `--command-directory` selects an existing directory already on
PATH without modifying shell profiles or overwriting unrelated commands.
`--desktop` requests a shortcut with the LTCook icon on Linux or Windows.
`--skip-setup` does not skip initialization. For checkout updates, run
`just sync` before repeating registration so the deployment bundle is rebuilt.
See the [installation guide](How-To-User-Guides.md#install-from-a-checkout).

## Uninstaller reference

AppRC lifecycle management owns installation records and supported removal.
`app uninstall --yes` removes the program and managed configuration, appdata,
cache, and state. `--keep-config` retains only the configuration directory,
including settings and secrets. `--remove-repository` selects the editable
checkout for removal. AppRC rejects that option if the checkout contains
configuration selected for retention.
Hooks are declared once in `[tool.apprc.distribution.hooks]`. Initialization
prepares prerequisites. AppRC checks for active managed command leases before
invoking the cleanup hook. Cleanup verifies the recorded detached runtime instance
and its process exit, then stops the recorded LTCook Compose project. The pending AppRC
uninstall operation blocks runtime admission through resource removal and
installation retirement. AppRC owns directory removal and removes symbolic
links without following their targets. No application file inventory is required.
LTCook's application-specific maintenance actions are limited to its deployment,
cache, logs, and coordination state. Removing the program does not authorize
purging unrelated Podman data, an external workspace, or an existing `lcook`
installation. Inspect the installed AppRC help and removal preview before
confirming removal; malformed ownership records should preserve data
for recovery rather than broaden cleanup.

## Installation placement

AppRC declares config, appdata, cache, and state as independent paths. The
installation authority is a separate fixed native location. The deployment is
normally under AppRC appdata; it contains the private Node executable, production
application bundle, per-workspace Pi locations and service receipt. Runtime
documents and SQLite coordination default to `<state>/runtime`; project facts
are cached under `<cache>/projects`. Use `ltcook app paths` and `ltcook app doctor --json` to
inspect recorded locations. Explicit resource relocation uses `app migrate`,
not a manual move or an edit to installation authority.

## Lifecycle and deployment assets

The initializer and maintenance actions live under
[`src/ltcook_distr/payload/app_lifecycle`](../src/ltcook_distr/payload/app_lifecycle).
AppRC initializes resources before invoking `actions:initialize` with pending
operation context. That hook provisions runtime/services without config edits.
Missing service secrets are saved only at explicit post-Ready starts.

[`package_assets.py`](../src/ltcook_dev/packaging/package_assets.py) creates and
validates the single canonical `src/ltcook_distr/bundle.zip`. It contains compiled
runtime/team code, Pi/Paseo plugin resources, services, manifests, production
lock and Node selection, excluding development dependencies. `BuildPy` copies
the validated archive; initialization safely extracts it while preparing Node.
An archive is necessary because SDK snapshot cleanup strips generated `dist`
directories, even inside staged package directories.

`just build-assets` prepares the archive for `just sync`, `just build`, and
AppRC editable updates. `just build-native` exports a
committed tree, builds assets inside that private tree and invokes AppRC's native
builder with the locked application graph. Authoring needs uv >=0.11.6, Rust and
LLVM; editable registration does not.

The Linux workflow emits wheel, sdist, `ltcook-setup-linux-x86_64` and
`SHA256SUMS`. Release staging verifies the embedded binding's app/distribution,
version, command and source commit plus exact native checksums before creating
the schema-2 release manifest. Legacy schema-1 script/zipapp manifests are not
accepted. The workflow creates no tag, GitHub Release or PyPI publication;
`RELEASE_PYPI := "false"` remains the hard publication gate.

<br>

# Configuration and public interfaces

## Environment variables

AppRC resolves each exact declared environment name. The settings bundle exposes
`app`, `runtime`, `paseo`, `pi`, `workspace_organizer`, `renamer`, `anthropic`,
`openai`, `google`, `openrouter`,
`context7`, `agent_browser`, `web`, `searxng`, `crawl4ai`, `podman`, `container`,
and `playwright` sections; their declarations are in
[`src/ltcook/config/sections`](../src/ltcook/config/sections).

| Name | Meaning |
| --- | --- |
| `LTCOOK_RUNTIME_STATE_DIR` | Global `runtime.state_dir`; defaults to `<AppRC state>/runtime`, containing documents and the default database. |
| `LTCOOK_DATABASE` | Global `runtime.database`; defaults to `<LTCOOK_RUNTIME_STATE_DIR>/coordination.sqlite`. Schema 4 is migrated to 5 on runtime startup; other incompatible schemas are rejected unchanged. |
| `LTCOOK_GUIDANCE_DIR` | Global `runtime.guidance_dir`; defaults to `<AppRC config>/guidance` with `rules/`, `skills/`, and an optional [`workflows/profile.json`](How-To-User-Guides.md#configure-mode-guidance-and-github-follow-ups). |
| `LTCOOK_RIED_CACHE_DIR` | Launch-derived `<AppRC cache>/projects`, holding the single versioned RIED cache. |
| `LTCOOK_INSPECT_ENABLED` | `runtime.inspect_enabled`. Enables file exploration for agents with an existing workspace file-read grant. Defaults to `true`. Set `false` to opt out. |
| `LTCOOK_COLGREP_CACHE_DIR` | Launch-derived `<AppRC cache>/colgrep`, holding workspace-scoped ColGREP indexes. |
| `LTCOOK_COLGREP_DEPLOYMENT` | Launch-derived `<global AppRC appdata>/deployment/colgrep`, holding the verified ColGREP executable, ONNX Runtime, and model snapshot. |
| `LTCOOK_LOCAL_INFERENCE` | Installation-wide local LLM policy. `auto` (default) uses a model-free compute GPU probe, `off` disables managed local LLMs, and `on` enables first-use preparation and local calls. |
| `LTCOOK_COLGREP_MODE` | Independent ColGREP mode at installation scope. `auto` (default) delegates device selection, `off` disables provisioning and ranked search, and `cpu` or `gpu` requires the selected backend. |
| `LTCOOK_OLLAMA_ENDPOINT` | Global `runtime.ollama_endpoint`. Ollama loopback HTTP URL with a port, default `http://127.0.0.1:11434`. Used by local model launchers, summarization, and summarizer readiness. |
| `LTCOOK_MODEL_TINY_LOCAL` | Global `runtime.tiny_local_model`. Ollama tag for `@local-tiny` and `ltcook_summarize`. Defaults to `hf.co/XHToken/Spark-X2.6-4B-GGUF:Q8_0`. LTCook prepares the tag on first use. |
| `LTCOOK_MODEL_LOCAL_CPU` | Global `runtime.local_cpu_model`. Ollama tag for `@local-CPU`. Defaults to `lfm3:1.7b-qad-q4_0`. |
| `LTCOOK_MODEL_LOCAL_EVALS` | Global `runtime.local_evals_model`. Ollama tag for `@local-evals`. Defaults to `bonsai-2:27b`. |
| `LTCOOK_SUMMARIZER_KEEP_ALIVE` | Global `runtime.summarizer_keep_alive`. Default `-1` keeps the loaded model resident. Use `0` to unload or a positive number of seconds. |
| `LTCOOK_SUMMARIZER_GENERATION` | Global `runtime.summarizer_generation`. Optional JSON object with `options` containing `num_ctx`, `num_predict`, and `temperature`. Supports optional `think`, `top_k`, and `repeat_penalty` (the latter two inside `options`). Streaming is disabled. The default Spark profile uses reasoning off, a 32,768-token context, a 512-token generation limit, and temperature 0.1. An explicit generation profile is used as supplied. A smaller context reduces the supported source byte limit. |
| `LTCOOK_BRIEF_EXECUTABLE` | Launch-derived pinned `brief` executable in the LTCook deployment; development may select a matching PATH binary. |
| `LTCOOK_SESSION_MEMORY_DELEGATION` | Global `runtime.session_memory_delegation`. Set `true` to add original conversation evidence to Core assignments. Defaults to `false`. |
| `LTCOOK_TEAM` | `AppSettings.team`; CLI Session creation default, `default-minimal`. GUI Sessions choose their Team independently. |
| `LTCOOK_SESSION` | Optional explicit Session identifier used to resume a project chat; opening a project without it creates a fresh Session. Global startup creates none. |
| `LTCOOK_TEAM_INSTANCE_ID` | Runtime-derived identifier for the persistent TeamInstance shared by Sessions on the same selected team and canonical workspace. |
| `LTCOOK_JS_ROOT` | JavaScript runtime root; source development uses the checkout root, and installed launches use `<deployment>/app`. |
| `LTCOOK_WORKSPACE` | Project path supplied for an explicit project launch; absent for idle server startup. |
| `LTCOOK_DEPLOYMENT_DIR` | LTCook-owned deployment location, normally beneath AppRC appdata. |
| `LTCOOK_MODEL_SMART` | `runtime.smart_model` sets `@smart` and `@plan`. Defaults to `anthropic/claude-opus-5-5`. |
| `LTCOOK_MODEL_SMOL` | `runtime.smol_model` sets `@smol` and `@tiny`. Defaults to `anthropic/claude-haiku-5-5`. The `@tiny` preset uses low reasoning. |
| `LTCOOK_TOOL_OUTPUT_COMPRESSION_ENABLED` | Host-wide `runtime.tool_output_compression_enabled`. Defaults to `true` for qualified managed tool results. Restart the runtime after changing it. |
| `LTCOOK_MODEL_MEDIUM` | `runtime.medium_model` sets `@mid`. Defaults to `anthropic/claude-sonnet-5-5` with high reasoning. |
| `LTCOOK_MODEL_EXPENSIVE` | `runtime.expensive_model` sets `@expensive` and `@review-art`. Defaults to `anthropic/claude-fable-5-2`. |
| `LTCOOK_ANTHROPIC_API_KEY` | `runtime.models.anthropic.api_key`, an AppRC secret. Anthropic Console API key for Pi's `anthropic` provider and hosted Agent Evals. Claude subscription tokens (`sk-ant-oat…`) are rejected. Keep it in an untracked `.envrc.private`. |
| `GEMINI_API_KEY`, `OPENROUTER_API_KEY` | Optional provider credentials declared as secrets. |
| `OPENAI_API_KEY` | Optional AppRC secret for custom child tooling. Managed LTCook OpenAI models use the Codex sign-in. |
| `LTCOOK_API_TOKEN` | Runtime API credential, created in AppRC secret storage during explicit setup. |
| `LTCOOK_PASEO_PASSWORD` | Optional secret for Paseo API and WebSocket authentication; it does not protect the static web UI. Never include it in a URL. |
| `LTCOOK_PASEO_LISTEN` | Paseo listener address; defaults to `127.0.0.1:6767`. The runtime prints the actual listener at startup. |
| `PASEO_HOME` | Mutable Paseo data home; defaults to `<LTCOOK_DEPLOYMENT_DIR>/paseo` and must stay inside deployment but outside `<LTCOOK_DEPLOYMENT_DIR>/app`. |
| `PI_CODING_AGENT_DIR` | Workspace-specific Pi home; defaults to `<LTCOOK_DEPLOYMENT_DIR>/workspaces/<workspace-id>/pi` and must remain within the deployment. |
| `LTCOOK_PI_AUTH_DIR` | Global `runtime.pi_auth_dir`. Defaults to native Pi's `~/.pi/agent` for shared credentials for providers other than OpenAI. |
| `LTCOOK_SEARXNG_URL` | SearXNG endpoint; its declared default is `http://127.0.0.1:8888`. |
| `LTCOOK_CRAWL4AI_URL` | Crawl4AI endpoint; defaults to `http://127.0.0.1:11235`. |
| `CRAWL4AI_API_TOKEN`, `SEARXNG_SECRET` | Credentials passed to the Compose services and marked secret. |
| `LTCOOK_SERVICE_CONNECTION` | Service mode: `local`, `direct`, or `paseo-tunnel`. |
| `PODMAN_COMPOSE_PROVIDER` | Optional explicit Compose provider executable. |
| `LTCOOK_SSRF_ALLOW_RANGES` | Narrow comma-separated private ranges allowed for configured service access. |
| `LTCOOK_BROWSER_ENABLED` | Enable Pi browser extension integration; defaults to true. |
| `LTCOOK_CODESEARCH_ENABLED` | Enable hosted public-code search; defaults to true. |
| `LTCOOK_CONTEXT7_ENABLED` | Enable optional hosted Context7 MCP integration; defaults to false. |

The runtime's ready line prints `Paseo <listen>`. Open `http://<listen>/` in a
browser to use Paseo's bundled web UI. Open a new native conversation, choose
its model and management option, and send a message to start it. A managed Pi
draft offers **No Team** and eligible installed Teams. Merely starting the UI
or selecting a directory does not create agents.

AppRC setting paths for these secrets are `runtime.api_token`,
`web.crawl4ai.api_token`, and `web.searxng.secret`; the typed bundle fields are
`config.runtime.api_token`, `config.crawl4ai.api_token`, and
`config.searxng.secret`. Setting-update plans use the declared environment names
`LTCOOK_API_TOKEN`, `CRAWL4AI_API_TOKEN`, and `SEARXNG_SECRET`, not the dotted paths.

Other declarations across these sections configure Pi/Paseo paths and ports,
diagnostics, browser paths, API listeners, and service configuration. See the
source declarations for the complete exact names. Never print the raw
launch environment: it can contain credentials. Secret redaction is presentation,
not encryption of the AppRC-managed files.

### Tool Output Compression

Stock Codex and ordinary Pi agent sessions retain native tool output. See the
[feature support matrix](Feature-Support.md) for harness coverage.

Qualified managed Pi results can substitute verbatim diagnostic excerpts in
model context while Pi keeps its native result, structured data and execution
status. Eligible sources include completed Bash, whole diagnostic `.log` reads,
and direct MCP calls that return a single text block without additional
structured content. Explicit read ranges, native clipping, mixed content and
nested programmatic calls use native handling. Search and Locate use their
existing result handling. The runtime starts considering output at 2,000 estimated
tokens and uses hosted `@smol` with reasoning off. The complete extractor
request must fit 8,000 estimated tokens and 32,000 bytes. Eligible output
must already be authorized for the extractor's provider. Exact data,
native-clipped results and unsupported paths use native handling.

Use `nativeOutput: true` on a supported invocation that needs its original
model-facing result, subject to Pi's native limits. To inspect omitted text,
the model can use the current agent session's reference with
`ltcook_original_tool_output`. Prefer a line range or literal search with
surrounding context. Full retrieval has a byte limit. Retrieval reads Pi's
retention under the current grant and never executes the command again.

**Activity → Open Details → Tool Call Details** shows the recorded native
output and the exact committed projection when available. It also shows
estimated main-model savings, observed extractor use, cache status and
omitted ranges for that occurrence. The shared cache holds up to 256
validated selections for identical authorized extractor requests and clears
when LTCook restarts.

### Workspace service settings

The settings in [`sections/services.py`](../src/ltcook/config/sections/services.py)
apply to the whole LTCook-managed Paseo host. They are resolved from global
AppRC settings and original shell inputs, ignoring project overlays. Changes
apply when the runtime next starts. The typed bundle exposes
`config.workspace_organizer` and `config.renamer`.

| Environment name | AppRC setting | Default | Effect |
| --- | --- | --- | --- |
| `LTCOOK_WORKSPACE_ORGANIZER_ENABLED` | `runtime.services.workspace_organizer.enabled` | `true` | Enable standard label maintenance, classification, and eligible automatic archival. |
| `LTCOOK_BUGHUNTER_ENABLED` | `runtime.services.bughunter.enabled` | `true` in `dev` mode, `false` in `user` mode | Enable diagnostic intake and manual read-only BugScan for the runtime. An explicit setting overrides the mode default. |
| `LTCOOK_BUGHUNTER_MODE` | `runtime.services.bughunter.mode` | `dev` for editable installations, `user` otherwise | Override the startup mode. Scoped BugFix work in `dev` requires a standing grant. |
| `LTCOOK_BUGHUNTER_ACTIVE_MINUTES` | `runtime.services.bughunter.active_minutes` | `45` | Active time shared by investigation and repair. |
| `LTCOOK_BUGHUNTER_MANUAL_MODEL_REQUESTS` | `runtime.services.bughunter.manual_model_requests` | `12` | Provider request ceiling for a manual investigation without a Dev grant. |
| `LTCOOK_WORKSPACE_ORGANIZER_AUTO_ARCHIVE` | `runtime.services.workspace_organizer.auto_archive` | `true` | Enable automatic archival while Workspace Organizer is enabled. Set the inactivity period under **Services → Workspace Organizer → Auto-archive**. The default is 7 days. |
| `LTCOOK_RENAMER_ENABLED` | `runtime.services.renamer.enabled` | `true` | Enable first-prompt naming. |
| `LTCOOK_RENAMER_WORKSPACES` | `runtime.services.renamer.workspaces` | `true` | Name workspaces from their first prompts, with up to 25 Unicode grapheme clusters. |
| `LTCOOK_RENAMER_TABS` | `runtime.services.renamer.tabs` | `true` | Name agent tabs from their first prompts, with up to 20 Unicode grapheme clusters. |

Workspace classification uses the first nonempty conversation context and then
12-hour attempt intervals, with a changed conversation or Git revision required.
Its first valid proposal may receive one early retry after at least 60 seconds
if new content made it stale and the workspace is idle; the regular deadline
stays fixed. Renamer uses the workspace's or agent tab's first accepted user
prompt. Its workspace preference applies to both titles and respects the
host-wide AppRC settings. Paseo checks the preference and manual overrides
before applying a proposal. See the
[service explanation](Explanations.md#workspace-organizer) and
[settings guide](How-To-User-Guides.md#change-the-service-settings).

**Services → Workspace Organizer** exposes read-only service status and archive-protection
diagnostics. Automatic archive requires the connected Paseo daemon's verified
directory-preserving HTTP operation; an unavailable operation leaves the
workspace active. It keeps all working-directory files and skips project
teardown, including for Paseo-owned worktrees. Manual native archival can still
remove an owned checkout.

## Configuration files

| File or path | Meaning |
| --- | --- |
| [`src/ltcook/config/apprc.defaults.env`](../src/ltcook/config/apprc.defaults.env) | Packaged AppRC defaults. |
| AppRC user env and secret files | Saved user settings and credentials beneath declared AppRC paths. |
| Initialized AppRC workspace settings and secrets | Optional project overrides; named registration is not required for a project path. |
| Arbitrary workspace `.env` files | Not owned or loaded by LTCook automatically. |
| `<appdata>/deployment` | Private Node, production application and service receipts. |
| `<state>/runtime/documents` | Registered workflow document storage before checkout adoption. Core resolves each document by its stable identity. |
| `<state>/runtime/coordination.sqlite` | Runtime coordination, document references, decisions and approval metadata. |
| `<LTCOOK_RUNTIME_STATE_DIR>/workspace-organizer.json` | Workspace observations, classification deadlines, and archive state; separate from AppRC settings. |
| Managed Paseo workspace and agent records | Auto-rename preference, first-prompt naming state, and manual title overrides. |
| `<cache>/projects` | Lazily refreshed declarative facts; Git state is refreshed separately. |
| `<LTCOOK_DEPLOYMENT_DIR>/paseo/config.json` | Paseo configuration written by the Node host; the home also holds mutable Paseo data. |
| `<LTCOOK_DEPLOYMENT_DIR>/workspaces/<workspace-id>/pi` | Workspace-specific Pi home; `write-native-config` writes its private `web-search.json`. |
| `<PI_CODING_AGENT_DIR>/settings.json.ltcook-extensions.json` | Versioned exact ownership of LTCook-managed extension paths; independent extensions remain in `settings.json`. |
| `<LTCOOK_PI_AUTH_DIR>/auth.json` | Shared Pi-managed API keys and OAuth credentials for providers other than OpenAI. |
| `<LTCOOK_DEPLOYMENT_DIR>/logs/backend.log` | Private append-only captured runtime stdout/stderr, followed alongside telemetry and Paseo daemon output by bare `ltcook`. |

`resolve_launch()` uses AppRC `current_env_mapping()` for each section and
preserves original shell provenance. Global startup explicitly excludes workspace
selection; project settings are optional. The auth directory is always resolved
from global settings. Shell exports retain normal precedence; one project's
merged environment is not used as the next project's shell input. See the
[configuration explanation](Explanations.md#configuration-files) and
[Pi authentication guide](How-To-User-Guides.md#authenticate-with-pi).

## Team API

The public import is `@ltcook/runtime/team-api`, authored in
[`runtime/src/team-api/index.ts`](../runtime/src/team-api/index.ts).

| Member | Type | Purpose |
| --- | --- | --- |
| `apiVersion` | `3` | Current clean prototype contract; old APIs are rejected. |
| `definition` | `TeamDefinition` | Identity, members, separate rule/skill refs, routing and review policy. |
| `selectAssignee(context, eligible)` | optional function | Returns an eligible member key; Core validates and persists before dispatch. |

Members declare keys, names, roles, eligible `workTypes`, model alias, optional `thinking`,
lifetime, read-only policy, `rules` and `skills`. Resources have path, URL and
rule/skill kind. Use unprefixed `modelAlias` values such as `plan`. Omit
`thinking` to inherit the alias preset or provider default. Use `none` for
explicitly disabled reasoning. A session selection affects its Leader only.
See the [model alias table](How-To-User-Guides.md#choose-a-model-alias).

Teams have one default route per work type:

| Work type | `default-minimal` | `default` |
| --- | --- | --- |
| `design` | Leader | Leader |
| `plan.prefill` | Adjutant | Adjutant |
| `plan.finalize` | Leader | Leader |
| `task.execute` | Leader | Senior |

Leader can schedule among eligible execution members. The optional hook receives
read-only work context and eligible members, without a privileged runtime handle
or user approval authority. There are no `activateService`/`activateAgent` hooks.
`TeamDefinition.leaderKey` names the canonical `leader` member. The built-in
selections are `default` and `default-minimal`; other Teams must be managed local
`teams/` workspaces with locked dependencies and valid API v3 exports. See the
[selection-hook example](EXAMPLES.md#select-an-assignee-through-team-api).

Independent-review eligibility, dispatch and current Pass-revision checks remain
the full Team's policy. Minimal permits self-review. Task, Step and report changes
advance the Pass revision and require a current accepted review when required;
Plan execution approval is a separate gate. A completed Pass remains final.

## Guidance API

`@ltcook/runtime/guidance-api`, authored in
[`runtime/src/guidance-api`](../runtime/src/guidance-api), describes Rule/Skill
resources and inspection. Sources use Core, Team, Mode, Project and User scopes.
Core includes applicable Mode instructions in the admitted turn. Native policy
lists their package and relative path. The Pi bridge records the resources it
inserts in the prompt. Rules
enter applicable standing context; skills use Pi's native parser and discovery.
Descriptions are advertised; bodies and references remain on demand. Bundled
functional skill names use the `ltcook-` prefix. Personal skill names and invocation settings come from User guidance.

`ltcook guidance inspect` reports each resource's name, path, scope, kind,
applicability, native loaded state and explicit-only setting, plus source-specific
diagnostics. Repeated discovery of one physical file is deduplicated; distinct
resources with conflicting names fail. Missing required guidance blocks activation.
Native project trust remains authoritative. Global User guidance is resolved from
AppRC before native HOME changes. Required Core rules and guards cannot be
removed by optional resource settings. Imported text and notices retain recorded
provenance under `runtime/resources`.

## Workflow API

`@ltcook/runtime/workflow-api`, authored in
[`runtime/src/workflow-api`](../runtime/src/workflow-api), contains planning,
document references, decisions, approvals and work results.
[`commands.ts`](../runtime/src/workflow-api/commands.ts) is the single authoritative
TypeBox schema; public command types and agent-facing input schemas derive from it.
The `ltcook_team` native tool uses that schema and Core enforces actor permissions.
A managed Session can bind a native conversation with No Team. Its Team identity
and TeamInstance reference are absent while the native owner retains Core
workflow authority. A Plan presentation includes the resolved review mode and
requirement for each Pass. Approval stores those obligations independently of
the agent later assigned to review the candidate.

The authenticated Session Team operation accepts the focused native agent ID,
a target Team selection, the expected binding revision, and a request ID.
Activity reads the applied Team, pending request, provider support and any
known blockers from Core. Pi reload verifies native identity and effective
Team guidance before Core advances the revision. The outgoing authority is
fenced at that revision. Archived members keep their native transcript IDs
and existing Task and report references.

Managed Codex projects compatible Leader rules as developer instructions for
the native thread. Core checks the installed Team before opening the Session
and reports the affected resource when stock Codex cannot apply it. Codex keeps
its native personal and project discovery. Tests with stock Codex 0.171.0
observed both old and new developer instructions after same-thread resume and
found that a Team skill outside the native discovery roots stayed unavailable.
Activity therefore keeps Codex Team changes unavailable on that thread.

`pass.create` records a Pass. See [domain terminology](Explanations.md#domain-terminology)
for the definitions of Pass and Task. Task acceptance and workflow delivery
criteria are separate from those definitions.

Scheduled Pass `task.create` requests use stable `requestId` values and may
register `assigneeKey`, `dependencyIds`, `verificationRequirements`,
`approvalScopes` (`{action, resourceId, revision}`), and `correctionOfTaskId`.
`task.update` may change dependencies only while pending and unassigned.
`task.retry` supplies `taskId`, stable `requestId`, and a completed linked
`correctionTaskId` when required. A scheduled `report.create` declares
`outcome` (`success` or `failure`) and `verification` entries with `requirement`,
`result` (`passed` or `failed`), and nonempty `evidence`. Required successful
entries and exact user approvals gate completion. Pass review responses identify
the current review assignment and revision. `review.create` also accepts the
same named `verification` entries when its review Task declares requirements;
acceptance requires passing evidence and every exact approval scope on that Task.
Consult the authoritative schema
for required and optional fields; standalone and planning work retains manual
assignment/status behavior.

`/v1/snapshot` exposes saved Tasks, assignment attempts, gates, and blockers.
Dependency waits, unmet verification/approvals, unavailable members, and uncertain
sends remain visible through the existing Paseo views. Duplicate events are
idempotent only when identical. An interrupted send becomes uncertain and is
never replayed automatically.

### Repository inventory

`ltcook_ried` uses the workspace bound to the Session or MCP grant. Native Pi
can also bind inventory directly to its current workspace. The authenticated
Team route is `POST /v1/ried`. Requests accept the following operations.

| Operation | Arguments | Result |
| --- | --- | --- |
| `summary` | None | Compact layout, languages, host platform, and current Git counts. Untracked directories can be grouped in the count. |
| `section` | `section: repository\|git\|host\|recipes\|workflows` | Detailed inventory for the selected section. |
| `refresh` | None | Rebuilds cached metadata and returns the full inventory with current Git counts. |
| `map` | Optional `target`, `maxDepth`, and `maxEntries` | Bounded workspace-relative directory and file paths. The default is the workspace root, depth 3, and 100 scanned entries. Limits can be raised to depth 8 and 256 scanned entries. |
| `outline` | Explicit workspace-relative `target` | A `brief outline` of a source file or up to 12 source files in a directory. Requires trusted file-read access and limits the returned text to 12,000 characters. |

Maps, directory outlines, and the repository, recipes, workflows, and Git sections
accept the path fields of [Repository filtering](#repository-filtering).
Git filters apply to changed, untracked, and base-comparison file lists and
their counts. Scoped repository and recipe inventories bypass the shared
metadata cache. An excluded required Just import produces partial recipe
inventory with a diagnostic.

The repository section includes source and test directories, detected tools
and configuration files, scripts, resources, agent instructions, conventions,
and platform metadata. Command provenance indicates whether `brief` inferred a
command or observed a project script. Discovery reports these commands as data.
Just recipe metadata supports literal workspace-local includes. Unsupported
include syntax produces a partial result with a diagnostic.

Use `{"operation":"section","section":"workflows"}` with a workspace file-read
grant. RIED reads the current checkout on demand, including uncommitted changes,
and reports bounded evidence from task runners, package scripts, development
directories, documentation, and CI. An invocation includes literal arguments
when the source supports them. A lead points to a source that needs inspection.
The `ownership` field classifies the evidenced location as `agent-owned`,
`repository-owned`, or `unclassified`. It grants no trust or execution
authority. For a documented Bash or uv script invocation, `source` identifies
the guide and `workflowSource` identifies the verified script in the checkout.
RIED requires an explicit repository-root instruction immediately before the
shell block, such as “Run these commands from the repository root:”.
The inventory returns at most 40 entries, interleaved by source. Use text or
regular expression filters on workflow names to focus a large source.
The inventory does not execute recipes or grant permission to run them.

The host section reports whether `git`, `just`, `uv`, `bun`, `node`, `python`,
`podman`, `jq`, and `yq` are available on the session's `PATH`. It checks
executable paths outside the workspace without running the tools.

The Git section reports branch, HEAD, upstream, locally known default branch,
remote names, worktrees, staged and unstaged changes, and untracked files.
It reads the default from local remote HEAD references when available. Git
records are scoped to the workspace. A Git worktree root can also report
registered worktree paths as metadata. Set `base` on a Git section request to
compare a local branch, tag, or commit with HEAD. Uncommitted changes appear
in the separate status lists. Git discovery uses local, read-only commands.

The response envelope includes `schemaVersion: 1`, `provider`, `capturedAt`,
`status`, `partial`, `truncated`, and `freshness`. `diagnostics` contains the
existing display messages and `diagnosticDetails` contains their structured
`source`, `code`, and `message` fields. Combined RIED responses report the
metadata cache's freshness alongside separately sampled Git information.
Common generated and credential paths, symlinks, and junctions are excluded
from map traversal and provider staging. On WSL, `os` is `linux` and `wsl` is
`true`.

Ordinary Paseo Pi and Codex calls use local Streamable HTTP at `/mcp`.
LTCook issues a workspace-scoped bearer during an authenticated launch or
resume. A warm reopen in the same workspace reuses the grant. Archiving the
chat or changing its authorized workspace revokes the grant. Restarting the
runtime clears in-memory credentials, and reopening a chat configures a new
connection. Both harnesses receive the same enabled workspace tools, including
`ltcook_ried` with source outlines, `ltcook_repo_search`, `ltcook_repo_locate`,
file and text `ltcook_summarize`, and the web tools. Clients may qualify these
names with the server name `ltcook_workspace`. Team and standalone Pi can also
use Search and Locate through their native LTCook integration.

| `mode` | Provider | Meaning of `query` |
| --- | --- | --- |
| `hybrid` (default) | ColGREP | Rank results using keyword and semantic signals. |
| `semantic` | ColGREP | Rank by meaning alone. Use it when common words produce irrelevant keyword matches. |
| `exact` | ripgrep | Find a case-sensitive whole word. |
| `literal` | ripgrep | Find a case-sensitive substring. |
| `regex` | ripgrep | Find matching lines using ripgrep's default regex engine. |

The `limit` ranges from 1 to 20 and defaults to 8. In lexical modes, put the
search text or expression directly in `query`. Apply optional
[repository filters](#repository-filtering) in any mode. Source search uses
RIED's exclusions for common credential paths and generated directories.

Results carry `path`, `startLine`, `endLine`, `excerpt`, and an optional symbol
`name`. Paths are relative to the workspace and use forward slashes. Line
ranges are one-based and inclusive. `excerptTruncated: true` identifies a
verified excerpt clipped to 2,000 characters.

Search and Locate show a workspace-relative path and an explicit line number
beside each displayed source line. A clipping notice identifies excerpts that
omit source or end partway through a line. MCP `structuredContent` and Pi tool
details still carry the original excerpt and range.

The response identifies the provider and retrieval kind as `colgrep` and
`ranked`, or `ripgrep` and `exhaustive`. It also includes `capturedAt`,
`freshness`, `partial`, `truncated`, and structured `diagnostics`. `partial`
signals that some evidence was dropped or retrieval failed to finish.
`truncated` signals a result, candidate, or excerpt limit. `ready` includes a
`results` array, which can be empty. `indexing` reports an index that is still
being built. `unavailable` reports operational failures such as missing assets
or a failed search. Both include a `hint`. Invalid input and denied workspace
access still return tool errors, and cancellation aborts the call.

The search call has a two-minute deadline. Indexing is scheduled separately
for active authorized worktrees and can continue after a search is cancelled.
During an initial build or recovery, hybrid search can return partial
`ripgrep` evidence with a `lexical-fallback` diagnostic. Semantic mode
reports that ranked retrieval is unavailable until a generation is published.
Lexical search uses an existing `rg` on the runtime's trusted executable path.

When ColGREP is enabled, LTCook setup installs ColGREP 1.8.5, ONNX Runtime 1.23.0, and the
`lightonai/LateOn-Code-edge` snapshot
`4bcdf5ed93f791259eb130b577a240f753d68dd8`. Asset failures affect repository
search only. Repeat [LTCook setup](How-To-User-Guides.md#install-from-a-checkout)
for your installation to restore the managed assets.

#### Repository filtering

Pass an optional `filter` to Search, Locate searches and traces, or a supported
RIED operation. Each field takes a list of rules. Any rule can satisfy its field.
Every populated inclusion field must match, and any exclusion takes precedence.
An empty list has no effect.

| Field | Rule |
| --- | --- |
| `includePaths`, `excludePaths` | Match the workspace-relative path against globs. |
| `includeText`, `excludeText` | Match literal text anywhere in the verified retrieval unit. |
| `includeRegex`, `excludeRegex` | Match a regular expression anywhere in the verified retrieval unit. |

Use forward slashes and case-sensitive paths. `*` and `?` match within a
segment, and a full `**` segment matches across directories. For example,
`src/**` selects a subtree, `**/generated/**` selects generated subtrees,
and `.config/**` selects a hidden directory explicitly. A directory matching
an exclusion also excludes its descendants. Use literal text for ordinary
words and phrases. Regex filters use the RE2 dialect, with case-sensitive
matching by default, bounded pattern and input sizes, and errors for unsupported
syntax such as lookaround and backreferences.

Content rules operate on the verified matching line in lexical search and the
verified source chunk in ranked search. Locate can add context for display
after filtering and follows connections within the same path scope. Filters
apply at query time against the existing index. The response reports effective
rules, observed rejections, and any candidate-budget exhaustion.

Replace previous `paths` arguments with `filter.includePaths`, using `/**`
to include a directory's descendants. Replace a positive `pattern` filter with
`filter.includeRegex`. Search's `mode: "regex"` still applies ripgrep regex
syntax to the search `query`.

#### Repository Locate

`ltcook_repo_locate` uses the same repository-search access and verified
workspace-relative paths as `ltcook_repo_search`. Supply exactly one lookup.

| Input | Result |
| --- | --- |
| `symbol` | One exact ripgrep stage. |
| `symbols` | Up to four distinct, single-line symbols. Results keep input order, with separate limits and diagnostics per symbol. |
| `query` | One ranked ColGREP stage. Hybrid can add one exact ripgrep follow-up. Set `mode: "semantic"` for a single semantic stage. |
| `location` | Open `{path, line, maxLines?}` from a previous hit. Defaults to 24 lines, with a maximum of 60. |
| `trace` | Follow several leads for one question and return their shared evidence, connections, and gaps. |

For a location, `source` includes the anchor and a numbered excerpt. Locate
selects the smallest enclosing JavaScript, TypeScript, or Python function,
class, or recognized test that fits the budget. If none fits, it can return a
shorter excerpt near the anchor. The optional `block` gives the enclosing
range and `complete` indicates whether the entire block is displayed.

Locate returns up to three candidates per role in each search stage. Exact
search reserves separate slots for definitions, callers, tests, and references
during the scan. The stages share checked source snapshots within the request.
The hybrid follow-up uses the first ranked hit with a simple identifier that
occurs as a whole identifier in its verified, unclipped excerpt. Hybrid Locate
uses eight candidates by default. The top-level `mode` applies only to
`query`. Semantic mode uses the published index and reports an unavailable
index directly. Roles reflect recognizable JavaScript, TypeScript, and Python
syntax and test paths. Exact definitions, callers, and tests can include up to
two following lines.

Supply `follow: true` on a symbol or hybrid lookup to request one verified
JavaScript or TypeScript connection per exact stage. A `connections` entry gives numbered
source locations for both ends of a relative import, a re-export, or a simple
delegating wrapper. An imported wrapper target stops at the import statement.
Dynamic or ambiguous links can be omitted. Optional `paths` constrain hits,
location lookups, and both ends of a connection.

Use `trace: {question, mode?, leads?}` when an answer needs evidence from several files.
Supply up to four independent `{mode, query}` leads. Use `semantic` to rank by
meaning alone, `hybrid` when keywords aid ranking, `exact` for an identifier,
and `literal` for a string such as an RPC route or environment variable.
Without explicit leads, Locate searches up to four question clauses separated
by question marks or semicolons. Add `mode: "semantic"` inside `trace` to make
all generated leads semantic. Choose either a trace mode or explicit leads.

Searches run in parallel. Ranked leads use a complete cached index and report
an unavailable gap if none exists. Run a ranked repository search with index
updates enabled to build or resume that index. Exact and literal leads work
independently of ColGREP. Hybrid leads can seed bounded exact lookups for
verified callable or class names. Semantic leads follow verified connections
from ranked evidence without adding exact lookup results. Trace follows up to
three verified JavaScript or TypeScript connections per path, including direct
calls whose bindings can be resolved. Trace requests follow automatically.

Each `trace.evidence` entry has an ID and a source range. Tools render its
excerpt with line numbers. Each lead lists its `evidenceIds` and `gaps`.
Connections reference those IDs and the anchor line at both ends.
`shared-literal` links show two files containing
the same route or setting name. Check the excerpts to establish what each file
does with the value. Evidence is deduplicated and bounded to 24 excerpts, 12,000
source characters, and 12 connections. The traversal has a 15-second deadline.
Gaps distinguish missing matches, unavailable or incomplete search, unresolved
connections, and exhausted budgets. Read the lines that support each claim and
use additional reads to close specific gaps.

Optionally provide `base` with Search or a Locate search stage, for example
`"base": "main"`. This prioritizes paths changed between the local base and
`HEAD`, staged, unstaged, or untracked paths, and tests with matching file stems.
Other matches remain eligible. Ranked modes reorder a bounded set of ColGREP
candidates. A resolved `base` includes the reference and commit. Git failures
emit diagnostics and the repository search can still return matches.

`followUp` is `not-needed` for exact and location requests, `attempted` after an exact
follow-up returns an outcome, and `no-verified-symbol` when ranked evidence
contains no eligible name. `initial-unavailable` covers an initial indexing or
unavailable outcome. `failed` covers a follow-up that failed before returning
a search outcome. `deadline` identifies work interrupted by the overall search
deadline. Completed searches remain available in partial responses.

#### Deliver

`ltcook_deliver` appears in eligible managed Pi and Codex Sessions during
authorized preparation and execution. Core pins the repository, checkout,
branch, target and native Task. The coordinator owns mutations. Ordinary Git
and GitHub commands retain their existing permissions for appropriate work
outside that binding, including reads of unrelated issue or PR state.

Use `{"action":"status"}` for current delivery and publication references.
`diff` and `history` provide bounded local evidence. A commit specifies
`paths` or `staged: true`, together with `message` or `messageFile`. Preparation
commits can cover the settled Design and authorized validation paths.
`push` and `pr` publish or adopt the verified branch and its draft.

Publish with `{"action":"publish-document","document":"plan"}`. The available
documents are `design`, `plan`, `tasks` and `report`. The Plan source is its
exact presented revision and Tasks come from Core state. Provide a
publication-ready report with `body`. `publish-index` updates the managed
description section and `set-lifecycle` reconciles the lifecycle label.
Oversized documents use linked parts. Read back the managed IDs and URLs
before relying on a write. `recover` reconciles the returned `operationId`
through the existing journal.

The approved integration Task and its dependencies supply verification and
review evidence. Deliver uses GitHub's ordinary merge-commit endpoint and
checks the reviewed head, observed target and exact resulting tree. Real
GitHub permissions and repository protections apply. The verified cleanup
Task can retire the checkout and preserve its documents in runtime storage.
If the configured pre-push or reference-transaction hook needs a native Git
route, use the repository's existing authorized route.

An authenticated user can run `ltcook planning abandon --session SESSION
--plan PLAN_ID` for preparation or use `--pass PASS_ID` for approved work.
The coordinator can then reconcile the abandoned draft and preserve useful
evidence through Deliver. Interrupted or rejected approval leaves preparation
available for revision. The `abandon` response reports PR closure and local
retirement separately. Inspect `retirement.removed` and
`retirement.associationReleased` before reporting completion. A local blocker
can remain after the PR closes. Core keeps the abandoned branch.

#### Retire a linked worktree

From outside an idle linked checkout, use
`ltcook worktree-retire REPOSITORY_ROOT ABSOLUTE_CHECKOUT` for explicitly
authorized native retirement. For a managed checkout, use Deliver in its
existing abandonment scope. The native command uses the shell's permissions.
After a successful ordinary retirement, report `ltcook_worktree release` with
the original path when that tool is offered.

The helper records the branch and revision, verifies a staged patch against
that revision, and moves the original checkout directory into a private
sibling archive. It verifies the moved directory before asking Git to remove
the original registration. The archive retains working files, deletions,
symbolic links, untracked and ignored contents, and `manifest.json`. Both
entries report the archive path, branch, revision, removal result and any
blocker. A checkout must be attached to a branch. The operation refuses
conflicts, intent-to-add entries, in-progress Git operations, nested Git metadata, hard links,
special files, and trees above 50,000 entries or 512 MiB of file contents.
Keep the checkout idle through retirement.

For recovery after successful retirement, read the revision from
`manifest.json`. Create an empty linked checkout at that exact revision with
`git worktree add --no-checkout -b RECOVERY_BRANCH NEW_CHECKOUT REVISION`.
From the recovery checkout, run `git read-tree REVISION` and, if the archive's
`staged.patch` is nonempty, use `git apply --cached ABSOLUTE_PATCH_PATH`.
Copy the contents of the archive's `checkout/` into the recovery checkout,
preserving modes and symlinks and excluding its `.git` marker. Check staged and unstaged status before
continuing. The archive can contain private ignored files. Keep it local.

On a confirmed Git removal failure the helper restores the original path
when possible. If it reports a blocker and leaves the preserved directory in
the archive, keep both paths and inspect Git's registration before recovering.
An interrupted move can leave `git-link` beside `checkout/`. If Git still
lists the original checkout and its path is vacant, restore that marker as
`checkout/.git` and move the directory back to its original path. If Git has
already unregistered the checkout, use the new-checkout recovery procedure.
If interrupted after taking Git’s index lock, remove only the original
linked checkout’s `index.lock` whose full contents match the manifest’s
`indexLockToken`, after confirming the retirement process has exited.

#### File exploration

`ltcook_explore_file` reads one relative file path in the authenticated workspace.
Ordinary Pi and Codex in Paseo can use it with a workspace read grant. Trusted
standalone Pi can also use it. On Linux, managed Pi offers it when the current
checkout has a read grant and `runtime.inspect_enabled` allows it. The discovery
cue follows tool exposure. Usage examples are in the tool help.

Supply `file` alone for the adaptive `auto` overview. Use `mode: "structure"`
for a structural description or `mode: "get"` for exact values. For
JSON-compatible formats, `paths` accepts up to 16 expressions in an RFC 9535
subset with member names, array indices, and child wildcards. For example,
`$.agents[*]` explores a collection, and
`$['agents'][0]['model']` identifies one value. Use quoted member selectors
for keys such as `$['build-system']`. Follow returned source line ranges when
available.

The explorer accepts UTF-8 JSON files up to 16 MiB and other supported formats
up to 2 MiB, subject to depth, node, query-work, and parser resource limits.
Large JSON overviews can report an exact collection count and
selectors derived from sampled records. The overview identifies large strings
by their selector and length. Use a CLI fallback for a bulk export that exceeds
the tool's output budget.

The explorer detects JSON, TOML, YAML, XML, CSV, and Markdown from their extensions. Use
`options.format` for another extension. For multi-document YAML, select the
zero-based document shown in the overview using `options.document`. A missing
path is distinct from a path with a null value. Exact retrieval preserves
numeric precision and TOML temporal types. Duplicate keys and unsupported
YAML constructs return diagnostics.

For Markdown (`.md` or `.markdown`), a file-only request or `mode: "structure"`
returns heading text, level, and the 1-based inclusive section line range.
An enclosing section includes its nested headings. Read a range with
`{"file":"guide.md","mode":"get","lines":{"start":12,"end":20}}`.
Pass a returned cursor with the same request to continue within the response budget.

Use `select` with a filter such as `$.agents[?(@.enabled == true)]`.
Each filter compares one member or index path with one scalar using
`==`, `!=`, `<`, `<=`, `>`, or `>=`. The subset allows one comparison per
filter. Use `fields` such as `["$.id", "$.model"]` relative to each selected
record. A missing operand can satisfy `!=`. Projected rows share the returned
columns. A missing index identifies a cell absent from that record. The
original record path remains reusable.

Use `aggregate` with paths selecting numeric values in a JSON-compatible
format. For example, `$.people[*].candidates[?(@.rank == 1)].match_score`
selects top-ranked scores. The explorer reports the match count, numeric count,
minimum, maximum, sum, and mean using binary64 arithmetic. It flags numeric
values it cannot represent faithfully and omits totals when calculation
cannot complete within its bounds. For numeric CSV columns, use `profile`.

Use `find` with `match` for a case-insensitive literal substring against
paths, keys, or scalar values. `profile` reports collection counts, missing and
empty values, observed types, common values, and numeric summaries. A profile
field's `selector` is relative to a record. Its aggregate `path`, when shown,
can be reused directly in `paths`. Sampled results report the method, observed
size, and known population.

CSV uses a logical `$.rows[*]` collection. The adapter preserves cell strings.
The first row is treated as a header when it looks like column names. Set
`options.header` explicitly when the data is ambiguous. Use
`options.delimiter` for an ambiguous comma, semicolon, tab, or pipe separator.
Short records omit trailing fields. Empty cells contain empty strings. Extra
fields and duplicate column names return diagnostics.
Set `options.numericColumns` to opt named columns into numeric filter comparisons.
Exact reads still return their original cell strings.

XML uses a safe XPath subset. For example, `/config/service[1]/@name` selects
an attribute. Namespace-qualified paths include the URI, such as
`/Q{urn:example}config[1]/Q{urn:example}service[1]`. The subset also supports
child wildcards, text nodes, and attribute equality predicates.
Select uses relative XML paths for projection. The explorer preserves mixed element
and text content. XML profiling reports element structure and counts.
DTDs and external references are rejected.

Use `depth` and `limit` to narrow structured data overviews. Use `limit` to
set the number of headings per Markdown outline page. The response budget
defaults to about 1,000 tokens and accepts up to 4,000. The hard ceiling is
16,000 serialized bytes. Exact values beyond the budget get a diagnostic.
The response reports query completeness, sampling, and output omissions
separately. When the explorer returns a cursor, repeat the same query with that
cursor. A changed file, workspace, or query invalidates it.

#### Web retrieval

Web tools resolve the authorized workspace's AppRC settings. Search uses
SearXNG and URL retrieval uses the HTTP/Crawl4AI settings.

- `ltcook_web_search` returns a `responseId` and query outcomes in input order.
  Each successful query includes `sources` with a title, URL, and snippet.
  LTCook drops malformed and duplicate links before applying `numResults`.
  A degraded query reports `engineIssues` when SearXNG identifies an engine.
  If engine failures leave no usable results, LTCook can retry once with
  other enabled general web engines. An explicit SearXNG bang keeps its selection.
  A failed query includes an `error`. If `includeContent` returns a `fetchId`,
  use that ID to read the fetched pages.
- Pass a source URL and `findText` to `ltcook_web_fetch` to return matching
  passages with their source URLs. The same option works with `urls` for up to
  five pages. Each passage result reports its match count or its fetch error.
  Use the returned `responseId` with `ltcook_web_content` to continue reading.
- Use `queryIndex` to inspect a stored search and `urlIndex` to select a fetched
  page. Both indexes start at zero. Use the response ID from the same agent.
  Archiving the agent or restarting the runtime ends access to stored results.

`ltcook_summarize` takes one of `text` or `path` plus an optional `focus`.
The authenticated Pi or Codex workspace connection can read regular UTF-8 files
in its resolved workspace. The result includes `summary`, `model`, and
`incomplete`, which is true if generation was cut off. The local request
has a two-minute timeout.

#### Planning approval

The local authenticated command endpoint accepts
`POST /v1/command` with `{"sessionId":"SESSION","command":{"type":"..."}}`
and returns `{"value":...}`. Planning CLI operations use the user bearer; native
agents receive only their bound Session/agent credential. Agent-reported answers
cannot authorize execution.

The authenticated `mode.show` and `mode.set` commands read and change the
Session Mode. Agent bindings can read the effective state. Only the user
can change it, using the current Mode revision.

Planning operations include `planning.design.start`, `planning.start`, `planning.continue`, `planning.show`,
`planning.questions`, `planning.submit`, `question.ask`, `question.list`,
`question.answer`, `scope.propose`, `scope.show`, `decision.create`, `decision.answer`,
`planning.approve` and `planning.reject`. Each shared Question carries a Session,
subject, revision, choices and any blocking dependency. An explicit answer
identifies that Question and its current revision. Approval uses the exact Plan
presentation and any selected Goal revision. Dismissal leaves the Question
pending, and an exact repeat returns the recorded answer.

Plans register six coverage topics covering intent, design, scope, implementation,
verification and delivery. Dispositions are `Resolved`, `Defaulted`, `Unresolved`
and `Not applicable`. Evidence can come from standing policy, repository
investigation or recorded user answers. Unresolved coverage and outstanding
blocking Questions prevent approval. Approval permits the Plan's
Passes to execute in dependency order. Teams seek renewed approval for material
changes to the Design, scope or authorization. Record execution progress in the
Tasks and Pass report.

New documents use registered canonical names and opaque identities. Core
recovers relocation to the verified preparation checkout's `agents/draft-pr/`
paths. A live path can change while the approved presentation remains available.
`planning.show` exposes the exact presented revision, Markdown and Pass scope. See
[planning and guidance](Explanations.md#guidance-and-planning) and the
[CLI guide](How-To-User-Guides.md#plan-work-and-answer-decisions).

## Dependency and lock files

| File | Role |
| --- | --- |
| [`package-lock.json`](../package-lock.json) | Node/npm production lock used by private deployment preparation. |
| [`bun.lock`](../bun.lock) | Generated Bun lock used with `bun install --frozen-lockfile` for development. |
| [`uv.lock`](../uv.lock) | Python and authoring dependency lock. |
| [`pylock.toml`](../pylock.toml) | Portable Python lock export generated by `just lock`; `uv.lock` remains authoritative for uv. |
| [`pyproject.toml`](../pyproject.toml) | Python runtime requirements and local `dev` dependency group. |
| [`.node-version`](../.node-version) | Exact Node version selected for deployment and development. |

The application runtime declares AppRC core and terminal packages at version 0.34.0.
Do not add old Git pins, source overrides, migration layers, or a second Python
environment owner.

<br>

# Development reference

## Task commands

From the repository root, `just runtime <task>` invokes the grouped recipes in
[`runtime/justfile`](../runtime/justfile). The development and watch recipes use
`ltcook_dev.runtime` to resolve AppRC for the workspace before they start Bun on
the checkout's TypeScript entrypoint. They do not launch the packaged runtime.

| Command | Purpose |
| --- | --- |
| `just runtime sync` | Install the frozen Bun workspace dependencies. |
| `just runtime dev -- --help` | Display runtime help after resolving AppRC for the checkout workspace. |
| `just runtime watch -- --help` | Display runtime help with Bun watch enabled and AppRC resolved. |
| `just runtime check` | Type-check the runtime workspace. |
| `just runtime test` | Run runtime unit/native/integration tests. |
| `just runtime test-integration` | Run runtime integration tests. |
| `just runtime build` | Compile the runtime, Pi SDK/RPC launcher, Pi extension, and Paseo plugin. |
| `just eval probe` | Run the opt-in quick Agent Evals preset; requires normal app setup and the exact local model. |
| `just eval audit-static` | Run model-free instruction inventory checks. |
| `bun evals/web-search-engine-mix.ts [SEARXNG_BASE_URL]` | Compare search engine mixes on six public queries. Requires a reachable SearXNG JSON API and sends no model requests. |
| `bun evals/repository-retrieval-live.ts [--k N] [--colgrep]` | Grade repository evidence returned by ripgrep and optionally installed ColGREP hybrid retrieval. See [Repository retrieval evaluation](Development.md#repository-retrieval-evaluation). |
| `just eval audit` | Run the local Bonsai semantic Instruction Audit. |
| `just eval behavior` | Run read-only, no-op and targeted-fix Behavior Evaluation once with full instructions; fall back once to low reasoning on failure. |
| `just eval bottlenecks` | Run full-instruction cases once by default and report Bottleneck Attribution from their Perfetto-compatible traces. |
| `ltcook app doctor --verbose --json` | Inspect AppRC paths, effective inference policy, and optional Ollama readiness. |
| `just check` | Enforce Prettier/Ruff formatting, TypeScript types, Python lint, and Pyright. |
| `just test` | Run Bun unit/native/integration and team contract tests, plus Python tests excluding `integration` and `system`. |
| `just test-integration` | Run marked Python and TypeScript integration tests. |
| `just test-system` | Run system checks, including required Linux real Pi/Paseo scripted acceptance. |
| `just build` | Build/stage runtime, team, and service production assets and the Python wheel/source distribution. |
| `just sync`, `just install` | Prepare the checkout-local uv environment, install frozen locks, and build the package. Updating the [registered installation](How-To-User-Guides.md#install-from-a-checkout) deploys that package. |
| `just release-check` | Rehearse local source checks and build release packages. |
| `just release-prepare VERSION` | Validate cumulative notes, set the project version, and create the local annotated tag. |
| `just release-push TAG` | Verify the tagged Linux bundle and explicitly publish it to GitHub. |
| `just build-native` | Build committed-source Linux setup and SDK checksums with uv >=0.11.6 and Rust/LLVM. |
| `just format`, `just format-check` | Format authored TypeScript/Python or check the existing formatting. |
| `just run -- COMMAND ...` | Run a command with preserved arguments in the locked uv environment. |

The [release procedure](Development.md#releases) describes version preparation,
the independent hosted CI gate, local verification, and GitHub publication.

Bun is selected by the root/runtime `BUN` variable; set `BUN=/absolute/path/to/bun`
if the executable is not available by its default name. Development uses `bun.lock`;
production Node installation uses `package-lock.json`; Python dependencies use `uv.lock`.

Avoid running the separate marked Python integration and system groups as
routine checks: they may require scenario-specific native prerequisites,
network access, or an installer smoke source. The runtime integration contracts
included in `just runtime test` and `just test` use fake agents and in-memory
coordination; they do not start services or call models.

The quick Python lifecycle contract tests exercise preparation boundaries with
isolated fakes and fixtures. They do not install Podman or Node. Running a live
installer, Compose service, browser, or model-backed workflow is a separate
integration/system activity, with explicit external prerequisites; no normal
check runs a long model conversation.
