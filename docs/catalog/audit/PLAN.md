# Pass 3 — Instruction Audit and agent comparison

**Status:** Approved with the three-Pass Catalog Goal on December 1, 2026.

[Goal](../Goal-Catalog.md) · [Goal plan](../Goal-Plan-Catalog.md) · [Execution checklist](TODO.md) · [Issue #159](https://github.com/markur4/LTCook/issues/159)

## Outcome

Use Catalog evidence in Instruction Audit and let users compare exact native agent sessions, with immutable snapshots, scoped authorization, verified source navigation, and explicit coverage. Preserve Workspace and Continuous Audit controls, admission, scheduling, and provider settings. Session Audit is a manual operation in the existing service and has its own authorization.

All implementation and review use one `codex/catalog-audit` branch, one worktree, and one draft PR. The starting revision is the verified Pass 2 merge on `main` at `bd97235c2da36f2e0f4494bd941870b664320988`.

## Implementation Tasks

1. Bind Audit inputs and reports to Catalog snapshot IDs, capture times, and native agent session and checkout identity where relevant. Keep raw source text ephemeral and retain only metadata, hashes and verified anchors under existing retention. Reuse shared source access and instruction discovery when the input domain matches. Retain the workspace monitor and source verification. Historical links must show when the source or retained metadata is unavailable.
2. Add manual session selection and local static findings to the existing Audit service. Scope any hosted permission to that exact session, checkout, data and provider. Keep conversations and composed prompts out of hosted inputs. Apply minimum disclosure and the provider revalidation and redaction already used for workspace Audit. Keep authorization transitions, static fallback, and source changes independently testable.
3. Evaluate discovered instruction contradictions, duplication, unsupported or obsolete tool and skill references, applicability and role conflicts, unexpected exposure, and missing requirements. Tie confirmed findings to current claim-level evidence and authoritative rules. Preserve potential findings and report coverage gaps. Link to the Catalog snapshot and entry and to verified source ranges.
4. Add comparison to the shared Catalog screen. Capture two or more selected agents and retain each inventory as captured. Compare tool exposure and permissions, instruction applicability, skill availability and loading, provenance, schemas and restrictions as separate properties. Keep variants, require explicit equivalence evidence, and use claim-level coverage when reporting confirmed absence. Show capture times and All, Differences, Shared, and per-agent Exclusive filters. Use the existing details and source navigation.
5. Connect the Audit Activity actions to the correct workspace or selected agent, preserve existing control and report interactions, and qualify the integrated UI in packaged Paseo with native Pi and Codex session identities. Cover disconnected MCP, disabled resources, runtime evidence gaps, refresh/selection races, multiple Teams and worktrees. Run the existing Audit qualification and add a focused Traditional Test where a privacy and false-positive boundary needs direct proof.
6. Obtain combined independent review in the Pass checkout. Verify the whole reviewed tree with the required Traditional Tests and relevant Agent Evals. Document the feature, verifiable domains and harness-imposed limits and record build, merge and test evidence in the draft PR.

## Exit criteria

The integrated `main` tree serves the same verified runtime and packaged Paseo build. Audit and comparison share Catalog inventory and record actual capture identities. Unauthorized or opaque evidence leaves a visible gap. Confirmed findings and exclusivity are possible only when the relevant domain is complete or there is affirmative evidence. If a checked historical file differs or its snapshot is no longer retained, the UI explains the limitation. Close issue #159 after verification of the full three-Pass Goal.
