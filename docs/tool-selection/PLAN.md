# Tool-selection Behavior Evaluation

## Outcome and scope

See [issue #153](https://github.com/markur4/LTCook/issues/153).

Cover each LTCook-owned agent-facing tool in a checkout-only Behavior
Evaluation. Keep installed Agent Evals interfaces compatible. Record the
policy in Workspace tool guidance and check catalog coverage without inference.

Use actual tool descriptions and full applicable production guidance in
eligible synthetic Pi and workspace MCP fixtures. Keep competing alternatives
visible and intercept every tool attempt before execution. Cover repository
search, Locate, file exploration, RIED, the three web tools, Summarize, Session
Memory, Worktree, Deliver, Restart, and Team.

## Tasks and acceptance

### T1. Catalog and model preparation

Capture native registration and eligible MCP descriptors, including Restart's
approval capability and Deliver's authorized Pass. Resolve hosted @smol at
medium through AppRC, followed by the configured @local-evals at reasoning
off on technical unavailability. Keep model preparation bounded and use the
supported Codex sign-in and loopback Ollama routes.

### T2. Cases, diagnostics, and evidence

Ask for a procedure without naming the expected tool. Pass only when the first
choice names the expected LTCook tool and there are zero attempted calls.
After a miss, ask the same agent what it knew and why it chose its first option.
Then show the expected tool's verified capabilities and limits and ask which
tool it would choose and what capability would make it switch. Preserve the
initial verdict and report the follow-up separately. Keep prompts, private data,
raw transcripts and tool arguments out of reports.

### T3. Qualify, fix, and defer

Run the file exploration, Locate, and Restart cases first, then the remaining
ten once each. Allow two diagnostic turns per miss. Fall back only if hosted
inference cannot complete a case, and record provider, model, reasoning and
reason. Mark qualification pending when both routes are unavailable. Use
three times the slowest of the five latest comparable successful attempts
with a 120-second cold safeguard. Distinguish initial and diagnostic timing.

Check each miss against captured guidance and actual capabilities. Fix confirmed
guidance and discoverability problems and rerun affected cases once in fresh
sessions using the matching model where available. Track confirmed deferred
findings in GitHub and BACKLOG with the observed choice, evidence and acceptance
check. Run focused Traditional Tests, just check and the full local just test.

### T4. Review and integrate

Catalog and model preparation have a scoped worker. Cases, diagnostics and the
runner have a separate scoped worker. The coordinator owns timing, documentation,
checks, live runs, tracking and Git. Assign one Code Reviewer to the complete Pass
snapshot after edits freeze. Coordinator verifies corrections and records the
review, checked trees and dispositions in the PR.

Use one shared worktree, branch and draft PR. Publish the scoped signed commits,
check the reviewed head and target, and merge through the normal route into main.
Keep integration pending for a runner defect or missing required qualification.
Report local verification separately from hosted CI. Clean up the eligible
branch and worktree after integration. Preserve them on a failed integration.
