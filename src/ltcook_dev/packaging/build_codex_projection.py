"""Build the pinned Codex projection executable for the native Linux package."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

CODEX_SOURCE = "https://github.com/openai/codex.git"
CODEX_REVISION = "ccf9be8cc458bd6b8336fe84d68d8893f2691a5e"
CODEX_VERSION = "0.171.0"
CODEX_TARGET = "x86_64-unknown-linux-gnu"
CODEX_ASSET = Path("runtime/dist/codex-projection")
CODEX_FILES = ("codex", "build.json", "LICENSE", "NOTICE")


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _normalize_workspace_lock(source: Path) -> None:
    metadata = json.loads(
        subprocess.check_output(
            ("cargo", "metadata", "--no-deps", "--format-version", "1"), cwd=source
        )
    )
    members = {
        package["name"]
        for package in metadata["packages"]
        if package["id"] in metadata["workspace_members"]
        and package["version"] == CODEX_VERSION
        and package["source"] is None
    }
    lock = source / "Cargo.lock"
    parts = lock.read_text(encoding="utf-8").split("\n[[package]]\n")
    for index, entry in enumerate(parts):
        header = re.match(r'^name = "([^"]+)"\nversion = "0\.0\.0"\n', entry)
        if header and header[1] in members and "\nsource = " not in entry:
            parts[index] = entry.replace(
                'version = "0.0.0"', f'version = "{CODEX_VERSION}"', 1
            )
    lock.write_text("\n[[package]]\n".join(parts), encoding="utf-8")


def build_codex_projection(tree: Path, staging: Path) -> None:
    """Compile the pinned patch in private staging and add its production files.

    :param tree: Immutable LTCook source export with compiled runtime assets.
    :param staging: Invocation-owned native build directory outside the export.
    """
    checkout = staging / "codex-projection-source"
    checkout.mkdir()
    subprocess.run(("git", "init", "--quiet"), cwd=checkout, check=True)
    subprocess.run(
        ("git", "fetch", "--quiet", "--depth=1", CODEX_SOURCE, CODEX_REVISION),
        cwd=checkout,
        check=True,
    )
    subprocess.run(
        ("git", "checkout", "--quiet", "--detach", "FETCH_HEAD"),
        cwd=checkout,
        check=True,
    )
    revision = subprocess.check_output(
        ("git", "rev-parse", "HEAD"), cwd=checkout, text=True
    ).strip()
    if revision != CODEX_REVISION:
        raise ValueError("Codex source does not match the pinned revision.")
    patch = tree / "src/ltcook_dev/packaging/codex-output-projection.patch"
    subprocess.run(("git", "apply", "--check", str(patch)), cwd=checkout, check=True)
    subprocess.run(("git", "apply", str(patch)), cwd=checkout, check=True)
    source = checkout / "codex-rs"
    _normalize_workspace_lock(source)
    target_dir = staging / "codex-projection-target"
    # > Do not make the shipped binary depend on the build host's shared libraries.
    build_environment = {**os.environ, "OPENSSL_STATIC": "1", "BZIP2_STATIC": "1"}
    subprocess.run(
        (
            "cargo",
            "build",
            "--release",
            "--locked",
            "--target",
            CODEX_TARGET,
            "--target-dir",
            str(target_dir),
            "-p",
            "codex-cli",
            "--bin",
            "codex",
        ),
        cwd=source,
        env=build_environment,
        check=True,
    )
    output = tree / CODEX_ASSET
    output.mkdir()
    binary = output / "codex"
    shutil.copyfile(target_dir / CODEX_TARGET / "release/codex", binary)
    binary.chmod(0o755)
    probe_environment = dict(os.environ)
    probe_environment.pop("LD_LIBRARY_PATH", None)
    version = subprocess.check_output(
        (str(binary), "--version"),
        cwd=staging,
        text=True,
        env=probe_environment,
        timeout=15,
    ).strip()
    if version != f"codex-cli {CODEX_VERSION}":
        raise ValueError(f"Unexpected packaged Codex version: {version}")
    for notice in ("LICENSE", "NOTICE"):
        shutil.copyfile(checkout / notice, output / notice)
    (output / "build.json").write_text(
        json.dumps(
            {
                "revision": CODEX_REVISION,
                "version": CODEX_VERSION,
                "target": CODEX_TARGET,
                "patchSha256": _digest(patch),
                "binarySha256": _digest(binary),
            },
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )
