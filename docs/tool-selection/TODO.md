# Tool-selection Behavior Evaluation checklist

- [x] Confirm Pass scope, hosted model, fallback and diagnostic follow-ups.
- [x] Start the shared branch from the verified main tip.
- [x] Capture all production tool descriptors and applicable guidance.
- [x] Implement procedure cases, follow-ups, grading, reporting and safeguards.
- [x] Verify catalog coverage and compatibility with Traditional Tests.
- [x] Run the hosted pilot and remaining tool-selection cases.
- [x] Verify guidance fixes and record confirmed deferred findings.
- [x] Record signed commits, independent review and checked trees in the PR.
- [ ] Integrate the reviewed change into main and clean up the Pass checkout. The PR records the resulting merge and cleanup.

## Initial live results

The pilot passed all three cases on GPT-6 Luna at medium reasoning. Seven of the
other ten cases passed on the same hosted model. All 13 attempted zero tool
calls, and the three misses each completed both diagnostic turns. Locate trace
was a valid fit for the broad Search prompt. Session Memory's initial choice
added a prefix to the registered tool name. The Team response used a valid
provider-qualified tool name that the first grader rejected. Retain the initial
results and confirm the three targeted corrections in fresh sessions.


## Confirmation and verification

Search and Team passed their fresh confirmations. Session Memory again returned
the prefixed name. Its follow-ups correctly described the registered tool and
the procedure. The case retains its failed verdict. [Issue #155](https://github.com/markur4/LTCook/issues/155)
tracks the remaining naming defect.

Hosted GPT-6 Luna at medium reasoning completed all 13 cases and three focused
confirmations, with 12 current passes. Local fallback was unnecessary.
On synchronized tree `c8b25c6`, `just check` passed. `just test` recorded 717
Bun passes, three skips, and 307 Python passes.
