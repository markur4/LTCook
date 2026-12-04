# Design · Lazy local LLM models and independent ColGREP controls

The installation-scoped AppRC setting `LTCOOK_LOCAL_INFERENCE=auto|off|on` determines whether LTCook can prepare and use local LLMs. Auto checks for supported compute hardware without downloading or loading a model. An unknown result disables local LLM use. Shell overrides outrank saved user values. Runtime status reports the effective policy and source.

Setup and repair prepare no LLM weights. First use prepares the exact authorized model with progress, reuse, and serialized acquisition. Routine hosted evals use Synthetic Setup by default when local LLMs are disabled. An explicit Current Setup retains its workspace authorization boundary.

ColGREP is independent. `LTCOOK_COLGREP_MODE=auto|off|cpu|gpu` applies to setup, indexing and search. Enabled modes retain setup-time asset preparation. Device selection uses the supported pinned backend. Literal search remains available.

Validate policy, routing, and first-use behavior with existing offline test infrastructure. Live model checks and unsupported native platform validation are deferred.
