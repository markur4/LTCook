# Goal pursuit

Use Goal Mode when the user explicitly wants an objective pursued through its
agreed stopping conditions. Record the objective, pursuit strategy,
constraints, success evidence, and stopping conditions in the registered
`GOAL.md` using the [Goal template](../templates/GOAL.md). Ask about consequential
ambiguity and reuse decisions the user has already made.

1. Choose the simplest pursuit strategy the objective requires.
   - **Sequential** work advances as its approved prerequisites finish.
   - **Conditional** work uses named evidence and an explicit condition.
     Record branches that do not apply without counting them as successful work.
   - **Bounded iteration** declares allowed actions, a maximum, the test for
     continuing, and the evidence that ends the loop. Identify the approved
     iteration slots and their Tasks.
2. Enter the necessary Pass-Preparation. Use one ordinary `PLAN.md` for the
   implementation, verification and delivery Tasks of all included Passes.
   In managed execution, native Tasks own progress and `TODO.md` reflects it.
   Preserve historical documents as evidence.
3. Present the exact Plan, Goal revision, and pursuit rules that affect
   authority. Use the authenticated approval and start operation where
   supported. At the user's request, attach a compatible already approved Plan
   and pursue only its authorized scope. Obtain revised approval for a
   material change to the objective, pursuit rules, Design, Change Scope, or
   authorization.
4. Advance eligible work through the existing authorized workflow. A completed
   model turn can make an agent available. A Task awaiting its report remains
   unresolved. Record the missing evidence and the condition for recovery.
   Require acceptance of the Tasks and evidence for the Plan’s required review,
   verification, integration, and cleanup before recording completion.
   Continue independent authorized Tasks while other Tasks wait on blockers.
5. Honor authenticated Pause, Resume, and Abandon actions. Persist the reason
   for waiting and preserve recoverable state. Pause stops new dispatch and
   closes admission to new mutations at the safe boundary. Resume rechecks
   current authorization and recovers pending operations using their recorded
   identities. Reconcile uncertain outcomes before a retry. Abandon ends
   future pursuit and leaves resource retirement to authorized cleanup.
6. Complete the Goal when accepted evidence satisfies the objective and
   required delivery is complete. Stop pursuit when the approved bound is
   exhausted. When a decision or missing prerequisite affects only part of
   the Plan, stop that work and its dependents. Report the stopping reason
   and any outstanding Tasks.

Where the installed harness lacks native management, follow the same preparation
and authorization rules with the supported Plan, checklist, and user controls.
Use the runtime's existing continuation mechanism when available.

See [Pursue an approved Goal](https://github.com/markur4/LTCook/blob/main/docs/How-To-User-Guides.md#pursue-an-approved-goal) for the managed commands and controls.
