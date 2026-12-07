# Design: Repository-owned LTCook Modes

## Intent

Offer No Mode, LTCook-Design, LTCook-Plan and LTCook-Goal in a clean managed Pi or Codex session. Let an author add a Mode by placing its package under `modules/modes/`. Ship the instructions and document templates that give each Mode its behavior. A personal profile can supply stage guidance and react to confirmed workflow events.

## Requirements and decisions

| Decision | Rationale |
| --- | --- |
| Start with in-repository packages and explicit LTCook names. | Another author can extend the catalog using the same contract as the shipped Modes. The first release needs no external installer or alternate default Plan resolver. |
| Make each Mode the owner of its instructions, templates and available actions. | A clean installation must work without an author’s home-directory configuration. The selected Team supplies roles. Core maintains state, access, document identity and approvals. No Mode contributes no Mode-specific resources. |
| Preserve Martin’s authored Mode guide. | Wording, sequence, templates, examples and repeated safeguards carry behavior. Default to verbatim moves or retention. Pin the original, map source blocks to destinations, and verify the bytes. Show exact before/after wording with a reason, an alternative considered and the behavioral effect of every addition, deletion or rewrite for Martin’s review before adoption. Keep the exact private comparison within its intended audience. |
| Perform the scope checkpoint in Design validation. | During the overengineering check, show the expected file-change tree and opportunities to simplify in chat. Reuse the existing scope Question before full Plan drafting. Preserve an applicable answer on direct or continued Plan entry. Keep the tree out of this Design document. |
| Use the shared Questions surface for scope decisions and approvals. | Agreement to draft, publication permission and execution approval have different consequences. Bind each answer to its exact subject, revision and authenticated user. |
| Extend applicable tests by default. | Verification remains part of the Plan and its acceptance evidence. Remove the routine test-permission prompt. Surface a materially different infrastructure, cost or authorization decision when one exists. |

## Architecture

The registry loads validated packages and their resources from the distribution. Each module declares its ID, display name, skills, templates, capabilities and actions. Core applies actions against the confirmed session revision, preserves Plan, Goal, Pass and Task identity, and enforces underlying native grants. Managed Pi and supported managed Codex consume the same decision through their respective adapters. Opening an existing session preserves documents, pending Questions, prior approvals and checkout bindings.

Paseo exposes the shared Mode selector above the composer, named lifecycle actions, timeline Questions, managed working-document tabs, and workflow status in Activity/Tasks. LTCook-Goal also uses the existing focused-web Goal indicator. These are the surfaces required by the stock Modes. Their renderer and permission checks belong to the host.

## Workflow

**Design** gathers requirements, alternatives, decisions, rationale and open questions. Finishing settles the working Design. Continuing to Plan carries the same Design and its applicable scope answer. An ordinary exit preserves resumable work.

**Plan** can start directly and produce the minimum Design before the same scope validation. Present the exact Plan and its included Passes. Standalone execution approval returns the session to No Mode and starts eligible bounded work.

**Goal** records its objective, constraints, success evidence and stopping conditions. A linked ordinary Plan defines the implementation. Starting pursuit binds both revisions. Leaving active pursuit pauses safely. Completion requires accepted evidence.

Martin’s profile can publish a feature request after a settled Design and open or update a draft PR when a Plan is presented. Publication can use a scoped grant or its own Question. Publish the Plan through the indexed PR record. Preserve the working Plan as an unstaged checkout document. Revisions and retries reuse the associated issue or draft PR.

## Acceptance criteria

- A clean install and a test-only in-repository Mode run through the normal supported entry points. Stock behavior works with No Team and with a Team.
- Design-first and direct Plan flows use one applicable scope answer. Approving the exact Plan authorizes the included Passes. Scope agreement and GitHub publication leave that execution decision open.
- Editable working documents, Goal pursuit, safe pause/resume and restart retain their state and authority.
- The migration accounts for all source spans and all added destination text. Each wording edit has an exact reviewed difference. Source links, template fields, repeated safeguards and each standalone or managed reader have been checked.
- Profile-on and profile-off sessions use the same execution approval. Only a configured profile proposes its GitHub effects.

## Evidence

[Current session Mode state](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/core/workflow-mode.ts#L4-L42) · [Paseo Mode control](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/paseo-plugin/client/components/ModeComposerItem.tsx#L249-L300) · [Document and timeline surfaces](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/paseo-plugin/index.client.tsx#L227-L245) · [Existing precedent for verbatim guidance moves](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/resources/PROVENANCE.md#L5-L9)
