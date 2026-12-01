# Conversation history tool rename

Rename the agent-facing Session Memory tool to `ltcook_conversation_history`
and update its description, guides, authorized routes, and evaluation case.
Use the existing Session Memory implementation and access controls.
See [issue #155](https://github.com/markur4/LTCook/issues/155).

The coordinator implements the rename and runs local checks and a focused
hosted tool-selection case. An independent Code Reviewer reviews the combined
Pass. Verify and integrate through one shared worktree, branch and draft PR.
