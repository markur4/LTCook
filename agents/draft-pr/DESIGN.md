# Paseo web build scratch

## Goal

Remove invocation-owned scratch after the bundled Paseo web build completes,
fails, or receives normal Linux cancellation. Retain the existing build and
output interface.

## Specifics

- The builder already allocates a unique download and build directory and
  stages assets beside the destination. Linux cancellation must settle the
  active build process group before removing either directory.
- Report the build failure and any cleanup problems. Keep build scratch for
  debugging when the caller explicitly requests it.
- Document disk-backed scratch placement and how to identify abandoned
  scratch after an interruption that prevents cancellation handling.
- Verify failure and cancellation through the builder entry point. Verify a
  successful real build with its normal package script and confirm that
  concurrent scratch remains private to its invocation.
