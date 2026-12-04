"""Own the exact LTCook data offered as native conversation retention."""

from __future__ import annotations

import json
from pathlib import Path

from apprc.definition.installation import (
    InstallationError,
    InstallationInspection,
    OperationContext,
    RetentionChoice,
)
from apprc.user_files.app_home.locations import assert_no_links, write_text_atomic
from apprc.user_files.installation.discovery import inspect_installation
from apprc.user_files.installation.validation import validate_snapshot


def _agent_records(home: Path) -> tuple[Path, ...]:
    """Find Paseo's root and per-project agent records without traversing links."""
    agents = home / "agents"
    assert_no_links(agents)
    if not agents.is_dir():
        return ()
    records: list[Path] = []
    for child in sorted(agents.iterdir()):
        if child.is_symlink():
            continue
        assert_no_links(child)
        if child.is_dir():
            records.extend(
                path
                for path in sorted(child.glob("*.json"))
                if not path.is_symlink() and path.is_file()
            )
        elif child.suffix == ".json" and child.is_file():
            records.append(child)
    return tuple(records)


def _read_record(path: Path) -> object:
    assert_no_links(path)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, UnicodeError, json.JSONDecodeError):
        return None


def _worktrees(home: Path, agents: tuple[Path, ...]) -> tuple[Path, ...]:
    """Keep only referenced Paseo worktrees otherwise inside the deployment."""
    workspace_ids: set[str] = set()
    working_directories: set[Path] = set()
    for path in agents:
        record = _read_record(path)
        if isinstance(record, dict):
            workspace_id, cwd = record.get("workspaceId"), record.get("cwd")
            if isinstance(workspace_id, str):
                workspace_ids.add(workspace_id)
            if isinstance(cwd, str) and Path(cwd).is_absolute():
                working_directories.add(Path(cwd))
    workspaces = _read_record(home / "projects" / "workspaces.json")
    if not isinstance(workspaces, list):
        return ()
    root = home / "worktrees"
    trees: set[Path] = set()
    for workspace in workspaces:
        if (
            not isinstance(workspace, dict)
            or workspace.get("kind") != "worktree"
            or workspace.get("isPaseoOwnedWorktree") is not True
            or not isinstance(location := workspace.get("worktreeRoot"), str)
        ):
            continue
        tree = Path(location)
        if tree == root or not tree.is_relative_to(root) or ".." in tree.parts:
            continue
        workspace_id = workspace.get("workspaceId")
        if (
            isinstance(workspace_id, str)
            and workspace_id in workspace_ids
            or any(cwd.is_relative_to(tree) for cwd in working_directories)
        ):
            assert_no_links(tree)
            if tree.is_dir():
                trees.add(tree)
    return tuple(sorted(trees))


def _managed_pi_sessions(deployment: Path) -> tuple[Path, ...]:
    """Find Pi's global and workspace-scoped native transcript directories."""
    candidates = [deployment / "pi" / "sessions"]
    workspaces = deployment / "workspaces"
    assert_no_links(workspaces)
    if workspaces.is_dir():
        candidates.extend(
            child / "pi" / "sessions"
            for child in sorted(workspaces.iterdir())
            if not child.is_symlink() and child.is_dir()
        )
    retained = []
    for path in candidates:
        assert_no_links(path)
        if path.is_dir() and any(
            entry.is_dir() and not entry.is_symlink() for entry in path.iterdir()
        ):
            retained.append(path)
    return tuple(retained)


def _native_handles(deployment: Path, agents: tuple[Path, ...]) -> tuple[Path, ...]:
    """Include exact managed Pi transcript files recorded outside the default layout."""
    paths: set[Path] = set()
    for path in agents:
        record = _read_record(path)
        if not isinstance(record, dict):
            continue
        provider, persistence = record.get("provider"), record.get("persistence")
        if (
            not isinstance(provider, str)
            or provider.split("/", 1)[0] not in {"ltcook", "pi"}
            or not isinstance(persistence, dict)
            or not isinstance(handle := persistence.get("nativeHandle"), str)
        ):
            continue
        target = Path(handle)
        if (
            target.suffix == ".jsonl"
            and target.is_relative_to(deployment)
            and ".." not in target.parts
            and not target.is_relative_to(deployment / "app")
        ):
            assert_no_links(target)
            if target.is_file():
                paths.add(target)
    return tuple(sorted(paths))


def conversation_choices(
    inspection: InstallationInspection,
) -> tuple[RetentionChoice, ...]:
    """Offer the existing native chat data beneath LTCook's recorded appdata."""
    record = inspection.require_usable()
    if record is None or record.placement.appdata_dir is None:
        return ()
    deployment = record.placement.appdata_dir / "deployment"
    owner = deployment / ".ltcook-owned"
    assert_no_links(owner)
    if not owner.is_file() or owner.read_text(encoding="utf-8") != "ltcook\n":
        return ()
    home = deployment / "paseo"
    agents = _agent_records(home)
    pi_sessions = _managed_pi_sessions(deployment)
    if not agents and not pi_sessions:
        return ()
    metadata: list[Path] = []
    if agents:
        metadata.append(home / "agents")
        for path in (
            home / "server-id",
            home / "projects" / "projects.json",
            home / "projects" / "workspaces.json",
        ):
            assert_no_links(path)
            if path.is_file():
                metadata.append(path)
    return (
        RetentionChoice(
            "conversations",
            "Keep conversations and their referenced managed Paseo worktrees?",
            tuple(
                dict.fromkeys(
                    (
                        owner,
                        *metadata,
                        *pi_sessions,
                        *_native_handles(deployment, agents),
                        *_worktrees(home, agents),
                    )
                )
            ),
        ),
    )


def prepare_retained_conversations(context: OperationContext) -> None:
    """Remove obsolete launch settings from retained Paseo records after shutdown."""
    inspection = inspect_installation(context.directory, app_id="ltcook")
    validate_snapshot(inspection.snapshot, app_id="ltcook", context=context)
    record = inspection.record
    assert record is not None
    operation = record.operation
    if operation is None or operation.kind != "uninstall":
        raise InstallationError(
            "Conversation cleanup requires pending uninstall authority."
        )
    appdata = context.placement.appdata_dir
    if appdata is None or "conversations" not in operation.retention:
        return
    home = appdata / "deployment" / "paseo"
    if not any(item.path == home / "agents" for item in operation.inventory.retained):
        return
    for path in _agent_records(home):
        entry = _read_record(path)
        if not isinstance(entry, dict):
            continue
        changed = False
        for key in ("launchEnv", "resumeOnStartup"):
            if key in entry:
                del entry[key]
                changed = True
        config = entry.get("config")
        if isinstance(config, dict) and "mcpServers" in config:
            del config["mcpServers"]
            changed = True
        if changed:
            write_text_atomic(path, json.dumps(entry, ensure_ascii=False) + "\n")

    marker = home / "agents" / ".ltcook-retained"
    assert_no_links(marker)
    write_text_atomic(marker, "ltcook retained conversation history\n")
