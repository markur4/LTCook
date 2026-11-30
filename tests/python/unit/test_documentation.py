"""Keep local documentation navigation usable."""

from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pytest

ROOT = Path(__file__).resolve().parents[3]
DOCS = ROOT / "docs"
FENCE = re.compile(r"^```[^\n]*\n.*?^```\s*$", re.MULTILINE | re.DOTALL)
HEADING = re.compile(r"^(#{1,6}) (.+)$", re.MULTILINE)


def _heading_slug(heading: str) -> str:
    """Return GitHub's anchor stem for a Markdown heading.

    :param heading: Heading text, including inline links or HTML markup.
    :return: Anchor stem before duplicate-heading suffixes.
    """
    heading = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", heading)
    heading = re.sub(r"<[^>]+>", "", heading).strip().lower()
    return re.sub(r"[^\w\- ]", "", heading).replace(" ", "-")


def _visible_markdown(text: str) -> str:
    """Exclude comments and fenced examples from navigation checks.

    :param text: Markdown source.
    :return: Source containing only visible navigation content.
    """
    return FENCE.sub("", re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL))


def _markdown_anchors(text: str) -> set[str]:
    """Collect explicit anchors and heading slugs, including duplicate suffixes.

    :param text: Markdown source.
    :return: Local fragment targets outside comments and fenced examples.
    """
    text = _visible_markdown(text)
    anchors = set(re.findall(r'<a\s+id="([^"]+)"', text))
    counts: dict[str, int] = {}
    for _, heading in HEADING.findall(text):
        stem = _heading_slug(heading)
        count = counts.get(stem, 0)
        anchors.add(f"{stem}-{count}" if count else stem)
        counts[stem] = count + 1
    return anchors


@pytest.mark.parametrize(
    "path",
    [
        ROOT / "README.md",
        ROOT / "CONTRIBUTING.md",
        ROOT / "AGENTS.md",
        ROOT / "BACKLOG.md",
        ROOT / "CHANGELOG.md",
        ROOT / ".github" / "ISSUE_TEMPLATE" / "work-item.md",
        *sorted(DOCS.glob("*.md")),
    ],
    ids=lambda path: path.relative_to(ROOT).as_posix(),
)
def test_documentation_links(path: Path) -> None:
    """Require ordinary local inline links to reach existing files and headings.

    :param path: Documentation page containing links to validate.
    :return: None.
    """
    text = _visible_markdown(path.read_text(encoding="utf-8"))
    errors: list[str] = []
    for _, href in re.findall(r"!?\[((?:\\.|[^\\\]\n])*)\]\(([^\s)]+)\)", text):
        parsed = urlsplit(href)
        if parsed.scheme or parsed.netloc:
            continue
        target = (path.parent / unquote(parsed.path)).resolve() if parsed.path else path
        if not target.exists():
            errors.append(f"{path.relative_to(ROOT)}: missing {href}")
        elif (
            parsed.fragment
            and target.suffix == ".md"
            and unquote(parsed.fragment)
            not in _markdown_anchors(target.read_text(encoding="utf-8"))
        ):
            errors.append(f"{path.relative_to(ROOT)}: missing anchor {href}")
    assert not errors, "\n".join(errors)
