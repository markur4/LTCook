# Implementation plan — RIED documentation discovery

**Outcome.** An LTCook agent sees that its checkout has documentation, finds the guide and heading that govern its task, and opens the exact passage with the existing Inspect tool before acting. Everything here is deterministic and works offline.

**Repository and sequence.** Target `markur4/LTCook`, branch `main`, one Pass. The inspected baseline is [`99a2671b80d107812c1e33d81e46308bd87aba37`](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37). The earlier two-Pass plan (a new `ltcook_rtfm` tool and dependency-manual discovery) is preserved at commit [`1e9ed09`](https://github.com/markur4/LTCook/blob/1e9ed096833625e8f3b1446a19a97f00f8d094ae/docs/plans/ried-rtfm/PLAN.md); see “Considered, not required” below.

## Why this is smaller than the earlier plan

Inspect already reads Markdown: `{"file":"guide.md"}` returns headings with line ranges, and `{"file":"guide.md","mode":"get","lines":{...}}` returns an exact passage ([Inspect tool](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/tools/inspect.ts), [Markdown parser](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/repository/inspect/markdown.ts#L35-L70)). The missing piece is discovery: an agent doesn't know which guides exist or which heading applies.

## Public contract

| Entry point | Behavior |
| --- | --- |
| `ltcook_ried`, `{"operation":"summary"}` | Add `docs.entryPoints`: a small, deterministic list of root README and contributor guides and conventional `docs/`, `doc/`, `documentation/` directories, including those of visible package roots. No Markdown parsing on this path. |
| `ltcook_ried`, `{"operation":"section","section":"docs"}` | A paged list of project documentation files with their H1/H2 headings, level and inclusive 1-based line range, in source order. A file without headings gets a file row. Accept the existing `filter.includePaths` / `filter.excludePaths`, applied before paging. |

The agent then opens a passage with Inspect using the returned path and line range.

## Implementation

1. **Reuse Inspect's Markdown parser** from `runtime/src/repository/inspect/markdown.ts` for headings and line ranges. Ignore headings inside fenced examples.
2. **Add a documentation provider to RIED** next to the existing providers in `runtime/src/repository/discovery.ts`, with request validation in `repository/requests.ts` and output in `tools/ried.ts`. Parse `.md` and `.markdown`; list `.rst`, `.txt` and `.mdx` as files without headings. Respect ordinary ignore rules and read the current working tree. [Live provider pattern](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/repository/discovery.ts#L239-L271)
3. **Wire it through the existing RIED routes** for managed Pi and the managed workflow MCP for Codex. The `docs` section returns heading text, so offer it only where the caller has a checkout read grant, as other content-reading tools do. [Native RIED route](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/integrations/runtime-tool-routes.ts#L214-L248) · [MCP offer and call](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/integrations/mcp.ts#L482-L529)
4. **Make it discoverable.** Add a one-line cue to the managed guidance: for a repository-specific policy or procedure, use RIED's `docs` section and open the passage with Inspect before answering. [Guidance](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/runtime/src/integrations/native-guidance.ts#L43-L55). Update `docs/References.md`, `docs/Feature-Support.md` and `CHANGELOG.md`.

## Acceptance

- On the LTCook checkout, RIED's `docs` section lists `docs/Development.md` with its H2 **Workspace tool guidance** and line range. Inspect on that range shows the H3 **Tool-registration policy** and its passage. [Source passage](https://github.com/markur4/LTCook/blob/99a2671b80d107812c1e33d81e46308bd87aba37/docs/Development.md#L324-L346)
- Traditional Tests: root and nested docs, a file without headings, ATX and Setext headings, fenced examples, filters before paging, multiple pages without gaps.
- Manual check in managed Pi: ask a question whose answer is only in a linked guide; the agent reads the passage before answering.

## Considered, not required

These came from the earlier plan at `1e9ed09` and stay recorded there in full.

- **A separate `ltcook_rtfm` tool with `outline`, `read`, `links` and `find`.** `outline` and `read` duplicate Inspect's Markdown modes, and `find` duplicates repository Search. Link resolution (relative and reference links, anchors, broken-target classification) is the only new part; add it to Inspect if agents actually get stuck following links.
- **Snapshot fingerprints on returned references and cursors, revalidated at use time.** Docs change rarely during a turn; re-running RIED is enough.
- **Pass 2: dependency manuals.** Resolving a named JavaScript or Python dependency through `package.json`, `bun.lock`, npm lockfiles, `pyproject.toml`, `uv.lock` and installed `METADATA`, reading shipped docs, and ranking documentation URLs with provenance. An agent can read `node_modules/<pkg>/README.md` directly or use `ltcook_web_fetch`. Revisit if agents repeatedly use the wrong version of a dependency's documentation.
- **A model-backed documentation-use Behavior Evaluation and tool-selection cases.** The manual check above covers the one behavior this adds.
