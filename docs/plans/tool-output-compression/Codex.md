# Historical Codex output projection experiment

LTCook deliberately retired the custom Codex binary approach because its
maintenance cost outweighed the benefit. Stock Codex retains native tool
output. Managed Pi compression remains available for qualified results.
See the [harness support policy](../../Development.md#harness-support-policy)
and [feature support matrix](../../Feature-Support.md).

## Observed results

The experimental patch demonstrated projection for a completed synthetic
shell command on the pinned Codex 0.171.0 source. The native result retained
6,816 bytes and exit code 7. The scripted provider received 132 bytes of
model-facing text, including native framing. The original marker stayed out
of subsequent provider input, including resume and the compaction request.
An invocation override and callback failure returned native output. The
managed Paseo fixture matched the native occurrence and retained its original
result. These were feasibility results with a scripted provider.

The experiment and its original instructions are preserved in immutable Git
history. The later production candidate added custom packaging and runtime
wiring but never shipped.
[Experiment PR #186](https://github.com/markur4/LTCook/pull/186) ·
[Experimental merge](https://github.com/markur4/LTCook/commit/2d1518a1eb032a88c17a9b11022626bde43c318d) ·
[Production draft #198](https://github.com/markur4/LTCook/pull/198) ·
[Withdrawn candidate](https://github.com/markur4/LTCook/commit/e2a04263e3d2be33af7e24b086167a414b3545da)
