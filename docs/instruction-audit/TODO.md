# Pass 1 — Manual Instruction Audit and shared infrastructure

- [x] Confirm `main` and create the Pass branch and worktree.
- [x] Create and classify [issue #136](https://github.com/markur4/LTCook/issues/136).
- [x] Install locked Bun dependencies and build the runtime in the Pass worktree.
- [x] Prove all five native source navigation cases on the pinned Paseo app.
- [x] Implement the file-backed source inventory and shared conflict analyzer.
- [x] Implement hosted authorization and atomic reconciliation.
- [x] Integrate Manual Audit, compact sidebar controls and the full report.
- [x] Qualify both default models and verify CLI compatibility.
- [x] Complete deterministic, native and full local verification and combined review.
- [ ] Merge into `main` and record the synchronized tip before starting Pass 2.
- [ ] Reconcile the draft PR and clean up the eligible checkout.

## Navigation proof evidence

- The installed pin passed the existing native worktree acceptance scenario.
- The public plugin Markdown component rendered an exact file range tooltip in
  the running app. Clicking it left the agent tab selected and never opened the
  source. The sidebar contribution has no native file opener. The workspace
  open URL carries a file path only.
- Proposed optional `openFileAtRange` plugin contract capability uses Paseo's
  existing workspace tab navigation with a verified host, workspace, file
  and range. LTCook revalidates checkout and source authorization before calling
  it. The extension was approved. Linux Chromium acceptance passed all five
  navigation cases on the rebuilt pinned app, including visible evidence at
  the moved location. The existing native worktree acceptance also passed.
