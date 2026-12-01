# Catalog Goal

Give LTCook one read-only inventory of tools, instructions, and skills. Operators can inspect it globally, browse evidence for a selected agent session, open the sources, compare agents, and use the same inventory in Instruction Audit.

The user approved all three Passes on December 1, 2026. [Issue #159](https://github.com/markur4/LTCook/issues/159) records the durable scope. [Goal plan](Goal-Plan-Catalog.md) describes the sequence. [Pass 1 plan](PLAN.md) and its [checklist](TODO.md) record the first implementation.

## Discovery and access

- Discover local declarations and available runtime evidence without using a model. Global discovery and manual refresh are passive even with no running agents. A configured source can appear with unknown contents and an explanation.
- Inventory LTCook, installed Teams and roles, Paseo, supported harnesses, provider metadata, user configuration, registered Paseo workspaces, repositories, third-party integrations, and visible session evidence. Record actual origin independently of transport or scope.
- Record discovery, configuration, applicability, registration, exposure, execution permissions, loading, and invocation independently. Use authoritative evidence when available. Coverage is per source, scope, category, and claim. A complete claim defines its discovery domain. Confirmed absence requires sufficient coverage within that domain.
- Bind each observation to its original capture time, provenance, and relevant host, agent session, and checkout. Keep stale and historical evidence separate from current evidence. Preserve partial results and prevent results from a previous selection appearing under the current selection.
- Keep stable registration IDs and meaningful variants. Match equivalent capabilities across harnesses only through explicit mappings. Compare exact snapshots and show their capture times. Preserve Unknown in the absence of evidence.
- Reuse existing source authorization and verification. Retain metadata, digests, and permitted evidence rather than historical raw instruction content. Prefer details revalidated on demand. A changed or unavailable source opens an explanation.
- Keep raw conversations and captured system prompts out of hosted Audit requests. Other session data requires explicit authorization for the data, provider, and boundary and is subject to existing redaction and access rules. Incomplete evidence qualifies findings.

## Completion

The three reviewed Passes merge into `main` in order. Verify the served runtime and packaged GUI for zero agents, real Pi and Codex sessions, different teams and roles, multiple Git worktrees, external MCP, disabled tools and skills, global and repository guidance, supported runtime-injected instructions, discovery failures, refresh races, Instruction Audit, and comparisons. Document unsupported harness claims and record the shipped behavior in the user guide and changelog.
