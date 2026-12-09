# Plan: <Title>

- **Design:** <Authoritative Design reference and revision>
- **Revision:** <Exact Plan revision presented for approval>
- **Status:** <Draft / Approved / Executing / Completed>

## Overview

### Outcome & Change Scope

- **Outcome:** <What the complete Plan should accomplish>
- **Expected file changes:** <Agreed tree with repository-qualified file paths, estimates, and totals>
- **Included:** <Which parts of the Design are implemented>
- **Excluded:** <Deferred functionality and protected behavior>
- **Repositories:** <Affected repositories and coordinated changes>
- **Boundaries:** <Affected components, protected files, external services, and data>

### Implementation

- **Prerequisites:** <Required dependencies, tools, refactors, or unfinished work>
- **Compatibility:** <Compatibility requirements and migration decisions>
- **Cleanup:** <Obsolete code and dependencies to remove>
- **Constraints:** <Time limits, environment limitations, and other restrictions>

### Verification & Validation

- **Verification:** <Required checks and expected coverage>
- **Validation:** <Required real-world use cases or simulations>
- **Frequency:** <When verification should occur>
- **Limitations:** <Unavailable platforms, hardware, services, or tests>

### Integration & Delivery

- **Git Strategy:** <Branch and worktree strategy; worktree path, by default `$AGENT_WORKTREES/<repo>/<branch>`>
- **Commits:** <Commit boundaries, conventions, and signing requirements>
- **Push:** <Remote, branch, and push strategy>
- **PR:** <Draft PR and review strategy>
- **Merge:** <Merge conditions and authorization>
- **Release:** <Versioning, changelog, migration, and deployment decisions>
- **User Availability:** <Required approvals, signing, and expected interaction>

## Planned Agents

- **Main:** <Responsibilities>
- **Explorer:** <Responsibilities, if needed>
- **Worker A:** <Responsibilities and ownership>
- **Worker B:** <Responsibilities and ownership>
- **Reviewer:** <Intermediate and final review responsibilities, where required>

## Passes and timeline

List the Passes in dependency order. For each, include its goal, repository and
target, dependencies, Task IDs, owners, acceptance, and review and delivery
requirements. Use the following phases within each Pass as applicable. Put
mutable status and evidence in `TODO.md` after approval.

### Phase 1: <Preparation / Git Setup>

- **Objective:** <Expected intermediate outcome>
- **Agents:** <Assigned agents>
- **Dependencies:** <Prerequisite Tasks or Phases>
- **Status:** <Planned / Active / Completed / Blocked>

#### Tasks

1. **T1 — <Repository Preparation>**
   - Agent: <Agent>
   - Work: <Repository state, synchronization, branches, or worktrees>

2. **T2 — <Prerequisites>**
   - Agent: <Agent>
   - Work: <Dependencies, tools, refactors, or preparation>

3. **T3 — <Initial Integration Setup>**
   - Agent: <Agent>
   - Work: <Git, signing, PR setup, or other integration requirements>

#### Completion Criteria

- <Conditions for proceeding to implementation>

### Phase 2: <Implementation & Verification>

- **Objective:** <Expected intermediate outcome>
- **Agents:** <Assigned agents>
- **Dependencies:** <Prerequisite Tasks or Phases>
- **Status:** <Planned / Active / Completed / Blocked>

#### Tasks

1. **T4 — <Implementation Task>**
   - Agent: <Worker A>
   - Work: <Implementation details>
   - Dependencies: <Prerequisite Tasks>

2. **T5 — <Implementation Task>**
   - Agent: <Worker B>
   - Work: <Implementation details>
   - Dependencies: <Prerequisite Tasks>
   - Parallel with: <T4, if applicable>

3. **T6 — <Verification Task>**
   - Agent: <Agent>
   - Dependencies: <Relevant implementation Tasks>
   - Work: <Formatting, type-checking, unit tests, or other checks>

4. **T7 — <Commit / Integration Task>**
   - Agent: <Agent>
   - Dependencies: <Relevant verified Tasks>
   - Work: <Commits, integration, or pushing as planned>

#### Completion Criteria

- <Expected functionality and required checks>

### Phase 3: <Candidate Assembly & Validation>

- **Objective:** <Expected intermediate outcome>
- **Agents:** <Assigned agents>
- **Dependencies:** <Prerequisite Tasks or Phases>
- **Status:** <Planned / Active / Completed / Blocked>

#### Tasks

1. **T8 — <Candidate Assembly Task>**
   - Agent: <Agent>
   - Work: <Combine implementation scopes and retire tracked planning artifacts before final review>

2. **T9 — <System Verification>**
   - Agent: <Agent>
   - Dependencies: <Integrated Tasks>
   - Work: <Integration tests, system tests, or E2E tests>

3. **T10 — <Validation Task>**
   - Agent: <Agent>
   - Dependencies: <Relevant verification>
   - Work: <Real-world use cases or simulations>

#### Completion Criteria

- <Candidate assembly and validation requirements>

### Phase 4: <Review & Final Verification>

- **Objective:** <Expected intermediate outcome>
- **Agents:** <Assigned agents>
- **Dependencies:** <Prerequisite Tasks or Phases>
- **Status:** <Planned / Active / Completed / Blocked>

#### Tasks

1. **T11 — <Pass-wide Review>**
   - Agent: <Reviewer>
   - Work: <Review the integrated changes and apply necessary fixes>

2. **T12 — <Final Verification>**
   - Agent: <Agent>
   - Dependencies: <Review>
   - Work: <Required checks after review and fixes>

#### Completion Criteria

- <Review and verification requirements>

### Phase 5: <Delivery & Release>

- **Objective:** <Expected final outcome>
- **Agents:** <Assigned agents>
- **Dependencies:** <Prerequisite Tasks or Phases>
- **Status:** <Planned / Active / Completed / Blocked>

#### Tasks

1. **T13 — <Finalize Git Changes>**
   - Agent: <Agent>
   - Work: <Final commits, signing, and pushing>

2. **T14 — <PR / Merge>**
   - Agent: <Agent>
   - Work: <Create or update PR, review status, merge if authorized>

3. **T15 — <Release, if applicable>**
   - Agent: <Agent>
   - Work: <Versioning, changelog, release, deployment, or migrations>

4. **T16 — <Cleanup>**
   - Agent: <Agent>
   - Dependencies: <Confirmed target integration and preserved records>
   - Work: <Eligible temporary worktrees, branches, and documents>

#### Completion Criteria

- <Required delivery and cleanup completed for this Pass>
- <All included Passes and required Tasks complete before reporting Done>
