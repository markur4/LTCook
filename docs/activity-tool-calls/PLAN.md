# Recent Activity and Tool Call details

## Outcome and scope

Pass 1 brings a Recent call browser and one reusable Tool Call tab per native
agent session to the pinned Paseo integration. The user approved both Passes
and authorized the measured search decision for Pass 2. This plan covers
[Recent Activity](https://github.com/markur4/LTCook/issues/156). [Retained
history](https://github.com/markur4/LTCook/issues/157) has its own Pass.

- Keep the latest 32 finished calls and observed running calls. Group each
  invocation once, by native tool name or recognized shell executable. Use a
  conservative fallback for ambiguous shell commands. Present counts and
  failures for the available Recent feed.
- Keep independent search, status, expansion, scroll, and selection state
  for each agent. Initially show six calls per expanded group. Preserve
  the Leader's Activity while details take focus and restore its state when
  returning from another Paseo workspace.
- Read details on demand for the verified native occurrence, including
  host, agent, epoch, sequence, and turn where supplied. Render native detail
  kinds with syntax highlighting and copy controls. Show recorded output as
  available and distinguish known truncation and unavailable data.
- Keep an open selection independent of the Recent window. A replaced
  timeline that invalidates the selection produces an unavailable state.
  The existing exact reveal capability remains the route for Show in Chat.
- Pass 2 adds Session History, Load older calls, and cancellable search.
  Pass 1 uses the current Paseo pin, Activity data source, plugin storage,
  clipboard, and tab APIs.
- The bundled web patch exposes the focused native chat to Activity.
  The pinned composer selector reports the same identity for a chat and
  an agent plugin panel, so the sidebar needs that distinction when a
  Worker’s details take focus.

## Tasks and ownership

1. **Preparation.** The coordinator establishes the shared branch and
   worktree, tracks both issues, and owns the shared plugin contract.
2. **Runtime.** A senior Worker owns the occurrence lookup, Recent summary
   classification, detail projection, and registration of the detail RPC.
3. **GUI.** A senior Worker owns the agent cards, call grouping, sidebar
   state, detail tab, and client registration. Runtime and GUI follow the
   same shared contract and have nonoverlapping paths.
4. **Verification.** The coordinator owns the native tests and packaged GUI
   fixture. The fixture proves exact lookup and navigation of an invocation
   older than 32, tab reuse, state preservation while opening a Worker's
   call, and cross-workspace return. Tests exercise repeated call IDs,
   missing capabilities, unavailable selections, and recorded payloads.
5. **Review and integration.** One Code Reviewer reviews the combined Pass
   revision. The coordinator verifies the reviewed revision, publishes
   the evidence, and integrates it into `main`.

## Verification

Extend the established Traditional Tests and run the isolated Linux Chromium
Paseo GUI fixture with its scripted provider. Check the underlying timeline
identity as well as app behavior. Run `just check` and `just test` before
integration. Report provider fixtures and browser checks at their actual
coverage. Record the checked trees and any hosted CI status separately.

## Delivery

Use the shared `codex/activity-recent` worktree, based on
`923b6df3155252dcfd705235f52776ec015cd925`, and one draft PR to `main`.
Attempt configured signing first. Record scoped commits, check evidence,
review and synchronization in the PR. Verify both expected tips and the
clean target, integrate with a merge commit, and remove only the eligible
Pass branch and worktree after integration. Preserve these if integration
fails.

## Pass 2 input

First measure the pinned API with a deep match and a no-match query on a
realistic history with thousands of invocations and large recorded outputs.
Use these measurements for the search approach and record the latency and
payload budget before selecting the implementation. If needed, consider
the smallest Paseo contract extension. A separate persistent store requires
explicit approval. Continuation stays within the initial upper boundary and
epoch, with explicit partial results until that range is fully searched.
