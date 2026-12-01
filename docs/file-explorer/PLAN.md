# File exploration

## Outcome

Replace the registered `ltcook_inspect` tool with `ltcook_explore_file`. Prefer
it for file exploration and use the CLI when the tool is unavailable, cannot
access the file, or cannot answer the request. Name the supported formats in
the scoped discovery cue. A request for the procedure alone calls for an
explanation without opening the file.

The rename preserves the existing AppRC opt-out, workspace grants, parser
limits, and JSON, YAML, TOML, XML, and CSV behavior. Markdown is the next
supported format. Further formats and RIED source outlines are outside scope.
See [issue #148](https://github.com/markur4/LTCook/issues/148).

## Tasks and acceptance

### T1. Add Markdown exploration

Reuse the authorized snapshot reader and packaged worker. Declare the locked
`@lezer/markdown` parser directly. The default overview and structure modes
return heading text, level, and the 1-based inclusive section line range.
An enclosing section includes nested headings. Repeated headings remain
addressable by line. Handle hash and underline headings, fenced code, CRLF,
and empty files. Use the existing response budget and cursor for bounded
line-range reads, and give a diagnostic when a selected entry cannot fit.

### T2. Rename the tool and update discovery

Replace the public name without an alias. Update the shared catalog, native
label, guide, references, and repository-owned callers. Show the cue only when
the session has tool access. Verify the default, opt-out, and denied-grant paths
through the existing transports. Verify that structured queries retain their
existing contract.

### T3. Verify and measure

Extend the Traditional Tests and run the relevant focused checks followed by
`just check` and the full local Traditional Tests. Build the runtime and run the
offline Pi and Codex workspace MCP fixture. Run the existing Instruction Audit
and one matched Markdown navigation case through the Agent Eval with GPT-6 Luna
at high reasoning. Compare correct answers, first tool, tool-output bytes,
provider token usage, and elapsed time. Report the measured outcome even if
the explorer uses more tokens. If the hosted route is unavailable, preserve
deterministic evidence and report the model comparison as pending.

### T4. Review and integrate

The worker owns the Markdown adapter and its unit tests. The Orchestrator owns
the tool, guidance, shared dependencies, verification, and the Pass checkout.
The Code Reviewer reviews the combined frozen snapshot in the same checkout.
The Orchestrator verifies and commits any review corrections.

Use one branch and worktree from a verified `main` tip and one draft PR opened
after the first meaningful commit. Publish later commits, reconcile authorized
feedback, and record actual review, verification, and integration evidence in
the PR. Merge through the normal route, preserve history, verify `main`, and
remove the eligible branch and worktree after successful integration. Preserve
them if integration fails. Report local checks separately from hosted CI.
Release and deployment are outside scope.

Track execution in the [Pass checklist](TODO.md).
