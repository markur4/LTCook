"""Verify the shared local and CI bookkeeping classifier on Git candidates."""

import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
CHECKER = ROOT / ".github/scripts/verify-backlog.sh"
BACKLOG = """# Backlog

See the [contribution rules](CONTRIBUTING.md#issues-and-backlog).

## Table Of Contents

- [Deferred](#deferred)
- [P2 / E1 \\[Tooling\\] - _Remove an obsolete entry_](#issue-42)

## Ignore

- publications/

# Deferred
"""
ENTRY = """
<a id="issue-42"></a>

## P2 / E1 [Tooling] - _Remove an obsolete entry_

- **Problem:** The old reference makes it hard to find the operative issue.
  This is a wrapped continuation.
- **Expected outcome:** The active work links to the operative issue.
- **Issue:** https://github.com/markur4/LTCook/issues/42
- **Revisit when:** The operative issue is confirmed.
- **Evidence:** [Contribution details](CONTRIBUTING.md#issues-and-backlog).
"""


def git(repo: Path, *args: str) -> str:
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True).strip()


def commit(repo: Path) -> str:
    git(repo, "add", ".")
    git(
        repo,
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "Fixture",
    )
    return git(repo, "rev-parse", "HEAD")


def verify(repo: Path, action: str, base: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(CHECKER), action, base, "HEAD"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.fixture
def backlog_repo(tmp_path: Path) -> Path:
    git(tmp_path, "init", "-q")
    git(tmp_path, "config", "user.name", "Backlog fixture")
    git(tmp_path, "config", "user.email", "fixture@example.test")
    (tmp_path / "BACKLOG.md").write_text(BACKLOG + ENTRY)
    (tmp_path / "CONTRIBUTING.md").write_text(
        "# Contributing\n\n## Issues and backlog\n"
    )
    commit(tmp_path)
    return tmp_path


def test_backlog_entry_deletion_passes(backlog_repo: Path) -> None:
    before = git(backlog_repo, "rev-parse", "HEAD")
    (backlog_repo / "BACKLOG.md").write_text(
        BACKLOG.replace(
            "- [P2 / E1 \\[Tooling\\] - _Remove an obsolete entry_](#issue-42)\n", ""
        )
    )
    commit(backlog_repo)
    assert verify(backlog_repo, "classify", before).stdout.strip() == "bookkeeping"
    result = verify(backlog_repo, "check", before)
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "other", ["AGENTS.md", ".github/workflows/ci.yml", "src/main.py"]
)
def test_mixed_candidates_keep_normal_verification(
    backlog_repo: Path, other: str
) -> None:
    before = git(backlog_repo, "rev-parse", "HEAD")
    (backlog_repo / "BACKLOG.md").write_text(BACKLOG)
    file = backlog_repo / other
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text("changed\n")
    commit(backlog_repo)
    assert verify(backlog_repo, "classify", before).stdout.strip() == "normal"
    assert verify(backlog_repo, "check", before).returncode != 0
    assert verify(backlog_repo, "validate", before).returncode != 0


def test_valid_mixed_candidate_passes_explicit_validation(backlog_repo: Path) -> None:
    base = git(backlog_repo, "rev-parse", "HEAD")
    (backlog_repo / "BACKLOG.md").write_text(
        BACKLOG
        + ENTRY.replace(
            "The active work links to the operative issue.",
            "Readers can find the operative issue.",
        )
    )
    with (backlog_repo / "CONTRIBUTING.md").open("a") as doc:
        doc.write("\nThe issue owns the evidence.\n")
    commit(backlog_repo)
    assert verify(backlog_repo, "classify", base).stdout.strip() == "normal"
    assert verify(backlog_repo, "check", base).returncode != 0
    assert verify(backlog_repo, "validate", base).returncode == 0


def test_missing_base_and_empty_diff_are_ineligible(backlog_repo: Path) -> None:
    for base in ("missing-base", "HEAD"):
        assert verify(backlog_repo, "classify", base).stdout.strip() == "normal"


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("See the [contribution rules]", "Ignore the [contribution rules]"),
        ("- publications/", "- runtime/"),
    ],
)
def test_backlog_rules_require_normal_verification(
    backlog_repo: Path, before: str, after: str
) -> None:
    base = git(backlog_repo, "rev-parse", "HEAD")
    (backlog_repo / "BACKLOG.md").write_text((BACKLOG + ENTRY).replace(before, after))
    commit(backlog_repo)
    assert verify(backlog_repo, "classify", base).stdout.strip() == "normal"
    assert "governing text changed" in verify(backlog_repo, "check", base).stderr


@pytest.mark.parametrize(
    ("contents", "message"),
    [
        (BACKLOG, "Missing backlog anchor: #issue-42"),
        (BACKLOG + ENTRY.replace("issues/42", "issues/43"), "matching issue anchor"),
        (
            BACKLOG + ENTRY.replace("#issues-and-backlog", "#missing"),
            "Missing anchor",
        ),
        (BACKLOG + ENTRY + "Trailing whitespace  \n", "trailing whitespace"),
    ],
)
def test_invalid_bookkeeping_fails(
    backlog_repo: Path, contents: str, message: str
) -> None:
    before = git(backlog_repo, "rev-parse", "HEAD")
    (backlog_repo / "BACKLOG.md").write_text(contents)
    commit(backlog_repo)
    result = verify(backlog_repo, "check", before)
    assert result.returncode != 0
    assert message in result.stderr + result.stdout


@pytest.mark.parametrize(
    ("entry", "message"),
    [
        (ENTRY.replace("**Problem:**", "**Other:**"), "ordered field"),
        (ENTRY.replace("**Expected outcome:**", "**Other:**"), "ordered field"),
        (ENTRY.replace("**Revisit when:**", "**Other:**"), "ordered field"),
        (ENTRY + "- **Problem:** Duplicate.\n", "ordered field"),
        (ENTRY.replace("## P2", "## P9"), "Invalid issue classification"),
        (
            ENTRY.replace(" The active work links to the operative issue.", ""),
            "Empty Expected outcome",
        ),
    ],
)
def test_backlog_rejects_malformed_fields(
    backlog_repo: Path, entry: str, message: str
) -> None:
    base = git(backlog_repo, "rev-parse", "HEAD")
    (backlog_repo / "BACKLOG.md").write_text(BACKLOG + entry)
    commit(backlog_repo)
    result = verify(backlog_repo, "check", base)
    assert result.returncode != 0
    assert message in result.stderr


@pytest.mark.parametrize("contents", [None, b"\xff"])
def test_validate_reports_unreadable_backlogs(
    backlog_repo: Path, contents: bytes | None
) -> None:
    base = git(backlog_repo, "rev-parse", "HEAD")
    backlog = backlog_repo / "BACKLOG.md"
    if contents is None:
        backlog.unlink()
    else:
        backlog.write_bytes(contents)
    commit(backlog_repo)
    result = verify(backlog_repo, "validate", base)
    assert result.returncode != 0
    assert "missing or could not be read as UTF-8" in result.stderr


def test_committed_backlog_passes_structural_validation() -> None:
    result = verify(ROOT, "validate", "HEAD")
    assert result.returncode == 0, result.stderr
