# Keep LTCook conversations during uninstall

## Goal

Offer optional native chat retention through AppRC while allowing a fresh
LTCook installation.

## Design

The recorded retention callback identifies native conversation files, Paseo
records, and referenced managed worktrees. AppRC previews and preserves those
paths. LTCook retires existing runtime launch settings and recreates its
installation ownership, deployment, caches, and coordination state on reinstall.
The current native readers handle compatible history. Unreadable history must
leave the installation usable and remain available for recovery.

Matched native and editable management routes use the same choice. Extending
the existing suite is approved. The dependency is the integrated AppRC
retention commit. Active Pass recovery, already-corrupt runtime ownership,
and signed pasted-text recovery are separate work.
