# Inspect structured files

When `ltcook_inspect` is available, start with a workspace-relative JSON, TOML,
YAML, XML, or CSV file path alone. Reuse returned selectors and pass any YAML
document index as `options.document`. Use `get` for exact values, `select` for
matching fields, `find` for literal matches, or `profile` for collection statistics.
Check omissions and sampling before drawing conclusions. Open reported source
lines with a native read or Locate. Use a direct shell query when it is simpler.
