# Design method

Use Design to decide what to implement, why, and whether it is feasible. Start
with the user's intended outcome and acceptance criteria. Explore ideas and
alternatives incrementally. Clarify only consequential ambiguities or
preferences after checking existing code, documentation and decisions. Design
also serves requests for advice on their own.

## Design: User Intent

1. What parts are important for the user? Which outcomes have priority?
2. Does the user want advice, an architectural Design, a Plan, or implementation?
3. What functionality is in or out of scope?
4. What existing functionality must remain unchanged?
5. What constraints or preferences matter? Simplicity, maintainability, performance, platform support, time, etc.

## Requirements & Specifications

**Requirements**: Required machine behavior, capabilities, and constraints expressed in stakeholder vocabulary.

**Specifications**: Precise machine behavior and technical contracts that satisfy the Requirements without prescribing their implementation.

1. Which existing Requirements and Specifications must be preserved, changed, or removed?
   - Existing functionality, compatibility, guarantees.
2. How must conflicting, incomplete, or ambiguous Requirements be resolved?
   - Competing expectations, conflicting constraints, undefined behavior.
3. What functionality and behavior must be provided?
   - Capabilities, workflows, user interactions, state transitions.
4. What constraints and guarantees must be satisfied?
   - Performance, reliability, security, usability, maintainability.
5. What interfaces and contracts must be established?
   - APIs, inputs, outputs, data schemas, formats, invariants.
6. How must exceptional conditions be handled?
   - Edge cases, invalid inputs, failures, recovery, error reporting.
7. Under which conditions is the Design considered successfully realized?
   - Observable and measurable acceptance criteria.

Answer questions 4 and 6 in proportion to the project's stage. For a prototype, cover failures that have been observed or would lose user data, and record other risks as considered but not required.

Express each decision as a Requirement, a Specification, or both, wherever necessary. Avoid duplicating decisions merely to express them in different vocabulary.

## Architecture

1. Directory structure:
    - Which existing directories and modules are relevant?
    - Are structural changes necessary?
    - Are new modules or abstractions needed?
2. Naming schemes:
    - What is the relevant terminology? APIs, module names, CLI commands, data objects, etc.
    - Are existing naming schemes consistent?
    - Are new naming schemes necessary?
    - Do naming schemes reflect the architecture and component responsibilities?
3. Components:
    - Which components are involved?
    - What are their responsibilities and boundaries?
    - How do they interact?
4. Dependencies:
    - Which existing libraries and implementations can be reused?
    - Are additional dependencies necessary?
5. Alternatives:
    - What alternative Designs are available?
    - What are their advantages and disadvantages?
    - Which Design was chosen, and why?
6. Write additional Validation scripts?

## Design Validation

**Design Validation**: Investigation of proposed Design decisions to reduce uncertainty and avoid committing to unsuitable or infeasible Designs.

1. Mandatory: Can the Requirements be satisfied by a simpler Design?
   - Existing functionality, reusable components, unnecessary abstractions, unnecessary complexity, reduced scope.
2. Is the proposed Design compatible with existing Requirements and system constraints?
   - Existing behavior, architectural constraints, dependencies, external APIs, backward compatibility.
3. Which high-risk Design assumptions require experimental validation?
   - Proofs of concept, temporary code, agent evaluations, performance benchmarks, capability tests.

Conduct investigations where uncertainty could materially affect a Design decision. Write temporary code and conduct experiments where necessary. Resolve Design-critical uncertainties before proceeding to Planning.

## Develop the Design

Use the [Design template](../templates/DESIGN.md). Update the Design as the
discussion and evidence evolve. Record alternatives, material decisions, their
rationale and any questions still open. Keep the discussion read-only unless
the user has authorized a specific feasibility check under the available
runtime permissions. Consider whether existing capabilities or a smaller
change can satisfy the requirements.

- Maintain an authoritative `DESIGN.md` in registered storage before a checkout exists and in `agents/draft-pr/` after adoption.
    - Summarizes Requirements, Specifications where needed, Architecture, Design Decisions, rationale, and open questions from the design Session.
    - Update it when meaningful information changes; avoid duplicating the same information in several places.
- Always provide a concise _Design Summary_:
    - The Design Summary is a summary of what was discussed and decided, not an implementation mini-Plan.
    - The full Design can grow over multiple discussions and may later inform multiple Plans.
- Keep unresolved questions visible. Distinguish confirmed decisions from inferred defaults.

For implementation planning, use the [shared scope
checklist](../../../../runtime/resources/modes/scope.md) during Design
validation. Where supported, **Continue to Plan** opens Planning for the
registered Design. See [Edit working Mode documents in
Paseo](https://github.com/markur4/LTCook/blob/main/docs/How-To-User-Guides.md#edit-working-mode-documents-in-paseo)
for the managed editor and review controls.
