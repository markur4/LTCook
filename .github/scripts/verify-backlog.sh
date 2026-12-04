#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 3 || ( "$1" != classify && "$1" != check && "$1" != validate ) ]]; then
    printf 'Usage: %s <classify|check|validate> BASE HEAD\n' "$0" >&2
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

if [[ "$1" == validate ]]; then
    base=$(git rev-parse --verify --end-of-options "$2^{commit}")
    head=$(git rev-parse --verify --end-of-options "$3^{commit}")
elif ! bookkeeping_candidate "$2" "$3"; then
    if [[ "$1" == classify ]]; then
        printf 'normal\n'
        exit 0
    fi
    printf 'The candidate needs the normal verification path.\n' >&2
    exit 1
fi

python3 - "$1" "$base" "$head" <<'PY'
import collections
import re
import subprocess
import sys
from pathlib import PurePosixPath
from urllib.parse import unquote, urlsplit


action, base, head = sys.argv[1:]


def read_at(revision, path):
    return subprocess.check_output(
        ["git", "show", f"{revision}:{path}"], text=True, encoding="utf-8"
    )


def governing_text(document):
    toc = re.search(r"^## Table Of Contents$", document, re.MULTILINE)
    ignore = list(
        re.finditer(r"^## Ignore\n.*?(?=^#{1,6} |\Z)", document, re.MULTILINE | re.DOTALL)
    )
    if toc is None or len(ignore) != 1:
        return None
    return document[:toc.start()], ignore[0][0]


try:
    backlog = read_at(head, "BACKLOG.md")
except (subprocess.CalledProcessError, UnicodeError):
    if action == "classify":
        print("normal")
        sys.exit(0)
    sys.exit("Backlog is missing or could not be read as UTF-8.")

eligible = False
if action in ("classify", "check"):
    try:
        original = governing_text(read_at(base, "BACKLOG.md"))
        eligible = original is not None and original == governing_text(backlog)
    except (subprocess.CalledProcessError, UnicodeError):
        pass

if action == "classify":
    print("bookkeeping" if eligible else "normal")
    sys.exit(0)
if action == "check" and not eligible:
    sys.exit("Backlog governing text changed or could not be verified. Use the normal path.")

whitespace = subprocess.run(["git", "diff", "--check", base, head, "--"], check=False)
if whitespace.returncode:
    sys.exit(whitespace.returncode)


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


anchors, headings = anchors_and_headings(backlog)
errors = []
for heading in ("Backlog", "Table Of Contents", "Ignore", "Deferred"):
    if headings.count(heading) != 1:
        errors.append(f"Expected one required heading: {heading}")
for anchor, count in anchors.items():
    if count > 1:
        errors.append(f"Duplicate anchor: {anchor}")

deferred = re.search(r"^# Deferred$", backlog, re.MULTILINE)
for match in re.finditer(r"^## (.+)$", backlog, re.MULTILINE):
    anchor = re.search(r'<a id="issue-([1-9]\d*)"></a>\s*$', backlog[:match.start()])
    classification = re.match(r"P[1-3] / E[1-3] \[.+?\] - \S", match[1])
    if anchor is None and not classification:
        continue
    if not classification:
        errors.append(f"Invalid issue classification heading: {match[0]}")
    section = re.split(r"^#{1,2} ", backlog[match.end():], maxsplit=1, flags=re.MULTILINE)[0]
    issue = re.search(
        r"^- \*\*Issue:\*\* https://github\.com/markur4/LTCook/issues/([1-9]\d*)$",
        section,
        re.MULTILINE,
    )
    if anchor is None or issue is None or anchor[1] != issue[1]:
        errors.append(f"Expected matching issue anchor and canonical issue URL for {match[0]}")
    required = ["Problem", "Expected outcome", "Issue"]
    if deferred is not None and match.start() > deferred.start():
        required.append("Revisit when")
    fields = list(re.finditer(
        r"^- \*\*([^*\n]+):\*\*[ \t]*(.*(?:\n[ \t]+[^\n]+)*)",
        section,
        re.MULTILINE,
    ))
    headings = [field[1] for field in fields if field[1] in required]
    if headings != required:
        errors.append(f"Expected exactly one of each ordered field {', '.join(required)} for {match[0]}")
    for field in fields:
        if field[1] in required and not field[2].strip():
            errors.append(f"Empty {field[1]} for {match[0]}")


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
        contents = read_at(head, path)
    except (subprocess.CalledProcessError, UnicodeError):
        errors.append(f"Unreadable repository reference: {target}")
        continue
    if link.fragment and link.fragment not in anchors_and_headings(contents)[0]:
        errors.append(f"Missing anchor in repository reference: {target}")

if errors:
    sys.exit("\n".join(errors))
print("Backlog whitespace, headings, anchors, and references passed.")
PY
