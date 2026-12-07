"""Application-specific setup, maintenance, and uninstall ownership actions."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import tempfile
from collections.abc import Callable, Mapping
from importlib import resources
from pathlib import Path
from typing import TYPE_CHECKING

from apprc.definition.installation import OperationContext
from apprc.definition.maintenance import (
    AppDataOperations,
    CacheOperations,
    MaintenanceHandlers,
    RemovalOperation,
    RemovalPlan,
    RemovalResult,
    StateOperations,
)
from apprc.definition.paths import ResourceKind
from filelock import FileLock

from ltcook._runtime_lifecycle import (
    initialize_runtime_ownership,
    quiesce_uninstall_runtime,
)

from ._common import SetupError, extract_archive, no_links, run

if TYPE_CHECKING:
    from ltcook.config.sections.runtime import RuntimeSettings


def _installation_runtime_settings(
    context: OperationContext, environment: dict[str, str]
) -> RuntimeSettings:
    """Resolve global settings at the placement authorized for this install."""
    from apprc import ResolveOptions

    from ltcook.config.app import APP_RC
    from ltcook.config.sections.runtime import RuntimeSettings

    # > Validate the pending operation and keep its captured paths for config resolution.
    paths = APP_RC.maintain(environment=environment, context=context).app_paths
    manager = APP_RC._manage_with_paths(ResolveOptions(), environment, paths)
    return manager.inspect(include_workspace=False).resolved.build(RuntimeSettings)


def initialize(context: OperationContext) -> None:
    """Provision the bundled runtime inside the SDK's pending installation.

    :param context: Pending operation with SDK-initialized resource placement.
    :return: None.
    """
    from ltcook.config.local_inference import resolve_local_inference

    from .prepare_ollama import prepare_ollama
    from .prepare_runtime import prepare_runtime
    from .prepare_services import prepare_services

    appdata = context.placement.appdata_dir
    if appdata is None:
        raise SetupError("LTCook AppRC appdata path is required for setup.")
    if context.placement.state_dir is not None:
        initialize_runtime_ownership(context)
    environment = dict(os.environ)
    settings = _installation_runtime_settings(context, environment)
    policy = resolve_local_inference(settings, environment)
    environment["LTCOOK_COLGREP_MODE"] = settings.colgrep_mode
    environment["LTCOOK_OLLAMA_ENDPOINT"] = settings.ollama_endpoint
    payload = resources.files("ltcook_distr").joinpath("bundle.zip")
    with (
        resources.as_file(payload) as archive,
        tempfile.TemporaryDirectory(prefix="ltcook-bundle-") as temporary,
    ):
        bundle = Path(temporary)
        extract_archive(archive, bundle)
        prepare_runtime(bundle, appdata, environment=environment)
    prepare_services(appdata, environment=environment)
    if policy.enabled:
        prepare_ollama(appdata, environment=environment)


def cleanup(context: OperationContext) -> None:
    """Quiesce the recorded runtime and Compose project before data removal.

    :param context: Saved operation authority and recorded resource placement.
    :return: None. AppRC owns filesystem removal after this callback succeeds.
    """
    if context.placement.state_dir is not None:
        quiesce_uninstall_runtime(context)
    appdata = context.placement.appdata_dir
    if appdata is not None:
        _stop_owned_services(appdata / "deployment")
    from .conversation_retention import prepare_retained_conversations

    prepare_retained_conversations(context)


def ensure_service_secrets(environment: Mapping[str, str]) -> None:
    """Create missing service secrets through registered AppRC secret fields.

    :param environment: Original shell environment for a post-Ready start.
    :return: None.
    """
    try:
        from ltcook.config.app import APP_RC
        from ltcook.config.bundle import LtcookConfig
    except ImportError as exc:
        raise SetupError(
            "LTCook AppRC settings are unavailable for secret setup."
        ) from exc
    manager = APP_RC.manage(environment=dict(environment))
    manager.setup()
    config_dir = manager.paths.require("config")
    lock_path = config_dir.with_name(f".{config_dir.name}.ltcook-secrets.lock")
    no_links(lock_path)
    # > Hold the read-and-create sequence together across simultaneous starts.
    # > AppRC still validates and locks each individual configuration edit.
    with FileLock(lock_path, timeout=10):
        configuration = manager.inspect(include_workspace=False).resolved.build(
            LtcookConfig
        )
        secret_fields = (
            (configuration.runtime.api_token, "LTCOOK_API_TOKEN"),
            (configuration.crawl4ai.api_token, "CRAWL4AI_API_TOKEN"),
            (configuration.searxng.secret, "SEARXNG_SECRET"),
        )
        for existing, reference in secret_fields:
            if existing:
                continue
            plan = manager.plan_update(
                reference, secrets.token_urlsafe(48), scope="user"
            )
            manager.apply_edit(plan)


def _stop_owned_services(deployment: Path) -> None:
    """Stop only the recorded local LTCook Compose project before explicit purge."""
    receipt_path = deployment / "services.json"
    if not receipt_path.is_file():
        return
    no_links(receipt_path)
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise SetupError(
            "Cannot safely purge services with an invalid LTCook receipt."
        ) from exc
    if not isinstance(receipt, dict) or receipt.get("connection") != "local":
        return
    podman = Path(receipt.get("podman_executable", ""))
    provider = Path(receipt.get("compose_provider", ""))
    compose_file = Path(receipt.get("compose_file", ""))
    project_marker = deployment / ".ltcook-compose-project"
    no_links(project_marker)
    try:
        expected_project = project_marker.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise SetupError(
            "Cannot safely purge services without their LTCook project identity."
        ) from exc
    no_links(compose_file)
    expected_compose = deployment / "app" / "containers" / "compose.yaml"
    if (
        receipt.get("schema") != 1
        or re.fullmatch(r"ltcook-[0-9a-f]{12}", expected_project) is None
        or receipt.get("compose_project") != expected_project
        or not podman.is_absolute()
        or not provider.is_absolute()
        or compose_file.resolve() != expected_compose.resolve()
        or not podman.is_file()
        or not provider.is_file()
        or not compose_file.is_file()
    ):
        raise SetupError(
            "Refusing to remove services outside the recorded LTCook project."
        )
    environment = dict(os.environ)
    # > Compose parses required values even for down, which never starts services.
    # > Use disposable subprocess-only values so cleanup needs no business config.
    environment["CRAWL4AI_API_TOKEN"] = secrets.token_urlsafe(48)
    environment["SEARXNG_SECRET"] = secrets.token_urlsafe(48)
    environment["PODMAN_COMPOSE_PROVIDER"] = str(provider)
    run(
        [
            str(podman),
            "compose",
            "--project-name",
            expected_project,
            "-f",
            str(compose_file),
            "down",
            "--remove-orphans",
        ],
        environment=environment,
        cwd=compose_file.parent,
    )


def _operation(
    category: ResourceKind,
    target_for: Callable[[Path], tuple[Path, ...]],
) -> RemovalOperation:
    """Create exact-root maintenance operations with preview freshness checks."""

    def plan(root: Path) -> RemovalPlan:
        base = root.resolve(strict=True)
        targets = tuple(path for path in target_for(root) if path.exists())
        for path in targets:
            no_links(path)
            if not path.resolve().is_relative_to(base):
                raise SetupError("Maintenance target escapes its LTCook resource root.")
        digest = hashlib.sha256()
        for path in targets:
            digest.update(str(path.relative_to(base)).encode())
            if path.is_file():
                digest.update(path.read_bytes())
            else:
                for child in sorted(path.rglob("*")):
                    digest.update(str(child.relative_to(path)).encode())
                    if child.is_symlink():
                        digest.update(os.readlink(child).encode())
                    elif child.is_file():
                        digest.update(child.read_bytes())
        return RemovalPlan(category, base, targets, digest.hexdigest())

    def apply(operation: RemovalPlan) -> RemovalResult:
        current = plan(operation.root)
        if (
            current.revision != operation.revision
            or current.targets != operation.targets
        ):
            raise SetupError("Maintenance targets changed after preview.")
        removed: list[Path] = []
        for target in operation.targets:
            if category == "appdata" and target.name == "deployment":
                _stop_owned_services(target)
            no_links(target)
            if target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink()
            removed.append(target)
        return RemovalResult(tuple(removed))

    return RemovalOperation(plan=plan, apply=apply)


def maintenance_handlers() -> MaintenanceHandlers:
    """Expose only the deployment, caches, and logs owned by LTCook."""

    def appdata_targets(root: Path) -> tuple[Path, ...]:
        return (root / "deployment",)

    def cache_targets(root: Path) -> tuple[Path, ...]:
        return (root / "ltcook", root / "projects")

    def state_targets(root: Path) -> tuple[Path, ...]:
        return (root / "logs", root / "ltcook", root / "runtime")

    def info(root: Path) -> Mapping[str, object]:
        return {"ltcook_deployment_exists": (root / "deployment").is_dir()}

    return MaintenanceHandlers(
        appdata=AppDataOperations(
            info=info, purge=_operation("appdata", appdata_targets)
        ),
        cache=CacheOperations(
            info=info,
            clear=_operation("cache", cache_targets),
            purge=_operation("cache", cache_targets),
        ),
        state=StateOperations(
            info=info,
            reset=_operation("state", state_targets),
            purge=_operation("state", state_targets),
        ),
    )
