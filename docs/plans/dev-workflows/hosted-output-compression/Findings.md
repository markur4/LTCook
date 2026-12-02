# Hosted Output Compression findings

## Decision

Keep native CLI output handling. Defer automatic compression and production
integration for both harnesses. Hosted extraction preserved substantially
more diagnostics than head-and-tail bounding in this study. Every routed band
missed at least one prespecified screening threshold. A narrower Pi candidate
could warrant a future live evaluation if latency is reduced. The investigation
provides no basis for a Codex patch or for changing defaults.

## Recorded comparison

The offline witnesses captured actual model-bound requests from Pi 1.5.2 and
Codex 0.171.0 on the same 14 synthetic outputs. Bounded available native
retention was captured separately. The 11 eligible outputs were compared
against deterministic head-and-tail bounds and hosted extraction on Pi's
retained lines. Codex was evaluated as a separate native baseline and
deterministic simulation because stock Codex did not admit a projection.
The short, 300-token and structured controls stayed native. The exact
structured control passed through byte for byte within each tool-result
representation, including each harness's native framing.

AppRC resolved `@smol` to `openai-codex/gpt-6-luna`. All 29 tool-free hosted
requests verified the outgoing model ID and effort (`none`, `low` or
`medium`). The stream reported `gpt-6-luna` in the responses. Every response
returned valid ranges. Deterministic code copied verbatim excerpts and
kept exit status from the verified native records. The offline audit injected
invalid ranges, an unavailable provider and an elapsed deadline at the
comparison boundary. Each used the deterministic fallback. These controls
do not measure live outage behavior or command recovery.

The main-model counts estimate the actual tool-result text at three Unicode
code points per token. Extractor token counts are provider-reported. Net
below subtracts the actual extractor total from the estimated main-model
input savings. It excludes later turns, possible retrieval, and changes to
main-model output or reasoning. Positive net counts are estimates of
possible inference savings.

| Pi routed band | Cases | Critical lines kept | Gross estimated main input saved | Extractor tokens | Estimated net | Median / slowest extraction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 301–499, off | 2 | 4/4 | 627 | 672 | −45 | 2.52 / 2.89 s |
| 500–5,000, low | 7 | 19/19 | 20,694 | 16,039 | 4,655 | 2.68 / 3.02 s |
| Above 5,000, medium | 2 | 4/5 | 21,896 | 8,251 | 13,645 | 6.51 / 10.94 s |
| Total | 11 | 27/28 | 43,217 | 24,962 | 18,255 | 2.68 / 10.94 s |

| Case | Native Pi | Native Codex | Deterministic Pi | Hosted Pi | Net estimate | Time | Critical kept |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Verbose tests | 4,457 | 3,403 | 339 | 100 | 276 | 2.12 s | 2/2 |
| Compile failure | 2,998 | 3,023 | 348 | 155 | 644 | 2.73 s | 4/4 |
| Warning with exit zero | 3,090 | 3,125 | 318 | 122 | 611 | 2.26 s | 2/2 |
| Standalone script | 2,050 | 2,085 | 299 | 98 | 364 | 2.68 s | 3/3 |
| Failure recovery | 3,395 | 3,402 | 307 | 146 | 735 | 3.02 s | 4/4 |
| Boundary 301 | 301 | 336 | 377 | 86 | −63 | 2.16 s | 2/2 |
| Boundary 499 | 499 | 534 | 374 | 87 | 18 | 2.89 s | 2/2 |
| Boundary 500 | 500 | 535 | 375 | 87 | 19 | 3.01 s | 2/2 |
| Boundary 5,000 | 5,000 | 3,403 | 384 | 88 | 2,006 | 2.40 s | 2/2 |
| Boundary 5,001 | 5,001 | 3,403 | 385 | 110 | 1,928 | 10.94 s | 2/2 |
| Native clipped | 17,104 | 3,404 | 411 | 99 | 11,717 | 2.07 s | 2/3 |

Native Pi initially showed 26 of 28 critical lines. Native Codex showed 24.
The deterministic bound used 3,917 estimated Pi tokens and kept 12 of 28.
It omitted at least one critical line in ten eligible cases. At the 301
boundary, the line numbers and omission notice exceeded original size.
Any future deterministic candidate should pass through when its projection
would grow the result. Hosted bounding used 1,178 estimated Pi tokens, a
97.3% reduction in immediate tool-result size before accounting for
extraction. It missed one critical line. A recording only identifies cases
that might need retrieval. It cannot measure whether agents recognize the
need, how many calls they make, or their resulting task and recovery success.

All retained fixture lines were available from the native temporary output
or terminal item used by the witness. Pi's native request contained whole
lines 1001–1800 of the clipped fixture, while Codex included 1–80 and
1723–1800. Codex independently clipped the middle of verbose tests and the
5,000 and 5,001 controls. Preserving separate native baselines matters. The
extractor's separate 8,000 estimated token and 32,000 byte budgets excluded
retained lines 174–1628 only on the clipped fixture. This excluded its
critical line 981. It remained available in native retention. No fixture
lost a whole line from all observed native retention. A future result may
have unavailable original lines when native retention itself clips them.

For the routed requests the provider reported 24,604 input and 358 output
tokens, including 55 reasoning tokens within output, with zero cache reads
or writes. All 29 requests used 65,048 input and 940 output tokens, including
133 reasoning tokens, with zero reported cache usage. The Pi catalog
estimated extractor cost at USD 0.00264 for the routed requests and USD
0.00697 including the comparison arms. Catalog cost has no confirmation as
a subscription charge. Actual billed cost and main-agent cost savings
were unavailable.

Identical inputs at adjacent efforts kept the same critical lines. Medium
added 29, 49 and 55 reported reasoning tokens on the 500, 5,000 and 5,001
controls respectively. Those medium requests took 10.77, 6.54 and 10.94 s,
against 2.46, 2.17 and 1.96 s at the lowest tested alternative on each
input. The sample has one request per effort per fixture and is ordered
within each fixture. It provides no evidence that increasing effort buys
better recall. The middle band kept every diagnostic and estimated positive
net tokens, but missed the 2 s median limit. The small band missed the
net and latency screens. The large band missed latency and critical recall.
Most of its projected savings came from the single clipped case. These
results are a recorded-output screen. No matched live-agent enablement
qualification was run.

## Harness controls

### Pi

The offline fixture used a decorated schema for the existing native Bash
definition, adding one optional `nativeOutput` Boolean. Its native
implementation still receives the same command and timeout. The
`tool_call` gate admitted each exact permitted command and denied a call
carrying the override when its command was unauthorized. In one assistant
response, both Bash executions started before either completed. Only the
call carrying the flag retained native model-facing text. The other
call's exact native result ID was projected at `turn_end` via
`context_edit`. The two actual outgoing tool payloads were verified
separately. No shared one-shot state was used.

The replaced text stayed projected in the later turn, resumed session and
manual compaction requests. Native finalized UI events, the raw session
entry, structured result, and a nested programmatic Bash consumer retained
original data. Timeouts and cancellation kept their native error paths.
The model retrieved an omitted line verbatim from the original native
temporary file using the exact occurrence's reference. A separate agent
session with the same working directory received no output, and a formerly
retained reference reported expiry after deletion. The witness counted
command effects, including an unchanged count across retrieval.

These are pinned SDK and scripted-provider proofs. The actual managed
Paseo workspace identity and Core `/v1/tool/authorize` flow were not
requalified with a decorated Bash schema. The source admission hook in
`runtime/src/integrations/pi-extension.ts` forwards exact native input to
Core and enforces the Pass checkout. A future proposal must test the actual
managed route for both the extended schema and retrieval against that
authority. Retrieval was a one-line fixture with session-lifetime metadata,
without search, persistence across daemon restart, or a full-output API.
Background and other unqualified paths should retain native behavior.

### Codex

Stock Codex repeated the negative verdict. The native terminal item held
108,895 bytes in the separate long marker control. At its explicitly
requested 128-token output limit, PostToolUse saw 622 bytes and the model
result held 728 bytes with framing. The tested successful replacement
field was unsupported. The hook ran only after a background command
completed, when a native poll collected its result. Native approval
correctly declined the denied command.

There is no qualified stock per-invocation compression override or
model-accessible original-output reference for this candidate. The app
server can expose its available terminal output to an authorized client.
No hook makes that output a scoped model retrieval tool. If upstream work
is eventually justified, consider only a trusted, optional completed-text
projection before the model-facing response enters conversation history.
Leave native status, cancellation, process IDs, UI and authorization in
the current path. A request-level opt-out and scoped retention would need
their own proof. See the [earlier seam analysis](../output-interception/Findings.md).

## Activity and retained output design

For any future qualified Pi path, attach the metadata to the exact native
Bash result occurrence and its committed `context_edit`. Project from the
existing session record. The Activity details resolver already validates
the agent ID, Paseo workspace ID, and timeline occurrence before returning
details. The occurrence includes the timeline epoch, canonical position,
and native call ID, plus turn ID where available. Resolve each historical
call independently. The same working directory or a reused native call
ID gives no access to a different occurrence.

The existing `ToolCallDetails.tsx` command and output view would show
Output Compression below its native sections. It would expose status,
reason, the two counts and ratio, gross estimated savings, measured
extractor use and latency, the exact committed projection, and a link to
available original output. Keep prepared, committed and confirmed
provider input distinct. Hide the confirmed state when there is no
native observation of delivery.

Keep metadata and the committed projection for the lifetime of their
owning native occurrence in the agent session. Resolve original text
from native retention at request time with session and Paseo workspace
authorization. Publish a reference only after verifying the file or
native buffer is readable. Mark content outside native retention
unavailable, excluded retained ranges omitted, and a lost previously
retained reference expired. When the exact occurrence is unavailable,
the existing Activity lookup should fail closed. No durable duplicate
of native original output is required. Future retrieval should page
within an independent hard byte limit and never rerun the command,
modify the execution result or compress the retrieved output again.

## Reproduce the investigation

Run the pinned offline fixtures without authorizing hosted inference.
Their recorded output JSON is synthetic and can be saved outside the checkout.

```bash
bun evals/output-interception-pi.ts --recorded-output > pi-native.json
bun evals/output-interception-codex.ts codex --recorded-output > codex-native.json
bun evals/output-interception-hosted.ts pi-native.json codex-native.json --audit
```

In the authorized AppRC-resolved environment, omit `--audit` for the
hosted comparison. The retained local aggregate report includes each
case, clipping intervals, exact selected ranges and provider metering.
Production implementation and upstream patches are deferred.
