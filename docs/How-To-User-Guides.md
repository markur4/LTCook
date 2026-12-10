# How-to user guides

[Documentation](README.md) · [Explanations](Explanations.md) · [References](References.md) · [Examples](EXAMPLES.md) · [Development](Development.md)

- [Install and start](#install-and-start)
  - [Install a release](#install-a-release)
  - [Install from a checkout](#install-from-a-checkout)
  - [Run the first command](#run-the-first-command)
  - [Use workspace tools in Pi or Codex](#use-workspace-tools-in-pi-or-codex)
    - [Search conversation evidence](#search-conversation-evidence)
    - [Attach pasted text](#attach-pasted-text)
  - [Enable an Intel iGPU for Ollama on WSL](#enable-an-intel-igpu-for-ollama-on-wsl)
  - [Browse Catalog in Paseo](#browse-catalog-in-paseo)
  - [Audit written instructions in Paseo](#audit-written-instructions-in-paseo)
  - [Run Agent Evals](#run-agent-evals)
  - [Remove an installation](#remove-an-installation)
- [Configure settings and paths](#configure-settings-and-paths)
  - [Initialize saved preferences](#initialize-saved-preferences)
  - [Choose a model alias](#choose-a-model-alias)
  - [Authenticate with Pi](#authenticate-with-pi)
  - [Choose application paths](#choose-application-paths)
  - [Select a team and resume a session](#select-a-team-and-resume-a-session)
  - [Organize workspaces and find the archive](#organize-workspaces-and-find-the-archive)
    - [Find and restore archived conversations](#find-and-restore-archived-conversations)
    - [Change the service settings](#change-the-service-settings)
  - [Plan work and answer decisions](#plan-work-and-answer-decisions)
  - [Edit working Mode documents in Paseo](#edit-working-mode-documents-in-paseo)
  - [Pursue an approved Goal](#pursue-an-approved-goal)
  - [Configure guidance](#configure-guidance)
  - [Configure research tools](#configure-research-tools)
- [Extend and maintain configuration](#extend-and-maintain-configuration)
  - [Add a setting](#add-a-setting)
  - [Use settings in application code](#use-settings-in-application-code)
  - [Troubleshoot configuration and installation](#troubleshoot-configuration-and-installation)

Commands below distinguish installation, configuration, and runtime startup.
Replace `ROOT` with the workspace directory you want the agents to use.

<br>

# Install and start

## Install a release

No LTCook release exists yet. Use [checkout installation](#install-from-a-checkout).
The current manual [release workflow](Development.md#releases) builds Linux assets
for inspection; it does not publish a GitHub Release or a PyPI package.

The Linux setup `ltcook-setup-linux-x86_64` embeds committed project source and
its exact lock. Run it with `--yes --skip-setup`; no adjacent wheel, shell
bootstrap or Python installer is needed. AppRC owns managed runtime slots;
updating uses a newer setup executable, not a main/release/wheel selector.
Building an asset does not prove installation or native Windows/macOS support.

## Install from a checkout

Start with Python 3.13+, Node matching `.node-version`, Bun, uv, Git and just.
From the repository root:

```shell
just sync
uv run --locked ltcook app install -e --yes --skip-setup
```

This registers the checkout's existing `.venv` and publishes its command without
copying or owning the developer environment. The AppRC revision is pinned in
`pyproject.toml` and `uv.lock`. The editable route needs no
Rust/native compilation. On Linux or Windows, add `--desktop` to request a
desktop shortcut with the LTCook icon.

Registration initializes declared AppRC directories, extracts the canonical
`bundle.zip`, and prepares private Node, production dependencies, optional
browser tools and the configured service prerequisites. Local mode validates
Podman and its Compose provider. Missing native prerequisites can require normal
host elevation; this preparation does not start containers. `--skip-setup`
skips only optional configuration, not required initialization.

`just sync` prepares the checkout and its package. The desktop runtime uses the
build in the AppRC deployment. Run `ltcook restart --update --yes` to refresh it
with the existing configuration and state paths. For `just runtime dev`, see
the [maintainer environment](Development.md#maintainer-environment).

Editable installations start BugHunter in `dev` mode by default and use the
registered checkout for source inspection. BugFix actions require a standing grant.
See [BugHunter settings](References.md#workspace-service-settings).

> [!WARNING]
> A fresh reinstall recreates the LTCook program and runtime state. Ordinary
> uninstall also removes settings and managed history. Select the data you
> want to keep in the [uninstall preview](#remove-an-installation) before
> reinstalling.

Configuration inspection and directory entry do not provision prerequisites.
Use `ltcook app doctor --json` for diagnostics; repeat the supported editable
registration to retry initialization. `config setup` initializes saved settings,
not external prerequisites.

Runtime launches omit an unset or empty `CONTAINER_CONNECTION`, preserving Podman's
default engine selection. Set it to a configured Podman connection name only when
a remote engine is intended.

On Linux or macOS, run `just restart` from the checkout to update and restart an
editable installation. It runs `ltcook restart --update`.
AppRC selects the registered checkout, which must be clean and track an upstream
branch. It runs `just build-assets` before synchronizing Python and refreshing
registration, even if Git is already current.

If your installed AppRC predates asset preparation, fast-forward the checkout,
run `just sync`, then repeat the editable registration command above once to
bootstrap the new updater.
See [installation placement](References.md#installation-placement) for recorded
resource locations and explicit migration.

> [!WARNING]
> Windows/macOS installation and live web/model workflows are not established by
> Linux checks. Browser installation failure is optional on supported hosts: the
> installer records the failure and continues without autonomous browser tools.
> Re-running the explicit installer retries the browser prerequisite. Core chat
> and configured web-search extensions do not require the browser tool.

## Run the first command

Inspect the application without starting agents:

```shell
ltcook --help
ltcook --version
ltcook app doctor --verbose --json
ltcook app paths
ltcook app doctor --json
ltcook config show --json
```

Run `ltcook` or its `ltcook serve` alias to open the server and bundled UI
without choosing a project:

```shell
ltcook serve
```

This starts or reuses this installation's runtime, requests Paseo in the default
browser, and follows backend logs. From WSL it opens the Windows browser through
`explorer.exe`, never a WSL browser. Exact reuse or focus of an existing tab depends
on the browser. Ctrl+C detaches the log viewer and leaves the runtime running.
Stop that runtime explicitly with `ltcook stop`; Compose containers remain managed
separately by `ltcook services stop`.

Run `ltcook restart` to stop the runtime and reopen Paseo. On Linux or macOS,
use `ltcook restart --update` (or `-u`) to apply the registered AppRC update
before starting. Pass `-y` or `--yes` to confirm AppRC's update without a
prompt. The command checks that a new runtime instance serves the verified
installation and reports the build fingerprint. If an update fails after
shutdown, LTCook attempts to bring back a verified installation and reports
the update failure separately from the recovery result. On Windows, stop
LTCook, run `ltcook app update`, and run `ltcook serve` once AppRC finishes the
update.

Use `ltcook restart --last-result` to inspect the most recent completed
registered restart later. Add `--json` for the build fingerprint, AppRC
registration revision, and separate update and runtime results.

The bundled Paseo web app shows the loaded web build in **Workspace Services**.
An open tab that detects a newer build offers **Reload Paseo**.

On Linux and WSL with user systemd 254 or newer, run
`ltcook restart --when-idle` to queue a restart for when Paseo finishes its
active and queued work. To include the AppRC update, run
`ltcook restart --when-idle --update --yes`. If you omit `--yes` at a terminal,
LTCook asks permission to let AppRC apply the update later. AppRC selects and
applies the update after Paseo becomes idle. Check the job with
`ltcook restart --status` or cancel it before shutdown with
`ltcook restart --cancel`. Add `--json` for machine-readable status.

In Paseo, an agent with access to `ltcook_restart` can ask you to approve the
same deferred restart, with or without an update. It requires a
password-protected Paseo host and a client that supports the approval dialog.

For a browser-free foreground server, use `ltcook launch runtime`. Ctrl+C stops
a server started by that foreground command; reusing a server does not take over
its ownership. Old or raw developer runtimes without output capture must be
restarted through the installed CLI before desktop log attachment is available.

The normal terminal view shows LTCook information messages and upstream
warnings/errors, with concise messages and bounded, actionable context.
Routine Paseo connection messages and metrics do not appear in this view.
Use `ltcook --verbose` for diagnostic messages, full structured context and
error stacks. Colors are enabled only for an interactive terminal; set
`NO_COLOR=1` to disable them. Unrecognized output remains visible.
These are presentation choices: the original diagnostic files retain their
raw contents in either mode.

Logs include private captured stdout/stderr in `<deployment>/logs/backend.log`,
the configured telemetry JSONL, and Paseo's rotating daemon log. Upstream output
can contain sensitive details; do not share these files without reviewing them.
If browser opening fails, the terminal prints the URL and continues following
logs. WSL host navigation requires working interop and localhost forwarding.

Use Paseo’s **New agent** flow and choose **Pi** or **Codex**. The first
message creates the conversation. New Pi chats start managed with **No Team**.
Use the draft’s **Team** control to choose an installed Team or keep **No Team**.
Both choices retain LTCook Modes and managed access. New Codex conversations
offer **No Team**, **Default**, and **Default Minimal**. Other Teams appear when
stock Codex can apply their Leader guidance. A Team with unsupported resources
shows the reason in the draft. Existing unmanaged histories remain available as
history. Start a new managed conversation to continue working with either harness.
For hosted models, [authenticate with Pi](#authenticate-with-pi).

After creation, **Activity** shows the Session’s Team above **Agent** and
**Subagents**. The Agent card describes the focused tab, and the Team section
follows the owning conversation. Select a subagent’s name to open its chat or
its chevron to inspect details. Open **Agent Evals** from Activity or Explorer.
Current Setup uses the applied Team. Synthetic Setup is available with No Team.

In a managed Pi conversation, choose a different Team in **Activity** to apply
it to the owning Session. A change waits for admitted turns and outstanding
work to settle. Activity shows the applied Team, the requested Team, and any
blocker. You can cancel a queued request there. An approved independent review
requirement stays in effect. If a target Team has no eligible reviewer, keep
using the current Team or revise and approve the Plan through the normal flow.

For Codex, select the Team when creating the conversation. Stock Codex retains
Team developer instructions in the native thread. Personal and project
instructions and skills continue to use native Codex discovery.

The native conversation keeps its history, model, and reasoning. The outgoing
Team’s settled members are archived. Use **Team details** to open their native
transcripts. If you select that Team again, LTCook creates fresh members as
needed.

The chat composer shows live generation speed in tokens per second, refreshed
every two seconds while the agent runs. A rate marked `≈` is estimated from
streamed text when token counts are unavailable. Select the speed to see the
turn breakdown; settings are under **Settings → Plugins → Turn speed**.

On desktop, **Activity** opens in the right Explorer the first time you open
an agent conversation in a workspace. Paseo remembers your layout after that.
Use the Explorer **+** menu to open **Activity**, **Workspace Services**,
**Team**, or **Tasks** whenever you need them.

- **Activity** follows the focused agent conversation. Expand the agent or a
  direct subagent to browse **Recent** calls. Each feed shows observed running
  calls and up to 32 finished calls. **Tool Calls** groups by tool name and
  **Shell Calls** groups by executable. Search and filter by status within the
  agent's feed. Expand a group and use **Show more** to see additional Recent
  calls.

  Switch an agent to **Session History** to browse the calls retained by Paseo.
  **Load older calls** retrieves another page and **Show more** expands a group
  using calls already loaded. The sidebar counts loaded calls. Use **Search
  history** to search recorded tool names, executables, commands and arguments.
  You can cancel a search and continue from its last page. Activity labels
  incomplete results and asks you to start a new search if Paseo replaces the
  timeline.

  **Open Details** opens or updates the agent's **Tool Call** tab with the
  recorded input and output, syntax highlighting for code, and copy controls.
  The selected call stays open as new calls arrive. **Show in Chat** jumps to
  the exact occurrence in LTCook's bundled Paseo web app when available.

  Activity also shows observed skill loads and model context usage when
  available. Skills loaded during a turn also appear in the chat. Select a
  skill for an inline preview or use **Open in new tab** to read the full
  document.
  The conversation button opens a subagent's native chat.
  In a managed Leader's Activity panel, verified Team members show their
  lifetime. Open a temporary member's card to archive that member. Use
  **Archive eligible** for finished one-shot members and reusable members
  that have already been released. Persistent members and unrelated native
  rows keep their existing controls. When cleanup is blocked, follow the
  reason on the card and retry after resolving it. The **Subagent Management**
  skill describes coordinator release and durable handoffs.
  For Codex, Activity recognizes successful direct reads of `SKILL.md` with
  `cat`, `head`, or `sed -n` when the returned front matter names a
  skill in the provider's catalog.
- **Services → BugHunter** in the left sidebar opens the installation’s hunts,
  findings, scan controls, and repair progress. Select a hunt and an agent to
  follow its read-only conversation. **Open native chat** opens the matching
  Paseo agent tab when available. The BugHunter screen keeps messages it already
  received after the session ends. Open the native chat for available archived
  history.
  Diagnostic findings can appear before a hunt is queued. Open one to see the
  affected scope, evidence, next action, recovery status, and separate reasons
  why an investigation or repair is waiting. Source repairs require a registered
  editable LTCook checkout and the existing repair authorization.
- **Activity** shows the focused agent and, for a managed conversation, its
  Session's Team and work. Expand **Team details** to inspect roles and
  available members. Select a connected subagent's name to open its native
  chat. Use the adjacent expander to inspect that agent in Activity.
- **Tasks** opens the Task Board for that Session. An active workflow shows the
  current preparation or execution activity, pending approval, the Pass's
  position in the Plan, Task progress, and concrete blockers. Use **Design**,
  **Plan**, **Tasks**, and **Pull Request** to open the registered documents and
  PR. A document opens in Paseo while its local copy is available. If Core has
  retired the copy, the action can open its published record. Select a Task
  to inspect its description, acceptance criteria, ordered Steps, blocker,
  and report.

The Command Center also offers **Open Activity panel**, **Open Workspace
Services**, and **Open Tasks panel**. Activity links to **Agent Evals**.

In the bundled Paseo web app, **Changes** follows the focused agent's verified
checkout. LTCook prepares and records the shared checkout for a managed Git Pass
before implementation and review. In No-Mode, Changes follows the verified
native checkout.

Use **Worktree** to pin a checkout for review, and **Follow session** to resume
automatic selection. The chat diff count opens Changes for the same checkout
and comparison that it counted. A review pin changes what you inspect. Agent
Tasks and tools continue to use the assigned checkout. Diffs for linked
checkouts open inline with each file collapsed.

During a connection interruption, Changes marks the last verified selection
as stale and refreshes when the connection returns. If the checkout is missing
or the association is ambiguous, Changes shows that status. A removed pin can
be replaced or cleared with **Follow session**.

The branch picker runs `git checkout` in the workspace directory. When Git
says a branch is already in use by a worktree, select that checkout in the
**Worktree** picker to view its changes where the branch is checked out.

Expand **RAG Index** to see the worktree that the selected conversation is
authorized to search. **Building first index** means ranked search is warming
up. **Ready · Refreshing** means the previous generation is still searchable.
The runtime starts indexing when an authorized worktree becomes active.
**Last checked** shows when the last completed index check finished, even if
there was nothing to reindex. **Last queried** shows the last successful query
that used the published index, including queries with no matches. Select either
timestamp for its definition. The panel also shows the last time an index was
published, the next scheduled retry, and any repair needed.

Select **Query Repo** from the tab bar’s **+** menu to query the current
Paseo workspace’s directory. You can also open it from **RAG Index** to query the
worktree shown in Activity. Run `ltcook_repo_search` or `ltcook_repo_locate`
directly from the tab using simple input or **Edit tool arguments** for options
such as paths, source locations, and trace leads. Results show syntax-highlighted
JSON alongside numbered source excerpts without starting an agent turn.

Turn off **Index updates** to pause ColGREP indexing in the LTCook runtime
serving this Paseo host. Ranked queries can keep using the published index,
and lexical search remains available. Turn updates back on to resume active
work. Standalone Pi owns its indexing preference for its process.

**Last delegation handoff** shows the sending agent, receipt time, payload size,
and number of action batches represented. The agent card shows model context
usage when Paseo reports it.

## Use workspace tools in Pi or Codex

Open a managed Pi or Codex chat in the bundled Paseo app. Pi registers the
managed tools directly. Codex receives its scoped MCP toolset and may discover
tools through tool search. The grants by harness are listed in the
[feature support matrix](Feature-Support.md#essential-workflow-functionality).

In managed Codex, enabled servers from your Codex configuration are available
with **Full Access** in **No-Mode**, including with **No Team**. Read-only and
checkout-scoped access disable those servers and retain the LTCook tools
allowed by the current grant. A switch between these access levels can
reconnect Codex to the same conversation before the next prompt. LTCook
reserves the server name `ltcook_workspace` for its scoped tools.

LTCook adds tool-choice guidance to the launch instructions for both harnesses.
Agents see when to choose Search or Locate before they start looking for tools.

Open the project directory you want the agent to use. LTCook reads files in
that workspace through its tool connection, and the agent can use the results
in model requests. Store credentials outside agent workspaces. Native editors
and shells use their harness permissions for operations in other checkouts.

- Use `ltcook_web_search` for SearXNG, `ltcook_web_fetch` for URLs, and
  `ltcook_web_content` for stored search/page results. All three use the
  shared workspace catalog when the harness offers them. Keep the response ID in the
  same chat to read or page through results.
- Ask for a repository and environment inventory to use `ltcook_ried`. Ask
  for the repository section to see the source and test layout, project
  conventions, detected tools, and project scripts. Ask for the Git section
  to see live branch and working-tree details. You can name a locally
  available base branch or commit for comparison.
- Ask for the workflows section to find existing checks, builds, environment
  setup, or release procedures. Inspect a lead before acting on it and follow
  the current execution and release approvals. RIED distinguishes agent-owned
  workflows under `agents/dev/` from repository tooling such as `scripts/`,
  `src/*_dev/`, and declared task runners. These categories describe the source.
  A verified documented invocation identifies the guide and the script it runs.
- Ask RIED to map a directory for a bounded file tree or outline a specific
  source file or directory. See the [RIED operations and limits](References.md#repository-inventory).
- Ask the agent to explore an unfamiliar JSON, TOML, YAML, XML, CSV, or Markdown
  file. `ltcook_explore_file` is available by default in sessions with a
  workspace file-read grant. For structured data, start with an overview and
  use the returned paths to query values. For Markdown, start with headings
  and use the returned line ranges to read sections.
  CLI tools are a fallback when the explorer is unavailable, cannot access
  the file, or cannot answer the request.
  Set `runtime.inspect_enabled = false` in AppRC to opt out.
  See [file exploration requests and limits](References.md#file-exploration).
- Use `ltcook_repo_search` for source evidence. Ask for an
  exact identifier to use ripgrep or ask a question by meaning to use ColGREP.
  Choose **Semantic** in Query Repo or use `mode: "semantic"` when common words
  bring in irrelevant keyword matches. In **Query Repo**, open **Filters** to
  enter one path glob, literal, or regex per line in the corresponding field.
  To skip generated sources and Python entry-point boilerplate, enter
  `**/generated/**` under **Exclude paths** and `__main__` under
  **Exclude literal text**. Other matches in the same file can still appear.
  While the first index is building,
  hybrid search can offer approximate lexical results labeled with the
  `lexical-fallback` diagnostic. Check **RAG Index** for progress or details
  about a failure. If ColGREP assets are missing or damaged, repeat the
  [installation procedure](#install-from-a-checkout).
- Use `ltcook_repo_locate` when you want source locations
  for a definition, caller, or test. For example, ask “Locate the implementation
  and callers of `resolveLaunch`.” For an unfamiliar symbol, describe the behavior
  instead. Locate groups verified definition, caller, test, and reference
  candidates and includes short numbered excerpts. Ask for several independent
  symbols in one lookup, open a hit's enclosing block by file and line, or ask
  Locate to follow a local import, re-export, or wrapper. For a multi-file
  investigation, ask the agent to use Locate trace for the behavior, relevant
  settings, and tests in one call. For example, ask “Trace how LTCook selects
  the checkout that Changes displays. Cite the selection rule and its tests.” Use `{query, mode: "semantic"}`
  for a conceptual Locate query, or `{trace: {question, mode: "semantic"}}`
  to rank all trace leads by meaning. Trace can also mix independently chosen
  semantic, hybrid, exact, and literal leads. For Search and Locate, name a
  local Git base to prioritize changed files and related tests. Reopen the
  chat through Paseo after launching the updated runtime. See the
  [Locate contract](References.md#repository-locate) and
  [filter rules](References.md#repository-filtering).
- Ask for a summary using `ltcook_summarize`. Supply text or ask to summarize
  one regular UTF-8 file from the selected workspace, up to 24 KiB. An optional
  focus tells the summarizer what to emphasize. Check consequential details
  such as identifiers and negated actions against the source.

The summarizer uses `@local-tiny`, which defaults to Spark X2.6 4B Q8_0.
When local LLM inference is enabled, the first summary downloads that model
on the configured Ollama instance if necessary. Set
`LTCOOK_LOCAL_INFERENCE=off` to disable managed local LLMs or `on` to enable
them explicitly, then restart LTCook. The default `auto` uses a model-free GPU
probe. Run `ltcook app doctor --verbose --json` to see the effective policy.

ColGREP uses its own `LTCOOK_COLGREP_MODE` setting. Choose `auto`, `off`, `cpu`,
or `gpu` at installation scope. Setup prepares its embedding assets for
enabled modes. Forced GPU requires a supported backend. AppRC's global
[summarizer settings](References.md#environment-variables) apply when the runtime
starts. A keep-alive of `-1` keeps the model resident after use. Set it to `0`
to unload after a request or to a positive number of seconds for timed residency.

<a id="search-session-memory"></a>

### Search conversation evidence

Ask the agent to call `ltcook_conversation_history` with a short `query` when
a Task depends on an earlier decision. To reopen the original message, pass
the returned `agentId`, `epoch`, and `seq` in `source`. A result with
`truncated: true` is an excerpt.
Search has access to the current conversation and authorized conversations in
the same managed TeamInstance and workspace.

Set `LTCOOK_SESSION_MEMORY_DELEGATION=true` in global AppRC and restart LTCook
to add relevant original evidence to automatic handoffs.

### Attach pasted text

Choose **Paste as attachment** in the Paseo composer controls, paste into the
dialog, then select **Attach text**. The draft shows a native attachment item
and a short source reference. Reopen the control to inspect, copy, or remove
the attachment and its reference before sending.
LTCook persists the exact submitted text in runtime application data on the
daemon host. An authorized agent can retrieve it from the source message.

The pinned Paseo plugin API exposes composer controls and attachments. This
interim control handles deliberate paste-to-attachment actions. Ordinary
pastes into the main composer follow Paseo's built-in behavior.

## Enable an Intel iGPU for Ollama on WSL

Configure acceleration on the Ollama server. LTCook's summarizer uses the local
server selected by `LTCOOK_OLLAMA_ENDPOINT`, which defaults to
`http://127.0.0.1:11434`. The Ollama server chooses where to load each model.
[Ollama GPU support](https://docs.ollama.com/gpu)

For a systemd-managed Ollama server inside WSL 2, check that WSL exposes
`/dev/dxg` and that your Linux distribution supplies the Mesa Dozen Vulkan
driver. Fedora 44's `mesa-vulkan-drivers` package installs the x86-64 Dozen
driver manifest shown below. Use the installed Dozen manifest path on other
distributions. [Fedora package files](https://packages.fedoraproject.org/pkgs/mesa/mesa-vulkan-drivers/fedora-44.html)

Edit a dedicated service drop-in:

```shell
sudo install -d /etc/systemd/system/ollama.service.d
sudoedit /etc/systemd/system/ollama.service.d/70-igpu.conf
```

```ini
[Service]
Environment="OLLAMA_VULKAN=1"
Environment="OLLAMA_IGPU_ENABLE=1"
Environment="VK_DRIVER_FILES=/usr/share/vulkan/icd.d/dzn_icd.x86_64.json"
Environment="OLLAMA_FLASH_ATTENTION=0"
```

The Flash Attention setting avoids a shader crash observed with the Intel
UHD Graphics 770 on WSL. Restart the Ollama service after saving the drop-in:

```shell
sudo systemctl daemon-reload
sudo systemctl restart ollama.service
```

Run a summary or a prompt through the configured server, then use `ollama ps`
against that same endpoint while the model is still loaded. The `PROCESSOR`
column shows how much of the model was offloaded. Use
`journalctl -u ollama.service -b` to check which Vulkan device Ollama selected
or to diagnose a runner crash. To undo this setup, remove only
`70-igpu.conf`, reload systemd, and restart Ollama.
[Ollama server settings and GPU verification](https://docs.ollama.com/faq#how-can-i-tell-if-my-model-was-loaded-onto-the-gpu)

## Browse Catalog in Paseo

Open **Catalog** from Paseo's primary sidebar. **Global** works with zero
running agents. Select **Tools**, **Instructions**, or **Skills**, then search
or filter by source, scope, or availability. Expand a source group to open an
entry and use **Refresh Catalog** to check current discovery after editing files.
Catalog also refreshes when the connected host reports relevant agent or
workspace changes.

Counts describe entries Catalog discovered. Expand the coverage explanation to
see which sources and claims are complete, partial, or unknown. Tool
registration, model exposure, and execution permission each have their own
evidence. A configured server can appear with unknown tools.

The main detail view shows provenance and known restrictions. Open a skill to
read its Markdown and select an available supporting file. A preview containing
HTML or image markup opens as plain text. Use **Open source** to navigate to the
verified file and line in the correct Paseo workspace and Git worktree. If the
source changed after capture, the detail shows its availability.

In the Explorer's **Activity** panel, select a category count to open that
agent's Catalog. A subagent's Catalog action opens its inventory directly.

Use **Compare agents** in Catalog to select two or more native agent sessions
and capture their inventories. Each column shows its capture time. Switch
between all entries, differences, shared entries, and entries exclusive to a
selected agent. Open a comparison cell to inspect the same details and source
links as in the catalog browser. Unknown evidence remains visible, and
exclusivity requires confirmed absence in the other captures.

## Audit written instructions in Paseo

In the left sidebar, open **Services → Instruction Audit** and select
**Check global** to check authorized shared instructions and skills. This
one-shot local check works without an open Paseo workspace. Expand **Findings**
or **Coverage** to see what the check found and which categories need semantic
analysis.

To audit the active Paseo workspace, expand **Instruction Audit** under
**Activity → Workspace Services** in the Explorer and select **Run**. Manual
Audit examines authorized file-backed instructions and starts with `@mid` at high
reasoning. Expand either model setting to choose a model and reasoning level.
The two settings are saved separately for that Paseo workspace.

Before sending instructions to a hosted provider, LTCook shows the provider,
endpoint, data boundary and source scope. Allow a single run or remember
authorization for Manual Audit in that scope. Use **Run local static checks**
when you want to inspect locally. Static-only and other partial reports identify
the analysis they could complete. You can revoke remembered authorization from
the model settings.

In **Activity**, switch the Manual Audit scope to the selected agent session
to inspect its authorized file-backed instructions and Catalog evidence.
The session has its own hosted authorization. A workspace grant applies to the
workspace, and conversations and composed prompts stay outside hosted
processing. Workspace and Continuous Audit continue to use workspace scope.

The **Catalog** action opens **Instructions** in the audit's scope. A report's
Catalog links identify the exact capture used for the run, including its
native session and checkout when relevant. Retention and current source access
determine which details can still be opened. Findings show whether the evidence
confirms a problem or calls for further review.

**Continuous Audit** is off by default. It uses `@smol` at high reasoning by
default. Turn it on for the selected Paseo workspace to establish a conflict
baseline. Hosted models require a separate approval for recurring analysis.
Subsequent changes to covered instructions trigger targeted conflict checks.
Foreground agent work, Manual Audit, cooldowns and request budgets can delay
automatic checks. The sidebar shows pending and incomplete analysis.
Turning Continuous Audit off preserves existing findings and leaves Manual Audit
available.

Expand **Instruction conflicts** and select an evidence reference to open the
underlying file at its verified line. LTCook rechecks access and evidence
against the current checkout. A deleted or ambiguous source shows as unavailable.
**Last full audit** opens the last complete Manual report. **Latest audit report**
is available for a more recent partial run. The detailed report includes
advisory findings and the coverage record.

Instruction Audit is read-only. It displays proposals and evidence for human
review. Its source coverage describes what was discovered and where applicability
or instruction loading is known.

## Run Agent Evals

Agent Evals provides **Instruction Audit**, **Behavior Evaluation**, and
**Bottleneck Attribution** through the CLI and the Paseo diagnostics panel.
Choose **Current Setup** to evaluate active Team guidance or **Synthetic
Setup** for packaged scenarios. When the setup is omitted, LTCook selects
Current Setup with local LLMs enabled and Synthetic Setup with them disabled.
Current Setup uses the selected registered workspace when available.

Both setups have completed with Bonsai. Results vary between runs; failed
attempts retain diagnostics for investigation. See the [backlog](../BACKLOG.md)
for the remaining reliability work.

```shell
ltcook eval audit --static-only
ltcook eval audit --setup current
ltcook eval run --setup current
ltcook eval run --quick --setup synthetic
ltcook eval run --setup synthetic --case read-only
ltcook eval run --setup synthetic --repetitions 2
ltcook eval run --all --setup synthetic
ltcook eval run --all --setup synthetic --case summarization
ltcook eval analyze --setup synthetic
ltcook eval list
ltcook eval watch RUN_ID
ltcook eval status RUN_ID
ltcook eval report RUN_ID
ltcook eval report RUN_ID --json
ltcook eval cancel RUN_ID
ltcook eval delete RUN_ID
```

Static Instruction Audit works without Ollama. An eligible local evaluation
prepares Bonsai on first use. On a host with local LLMs disabled, Synthetic Setup
uses the authorized hosted route and defers local summarization. Explicit
Current Setup remains pending without applicable hosted workspace authorization.
`ollama ps` shows the context and GPU allocation while a local model is loaded.
Behavior Evaluation uses full instructions in the selected setup. It runs the
read-only, no-op and targeted-fix agent cases once each unless `--case` selects
one or `--repetitions N` requests more agent executions. These agent cases start
with reasoning off and may fall back once to low reasoning on Bonsai. If the
fallback also fails, the run stops and preserves the evidence.

Normal Behavior Evaluation also runs the core summarization evaluations. They
call the AppRC-configured local summarizer on fixed fixtures. Bonsai grades the
summaries after passing a calibration check. The CLI and Paseo panel show
summarization qualification separately from the run's execution status. A
confirmed required-fact omission, contradiction, invented material claim, or
cutoff fails qualification. Unavailable or inconclusive grading can block
qualification. The report retains the cases that ran and their evidence.

To qualify a change to the recommended model, prompt, generation settings, or
input preparation, run `ltcook eval run --all --setup synthetic --case summarization`.
It adds the near-limit input, file/inline comparison, three attempts for
selected high-risk cases, and a downstream native Pi decision. In the Paseo
diagnostics panel choose **Synthetic Setup**, **Summarization only**, then
**Run full qualification**. The command exits unsuccessfully for both failed
and blocked qualification. Use `ltcook eval report RUN_ID --json` or the panel's
structured data to inspect fixed-fixture summaries, evidence, and model versions.

Add `--summarization-grader claude-haiku-5-5` to a CLI run with
`--case summarization` to use hosted Claude Haiku 5.5 with high reasoning for
grading and the full qualification rollout decisions. This requires
`LTCOOK_ANTHROPIC_API_KEY` (see [Authenticate with Pi](#authenticate-with-pi)).
Only the fixed fixtures and the summaries generated from them are sent to
Anthropic. Candidate generation still uses the AppRC-configured local Ollama
model. If Haiku is unavailable, semantic grading is blocked.

Bottleneck Attribution uses the timings and traces from the same executions;
it does not repeat the agent's work just to measure time. Instruction Audit is
requested separately with `eval audit`, or together with the cases using
`eval run --all`. Semantic findings are suggestions requiring review.

Reports show actual elapsed time, the case safeguard and the successful runs
used to calculate it. The safeguard is three times the slowest of the five most
recent comparable successful attempts, with separate reasoning-mode histories.
Without a compatible baseline, the report identifies its 120-second bootstrap
safeguard. Failed attempts do not increase it. Partial results and sanitized
diagnostics remain available after a failure or cancellation.

Evaluation execution uses disposable state and workspace snapshots. Reports list
included and excluded resources, configuration provenance, unsupported tools, and
other limitations. Interactive Plan approval is outside evaluation coverage.
Linux and WSL execution require working Bubblewrap isolation; unavailable sandbox
support is reported as an error. Configured network access remains enabled.

The CLI and Paseo share progress, cancellation, history, and sanitized results in
runtime state. Closing the terminal detaches from a run; use `cancel` to stop it.
Unsupported records from older evaluation formats are left unchanged. To reset
history, stop the runtime, preserve any wanted results, and remove only its
`evals/runs` directory before restarting.

Use **Refresh** to reload coordination state. Recorded dependencies, verification
and approval gates, unavailable members, and uncertain deliveries explain why
work is waiting or blocked. Private work
text is fetched only for the selected detail, not included in bulk status data.

To open an existing project directory directly from the terminal:

```shell
ltcook launch runtime --workspace ROOT
```

Neither registration nor an AppRC marker is required. An existing
`apprc.workspace.env` enables the normal project settings and secret layers;
without it, launch uses user settings. Launching does not create markers or
registry entries. `ltcook workspace add project-name ROOT --yes` remains an
optional way to manage project-specific AppRC configuration.

The runtime starts Paseo using its built-in Pi provider. In local service mode,
opening a project starts the prepared LTCook Compose project; idle startup does
not start containers. In direct or
tunnel mode, the configured services remain on their remote host. Check service
status before relying on live research. Runtime startup prints `Paseo <listen>`;
open `http://<listen>/` in a browser for Paseo's bundled web UI. The UI is
enabled by the runtime and needs no separate server, assets, or dependency. You
can also connect through Paseo's existing client and select the LTCook
team-status panel. If `LTCOOK_PASEO_PASSWORD` is set, it protects API and
WebSocket access, not the static HTML page. Never put the password in the URL.
The minimal team contains Leader and Adjutant, not hidden specialists. Starting
agents is distinct from sending a model-backed prompt, which needs a working
provider and explicit input. The former terminal `ltcook launcher` is removed:
use bare `ltcook` for Paseo and `ltcook app ...` for maintenance.

## Remove an installation

Preview with `ltcook app uninstall --dry-run`. Interactive uninstall offers
to keep configuration and native conversations when the recorded installation
has them. Use the same options for the preview and unattended removal:

```shell
ltcook app uninstall --keep conversations --dry-run
ltcook app uninstall --keep conversations --yes
```

The conversation choice keeps the listed Paseo records, LTCook-managed Pi
transcripts, and referenced worktrees under the managed Paseo home. It shows
those worktrees in the preview because they can contain uncommitted changes.
The next install recreates the deployment, runtime ownership, and coordination
state. It opens compatible native history and reports the location of any
unreadable Paseo records saved outside active history. The retention preview
uses the current managed native home settings. Reapply custom home settings
when reinstalling to reopen chats in those locations.

Add `--keep-config` separately to both commands to retain settings and secrets.
Shared harness credentials and external workspaces are excluded from removal.
Use `--remove-repository` to also select the editable checkout and any
environment inside it. AppRC rejects checkout removal when it contains
selected data.

Before confirming removal of a native installation, close any active LTCook
commands that hold the installed program open. If a runtime is running in the
foreground or managed by an idle restart worker, stop it with `ltcook stop`
and let its launcher exit before confirming. AppRC checks for active commands
before it runs cleanup.

After you confirm removal, LTCook blocks new starts and restarts for the saved
installation. Cleanup stops the recorded detached runtime, waits for its
process to exit, then stops the owned local Compose project before AppRC removes files.
If cleanup cannot confirm the runtime identity or exit, it preserves the data
and reports the failure. For an older runtime without recorded ownership, use
`ltcook stop`, confirm it exits, and use that installation's original launcher
to uninstall it.

> [!CAUTION]
> `--keep-config` preserves only configuration. Use the conversation choice
> for native chat history. Uninstall removes runtime documents, active workflow
> state, and LTCook's signed pasted-text store. Review the dry-run paths before
> confirming.

The [uninstaller reference](References.md#uninstaller-reference) explains complete
removal. LTCook cleanup is scoped to its recorded deployment and Compose project;
it must not remove an independent `lcook` installation, unrelated services, shared
Podman, or external workspaces. Invalid ownership metadata preserves the affected
resources for recovery rather than guessing what can be deleted.

<br>

# Configure settings and paths

## Initialize saved preferences

Use the existing AppRC configuration CLI:

```shell
ltcook config setup --yes
ltcook config set app.team default-minimal --scope user
ltcook config edit
ltcook config show --json
```

`app.team` uses `LTCOOK_TEAM` and defaults to `default-minimal`.
[Model aliases](#choose-a-model-alias) have defaults. Use AppRC to replace a
physical model when needed. Managed OpenAI models use the Codex sign-in.
Configure other provider credentials using their native login or AppRC secret
settings. `config show --json` reports application settings without exposing
OAuth credentials.

Explicit runtime and service starts create only missing runtime, Crawl4AI and
SearXNG secrets after installation is Ready, preserving existing values. They do
not generate provider credentials. Status, diagnosis and auth checks do not
initialize these service secrets.

The [configuration layers](Explanations.md#configuration-files) preserve saved
user defaults, registered workspace overrides, and deliberate shell exports.
AppRC does not take ownership of arbitrary repository `.env` files. Use
`ltcook config --help` for the installed version's workspace and secret-file
management commands rather than inventing another configuration editor.

## Choose a model alias

Open **Model aliases** in the Paseo sidebar, or choose **Manage aliases**
from the LTCook new-conversation model picker. The screen shows the model each
alias points to, its reasoning preset, and where the model setting came from.

To switch to a new model, select **Edit** on the shared mapping and enter the
exact model ID. Enter `provider/model` for a hosted mapping and the Ollama
model ID for a local mapping. The editor shows every alias affected by the
change. For instance, changing the model for `@smart` also changes the model
for `@plan`. Select **Save** to write the user default to AppRC. Select
**Reset** to remove that saved override and use the inherited value.

Select a Paseo workspace to inspect the effective AppRC values for its working
directory. A workspace setting or shell export can take precedence over a user
default. The three Ollama mappings use global AppRC settings. The
`@local-tiny` setting also supplies the model used by `ltcook_summarize`,
which picks up the new model when LTCook restarts. Workspace Organizer and
Renamer pick up changes to the `@smol` / `@tiny` mapping on restart as well.

| Alias | Model | Preset reasoning |
| --- | --- | --- |
| `@smol` | Claude Haiku 5.5 | Provider default |
| `@mid` | Claude Sonnet 5.5 | High |
| `@tiny` | Claude Haiku 5.5 | Low |
| `@local-CPU` | LFM3 1.7B QAD Q4_0 on Ollama | Off |
| `@local-tiny` | Spark X2.6 4B Q8_0 on Ollama | Off |
| `@local-evals` | Bonsai 2 27B on Ollama | Provider default |
| `@smart` | Claude Opus 5.5 | Provider default |
| `@plan` | Claude Opus 5.5 | Xhigh |
| `@expensive` | Claude Fable 5.2 | Provider default |
| `@review-art` | Claude Fable 5.2 | Medium |

In a new Paseo LTCook conversation, choose a Team, then choose a Model for its
Leader. **Team assignment** uses the Leader's declared alias. An explicit
session reasoning choice takes priority over the Team member setting, the alias
preset, and the provider default, in that order. The composer shows when a
setting overrides the alias preset. For example, the default Team's Reviewer
uses `@plan` with its explicit high effort. Spark supports off, low, and high.

The draft previews current user defaults. Reopen or refresh the picker after
editing a mapping. At launch LTCook resolves the current AppRC settings for
the target directory. Paseo saves the resolved provider, model, and reasoning
with the conversation. Reopening it uses the last saved native settings even after the
configured model for an alias changes. A live change through Paseo's native
controls updates the settings shown in the running conversation.

Use `@mid` wherever you previously selected `@medium`. Custom Team definitions
use `mid` as their `modelAlias` value. Start a new LTCook Session if an existing
one has a saved `@medium` selection. The alias change leaves saved conversation
data in place. Paseo may be unable to display that history if it needs to reopen
the saved model selection. The reasoning level is still named `medium`.

Use the terminal launcher to start a new native conversation:

```shell
ltcook launch model pi @plan
ltcook launch model codex @tiny
ltcook launch model pi @local-tiny --reasoning high
```

Pi uses the configured provider and the native Pi login. Codex uses its installed
CLI and its current login for hosted models. Pass other native launch arguments
after `--`. Reopen managed Sessions in Paseo. To resume a terminal
conversation, use the native CLI. For a Pi session with a custom model, such as
Spark, register the saved provider and exact model ID in the native Pi
`models.json` before resuming. Copy the relevant model entry from the workspace
Pi configuration, which `ltcook launch write-native-config --workspace ROOT`
can generate.

Change the physical model slots in
[AppRC](References.md#environment-variables). For hosted slots enter
`provider/model` and set effort through the Team or session. Drop any previous
`:effort` suffix. `@plan` shares the smart slot and `@tiny` shares the smol
slot. Local slots accept Ollama tags including quantization suffixes. LTCook pulls
the configured tag on first use when local LLM inference is enabled. Ollama can
use available GPU acceleration with any local alias, including `@local-CPU`.

## Authenticate with Pi

The default model aliases use Pi's `anthropic` provider. Anthropic's terms
allow Claude subscription sign-ins only in Claude Code itself, so LTCook needs
an Anthropic Console API key. Store it as `LTCOOK_ANTHROPIC_API_KEY` in AppRC or
in an untracked `.envrc.private` beside the repository's `.envrc`, which loads
it through `source_env_if_exists`. With 1Password, resolve the reference at
load time instead of writing the key to disk:

```shell
eval "$(op inject <<'EOF'
export LTCOOK_ANTHROPIC_API_KEY="{{ op://VAULT/ITEM/FIELD }}"
EOF
)"
```

Then run `direnv allow` and check the key without printing it:

```shell
ltcook auth check --provider anthropic --json
```

LTCook writes only the `$LTCOOK_ANTHROPIC_API_KEY` reference into Pi's
`models.json`. A Claude subscription token (`sk-ant-oat…`) is reported as
invalid.

LTCook uses the installed Codex CLI as the authentication owner for OpenAI in
managed Pi sessions, terminal launches, and hosted evaluations. If
`codex login status` shows an existing ChatGPT sign-in, check it from LTCook:

```shell
ltcook auth check --provider openai-codex --json
```

Use `ltcook auth login openai-codex` to sign in through Codex when needed.
`--no-browser` selects Codex's device authorization. A ChatGPT sign-in uses
`openai-codex/MODEL` in LTCook. For separate OpenAI Platform billing, use
`ltcook auth login openai --api-key` and select `openai/MODEL`. Check the
matching provider. LTCook gets request authorization from Codex and leaves
credential storage and renewal with Codex.

For other providers, `ltcook auth` uses Pi's standard login and the shared
`<LTCOOK_PI_AUTH_DIR>/auth.json`, defaulting to `~/.pi/agent/auth.json`.
`--no-refresh` applies to Pi's credential checks. Workspace settings and
conversations stay in their respective Pi homes.

> [!CAUTION]
> `ltcook auth logout openai-codex` signs Codex out for all its consumers.
> Other provider logout commands affect the Pi instances sharing that provider's
> credential home.


## Choose application paths

AppRC records absolute native or explicitly selected resource locations
separately from program ownership. Config, appdata, cache and state are enabled
independently. Use `ltcook app migrate --help` for supported explicit relocation;
do not move/edit the fixed native `installation/` authority by hand.

The default deployment is `<appdata>/deployment`, including private `node/`,
production `app/` and service receipts. Runtime documents and coordination use
`<state>/runtime` by default; cached project facts use `<cache>/projects`. Paseo's mutable home
defaults to `<LTCOOK_DEPLOYMENT_DIR>/paseo`, outside the replaceable
`<LTCOOK_DEPLOYMENT_DIR>/app` bundle. Workspace Pi homes default to
`<LTCOOK_DEPLOYMENT_DIR>/workspaces/<workspace-id>/pi`.
Shared provider authentication is separate: `runtime.pi_auth_dir` defaults to Pi's
user-level `~/.pi/agent`, and the SDK reads that home's `auth.json` without
changing the workspace-specific `PI_CODING_AGENT_DIR`.

`PASEO_HOME` must resolve inside the current deployment but outside its immutable
`app/` tree. `PI_CODING_AGENT_DIR` must resolve inside the deployment. Invalid
paths are rejected with the variable name.

Use `ltcook app paths` and `ltcook app doctor --json` to inspect actual locations.
See [project paths](References.md#project-paths).

## Select a team and resume a session

Use an existing project directory; registration and workspace initialization are
optional, as described in the [first-launch step](#run-the-first-command).

For a single POSIX invocation:

```shell
LTCOOK_TEAM=default-minimal LTCOOK_SESSION=my-project ltcook launch runtime --workspace ROOT
```

The aliases `default` and `default-minimal` resolve to local Team packages.
The catalog discovers managed direct packages under `teams/`; they must have
locked dependencies, built assets, and the current `apiVersion: 3` contract.
It accepts a local directory selection or canonical Team ID, not arbitrary module
paths. Changing a selection does not install a package.

The **Teams** sidebar lists installed, available, and invalid local Teams.
Select an installed Team to open its most recently active Leader in the chosen
Workspace, or create one when absent. **New Session** always starts a separate
conversation. When no Workspace is selected, use Paseo's native project and
Workspace choice. The Team badge in a running chat is read-only.

When `LTCOOK_SESSION` is unset, opening a project creates a fresh chat Session.
Starting the server without a project creates none. Set `LTCOOK_SESSION`
explicitly to resume that Session with the same workspace and
selected team; a Session cannot silently switch either. Multiple Sessions in one
workspace share a persistent TeamInstance, while their native conversations and
agent bindings remain separate.

Only one runtime owns a coordination database. A later `ltcook launch runtime
--workspace ROOT` command contacts that runtime to open the requested project
session. A launch without `--workspace` only starts or connects to the idle host;
it does not select a project. Stop the owner before starting another
runtime against the same database. Different Teams and multiple Sessions in one
Workspace share the same owner; each Session keeps its own Team and bindings.

Recovery reconciles native bindings and leaves uncertain handoffs blocked rather
than resending them. Inspect the panel's blockers and native conversations before
choosing further action. Restarting is not renewed permission to repeat an
external operation. [Coordination and recovery](Explanations.md#coordination-and-recovery)
explains the ownership boundary.

To start with a new coordination database, stop its owning runtime and select
an empty store before restarting:

```shell
ltcook config set runtime.database /absolute/path/to/new-coordination.sqlite --scope user
```

The new store starts new coordination Sessions. Pi/Paseo histories and shared
authentication remain with their native owners; selecting a fresh store does
not authorize replay of an uncertain action.

## Organize workspaces and find the archive

Use a Paseo project for a repository and a Paseo workspace for related work.
Start with one main user-facing session in that workspace; add sessions and
supporting tabs when useful. Select the host where you want to run the work.
See the [Paseo and AppRC glossary](Explanations.md#paseo-and-apprc-terminology)
for the distinction between a workspace container and its working directory.

Workspace Organizer’s Tagger maintains **Feature** (blue), **Bugfix** (red), **CSC**
(amber), and **Research** (violet) on this LTCook host. It selects a category
from the first conversation content, then reassesses changed conversations or
observed Git revisions every 12 hours. If work changes during the first
classification, it can retry once after at least 60 seconds, when the workspace
is idle. Other labels remain available.
Use Paseo's native label filters to narrow the workspace list. The native default sorts workspaces by
creation time, newest first; an existing display preference is preserved.

Renamer names each Paseo workspace and agent tab after its first user prompt.
Workspace names have a 25-visible-character limit and agent-tab names have a
20-character limit. Renamer asks the configured `@tiny` model for complete words
within those limits using low reasoning. If the model is unavailable, it uses
a short title from the prompt.

In the bundled Paseo web app, open the workspace’s three-dot menu and turn off
**Auto-rename** to pause naming for that workspace and its agent tabs. The switch
defaults to on. Manually renaming the workspace turns it off. Manually renaming
an agent tab protects that tab alone. Turn the switch back on for workspaces
or tabs still waiting for their first prompt. Existing titles are preserved.

Open **Services → Workspace Organizer** in the left sidebar and expand
**Tagger**, **Renamer**, or **Auto-archive** for status. The same information is
available in **Explorer → + → Workspace Services**.
Under **Auto-archive**, enter the number of inactive days and choose **Save**.
The new period applies across that host's Paseo workspaces, with no restart
required. Use AppRC for the service switches described below.

### Find and restore archived conversations

Open **History** in Paseo's left sidebar, select an archived conversation, and
choose **Unarchive** to resume it. If Paseo needs to recreate a removed workspace
directory, the workspace recovery action is **Restore**. These records remain
on their original host under Paseo's data home; there is no separate archive
folder to organize or synchronize. The host must be connected to read them.
History lists agent conversations, so a workspace that never had an agent has
no conversation entry there.

Workspace Organizer's automatic archive defaults to 7 days without meaningful
use. Conversation activity, observed Git revisions and tracked or untracked file
changes, and interaction in LTCook's bundled Paseo web app reset the inactivity
period. External-only edits in ordinary-directory projects and changes only to
ignored files do not. Other Paseo clients do not report focus-only use. Pin a
workspace if you use another Paseo client or edit files that the service does
not observe.
Running or queued work, a pending request for your input, live terminals,
incomplete activity information, or unavailable archive support prevents archival.
Empty workspaces remain active. First discovery and restoration each start a
fresh observation period based on the saved setting. Automatic relabeling and
renaming do not reset it.

Automatic archive keeps the entire working directory, including modified,
untracked, and ignored files, and skips project teardown commands. This includes
Paseo-owned worktrees and does not require a commit or remote push. If the
connected daemon cannot guarantee this behavior, automatic archival stays
paused and **Workspace Services** asks you to restart LTCook. Paseo's manual
archive action can still remove a Paseo-owned worktree directory.

### Change the service settings

All five [service switches](References.md#workspace-service-settings) default to
`true` and apply across this installation's Paseo workspaces. Save them at user
scope and restart LTCook to apply changes. For example, to retain automatic
labels and agent-tab names while disabling automatic archival and workspace
renaming:

```shell
ltcook config set runtime.services.workspace_organizer.auto_archive false --scope user
ltcook config set runtime.services.renamer.workspaces false --scope user
ltcook restart
```

Set the same values to `true` to enable them again. The respective `enabled`
setting pauses the whole service. `runtime.services.renamer.tabs` independently
controls agent-tab renaming. Deliberate shell exports take precedence over saved
user values; AppRC project overlays do not change the host-wide service policy.
The `ltcook services` commands manage research containers. Workspace Organizer
follows the LTCook runtime lifecycle.

## Plan work and answer decisions

Open an explicit LTCook Session first. Managed Sessions start in **No-Mode**. Use
`ltcook planning mode --session SESSION` to see the current Mode and its revision.
Change it with `--set no-mode|ltcook-design|ltcook-plan|ltcook-goal --expected-revision REVISION` using the
revision you just read. If several drafts are listed, pass the desired
`--plan PLAN_ID`. The same registered draft opens when you return to Paseo.
Core requires separate preparation grants or approved Pass assignments for changes.

```shell
ltcook planning design --session SESSION --title example
ltcook planning continue --session SESSION --plan PLAN_ID
ltcook planning show --session SESSION --plan PLAN_ID
```

Use the registered Plan ID returned by `design` or `start`. For direct Plan
entry, run `ltcook planning start --session SESSION --title example`.
When a Design already exists, use `start --design PATH` with its registered
path. Add `--checkout INTENT.json` to the preparation command that should create
or adopt the checkout. Use `--validation-path` for each authorized validation
file. The same checkout and branch continue with the Pass. Deliver can
publish the settled records on its draft PR. An optional
[GitHub follow-up](#configure-mode-guidance-and-github-follow-ups) can publish
the presented Plan during preparation. For a multi-Pass Plan the PR with the
complete approved Plan is the anchor. Later Pass PRs link to it where their audience can
open it. Deliver uses the presented Goal and Plan revisions so an edit to a
working file cannot change the approved text. Full Goal and Plan publication for
a cross-repository Goal requires a verified private anchor. The exact approved
documents also remain readable through the managed Session after checkout
retirement. Recover an interrupted document publication before cleanup.

In **No-Mode**, the Mode module contributes no guidance or access limits.
A writable leader can use **Full Access** after LTCook verifies the binding
and checks the checkout. The user's native access setting still applies.
The shell uses the host account's filesystem, network, and development tools.
Design and Plan narrow access for the next turn. Tracked commands must settle
before switching Modes. Detached host jobs can continue independently. Approved
Passes use their assigned checkout and current Task permissions.

Both providers support native Code Mode for combining tool calls. Pi uses
`codemode` for managed repository tools, and Codex uses its native `exec` tool.
Each nested call follows the permissions of its managed turn.

In a managed Codex conversation, select **Codex permission details** in the
**LTCook Mode** menu. Paseo shows the approval policy, reviewer, sandbox, and
profile reported by Codex at thread start or resume. The snapshot labels the
turn request separately and shows missing native evidence as unknown. Select
**Codex permission details** again to refresh the snapshot.
New conversations show their first confirmed snapshot after Codex starts the
thread for the first prompt.

The CLI can also open a managed Codex Leader with
`ltcook planning open-codex --session SESSION --workspace ROOT`. Managed Pi and
Codex use the same Core workflow state. Managed native permissions require
Linux and a compatible Codex binary and configuration. If managed startup is
unavailable, the creation error explains the prerequisite. The CLI remains
available for approval when chat controls are unavailable.

Use the **LTCook Mode** selector above the chat input. Select **LTCook-Design**
to open an editable `DESIGN.md` beside the chat, then choose **Continue to Plan**
from the same menu to carry that Design and checkout forward. If several drafts
are available, choose the named draft. Select **No-Mode** for ordinary
development. **Tasks** shows progress, blockers, and working-document links.

Answer workflow questions where they appear in chat. Open **Review Plan** in
the conversation to see the exact Plan and Pass scope before choosing
**Approve Plan** or **Approve & Start Goal**. In the managed Paseo browser
composer, “Let's plan this” selects Plan, “I approve this Plan” approves the
sole matching Plan, and “I approve this Goal” also starts its linked Goal.
When several actions match, Paseo asks you to choose the intended Question.
Use `answer QUESTION_ID: VALUE` with a listed choice or an answer to a text
Question. For revision feedback on a presented Plan, use
`answer QUESTION_ID: revise: CHANGES`. Review the frozen Plan before approval.

Use **Pause Goal** and **Resume Goal** in Tasks or Activity. Paseo shows the
pause while admitted native work or delivery settles. The bundled web app
places Goal status above the active conversation. Other clients can show it in
the composer or Activity. Native provider permission controls remain available.

`show` reads the presented Markdown and workflow state. Add `--json` for
structured state.
Adjutant writes the proposed Plan, then Leader investigates and finalizes the same
file. If a question card is unavailable, inspect `questions` and answer
explicitly through the authenticated CLI:

```shell
ltcook planning answer --session SESSION --plan PLAN_ID --decision DECISION_ID --answer 'Use clean breaking changes'
ltcook planning approve --session SESSION --plan PLAN_ID --revision SHA256 --presentation PRESENTATION_ID
ltcook planning reject --session SESSION --plan PLAN_ID --revision SHA256 --presentation PRESENTATION_ID
```

Copy the revision and presentation ID from `show` when approving. Approval requires
finalization, complete topic coverage and resolution of blocking decisions.
The revision covers the Plan text and the
repository scope of every Pass. Rejection leaves execution unauthorized.
Missing responses, defaults and cancellation remain pending. Supply the
Session and Plan explicitly for every decision.

After approval, Leader registers the initial execution Tasks and completes the
scheduling handoff. The runtime dispatches eligible Tasks in creation order,
allowing different members to work concurrently and one active assignment per
member. A blocking decision pauses new dispatch. A failed prerequisite keeps
its dependents blocked: Leader registers a linked correction, waits for it to
finish, then explicitly retries the original Task. Its dependents unlock only
when that original Task succeeds. The full Team requires final independent
review of the current candidate before integration and may review earlier
batches. The minimal Team can use self-inspection under its review policy.
After integration and cleanup finish, Core starts the next eligible Pass under
the same approval.

The Tasks checklist and Pass report record progress, evidence, and emerging
issues. Lasting design decisions also belong in the Design. A material change
to the Design, scope or authorization requires a new user decision.

## Edit working Mode documents in Paseo

In a managed Session, entering Design, Plan, or Goal opens the registered
working Markdown once it exists. Paseo reuses the native file tab. In a split
layout it opens beside the conversation. Use **Tasks** to open the working
checklist and reopen it after preparation moves it to a checkout. Use **Review
Plan** to read the exact approval revision. The native file tab has **Source**
for editing and **Preview** for
reading rendered Markdown.

A working file is editable while its Mode owns it and relevant managed work has
settled. In bundled Paseo web, use **Pause to edit** in Tasks or Activity to open
the working Goal. Editing becomes available when the Goal is paused and its
writers have settled. Return to the conversation and select **Resume Goal** in
Tasks or Activity. Paseo saves its open managed drafts before restarting
execution. Paseo also saves drafts before submitting a message or
changing Mode. Resolve a conflicting or failed save in the file tab before
continuing. The editor checks the disk revision on save. External edits can
appear as changes of unknown authorship.

Use **Show changes since review** to inspect the file relative to your review
baseline. **Mark current revision reviewed** updates that baseline without
clearing pending user edits. Core batches authenticated saves into the next
applicable managed request and retains them until the native adapter confirms
delivery. If a large diff exceeds the selected model’s request capacity, the
changes stay pending. A save leaves the conversation idle. Editing the working Plan or Goal
leaves its approved revision pinned. Material changes still go through the
existing review and approval process.

## Pursue an approved Goal

Register the objective, constraints, and stopping conditions from your working
Goal. Start Design or Planning with the returned Goal ID. Keep the executable
scope in the ordinary Plan.

```shell
ltcook planning goal register --session SESSION --title example --markdown GOAL.md
ltcook planning start --session SESSION --title example --goal GOAL_ID
ltcook planning goal show --session SESSION --goal GOAL_ID
```

Once preparation is settled, approve and start with the Plan's revision and
presentation ID and with the Goal revision and version returned for review.

```shell
ltcook planning approve --session SESSION --plan PLAN_ID \
  --revision PLAN_SHA256 --presentation PRESENTATION_ID \
  --goal GOAL_ID --goal-revision GOAL_SHA256 --goal-version VERSION
```

To pursue a compatible existing approval, register the Goal with
`--plan PLAN_ID`. Then use `ltcook planning goal start` with that approved Plan's
revision and presentation, and the reviewed Goal revision and version.

`ltcook planning goal pause` stops new assignments and waits for the admitted
native work to reach a safe boundary. Use `resume` after recovering any required
bindings and worktrees. Use `abandon` to stop future pursuit and preserve its
records. Each control takes the current `--expected-version`. A failed Task
can block its dependents while other authorized work proceeds. Core finishes
the Goal when the applicable Passes and required evidence have been accepted.

Use sequential pursuit when the approved Pass prerequisites are sufficient.
A conditional branch names an earlier Pass and a verification result. A
bounded strategy names its ordered slots and the verification that ends
iteration. In a Task report, mark a named diagnostic result with
`goalObservation: true` when it is a Goal criterion. Required Task verification
keeps its existing acceptance rules. Missing evidence leaves the relevant
work pending.

## Configure guidance

Managed Codex loads its native user and repository guidance. See [instruction sources in Codex and Pi](Explanations.md#instruction-sources-in-codex-and-pi)
for what Paseo supplies and which resources apply to a managed Team.

User guidance defaults to `<AppRC config>/guidance/rules/` and `skills/`. Set its
global root through AppRC when needed:

```shell
ltcook config set runtime.guidance_dir /absolute/path/guidance --scope user
ltcook guidance inspect --session SESSION
ltcook guidance inspect --session SESSION --agent NATIVE_AGENT_ID
```

LTCook supplies the [stock Design, Plan, and Goal methods](Development.md#stock-mode-guidance)
with the relevant managed turns. A standalone skill can read the same files
from an installed application or a checkout while LTCook is stopped.
Personal writing, coding preferences and optional stage additions come from
User guidance. For example, register native skills named
`typescript-best-practices`, `vercel-react-best-practices`, and
`principle-minimize-reader-load` in the user skills directory.

Shared personal skills in `~/.agents/skills/` are also loaded, matching standalone
Pi and Codex. LTCook resolves this user directory before switching native agent
`HOME`; project settings cannot redirect it. An absent shared directory is harmless.
The same physical skill is loaded once; distinct files with the same skill name
fail activation. Keep skill bodies and relative references together in one directory.

Rules are Markdown standing instructions. Skills use native `SKILL.md` directories
with names and descriptions. Their bodies and references load on demand; explicit-only skills remain available only on request. The inspector reports scope,
kind, applicability, diagnostics and actual native loading. Distinct resources
with conflicting names fail activation; repeated discovery of the same physical
resource is deduplicated. Required Core resources must be present.

Project `AGENTS.md`, `.pi/skills` and `.agents/skills` keep native trust behavior.
Global roots resolve before native agents change `HOME`; project settings cannot
redirect shared state, User guidance or the shared auth home. Core planning guidance applies to every Team. Optional integrations do not disable
it or the execution guards.

### Configure Mode guidance and GitHub follow-ups

The optional User workflow profile lives at `workflows/profile.json` in the
LTCook guidance directory. Its usual location is
`~/.config/ltcook/guidance/workflows/profile.json`. Restart LTCook after editing
the profile. Without that file, managed Modes keep their packaged guidance and
the personal GitHub follow-ups are disabled.

```json
{
  "version": 1,
  "guidance": [
    { "stage": "design", "file": "design.md" }
  ],
  "subscriptions": [
    {
      "event": "design.finished",
      "repository": "owner/repository",
      "targetBranch": "main"
    },
    {
      "event": "plan.presented",
      "repository": "owner/repository",
      "targetBranch": "main"
    }
  ],
  "standingGrants": []
}
```

Place the Markdown files next to the profile or in a subdirectory. A file can
apply to `design`, `plan-preparation`, `plan-review`, `goal-preparation`,
`goal-pursuit`, or `goal-paused`. The admitted Mode turn receives only the
applicable User guidance. The Mode package and Team retain their own guidance.

The Design event offers one feature-request issue. The Plan event offers a
draft PR from an eligible Design snapshot or an existing checkout-bound
branch diff. LTCook publishes the complete presented Plan as revisioned
comments and indexes the comments in the PR description. When the workflow has
a Design issue in that repository, the draft also links to the issue.

With an empty `standingGrants` list, LTCook asks for publication before making
each external change. A subscription can add `branch` to match one exact work
branch. A standing grant requires `event`, `repository`, `targetBranch`,
`branch`, and `visibility` with the value `private` or `public`. It must
match a subscription. Choose **Keep local** to decline, or use **Retry
publication** in the workflow panel after correcting a blocked destination.
Publication and execution approval are separate. A failed or declined
publication leaves the frozen Plan available for local review.

## Configure research tools

Agents prefer LTCook's web search and fetch tools when available. They can use
another available tool when a needed capability is missing or search evidence
is incomplete.

Use the `web` section for `web.searxng_url`, `web.crawl4ai_url`, and
`web.ssrf_allow_ranges`, and the AppRC setting `web.crawl4ai.api_token` for the
Crawl4AI credential (`CRAWL4AI_API_TOKEN`). The typed Python bundle exposes that
credential as `config.crawl4ai.api_token`. Local Compose assets bind to loopback.
For a central host, configure reachable URLs and explicitly choose
`web.connection_method` (`direct` or `paseo-tunnel`); Paseo pairing alone does
not expose arbitrary HTTP services. Remote service control remains on that host.
Only allow the private network ranges actually needed; do not disable SSRF
protection globally.

The commands use the current directory by default; pass `--workspace ROOT` to
resolve service configuration for a specific workspace.

Project-specific service overrides are optional. Existing initialized AppRC
workspace settings are used when present; service commands do not create markers.

Use the service commands for local Compose operations:

```shell
ltcook services start
ltcook services status
ltcook services logs
ltcook services stop
```

`start` starts the services in local mode; `status` inspects their containers and
`logs` shows recent output. `stop` stops SearXNG and Crawl4AI without removing the
project. Opening a project in local mode also starts the Compose project.
Check service status before live research: command success does not establish
healthy containers or successful web requests.

For `web.connection_method=direct` or `paseo-tunnel`, local commands do not
operate the remote host. Start and inspect remote services there. The local
controller cannot verify remote health or remove remote services.

The SearXNG Compose service publishes host loopback port `8888` to container port
`8080`, matching the AppRC default URL. This configuration correspondence does
not by itself prove that live searches succeed.

Lookup instructions start with a known source or targeted search. Explore
instructions compare alternatives and gaps from the outset. Both use SearXNG
search and HTTP/Crawl4AI retrieval; neither enables extension-internal model
summaries, query rewriting, or hosted fallback providers. Crawl4AI's configured
pool limits the server to two concurrent pages with one worker.

> [!IMPORTANT]
> Codesearch sends explicit public-code searches to hosted grep.app. Optional
> Context7 sends library-documentation requests to its hosted service. Neither is
> a private local index or an automatic SearXNG fallback. Do not submit secrets or
> private source to external tools.

The autonomous browser needs the separate `agent-browser` executable and browser
files prepared during installation. Enabling its Pi extension alone is not enough.
`runtime.browser_enabled` controls activation, `runtime.codesearch_enabled` controls
codesearch, and `runtime.context7_enabled` defaults to false. Browser prerequisites
are never installed by a passive status check or team activation.

Managed Pi offers the browser tools in Full Access Chat only. Read-only Modes
and approved Passes don't offer them. If the browser fails to load, Pi shows a
warning at the next prompt and the session continues without browser tools.

<br>

# Extend and maintain configuration

## Add a setting

Add real application settings to the owning registered class in
[`config/sections`](../src/ltcook/config/sections), using `rc.field(...)` with the
consumer's exact environment name. Register new sections with `APP_RC.config(...)`
and include them in [`LtcookConfig`](../src/ltcook/config/bundle.py). Do not add
example retry/message fields or keep hidden TypeScript defaults.

Consume each section's `current_env_mapping()` in the appropriate workspace
launch, and add native translation only where a component requires its own
format. Mark credentials `secret=True`; redaction does not encrypt their stored
files. Follow [working conventions](../CONTRIBUTING.md#working-conventions).

## Use settings in application code

This illustrative program reads the existing team setting; it does not write
configuration or start agents:

```python
from ltcook.config.app import APP_RC
from ltcook.config.bundle import LtcookConfig

resolved = APP_RC.resolve()
config = resolved.build(LtcookConfig)
print(config.app.team)
```

Pass the resolved bundle or section to code that needs it. In a mounted Typer
command, reuse `state.resolved` rather than resolving the invocation twice.
Workspace launch code uses `resolve_launch(ROOT, original_environment=...)` to
resolve settings for the target workspace from original shell inputs. It does
not treat a prior workspace's merged environment as shell input. The
[settings example](EXAMPLES.md#resolve-settings-in-python) reads the existing
team setting without replacing application modules.

## Troubleshoot configuration and installation

Use `ltcook app paths` and `ltcook app doctor --json` for passive inspection.

| Symptom | Action |
| --- | --- |
| Command unavailable | Use the installed environment's executable or `python -m ltcook`. |
| Saved team is ignored | Compare `LTCOOK_TEAM` shell exports and registered workspace overrides. |
| Runtime deployment is missing | Run `just sync`, then repeat editable registration to initialize the staged payload. |
| Model alias is empty | Configure the matching `runtime.*_model` or smart fallback and provider credentials. |
| OpenAI account authentication is unavailable | Check `codex login status` and `ltcook auth check --provider openai-codex --json` on the host running LTCook. |
| Ollama uses the CPU on an Intel iGPU under WSL | Check the Ollama service's Vulkan configuration and verify offload while a model is loaded. See [Enable an Intel iGPU for Ollama on WSL](#enable-an-intel-igpu-for-ollama-on-wsl). |
| Session reports a different team/workspace | Restore the original selection or choose a new session identifier. |
| Database already has an owner | Stop that runtime; do not delete its lock or run another recovery owner. |
| Browser unavailable | Inspect the installation receipt and browser prerequisites; do not confuse it with core chat/search availability. |
| Web tools cannot connect | Check configured URLs, actual Compose ports, credentials, network access, and narrow SSRF allowances. |
| Saved installation is incomplete | Inspect `ltcook app doctor --json` and repeat the installation procedure for your installation. |

The internal `python -m ltcook.launch environment --workspace ROOT` command emits
raw child-process environment values, including secrets. It is not a redacted
diagnostic; do not paste its output into issues, logs, or a shared terminal.
Use the [command reference](References.md#command-reference) for safe inspection.
