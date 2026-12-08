# Agree on expected changes

After investigating the relevant repository evidence, present an **Expected file
changes** tree during Design validation before settling a software Design for
Planning. On direct Plan entry, register the minimum necessary Design and
complete this checkpoint before drafting the complete implementation plan. Include every
anticipated changed file: code, tests, configuration, and documentation. Use
repository-relative paths, qualified by repository when more than one is involved.

Show only affected files with enough parent directories to locate them. Use a
plain-text code block without colors or ANSI escapes. Keep each file's rough
added/deleted line estimates and brief explanation on the same line. Use only
`+N −N` for numeric annotations, without action labels or combined/net counts:

```text
src/
├── settings.py         [+25 −15] Validate configuration values.
└── legacy_settings.py  [+0 −120] Remove the replaced implementation.
tests/
└── test_settings.py    [+60 −0]  Cover invalid configurations.

Total: +85 −135 lines.
```

Base estimates on inspected files. Use one rough number for additions and one
for deletions per file, not ranges. A replaced line contributes one addition and
one deletion. Sum additions and deletions separately below the tree; identify
any unknown or binary counts omitted from those totals.
Label unchanged moves `[move only]` and name the destination on the same line
rather than counting the entire file as rewritten. Distinguish generated changes
and binary files; use `[binary, N/A]` for binary line counts. Use `[unknown]` with
a brief reason on the same line when evidence cannot support an estimate.

Explain the proposed scope, scale, and material uncertainties, then ask through
the supported question mechanism, for example:

> Does this match the scope and scale of change you expected, or should we adjust
> it before I draft the complete plan?

Wait for an explicit answer. Silence or a preselected option is not agreement.
Resolve requested adjustments before drafting the complete plan; reuse explicit
agreement already received for the same unchanged proposal. Agreement at this
checkpoint permits drafting only, not implementation.
