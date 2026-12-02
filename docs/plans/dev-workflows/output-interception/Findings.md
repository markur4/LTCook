# Native output interception findings

## Recommendation

Keep native output handling as the default in both harnesses. If development
continues, limit it to an opt-in Pi pilot for deterministic projection of
eligible completed Bash text with verified native retention and targeted
retrieval. Compare it with native handling on matched live-agent cases before
considering a default. Defer the extractor and the Codex patch. The Pi seam
worked, but the recorded comparison found substantial diagnostic loss from
head-and-tail bounding and prohibitive latency from the configured extractor.

## Pi 1.5.2

The fixture dispatched an ordinary native Bash tool call through Pi and
observed the actual HTTP bodies received by a local scripted provider. The
command emitted a head marker outside the native preview and a visible marker
within it. Pi's private temporary output file contained both markers. The
fixture also compared the terminal result, structured payload, streaming
updates, raw session entries and the nested programmatic Bash result.

| Approach | Ordinary, later and resumed provider requests | Default manual compaction | Original finalized UI event and raw session text |
| --- | --- | --- | --- |
| Native | Visible raw marker | Visible raw marker | Original |
| `tool_result` text replacement | Compact marker | Compact marker | Changed |
| `context` transformation | Compact marker | Visible raw marker | Original |
| `turn_end` append-only `context_edit` | Compact marker | Compact marker | Original |

`context_edit` replaced only the persisted Bash entry's contribution to model
context. No omitted marker reached an observed request in the projected case,
including the compaction request and the first turn after compaction. The
native finalized event and the raw entry retained their original displayed
text. The structured result and nested Bash consumer retained their data.
Native exit 0, explicit fixture denial and exit 23 were observed. A native
one-shot extension command set an opt-out before execution, and the next Bash
result reached the provider in its native form. A native one-second timeout
and an in-flight cancellation kept their error results and carried no ordinary
structured payload.

This used the stock Pi SDK, an exact-command fixture `tool_call` gate and a
scripted HTTP provider. The gate demonstrates ordering and unchanged command
effects on the fixture. The managed Core authorization service and the actual
Paseo UI were outside the fixture. The underlying Pi event and original entry
are available to those consumers. Automatic compaction shares Pi's underlying
preparation and summary pipeline, while the timed probe exercised manual
compaction. Treat background, arbitrary structured output, exceptional or
unsupported calls as native behavior during a pilot. The fixture toggled
output handling from the user side and did not add an execution tool.

The supported seam is the native `turn_end` event's `toolResultEntryIds` and
`context_edit` content replacement. A candidate can look up the exact Bash
entry, check retention and eligibility, and propose the edit. Prior successful
projection survives resume through Pi's native session format. The existing
LTCook authorization hook remains the tool admission point. [Pinned Pi turn
boundary](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/extensions.md#turn_start--turn_end),
[pinned Pi session projection](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/session-format.md),
[pinned Bash result](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/tools/bash.ts#L350-L445)

## Codex 0.171.0

The fixture used the installed stock app server with workspace-write sandbox,
`untrusted` approvals, isolated state, and a single PostToolUse hook trusted by
its reported configuration hash. The fixture answered the native approval
requests for the exact known commands. The accepted command ran once and
exited zero. The declined command left no execution witness and produced no
post hook. The fixture measured model-bound HTTP and app-server events
independently.

The native terminal item held 108,895 bytes with all three markers. At a
requested 128-token output limit, PostToolUse saw 622 bytes and the model tool
result held 728 bytes, including native header text. The middle marker was
absent from both. The hook's `updatedMCPToolOutput` attempt produced an
unsupported-field diagnostic and the actual successful output continued into
the next provider request. Its raw head and tail markers remained visible on
a subsequent turn, resume and manual compaction. The fixture did not use
rejection or stop semantics. A background command returned a native process
ID without invoking the hook. When `write_stdin` collected the completed
process, the hook observed the originating Bash command and final output.
The ordinary non-TTY example produced no app-server output deltas, and the
terminal item had the available content. No conclusion about all stream
paths or cancellation is drawn from those cases.

A client can observe the native terminal item for retrieval, within the
harness's retention bounds. Stock hooks cannot safely replace successful
native shell output before the next request. If the feature later justifies
upstream work, the smallest useful addition is a trusted, opt-in text
projection at Codex's completed execution output boundary, before the
model-facing response item enters conversation history. It would receive the
already-bounded available body and return an optional bounded replacement for
that body. Codex would continue to construct the header and preserve native
exit, session and chunk metadata, native UI events, logging and programmatic
results. It should initially apply to completed calls, continue natively on
invalid output or expiration of its budget, and expose an explicit user
opt-out before execution. Qualify its projection on resume and compaction.
This requires an upstream design decision. Paseo need not own command
admission or proxy provider traffic for it. [Pinned output and metadata
boundary](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/core/src/tools/context.rs#L434-L590),
[pinned PostToolUse](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/hooks/src/events/post_tool_use.rs)

## Recorded-output comparison

These are synthetic recorded CLI output shapes, kept fixed across arms. The
comparison used a 16-line, 1,800-byte projection limit. Native and projection
metrics describe the presented text. The exit code was kept separate and
untouched. The early comparison used exact diagnostic markers, not model
answers. Approximate main-model tokens use four characters per token and
exclude protocol overhead and caching. The local model token counts are from
its actual response when one completed. Billing, task success, recovery
success and real retrieval frequency require a matched live evaluation.

| Case | Native bytes | Deterministic bytes | Native diagnostics | Immediately visible after bounding | Local extraction |
| --- | ---: | ---: | ---: | ---: | --- |
| Short formatting result | 115 | 115 | 1 | 1 | Native |
| Verbose tests | 13,369 | 885 | 2 | 1 | 30 s timeout |
| Compilation failure | 8,964 | 911 | 4 | 1 | 30 s timeout |
| Successful build with a warning | 9,269 | 820 | 2 | 1 | 30 s timeout |
| Arbitrary script | 6,148 | 764 | 3 | 1 | 30 s timeout |
| Structured inventory | 2,452 | 2,452 | — | — | Native |
| Failure recovery | 10,157 | 788 | 4 | 1 | 30 s timeout |

On the five eligible cases, deterministic bounding reduced 47,907 bytes to
4,168 bytes (91.3%) and retained 5 of 15 preidentified diagnostics immediately.
The other ten lines remained available in the synthetic original. A local
503 simulated a chat request failure after a successful local model preflight
and returned the same deterministic bound in about 1 ms. The five timed-out
cases also returned that bound and no hosted request was sent. The comparison
script stops at preflight when the configured model cannot be identified as a
local installed artifact. A product candidate would return the deterministic
result directly in that case. The short and structured text was byte-identical.

A separate 52-line control completed semantic extraction. It selected both
exact diagnostics. The result was 153 bytes versus 895 native and 359
head-and-tail bytes. It reduced approximate main-model tokens from 224 to 39
and consumed 632 actual local input tokens plus 29 output tokens and 8.70 s
while warm. Plain bounding kept one of the two diagnostics. This control
establishes that the local response can improve selection, with no established
net productivity gain.

The effective global AppRC `@local-tiny` target was
`hf.co/XHToken/Spark-X2.6-4B-GGUF:Q8_0`. Ollama 0.40.17 reported the installed
GGUF with a local blob and no remote model or host. The server had no model
loaded before the synthetic witness. The same model then appeared as a loaded
4.58 GB artifact with zero VRAM, and the local Ollama daemon had a
`llama-server` child. The loaded digest was
`b3bfb5c5eb1533e3165bf56c51513211fd2a71db68815258e1e276a5ef24fcf2`.
The request produced 34 prompt and 3 completion tokens.
Cold loading took 3.81 s and the short witness completed in 4.48 s. The
visible operating-system runner and measured generation establish on-device
CPU use; the loopback address is additional context. The timing does not
predict GPU performance or a different model.

## Retention and pilot criteria

Start with Pi's native session entry and native spill file. The file is created
exclusively with mode `0600`; it is still a native temp file with a lifetime
outside LTCook's control. Use an agent-session-scoped reference to an exact
native tool occurrence, issued only after checking the retention source is
readable, private and within a small explicit read budget. A pilot can cap
available text scanned at 1 MiB per command and retrieval pages at 12 KiB, use
no second copy of the original, and retire lookup state with the session.
Treat native clipping as unavailable lines, projection clipping as retrievable
omissions, and a formerly valid reference whose native file disappeared as
expired. Restrict lookup to the authenticated session and checkout and to
native-issued source identities. When the original is unavailable, preserve
native output and avoid a retrieval promise. No command reruns for a retention
or inference failure.

Existing Paseo Activity provides user-visible, occurrence-scoped tool-call
details from retained native timeline data. It already distinguishes incomplete
and unavailable output. A pilot should inspect reuse of that data boundary
before adding an agent interface. Native temporary-file or transcript access
must follow existing authorization. Reuse bounded line selection such as
`normalize`, `compilePattern`, `selectLines` and paging in [Run #147's
`run-logs.ts`](https://github.com/markur4/LTCook/blob/7a1dd634237837cecde20d2db8e268b250d65e69/runtime/src/operations/run-logs.ts)
where it fits the storage source. The draft's separate immutable capture store,
supervision and slot reservations are unnecessary for this pilot. Raw retained
content, any redacted extractor input and bounded retrieval remain distinct.

A matched pilot would compare native versus a retention-aware deterministic
projection on selected completed text commands with known eligibility. Use
native handling for exact structured, programmatic and unsupported paths.
Compare main-model input, output and reasoning tokens, cache behavior, latency,
retrieval calls, immediate and retrieved diagnostic recall, and task and
recovery success. Set acceptance thresholds before running the qualification.
Given the observed head-and-tail misses, a default would require demonstrated
preservation of diagnostics and recovery as well as a positive net gain.

## Reproduction

Run from the locked LTCook evidence checkout. Pi and Codex fixtures create
disposable native sessions and talk to a local scripted provider. The Codex
fixture requires the exact stock CLI and Python 3 for the local hook. The
recorded model fixture contains synthetic data only. Resolve the configured
model and confirm actual local inference before using a local Ollama origin.

For Ollama, check `/api/show` for the installed GGUF blob and the absence of
`remote_host` and `remote_model`. Compare `/api/ps` before and after a short
synthetic `/api/chat` request with a brief keep-alive. Require the exact model
to appear with an installed digest and the response to report generation
tokens. On a systemd host, identify the Ollama daemon using the service's
`MainPID` and check its process tree for a local `llama-server` while the model
is resident. Check `size_vram` to distinguish the observed CPU-only run.

```bash
PI_OFFLINE=1 bun evals/output-interception-pi.ts
bun evals/output-interception-codex.ts
bun evals/output-interception-recorded.ts "$output_ollama_origin" "$output_local_model"
bun evals/output-interception-recorded.ts "$output_ollama_origin" "$output_local_model" --small-control
```

The two workflow implementation Passes are integrated. The output integration
and any upstream patch await the user's architecture decision.
