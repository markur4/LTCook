"""Bind runtime ownership and actual process exit to the AppRC installation."""

from __future__ import annotations

import ctypes
import json
import os
import select
import subprocess
import sys
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from uuid import UUID

from apprc.definition.installation import (
    InstallationError,
    InstallationInspection,
    InstallationPlacement,
    InstallationRecord,
    InstallationSnapshot,
    OperationContext,
)
from apprc.distribution.runtime._process_waiter import (
    _open_process_waiter,
    _windows_api,
    process_start_token,
)
from apprc.user_files.app_home.locations import assert_no_links, write_text_atomic
from apprc.user_files.app_home.permissions import create_private_directory_if_missing
from apprc.user_files.env_files.secrets import inspect_secret_file
from apprc.user_files.installation.coordination import installation_lock
from apprc.user_files.installation.discovery import inspect_installation
from apprc.user_files.installation.validation import validate_snapshot

from ltcook._runtime_client import (
    RuntimeClientError,
    RuntimeStatus,
    _probe_pinned,
    request_runtime_stop,
    runtime_api_url,
)

INSTALLATION_DIR = "LTCOOK_INTERNAL_INSTALLATION_DIR"
INSTALLATION_GENERATION = "LTCOOK_INTERNAL_INSTALLATION_GENERATION"
LIFECYCLE_PYTHON = "LTCOOK_INTERNAL_LIFECYCLE_PYTHON"
_STOP_TIMEOUT = 30
_CONTROL_KEYS = (
    "LTCOOK_API_LISTEN",
    "LTCOOK_API_TOKEN",
    "LTCOOK_DEPLOYMENT_DIR",
    "LTCOOK_DATABASE",
)
_NO_AUTHORITY = (
    "A Ready LTCook installation or usable replacement or repair "
    "of the same generation is required."
)


@dataclass(frozen=True)
class RuntimeOwner:
    """The process that passed the installation admission gate."""

    pid: int
    process_start: str
    boot_id: UUID | None
    instance_id: UUID
    environment: Mapping[str, str] = field(repr=False)


def stamp_runtime_installation(
    environment: dict[str, str], snapshot: InstallationSnapshot
) -> None:
    """Replace inherited lifecycle values with the resolved AppRC authority."""
    environment[INSTALLATION_DIR] = str(snapshot.directory)
    environment.pop(INSTALLATION_GENERATION, None)
    environment[LIFECYCLE_PYTHON] = sys.executable
    if snapshot.generation_id is not None:
        environment[INSTALLATION_GENERATION] = str(snapshot.generation_id)


def _inspect(directory: Path) -> InstallationInspection:
    return inspect_installation(directory, app_id="ltcook")


def _admitted_record(
    inspection: InstallationInspection, generation: str | None
) -> InstallationRecord:
    try:
        record = inspection.require_usable()
    except InstallationError as error:
        raise RuntimeClientError(_NO_AUTHORITY) from error
    if (
        record is None
        or record.active_runtime is None
        or str(record.generation_id) != generation
    ):
        raise RuntimeClientError(_NO_AUTHORITY)
    return record


@contextmanager
def runtime_start_admission(
    environment: Mapping[str, str], *, allow_uninstalled: bool = False
) -> Iterator[tuple[UUID, InstallationPlacement] | None]:
    """Hold AppRC's start fence while performing a runtime lifecycle mutation.

    The spawned process rechecks the same generation before it opens any
    managed state. An unregistered development invocation requires a missing
    authority. A usable active runtime can recover an interrupted replacement
    or repair. A pending uninstall or retired generation fences every write.
    """
    directory = Path(environment.get(INSTALLATION_DIR, ""))
    generation = environment.get(INSTALLATION_GENERATION)
    if not directory.is_absolute():
        raise RuntimeClientError(_NO_AUTHORITY)
    inspection = _inspect(directory)
    if allow_uninstalled and generation is None and inspection.status == "missing":
        yield None
        return
    _admitted_record(inspection, generation)
    with installation_lock(directory):
        record = _admitted_record(_inspect(directory), generation)
        yield record.generation_id, record.placement


def _owner_file(placement: InstallationPlacement) -> Path:
    if placement.state_dir is None:
        raise RuntimeClientError("LTCook has no saved runtime ownership placement.")
    return placement.state_dir / ".ltcook-runtime" / "owner.json"


def _boot_id() -> UUID | None:
    # Linux process start ticks reset on reboot, unlike Windows creation FILETIME.
    if sys.platform.startswith("linux"):
        return UUID(Path("/proc/sys/kernel/random/boot_id").read_text().strip())
    return None


def _process_platform() -> str:
    if os.name == "nt":
        return "windows"
    return "linux" if sys.platform.startswith("linux") else sys.platform


def _read_owner(path: Path) -> tuple[UUID, RuntimeOwner | None] | None:
    assert_no_links(path)
    if not path.exists():
        return None
    if not inspect_secret_file(path).available:
        raise RuntimeClientError("LTCook runtime ownership is not private.")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or set(raw) != {"generation", "owner"}:
            raise ValueError
        generation = UUID(raw["generation"])
        owner = raw["owner"]
        if owner is None:
            return generation, None
        if not isinstance(owner, dict) or set(owner) != {
            "pid",
            "processStart",
            "bootId",
            "instanceId",
            "environment",
        }:
            raise ValueError
        pid = owner["pid"]
        start = owner["processStart"]
        platform, saved_pid, identity = start.split(":", 2)
        boot = owner["bootId"]
        if (
            type(pid) is not int
            or not 1 <= pid <= 2**31 - 1
            or platform not in {"windows", "linux", "darwin"}
            or saved_pid != str(pid)
            or not identity
            or ((platform == "linux") != (boot is not None))
        ):
            raise ValueError
        return generation, RuntimeOwner(
            pid,
            start,
            UUID(boot) if boot is not None else None,
            UUID(owner["instanceId"]),
            _control_environment(owner["environment"]),
        )
    except (AttributeError, KeyError, TypeError, ValueError):
        raise RuntimeClientError(
            "LTCook runtime ownership record is invalid."
        ) from None


def _control_environment(environment: Mapping[str, str]) -> dict[str, str]:
    control = {key: environment[key] for key in _CONTROL_KEYS}
    if not all(isinstance(value, str) and value for value in control.values()):
        raise ValueError("Missing runtime control coordinates.")
    runtime_api_url(control["LTCOOK_API_LISTEN"])
    deployment = Path(control["LTCOOK_DEPLOYMENT_DIR"])
    database = control["LTCOOK_DATABASE"]
    control["LTCOOK_DEPLOYMENT_DIR"] = str(deployment.resolve())
    if database != ":memory:":
        control["LTCOOK_DATABASE"] = str(Path(database).resolve())
    return control


def _write_owner(path: Path, generation: UUID, owner: RuntimeOwner | None) -> None:
    assert_no_links(path)
    create_private_directory_if_missing(path.parent)
    write_text_atomic(
        path,
        json.dumps(
            {
                "generation": str(generation),
                "owner": None
                if owner is None
                else {
                    "pid": owner.pid,
                    "processStart": owner.process_start,
                    "bootId": str(owner.boot_id) if owner.boot_id is not None else None,
                    "instanceId": str(owner.instance_id),
                    "environment": owner.environment,
                },
            },
            separators=(",", ":"),
        ),
        private=True,
    )


def _operation(context: OperationContext) -> str:
    inspection = _inspect(context.directory)
    validate_snapshot(inspection.snapshot, app_id="ltcook", context=context)
    assert inspection.record is not None and inspection.record.operation is not None
    return inspection.record.operation.kind


@contextmanager
def _process_exit(owner: RuntimeOwner) -> Iterator[Callable[[float], bool]]:
    """Pin AppRC's OS process handle and offer a bounded exit wait."""
    if owner.process_start.partition(":")[0] != _process_platform():
        raise RuntimeClientError("Cannot verify the recorded runtime on this platform.")
    if owner.boot_id != _boot_id():
        if sys.platform.startswith("linux") and owner.boot_id is not None:
            yield lambda _timeout: True
            return
        raise RuntimeClientError("Cannot verify the recorded runtime on this platform.")
    try:
        kind, handle = _open_process_waiter(owner.pid, owner.process_start)
    except subprocess.CalledProcessError:
        if sys.platform != "darwin":
            raise
        try:
            os.kill(owner.pid, 0)
        except ProcessLookupError:
            kind, handle = "already-exited", None
        else:
            raise
    if kind == "already-exited":
        yield lambda _timeout: True
    elif kind == "pidfd" and isinstance(handle, int):
        try:
            yield lambda timeout: bool(select.select([handle], [], [], timeout)[0])
        finally:
            os.close(handle)
    elif kind == "windows":
        kernel, _ = _windows_api()

        def wait(timeout: float) -> bool:
            result = kernel.WaitForSingleObject(handle, int(timeout * 1000))
            if result == 0:
                return True
            if result == 258:
                return False
            raise OSError(
                ctypes.get_last_error(),  # pyright: ignore[reportAttributeAccessIssue]
                "Unable to verify runtime process exit.",
            )

        try:
            yield wait
        finally:
            kernel.CloseHandle(handle)
    elif (
        kind == "kqueue"
        and sys.platform == "darwin"
        and isinstance(handle, select.kqueue)
    ):
        try:
            yield lambda timeout: bool(handle.control(None, 1, timeout))
        finally:
            handle.close()
    else:
        raise RuntimeClientError(
            "AppRC returned an unsupported runtime process handle."
        )


def initialize_runtime_ownership(context: OperationContext) -> None:
    """Record fresh idle ownership inside AppRC's initialization transaction."""
    if _operation(context) not in {"install", "replace", "repair"}:
        raise RuntimeClientError("Runtime ownership requires a pending installation.")
    path = _owner_file(context.placement)
    saved = _read_owner(path)
    if saved is None and _legacy_runtime_evidence(context.placement):
        raise RuntimeClientError(
            "LTCook runtime ownership is unavailable. Stop and uninstall the previous "
            "installation using its original launcher."
        )
    if saved is not None:
        _, owner = saved
        if owner is not None:
            with _process_exit(owner) as exited:
                if not exited(0):
                    raise RuntimeClientError(
                        "Stop the current LTCook runtime before installing."
                    )
    _write_owner(path, context.generation_id, None)


def register_runtime_owner(
    environment: Mapping[str, str],
    *,
    pid: int,
    instance_id: UUID,
    allow_uninstalled: bool = False,
) -> bool:
    """Record a child before it opens mutable state, or identify a competing owner."""
    with runtime_start_admission(
        environment, allow_uninstalled=allow_uninstalled
    ) as admission:
        if admission is None:
            return True
        generation, placement = admission
        path = _owner_file(placement)
        saved = _read_owner(path)
        if saved is not None and saved[0] != generation:
            raise RuntimeClientError("LTCook runtime ownership generation is stale.")
        candidate = RuntimeOwner(
            pid,
            process_start_token(pid),
            _boot_id(),
            instance_id,
            _control_environment(environment),
        )
        previous = saved[1] if saved else None
        if previous is not None and not (
            previous.pid == candidate.pid
            and previous.process_start == candidate.process_start
            and previous.boot_id == candidate.boot_id
        ):
            with _process_exit(previous) as exited:
                if not exited(0):
                    if previous.environment != candidate.environment:
                        raise RuntimeClientError(
                            "A different runtime owns this installation."
                        )
                    return False
        _write_owner(path, generation, candidate)
        return True


def wait_for_recorded_runtime_exit(
    environment: Mapping[str, str], instance_id: str
) -> bool:
    """Wait for a tracked runtime during an ordinary stop or restart."""
    directory = environment.get(INSTALLATION_DIR)
    if not directory:
        return False
    inspection = _inspect(Path(directory))
    record = inspection.record
    if record is None or str(record.generation_id) != environment.get(
        INSTALLATION_GENERATION
    ):
        return False
    saved = _read_owner(_owner_file(record.placement))
    owner = saved[1] if saved and saved[0] == record.generation_id else None
    if owner is None or str(owner.instance_id) != instance_id:
        return False
    with _process_exit(owner) as exited:
        if not exited(_STOP_TIMEOUT):
            raise RuntimeClientError(
                "Timed out waiting for the targeted runtime process to exit."
            )
    return True


def _legacy_runtime_evidence(placement: InstallationPlacement) -> bool:
    paths = []
    if placement.appdata_dir is not None:
        paths.append(placement.appdata_dir / "deployment" / "runtime.json")
    if placement.state_dir is not None:
        paths.append(placement.state_dir / "runtime")
    for path in paths:
        assert_no_links(path)
        if path.exists():
            return True
    return False


def quiesce_uninstall_runtime(context: OperationContext) -> None:
    """Stop and wait for the exact runtime while AppRC keeps starts fenced."""
    if _operation(context) != "uninstall":
        raise RuntimeClientError(
            "Runtime cleanup requires pending uninstall authority."
        )
    saved = _read_owner(_owner_file(context.placement))
    if saved is None:
        # A legacy deployment can lack a receipt even while its process owns state.
        if _legacy_runtime_evidence(context.placement):
            raise RuntimeClientError(
                "LTCook runtime ownership is unavailable. Stop the previous installation "
                "and uninstall it using its original launcher."
            )
        return
    generation, owner = saved
    if generation != context.generation_id:
        raise RuntimeClientError("LTCook runtime ownership generation is stale.")
    if owner is None:
        return
    deadline = time.monotonic() + _STOP_TIMEOUT
    with _process_exit(owner) as exited:
        while not exited(0):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeClientError(
                    "Timed out waiting for the LTCook runtime process to exit."
                )
            status = _probe_pinned(owner.environment, str(owner.instance_id))
            if isinstance(status, RuntimeStatus):
                if status.instance_id != str(owner.instance_id):
                    raise RuntimeClientError(
                        "The recorded LTCook runtime listener changed."
                    )
                try:
                    request_runtime_stop(owner.environment, status.instance_id)
                except RuntimeClientError:
                    if exited(0):
                        return
                    raise
                if exited(max(0, deadline - time.monotonic())):
                    return
                raise RuntimeClientError(
                    "Timed out waiting for the LTCook runtime process to exit."
                )
            if exited(min(remaining, 0.2)):
                return


if __name__ == "__main__":
    try:
        admitted = register_runtime_owner(
            os.environ,
            pid=int(sys.argv[1]),
            instance_id=UUID(sys.argv[2]),
            allow_uninstalled=sys.argv[3:] == ["--development"],
        )
    except (IndexError, KeyError, OSError, ValueError):
        sys.exit("LTCook runtime ownership could not be established for startup.")
    sys.exit(0 if admitted else 75)
