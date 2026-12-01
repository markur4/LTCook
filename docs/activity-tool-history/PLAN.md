# Retained Activity history

## Goal and scope

Add Session History to each agent’s Activity entry. Recent still uses the
32-finished-call live feed. Session History starts with available Recent calls
and loads older timeline pages on demand. Loaded counts describe the calls
currently present in the browser. Group expansion reveals loaded calls in
increments of six. Loading another timeline page is a separate action.

Search matches tool names, executable names, shell commands, and recorded
arguments across retained session history. Tool outputs are shown on demand
in the existing Tool Call tab. A search fixes the agent, epoch, upper sequence,
and oldest retained sequence at its start. It uses cancellable chunks, reports
partial results while paused or incomplete, and resumes from its last cursor.
“No matches” requires a complete scan of the retained range. A timeline
replacement invalidates that range and offers a fresh search. Details and Show
in Chat keep using the verified native occurrence regardless of the visible
scope or retention window.

## Search route and targets

Before selecting a route, set loopback targets of 500 ms to the first page,
5 s to complete either query, and 16 MiB of raw timeline data per search.
Keep browser summaries below 256 KiB per page on the same workload. Verify an
interactive pause or scope change with a target of 250 ms to update the UI.

Two isolated Paseo agents each recorded 3,025 invocations, including 24 file
reads with at least 48,000 recorded characters. The canonical `before` API
returned 49 pages of up to 64 rows. A query reached matching commands on page
47 and completed in 74 ms. No-match scans completed in 61 ms and 44 ms. First
pages took 2–18 ms and complete scans transferred about 2.63 MB each, measured
as uncompressed JSON. The test used the pinned Paseo daemon and its load-test
provider. It measured daemon-client paging before the browser and plugin RPC
were added.

The existing paging API meets the targets. Keep the Paseo pin. Scan in the
plugin server and deliver summaries to the browser. A native search extension
could avoid transferring raw output into the plugin and could do better on
output-heavy archives, but it would add a daemon contract and recurring
integration cost. The pinned chat-search API excludes tool calls. The new
feature needs neither a persistent index nor a separate background service.

## Tasks and acceptance

1. **Runtime.** Implement verified bounded canonical pages and scope checks.
   Share call summaries and anchors with Recent. Stream matched pages with
   the existing plugin subscription API, checking cancellation between pages.
   Preserve partially scanned ranges, identify stale cursors and replaced
   timelines, and avoid sending commands, arguments, or outputs in summaries.
2. **GUI.** Add the per-agent scope selector, loaded counts, Load older calls,
   and historical search actions. Keep browsing and active search state across
   pane or agent changes. Deduplicate live and history calls, preserve exact
   selection, retain stable groups, and render expanded rows progressively.
3. **Verification.** Exercise the packaged app, native paging and plugin
   search with a retained failed invocation, repeated IDs across turns,
   concurrent events, output exclusion, timeline replacement, cancellation,
   and resumption. Verify the capability-limited agent state. Measure first
   page, deep and no-match result time, browser payload, and responsiveness
   against the targets. Run `just check`, `just test`, and the focused Linux
   Chromium system scenarios. Report the exact providers and checked revision.
4. **Review and integration.** One Code Reviewer reviews the combined Pass in
   its shared checkout. The coordinator records verification and review in
   the draft PR, then follows the approved merge into `main` and reconciles
   the issue and the checkout.

This Pass completes [issue #157](https://github.com/markur4/LTCook/issues/157).
The user approved it together with the Recent Activity Pass. The existing
fixture and packaged app use model-free scripted providers for verification.
