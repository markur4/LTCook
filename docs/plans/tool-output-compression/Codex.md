# Codex output projection qualification

The production integration stays on native output with pinned stock Codex
0.171.0. The optional source patch is a developer witness for one narrow
model-facing projection boundary. Its callback is disabled until a trusted
local launch sets the version 1 loopback endpoint and scoped agent identity.
The witness uses synthetic text and a scripted provider.

## Boundary

The patch is pinned to the peeled `rust-v0.171.0` commit
`ccf9be8cc458bd6b8336fe84d68d8893f2691a5e`. It waits for the direct tool future
before considering its response envelope. It projects only completed local
non-PTY `exec_command` text with a complete native output stream and a
matching unclipped model result. It preserves the native response framing,
including wall time and exit code. The optional `nativeOutput` flag leaves
that invocation's model-facing text unchanged. The native handler sees the
original argument shape. Invalid, unavailable and over-budget responses
fall back to the native result.

Paginated history stores the original completed command separately from the
model-facing response. Legacy history can lack that separate durable native
result. The patch checks actual history mode before calling the projector.
It uses the result's native event identity and exact effective directory.
Paseo has its own Activity turn identifiers, which are distinct from Codex's
turn identifiers. [Pinned Codex rollout policy](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/rollout/src/policy.rs) · [Paseo provider source](https://github.com/getpaseo/paseo/blob/23bae61535542a45ade7196a7b3c152705f16de3/packages/server/src/server/agent/providers/codex-app-server-agent.ts)

## Observed results

The stock app server passed its existing native approval, denied-command,
clipped output, background and unsupported hook controls. With the patch,
a completed synthetic command retained 6,816 native bytes and exit code 7.
The scripted provider received 132 bytes of model-facing text including
native framing. The original marker was absent from the model input. A
later turn, a turn after native resume, and the compaction request all
received the projection without the original marker.
Native output remained available in the resumed Paginated thread. The
invocation override and callback failure returned native output. The three
invocations ran exactly once apiece.

The native Paseo system fixture also passed using the supported launch
override. The synthetic callback independently matched the Core-bound agent,
its active Paseo turn, its native Codex thread, its checkout and the exact
canonical shell occurrence text. Reload preserved the original in Paseo's
native timeline and the projection in model context. The bypass applied to
its invocation and did not call the projector.

## Production disposition

Paseo's Codex snapshot supplies the native thread ID and model name. A custom
provider can report the same model name, and Codex can resolve the effective
endpoint from configuration and workspace routing. An agent bearer supplies
Core identity but cannot attest its own provider. The current supported
launch path provides insufficient independent provider evidence to authorize
sending eligible Codex output to hosted `@smol`.

Model-accessible original retrieval also needs a scoped grant. The existing
managed Codex MCP grant is for Deliver, and ordinary Codex workspace tooling
does not supply a managed output-retrieval grant. The witness publishes no
retrieval reference. Direct Codex MCP results keep native handling. Their
single-text, exact-schema and retention eligibility needs a separate native
proof before the same callback can be enabled.

## Reproduction

Use the paired [patch](../../../src/ltcook_dev/packaging/codex-output-projection.patch)
in a disposable checkout of the pinned Codex commit. Check the patch with
`git apply --check` before applying it. The published tag's Cargo lock may
need a workspace version refresh from `0.0.0` to `0.171.0` before Cargo accepts
`--locked`. Verify the lockfile diff contains only those workspace version
changes. Build with the source-pinned Rust 1.99.1 toolchain.

```sh
cargo build --manifest-path codex-rs/Cargo.toml --locked -p codex-cli --bin codex
```

Run the scripted app-server witness from the LTCook checkout with the path
to the resulting binary and `--projection-proof`. Omit the flag for the
stock control. A build linked against local libraries needs their normal
runtime search paths for the witness. The optional Paseo proof selects the
same candidate using the disposable host's supported launch override.

```sh
bun evals/output-interception-codex.ts /absolute/path/to/codex --projection-proof
TEST_LTCOOK_CODEX_PROJECTION_BINARY=/absolute/path/to/codex \
  uv run --locked --no-sync pytest -m system \
  tests/python/system/test_clockwork_acceptance.py -k test_native_paseo_workspace_mcp
```
