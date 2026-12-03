#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 3 || ( "$1" != classify && "$1" != check ) ]]; then
    printf 'Usage: %s <classify|check> BASE HEAD\n' "$0" >&2
    exit 2
fi

bookkeeping_candidate() {
    base=$(git rev-parse --verify --end-of-options "$1^{commit}" 2>/dev/null) || return 1
    head=$(git rev-parse --verify --end-of-options "$2^{commit}" 2>/dev/null) || return 1
    git merge-base --is-ancestor "$base" "$head" || return 1

    local entries base_entry head_entry
    entries=$(git diff --name-status --no-renames --no-ext-diff --ignore-submodules=none "$base" "$head" --) || return 1
    [[ "$entries" == $'M\tBACKLOG.md' ]] || return 1
    base_entry=$(git ls-tree "$base" -- BACKLOG.md) || return 1
    head_entry=$(git ls-tree "$head" -- BACKLOG.md) || return 1
    [[ "$base_entry" == '100644 blob '* && "$head_entry" == '100644 blob '* ]]
}

if ! bookkeeping_candidate "$2" "$3"; then
    if [[ "$1" == classify ]]; then
        printf 'normal\n'
        exit 0
    fi
    printf 'The candidate needs the normal verification path.\n' >&2
    exit 1
fi

if [[ "$1" == classify ]]; then
    printf 'bookkeeping\n'
    exit 0
fi

git diff --check "$base" "$head" --
python3 - "$head" <<'PY'
import collections
import re
import subprocess
import sys
from pathlib import PurePosixPath
from urllib.parse import unquote, urlsplit


def read_candidate(path):
    return subprocess.check_output(
        ["git", "show", f"{sys.argv[1]}:{path}"], text=True, encoding="utf-8"
    )


def anchors_and_headings(document):
    headings = re.findall(r"^#{1,6} (.+)$", document, re.MULTILINE)
    used = collections.Counter()
    for heading in headings:
        slug = re.sub(r"[^\w -]", "", heading.strip().lower()).replace(" ", "-")
        candidate = slug
        suffix = 0
        while used[candidate]:
            suffix += 1
            candidate = f"{slug}-{suffix}"
        used[candidate] += 1
    used.update(re.findall(r'<a id="([^"]+)"></a>', document))
    return used, headings


backlog = read_candidate("BACKLOG.md")
anchors, headings = anchors_and_headings(backlog)
errors = []
for heading in ("Backlog", "Table Of Contents", "Ignore", "Deferred"):
    if headings.count(heading) != 1:
        errors.append(f"Expected one required heading: {heading}")
for anchor, count in anchors.items():
    if count > 1:
        errors.append(f"Duplicate anchor: {anchor}")

for match in re.finditer(r"^## P[1-3] / E[1-3] \[.+$", backlog, re.MULTILINE):
    section = re.split(r"^#{1,2} ", backlog[match.end():], maxsplit=1, flags=re.MULTILINE)[0]
    issue = re.search(
        r"^- \*\*Issue:\*\* https://github\.com/markur4/LTCook/issues/([1-9]\d*)$",
        section,
        re.MULTILINE,
    )
    anchor = re.search(r'<a id="issue-([1-9]\d*)"></a>\s*$', backlog[:match.start()])
    if anchor is None or issue is None or anchor[1] != issue[1]:
        errors.append(f"Expected matching issue anchor and canonical issue URL for {match[0]}")

for target in re.findall(r"\[(?:\\.|[^\]\\\n])*\]\(([^)\s]+)\)", backlog):
    link = urlsplit(target)
    if link.scheme or link.netloc:
        continue
    if not link.path:
        if link.fragment not in anchors:
            errors.append(f"Missing backlog anchor: {target}")
        continue
    path = PurePosixPath(unquote(link.path))
    if path.is_absolute() or ".." in path.parts:
        errors.append(f"Reference must stay inside the repository: {target}")
        continue
    try:
        contents = read_candidate(path)
    except (subprocess.CalledProcessError, UnicodeError):
        errors.append(f"Unreadable repository reference: {target}")
        continue
    if link.fragment and link.fragment not in anchors_and_headings(contents)[0]:
        errors.append(f"Missing anchor in repository reference: {target}")

if errors:
    sys.exit("\n".join(errors))
print("Backlog whitespace, headings, anchors, and references passed.")
PY
