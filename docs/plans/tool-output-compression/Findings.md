# Tool Output Compression qualification

## Delivered behavior

Managed Pi uses Output Compression by default for qualified completed Bash
results, whole diagnostic `.log` reads and eligible direct text-only MCP
results. The global AppRC setting `runtime.tool_output_compression_enabled`
controls feature availability on restart. The main agent can set
`nativeOutput` on a supported invocation or retrieve retained lines by range,
literal search with context, or bounded full output. Activity links original
native output and the exact committed projection to the originating
occurrence.

The shared runtime uses the central three-Unicode-code-point estimate, a
2,000-token size threshold and hosted `@smol` with reasoning off. The complete
request budget is 8,000 estimated tokens and 32,000 bytes. Oversize results use
native handling. The 256-entry in-memory cache stores validated line selections
for exact authorized requests. Every invocation still executes normally.
A hit reconstructs excerpts from that invocation's original and issues a new
reference.

| Path | Result and supporting evidence |
| --- | --- |
| Managed Pi Bash | Native approvals and results, parallel invocation bypass, cache hit, fresh retrieval reference and exact historical Activity. [PR #184](https://github.com/markur4/LTCook/pull/184) |
| Managed Pi native `.log` and MCP | Whole diagnostic log and real direct MCP text projected. Explicit ranges, structured MCP, constrained input schemas and nested calls retained native behavior. [PR #185](https://github.com/markur4/LTCook/pull/185) |
| Pinned Codex completed shell | Synthetic stock and patched witnesses verified native approval, original retention, distinct projection, bypass, fallback, resume and compaction input. The custom binary route was retired and Codex keeps native output. [Codex qualification](Codex.md) · [PR #186](https://github.com/markur4/LTCook/pull/186) |
| Search and Locate | Existing native result handling remains authoritative. Previous Locate extraction added consumption without demonstrated quality improvement. [Recorded investigation](../dev-workflows/hosted-output-compression/Findings.md) |

## Matched Pi context evaluation

Use the existing synthetic repeated-verification and failure-recovery task
with the native Pi 8,192-token context window. Both arms use hosted GPT-6 Luna
at high reasoning. The compressed arm uses the production Pi adapter and
shared hosted extractor with a fixture-side authorization callback. The
separate managed Traditional Test establishes the actual Core/Paseo boundary.

The native baseline and the corrected compressed arm ran the same five
stages and six native commands. Early qualification exposed two test and
adoption issues. The standalone SDK fixture needed to initialize native
session hooks. Once initialized, the agent used the original bypass label
for all six commands. The label now reserves the override for results that
need byte-for-byte access and leaves ordinary diagnostics on automatic
handling. The table uses the original native baseline and the corrected
compressed arm. Both used the same task prompts, model, reasoning and budget.

| Measure | Native | Compression |
| --- | ---: | ---: |
| Duration | 108.94 s | 44.23 s |
| Peak provider request input, including cached input | 4,071 | 1,314 |
| Pi compactions | 4 | 0 |
| Required facts in final answer | 5 of 7 | 7 of 7 |
| Executed and verified recovery | Yes | Yes |
| Main conversation input tokens, including cached input | 28,271 | 9,996 |
| Main conversation output tokens, including reasoning | 656 | 411 |
| Reported reasoning tokens within main conversation output | 345 | 115 |
| Main conversation provider cache reads | 11,264 | 1,024 |
| Compaction input and output tokens | 6,277 | 0 |
| Hosted extractor tokens on this run | 0 | 15,889 |
| Total reported tokens across conversation, compaction and extraction | 35,204 | 26,296 |
| Model original-output retrieval calls | 0 | 0 |

The native arm's history lost the skipped test name and reason after
compaction. The compressed arm retained both, together with the original
failure digests, stale file and recovery marker. The fixed extractor omitted
an optional trace line from the projection and left it in the native result.
The largest native Pi estimate before compaction was 7,187 tokens. Pi's
largest compressed estimate at the end of a stage was 1,470 tokens. These
observations refer to different points in the turn lifecycle. The peak
provider-input row uses the same measurement for both arms. Main conversation
usage excludes the separately reported compaction requests.

## Cache evidence

The managed matrix confirmed a hit for identical fresh output from two
separately approved LTCook Sessions, agents and worktrees. It also checked
a fresh reference on the second occurrence, denial of the first Session's
reference, and native retrieval after the first agent reloaded. Neither
retrieval ran Bash again.

The live comparison recorded four misses, including the repeated test
output. The four extractor requests took 2.57–3.10 seconds each. A focused
check reproduced changing Codex access tokens for one unchanged account and
user. Cache authorization still obtains a fresh credential on each eligible
request and uses it for extraction on a miss. The cache's disclosure identity
uses the native Codex credential's issuer, account and user, with a
credential-specific fallback when that principal is unavailable. The exact
extractor input remains the content key. Synthetic tests verify issuer,
account and user changes discard cached selections. A separate hosted check
observed a miss followed by a hit and identical reconstructed excerpts. The
hit avoided 4,359 reported extractor tokens. The comparison table retains
its originally observed cache misses and spend.

## Evidence boundaries

The bounded extraction and live context evaluation use synthetic diagnostics.
The single matched case covers repeated synthetic tests and failure recovery.
The compressed arm never compacted, so post-compaction retention relies on
the earlier isolated [Pi witness](../dev-workflows/hosted-output-compression/Findings.md#pi).
The distinct-Session test verifies that reuse works under scope. Typical hit
rates for real repositories remain unmeasured. Activity distinguishes its
committed projection from independent confirmation of provider input.
