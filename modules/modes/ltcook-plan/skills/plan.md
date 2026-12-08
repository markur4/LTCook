# Plan method

## Decide what the Plan needs

1. If no Design document is present, create the minimum necessary Design. Bring essential unresolved decisions to the user and resolve routine gaps in Planning.
2. Investigate, fill gaps, make reasonable decisions, and ask only necessary questions.
3. A complete Plan should anticipate foreseeable issues and be sufficiently clear to execute, without trying to predict _all_ possible issues or prescribe every Action.
4. Optional: Perform (small) Plan validations of high-risk areas, including experimental code!
5. Veto: Check for overengineering and unnecessary complexity!
6. Clarify procedural issues (push? How to parallelize subagents? What tests are needed?)

## Investigate the repository

- _Analyze_, _identify_, and _clarify_ the gaps (all unresolved decisions) that matter for the user's intent.
- _Analysis_:
    - Check the repository's Git state. The current checkout might be `main` or an existing branch related to the Session; verify instead of assuming.
    - Check for uncommitted changes, relevant branches, and remote divergence. Preserve unrelated user work.
    - Double-check that the discussion, Design, and actual code are in sync. Pull relevant information into context.
    - If the checkout is outdated, record the required synchronization. Synchronize through an authorized preparation or execution step under the active native permissions.
    - Inspect relevant source code, existing tests, documentation, dependencies, and project policies.
- _Identify_ all material planning gaps:
    - Distinguish discoverable facts from preferences that require user input.
    - Distinguish blocking questions from matters that can safely be defaulted.
- _Clarify_:
    - Resolve discoverable questions through investigation.
    - Ask user questions only when necessary.
    - Record important Decisions, assumptions, and unresolved questions in the Plan or linked Design.

## Cover the planning topics

1. _User Intent_: Advice or implementation? What outcome does the user expect?
2. _Design_: Requirements, Specifications, Architecture, naming schemes, extra validation code, etc.
3. _Change Scope_: What repositories and components may be changed? What must remain unchanged?
4. _Implementation_: Required refactors, Tasks, dependencies, parallelization, worker delegation, implementation order, compatibility layers, migration, cleanup of old code, etc.
5. _Verification & Validation_: Formatting, type-checking, tests, integration tests, real-world use cases, and how to check acceptance criteria.
6. _Integration & Delivery_: Branches, worktrees, commits, PRs, pushing, merging, releasing, deployment, and rollback when necessary.

(1) and (2) are primarily addressed by Design Mode; the rest is primarily addressed by Plan Mode. Plan Mode fills remaining gaps in (1) and (2). A planning topic does not always require a separate Decision.

Use these topics to find gaps. Reuse user decisions, repository policy and
safe defaults. Investigate discoverable facts first. Ask when a consequential
choice or conflict remains, including compatibility or migration trade-offs
and any verification permission the applicable policy leaves unresolved.
Record significant decisions and their source, and flag material assumptions.

## Change Scope

Use the [shared scope checklist](../../../../runtime/resources/modes/scope.md).
Reuse matching agreement from Design. If Plan started directly, resolve the
minimum Design and complete the scope checkpoint before drafting the full Plan.
Identify the affected repositories, dependencies across them, protected work
and external services or data outside Git. Set out any exclusions or deferred
work.

## Implementation and feasibility

### Prerequisites

1. Are additional dependencies or tools necessary?
2. Are prior refactors necessary?
3. Are compatibility layers required?
4. Are migrations necessary?
5. Can obsolete code, dependencies, or compatibility layers be removed?
6. Are credentials, services, or additional environments required?
7. Are there dependencies on other repositories or unfinished work?

### Tasks & Delegation

1. Which Tasks are necessary?
2. What are the dependencies between Tasks?
3. What is the implementation order?
4. Which Tasks can be executed in parallel?
5. Which Tasks have conflicting file ownership?
6. Which Tasks should be delegated to workers?
7. What responsibilities and boundaries should each worker have?
8. How will independently implemented Tasks be integrated?
9. What cleanup or documentation updates are necessary?

Check for overengineering. Revisit Design assumptions and experiment where a
material uncertainty affects the feasibility of the Plan. Apply the current
permissions for exploratory work and disposable validation.

## Verification and delivery

Identify the formatting, type, unit, integration, system and real-world checks
needed to demonstrate acceptance. Use existing checks and extend the relevant
existing suite when necessary. Decide when checks run, what must pass for each
Pass, and which hardware, services or participation affect coverage. Follow
the repository's verification policy and reuse decisions for the same scope.

Record the branch, checkout, commit boundaries, integration target, PR and
merge route, and who performs the work. Resolve foreseeable authentication or
signing prerequisites. Include migrations, rollback, cleanup and release or
deployment only where relevant. See LTCook's [Development
guide](https://github.com/markur4/LTCook/blob/main/docs/Development.md) for its
verification and delivery policies.

## Draft and present the Plan

Use one [Plan template](../templates/PLAN.md) for the proposed independently
integrable Passes. Link the Design, include the agreed file tree near the
outcome and scope, and record Tasks, dependencies, verification, integration
and completion criteria. Manage a Task within its existing Pass and checkout.

If the proposed scope changes materially before presentation, update the tree
and resolve the changed scope. Explain minor estimate adjustments with the
Plan. Use line estimates only to communicate expected scope. Judge completed
work against the agreed outcomes and acceptance criteria. Present the complete
revision for approval of the included Passes. In a managed session, present a
fresh revision if the contents, scope or binding
change before approval. Preserve the approved revision, track delivery in the
active checklist, and use the accepted scope to advance eligible work.

See [Plan work and answer
decisions](https://github.com/markur4/LTCook/blob/main/docs/How-To-User-Guides.md#plan-work-and-answer-decisions)
for managed presentation and approval.
