"""Focused packaging checks and isolated native-install system smoke."""

from __future__ import annotations

import errno
import json
import os
import select
import shutil
import socket
import subprocess
import sys
import time
import zipfile
from contextlib import suppress
from pathlib import Path, PurePosixPath
from uuid import UUID, uuid4

import pytest
from apprc.definition.installation import EditableCheckout
from apprc.distribution import decode_native_binding, read_project_metadata
from apprc.distribution.runtime import materialize_project_snapshot
from apprc.distribution.runtime._process_waiter import _open_process_waiter
from apprc.user_files.installation.discovery import (
    inspect_installation,
    installation_directory,
)

from ltcook._runtime_client import RuntimeClientError, request_runtime_stop

ROOT = Path(__file__).resolve().parents[3]


def _wait_for_removal(authority: Path, app_id: str) -> None:
    """Wait for uninstall to retire the installation authority.

    :param authority: Isolated installation authority directory.
    :param app_id: Expected application identity.
    """
    deadline = time.monotonic() + 30
    while True:
        final = inspect_installation(authority, app_id=app_id)
        if final.status == "missing" or time.monotonic() >= deadline:
            break
        time.sleep(0.05)
    assert final.status == "missing", final.diagnostics


@pytest.mark.system
@pytest.mark.skipif(sys.platform != "linux", reason="Native setup smoke is Linux-only.")
def test_native_and_editable_uninstall_remove_selected_resources(
    tmp_path: Path,
) -> None:
    """Exercise default removal, config retention, and an unowned command collision."""
    setup = Path(
        os.environ.get(
            "LTCOOK_NATIVE_SETUP", str(ROOT / "dist/ltcook-setup-linux-x86_64")
        )
    )
    if not setup.is_file():
        pytest.skip("Build the Linux native setup before running this system smoke.")
    setup = setup.resolve(strict=True)
    home, command_bin = tmp_path / "home", tmp_path / "bin"
    home.mkdir()
    command_bin.mkdir()
    pi_auth = home / ".pi/agent/auth.json"
    pi_auth.parent.mkdir(parents=True)
    pi_auth.write_bytes(b'{"fixture":"retain shared Pi authentication"}\n')
    pi_auth_bytes = pi_auth.read_bytes()
    environment = os.environ.copy()
    for key in ("PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV", "UV_PROJECT_ENVIRONMENT"):
        environment.pop(key, None)
    for key in tuple(environment):
        if key.startswith(("LTCOOK_", "PASEO_", "PI_")):
            environment.pop(key)
    environment.update(
        HOME=str(home),
        USERPROFILE=str(home),
        XDG_DATA_HOME=str(home / "data"),
        XDG_CONFIG_HOME=str(home / "config"),
        XDG_CACHE_HOME=str(home / "cache"),
        XDG_STATE_HOME=str(home / "state"),
    )
    environment.update(
        PATH=f"{command_bin}{os.pathsep}{environment.get('PATH', '')}",
        LTCOOK_SERVICE_CONNECTION="direct",
        LTCOOK_BROWSER_ENABLED="false",
    )
    installed = subprocess.run(
        [
            str(setup),
            "--yes",
            "--skip-setup",
            "--command-directory",
            str(command_bin),
        ],
        cwd=tmp_path,
        env=environment,
        text=True,
        capture_output=True,
        check=False,
    )
    assert installed.returncode == 0, installed.stdout + installed.stderr
    metadata = read_project_metadata(ROOT)
    authority = installation_directory(
        metadata.identity.app_id, environment=environment
    )
    inspection = inspect_installation(authority, app_id=metadata.identity.app_id)
    assert inspection.status == "ready", inspection.diagnostics
    record = inspection.record
    assert record is not None
    assert record.schema_version == 3
    command = command_bin / metadata.identity.commands[0]
    assert command.is_file()
    managed_directories = (
        record.placement.config_dir,
        record.placement.appdata_dir,
        record.placement.cache_dir,
        record.placement.state_dir,
    )
    for directory in managed_directories:
        assert directory is not None and directory.is_dir()
    with socket.socket() as api, socket.socket() as paseo:
        for listener in (api, paseo):
            listener.bind(("127.0.0.1", 0))
        runtime_shell = dict(
            environment,
            LTCOOK_API_LISTEN=f"127.0.0.1:{api.getsockname()[1]}",
            LTCOOK_PASEO_LISTEN=f"127.0.0.1:{paseo.getsockname()[1]}",
        )
    instance_id = str(uuid4())
    started = subprocess.run(
        [
            "ltcook",
            "launch",
            "runtime",
            "--restart-instance-id",
            instance_id,
            "--restart-generation",
            str(record.generation_id),
            "--detach-runtime",
        ],
        cwd=tmp_path,
        env=runtime_shell,
        text=True,
        capture_output=True,
        check=False,
        timeout=120,
    )
    assert started.returncode == 0, started.stdout + started.stderr
    state_dir = record.placement.state_dir
    assert state_dir is not None
    owner = json.loads(
        (state_dir / ".ltcook-runtime/owner.json").read_text(encoding="utf-8")
    )["owner"]
    assert owner["instanceId"] == instance_id
    kind, descriptor = _open_process_waiter(owner["pid"], owner["processStart"])
    assert kind == "pidfd" and isinstance(descriptor, int)
    try:
        assert not select.select([descriptor], [], [], 0)[0]
        removed = subprocess.run(
            ["ltcook", "app", "uninstall", "--yes"],
            cwd=tmp_path,
            env=environment,
            text=True,
            capture_output=True,
            check=False,
            timeout=120,
        )
        assert removed.returncode == 0, removed.stdout + removed.stderr
        assert select.select([descriptor], [], [], 10)[0], (
            "Detached runtime still alive"
        )
    finally:
        if not select.select([descriptor], [], [], 0)[0]:
            with suppress(RuntimeClientError):
                request_runtime_stop(owner["environment"], instance_id)
        os.close(descriptor)
    _wait_for_removal(authority, metadata.identity.app_id)
    assert not command.exists()
    for directory in managed_directories:
        assert directory is not None and not directory.exists()
    assert pi_auth.read_bytes() == pi_auth_bytes

    uv = shutil.which("uv", path=environment["PATH"])
    assert uv is not None, "The editable system smoke requires uv on PATH."
    exported = tmp_path / "editable-checkout"
    snapshot = tmp_path / "editable-source.zip"
    with zipfile.ZipFile(setup) as product:
        binding = decode_native_binding(product.read("binding.json"))
        snapshot.write_bytes(product.read("project.zip"))
    materialize_project_snapshot(snapshot, exported, binding.source)
    checkout = exported.joinpath(*PurePosixPath(binding.source.project_path).parts)
    editable_environment = checkout / ".venv"
    editable_shell = dict(environment, UV_PROJECT_ENVIRONMENT=str(editable_environment))
    synchronized = subprocess.run(
        [uv, "sync", "--locked", "--no-dev", "--python", binding.selection.python],
        cwd=checkout,
        env=editable_shell,
        text=True,
        capture_output=True,
        check=False,
        timeout=600,
    )
    assert synchronized.returncode == 0, synchronized.stdout + synchronized.stderr
    editable_command = editable_environment / "bin/ltcook"
    assert editable_command.is_file()
    checkout_sentinel = checkout / "retained-checkout"
    checkout_sentinel.write_bytes(b"developer-owned checkout\n")
    environment_sentinel = editable_environment / "retained-environment"
    environment_sentinel.write_bytes(b"developer-owned environment\n")
    retained_files = {
        path: path.read_bytes()
        for path in (
            checkout_sentinel,
            environment_sentinel,
            checkout / "pyproject.toml",
            checkout / "uv.lock",
            editable_environment / "pyvenv.cfg",
            editable_command,
            pi_auth,
        )
    }
    install_arguments = [
        str(editable_command),
        "app",
        "install",
        "-e",
        "--yes",
        "--skip-setup",
        "--command-directory",
        str(command_bin),
    ]

    unowned_bytes = b"#!/bin/sh\nprintf '%s\\n' 'unowned command'\n"
    command.write_bytes(unowned_bytes)
    command.chmod(0o751)
    unowned_mode = command.stat().st_mode
    before_collision = inspect_installation(authority, app_id=metadata.identity.app_id)
    collision = subprocess.run(
        install_arguments,
        cwd=checkout,
        env=editable_shell,
        text=True,
        capture_output=True,
        check=False,
        timeout=120,
    )
    assert collision.returncode != 0, collision.stdout + collision.stderr
    assert not command.is_symlink()
    assert command.read_bytes() == unowned_bytes
    assert command.stat().st_mode == unowned_mode
    after_collision = inspect_installation(authority, app_id=metadata.identity.app_id)
    assert after_collision.status == before_collision.status == "missing"
    assert after_collision.revision == before_collision.revision
    for path, content in retained_files.items():
        assert path.read_bytes() == content
    command.unlink()

    registered = subprocess.run(
        install_arguments,
        cwd=checkout,
        env=editable_shell,
        text=True,
        capture_output=True,
        check=False,
        timeout=120,
    )
    assert registered.returncode == 0, registered.stdout + registered.stderr
    editable_inspection = inspect_installation(
        authority, app_id=metadata.identity.app_id
    )
    assert editable_inspection.status == "ready", editable_inspection.diagnostics
    editable_record = editable_inspection.record
    assert editable_record is not None
    assert isinstance(editable_record.active_runtime, EditableCheckout)
    assert editable_record.active_runtime.project == checkout.resolve()
    assert editable_record.active_runtime.environment == editable_environment.resolve()
    assert command.is_symlink()
    assert command.resolve(strict=True) == editable_command.resolve(strict=True)
    for path, content in retained_files.items():
        assert path.read_bytes() == content
    config_dir = editable_record.placement.config_dir
    assert config_dir is not None
    config_sentinel = config_dir / "retained-config"
    config_sentinel.write_bytes(b"saved LTCook settings\n")
    retained_files[config_sentinel] = config_sentinel.read_bytes()
    editable_data_directories = (
        editable_record.placement.appdata_dir,
        editable_record.placement.cache_dir,
        editable_record.placement.state_dir,
    )
    for directory in editable_data_directories:
        assert directory is not None and directory.is_dir()

    editable_removed = subprocess.run(
        ["ltcook", "app", "uninstall", "--yes", "--keep-config"],
        cwd=tmp_path,
        env=editable_shell,
        text=True,
        capture_output=True,
        check=False,
        timeout=120,
    )
    assert editable_removed.returncode == 0, (
        editable_removed.stdout + editable_removed.stderr
    )
    _wait_for_removal(authority, metadata.identity.app_id)
    assert not command.exists()
    assert not command.is_symlink()
    assert checkout.is_dir()
    assert editable_environment.is_dir()
    for path, content in retained_files.items():
        assert path.read_bytes() == content
    for directory in editable_data_directories:
        assert directory is not None and not directory.exists()
    surviving_environment = subprocess.run(
        [
            str(editable_environment / "bin/python"),
            "-I",
            "-c",
            (
                "import sys; from importlib.metadata import version; "
                "print(sys.prefix); print(version('ltcook'))"
            ),
        ],
        cwd=tmp_path,
        env=editable_shell,
        text=True,
        capture_output=True,
        check=False,
        timeout=30,
    )
    assert surviving_environment.returncode == 0, surviving_environment.stderr
    assert surviving_environment.stdout.splitlines() == [
        str(editable_environment.resolve()),
        binding.version,
    ]


@pytest.mark.system
@pytest.mark.skipif(sys.platform != "linux", reason="Native setup smoke is Linux-only.")
def test_native_reinstall_reopens_selected_conversation(tmp_path: Path) -> None:
    """Retain a real native chat and its worktree while replacing runtime authority."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    setup = Path(
        os.environ.get(
            "LTCOOK_NATIVE_SETUP", str(ROOT / "dist/ltcook-setup-linux-x86_64")
        )
    ).resolve()
    if not setup.is_file():
        pytest.skip("Build the Linux native setup before running this system smoke.")

    class ScriptedCompletion(BaseHTTPRequestHandler):
        def _json(self, body: dict[str, object]) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def do_GET(self) -> None:
            if self.path == "/api/version":
                self._json({"version": "fixture"})
            elif self.path == "/api/tags":
                self._json(
                    {
                        "models": [
                            {"name": "ltcook-bonsai-2-27b-ctx65536:latest"},
                            {"name": "retention-fixture"},
                        ]
                    }
                )
            else:
                self.send_error(404)

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            if self.path == "/api/show":
                self._json({"modelfile": "PARAMETER num_ctx 65536\n"})
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, reason in (
                (
                    {
                        "role": "assistant",
                        "content": "Scripted conversation retention response.",
                    },
                    None,
                ),
                ({}, "stop"),
            ):
                chunk = {
                    "id": "retention-fixture",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": "retention-fixture",
                    "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
                }
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")

        def log_message(self, _format: str, *args: object) -> None:
            pass

    home, commands = tmp_path / "home", tmp_path / "commands"
    home.mkdir()
    commands.mkdir()
    repository = tmp_path / "fixture-repo"
    repository.mkdir()
    environment = {
        key: value
        for key, value in os.environ.items()
        if key
        not in {
            "CODEX_HOME",
            "PYTHONPATH",
            "PYTHONHOME",
            "VIRTUAL_ENV",
            "UV_PROJECT_ENVIRONMENT",
        }
        and not key.startswith(("LTCOOK_", "PASEO_", "PI_", "OPENAI_", "ANTHROPIC_"))
    }
    environment.update(
        HOME=str(home),
        USERPROFILE=str(home),
        XDG_DATA_HOME=str(home / "data"),
        XDG_CONFIG_HOME=str(home / "config"),
        XDG_CACHE_HOME=str(home / "cache"),
        XDG_STATE_HOME=str(home / "state"),
        PATH=str(commands) + os.pathsep + environment.get("PATH", ""),
        LTCOOK_SERVICE_CONNECTION="direct",
        LTCOOK_BROWSER_ENABLED="false",
        LTCOOK_MODEL_LOCAL_CPU="retention-fixture",
        LTCOOK_MODEL_TINY_LOCAL="retention-fixture",
        PI_OFFLINE="1",
    )

    def run(*args: str, cwd: Path = tmp_path, timeout: int = 120) -> str:
        result = subprocess.run(
            args,
            cwd=cwd,
            env=environment,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        assert result.returncode == 0, result.stdout + result.stderr
        return result.stdout

    run("git", "init", "-b", "main", cwd=repository)
    (repository / "README.md").write_text("Local retention fixture\n")
    run("git", "add", "README.md", cwd=repository)
    run(
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "Fixture",
        cwd=repository,
    )
    authority = installation_directory("ltcook", environment=environment)
    install = (
        str(setup),
        "--yes",
        "--skip-setup",
        "--command-directory",
        str(commands),
    )

    def start(generation: UUID) -> None:
        with socket.socket() as api, socket.socket() as paseo:
            for listener in (api, paseo):
                listener.bind(("127.0.0.1", 0))
            environment.update(
                LTCOOK_API_LISTEN=f"127.0.0.1:{api.getsockname()[1]}",
                LTCOOK_PASEO_LISTEN=f"127.0.0.1:{paseo.getsockname()[1]}",
            )
        run(
            "ltcook",
            "launch",
            "runtime",
            "--restart-instance-id",
            str(uuid4()),
            "--restart-generation",
            str(generation),
            "--detach-runtime",
        )

    bun = shutil.which(os.environ.get("BUN", "bun"), path=environment["PATH"])
    assert bun, "Bun is required for the native Paseo system fixture."
    client = (bun, "tests/runtime/system/conversation-retention.ts")
    try:
        scripted_provider = ThreadingHTTPServer(
            ("127.0.0.1", 11434), ScriptedCompletion
        )
    except OSError as error:
        if error.errno == errno.EADDRINUSE:
            pytest.skip(
                "Run the native retention test with an isolated Ollama loopback port."
            )
        raise
    with scripted_provider as provider:
        environment["LTCOOK_OLLAMA_ENDPOINT"] = (
            f"http://127.0.0.1:{provider.server_port}"
        )
        serving = Thread(target=provider.serve_forever)
        serving.start()
        try:
            run(*install, timeout=600)
            previous = inspect_installation(authority, app_id="ltcook").require_usable()
            assert (
                previous
                and previous.placement.appdata_dir
                and previous.placement.state_dir
            )
            deployment = previous.placement.appdata_dir / "deployment"
            pi_home = deployment / "pi"
            start(previous.generation_id)
            try:
                created = json.loads(
                    run(
                        *client,
                        "create",
                        environment["LTCOOK_PASEO_LISTEN"],
                        str(repository),
                        str(pi_home),
                        cwd=ROOT,
                    )
                )
            finally:
                run("ltcook", "stop")
            worktree = Path(created["directory"])
            broken = deployment / "paseo/agents/unreadable-fixture.json"
            broken.write_bytes(b"malformed retained agent")
            removed_runtime = (
                previous.placement.state_dir / ".ltcook-runtime/owner.json"
            )
            preview = json.loads(
                run(
                    "ltcook",
                    "app",
                    "uninstall",
                    "--dry-run",
                    "--json",
                    "--keep",
                    "conversations",
                )
            )
            assert str(worktree) in {target["path"] for target in preview["preserved"]}
            run("ltcook", "app", "uninstall", "--yes", "--keep", "conversations")
            _wait_for_removal(authority, "ltcook")
            assert not removed_runtime.exists()
            assert not (deployment / "runtime.json").exists()
            assert broken.read_bytes() == b"malformed retained agent"
            assert (
                worktree / "uncommitted.txt"
            ).read_text() == "Keep working copy changes.\n"
            for record in (deployment / "paseo/agents").rglob("*.json"):
                assert b"old-fixture-launch-token" not in record.read_bytes()

            run(*install, timeout=600)
            current = inspect_installation(authority, app_id="ltcook").require_usable()
            assert current and current.generation_id != previous.generation_id
            assert json.loads(removed_runtime.read_text()) == {
                "generation": str(current.generation_id),
                "owner": None,
            }
            start(current.generation_id)
            try:
                run(
                    *client,
                    "reopen",
                    environment["LTCOOK_PASEO_LISTEN"],
                    str(repository),
                    str(pi_home),
                    created["agentId"],
                    cwd=ROOT,
                )
                (quarantined,) = broken.parent.glob(broken.name + ".unreadable-*")
                assert quarantined.read_bytes() == b"malformed retained agent"
            finally:
                run("ltcook", "stop")
        finally:
            provider.shutdown()
            serving.join()
