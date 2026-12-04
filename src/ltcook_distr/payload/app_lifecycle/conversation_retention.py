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
from apprc.user_files.installation.inventory import tree_revision
from apprc.user_files.installation.planning import retains_path
from apprc.user_files.installation.validation import validate_snapshot


def _agent_records(home: Path, *, include_unreadable: bool = False) -> tuple[Path, ...]:
    """Find Paseo records one project directory deep without traversing links."""
    agents = home / "agents"
    assert_no_links(agents)
    if not agents.is_dir():
        return ()
    records: list[Path] = []
    directories = [agents]
    for child in sorted(agents.iterdir()):
        if not child.is_symlink() and child.is_dir():
            assert_no_links(child)
            directories.append(child)
    for directory in directories:
        for path in sorted(directory.iterdir()):
            if path.is_symlink() or not path.is_file():
                continue
            if path.suffix == ".json" or (
                include_unreadable and ".json.unreadable-" in path.name
            ):
                assert_no_links(path)
                records.append(path)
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


def _managed_pi_sessions(
    deployment: Path, configured_home: Path | None
) -> tuple[Path, ...]:
    """Find Pi's global and workspace-scoped native transcript directories."""
    candidates = [deployment / "pi" / "sessions"]
    if configured_home is not None:
        candidates.append(configured_home / "sessions")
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


def _managed_home(path: Path, deployment: Path) -> bool:
    """Check the native home's lexical location before inspecting its contents."""
    return (
        path.is_absolute()
        and ".." not in path.parts
        and path.is_relative_to(deployment)
        and not path.is_relative_to(deployment / "app")
    )


def _configured_native_homes(
    inspection: InstallationInspection, deployment: Path
) -> tuple[Path | None, Path | None]:
    """Resolve effective home settings through the same configuration as launch."""
    from ltcook._runtime_lifecycle import INSTALLATION_DIR
    from ltcook.launch import resolve_launch

    environment = resolve_launch().environment
    if (
        Path(environment[INSTALLATION_DIR]) != inspection.directory
        or Path(environment["LTCOOK_DEPLOYMENT_DIR"]) != deployment
    ):
        return None, None
    paseo = Path(environment["PASEO_HOME"])
    pi = Path(environment["PI_CODING_AGENT_DIR"])
    return (
        paseo if paseo != deployment and _managed_home(paseo, deployment) else None,
        pi if _managed_home(pi, deployment) else None,
    )


def _conversation_paths(
    deployment: Path, homes: tuple[Path, ...], pi_home: Path | None = None
) -> tuple[Path, ...]:
    """Locate native history and its dependencies in the verified deployment."""
    paths = list(_managed_pi_sessions(deployment, pi_home))
    metadata: list[Path] = []
    has_history = bool(paths)
    for home in homes:
        stored = _agent_records(home, include_unreadable=True)
        agents = tuple(path for path in stored if path.suffix == ".json")
        if stored:
            has_history = True
        if agents:
            paths.extend(_native_handles(deployment, agents))
            paths.extend(_worktrees(home, agents))
        if (home / "agents").is_dir():
            metadata.append(home / "agents")
        for path in (
            home / "server-id",
            home / "projects" / "projects.json",
            home / "projects" / "workspaces.json",
        ):
            assert_no_links(path)
            if path.is_file():
                metadata.append(path)
            if path.suffix == ".json" and path.parent.is_dir():
                for archived in sorted(path.parent.glob(path.name + ".unreadable-*")):
                    assert_no_links(archived)
                    if archived.is_file():
                        metadata.append(archived)
                        has_history = True
    if not has_history:
        return ()
    return tuple(dict.fromkeys((deployment / ".ltcook-owned", *metadata, *paths)))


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
    paseo, pi = _configured_native_homes(inspection, deployment)
    default_home = deployment / "paseo"
    homes = (default_home,)
    if paseo is not None and paseo != default_home:
        homes = (default_home, paseo)
    paths = _conversation_paths(deployment, homes, pi)
    if not paths:
        return ()
    return (
        RetentionChoice(
            "conversations",
            "Keep conversations and their referenced managed Paseo worktrees?",
            paths,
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
    deployment = appdata / "deployment"
    retained = operation.inventory.retained
    # > Known metadata paths identify a retained home without rereading settings.
    homes = {deployment / "paseo"}
    for item in retained:
        if item.kind != "file":
            continue
        home = item.path.parent
        if home.name == "projects" and item.path.name in {
            "projects.json",
            "workspaces.json",
        }:
            home = home.parent
        elif item.path.name != "server-id":
            continue
        if home != deployment and _managed_home(home, deployment):
            homes.add(home)
    payload = tuple(item for item in retained if item.kind != "directory")
    for path in _conversation_paths(deployment, tuple(sorted(homes))):
        if not retains_path(payload, path):
            raise InstallationError(
                f"Conversation data changed after the uninstall preview: {path}"
            )
    agent_trees = tuple(
        item
        for item in payload
        if item.kind == "tree"
        and item.path.name == "agents"
        and item.path.parent in homes
    )
    for item in agent_trees:
        if tree_revision(item.path) != item.revision:
            raise InstallationError(
                f"Conversation data changed after the uninstall preview: {item.path}"
            )
    for item in agent_trees:
        _prepare_agent_records(item.path.parent)


def _prepare_agent_records(home: Path) -> None:
    """Drop old launch settings and mark the retained native agent tree."""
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
