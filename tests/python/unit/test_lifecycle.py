"""Fast isolated tests for prerequisite planning and LTCook path ownership."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tarfile
import zipfile
from dataclasses import replace
from pathlib import Path
from typing import Literal
from uuid import uuid4

import pytest
from apprc.definition.installation import (
    EditableCheckout,
    InstallationIdentity,
    InstallationOperation,
    InstallationPlacement,
    InstallationRecord,
    InstallationTarget,
    OperationContext,
    ProjectSnapshot,
    RuntimeSelection,
    RuntimeSlot,
)
from apprc.definition.paths import Layout
from apprc.user_files.installation.coordination import installation_lock, write_record
from apprc.user_files.installation.discovery import inspect_installation

from ltcook_distr.payload.app_lifecycle import _colgrep, prepare_runtime
from ltcook_distr.payload.app_lifecycle._build import (
    BUILD_MANIFEST,
    packaged_build,
    source_build,
)
from ltcook_distr.payload.app_lifecycle._common import (
    SetupError,
    extract_archive,
    owned_directory,
    safe_member,
)
from ltcook_distr.payload.app_lifecycle.prepare_runtime import (
    _node_asset,
    installed_runtime_record,
)
from ltcook_distr.payload.app_lifecycle.prepare_services import (
    _provider,
    prepare_services,
)


def test_node_download_uses_selected_version_and_official_platform_name() -> None:
    version = (
        (Path(__file__).resolve().parents[3] / ".node-version")
        .read_text(encoding="utf-8")
        .strip()
    )
    url, archive, suffix = _node_asset(version, "Linux", "x86_64")
    expected_url = (
        f"https://nodejs.org/dist/v{version}/node-v{version}-linux-x64.tar.gz"
    )
    assert url == expected_url
    assert archive == f"node-v{version}-linux-x64"
    assert suffix == ".tar.gz"


def test_node_download_rejects_unsupported_platform() -> None:
    with pytest.raises(SetupError, match="No official Node"):
        version = (
            (Path(__file__).resolve().parents[3] / ".node-version")
            .read_text(encoding="utf-8")
            .strip()
        )
        _node_asset(version, "Plan9", "unknown")


def test_owned_deployment_refuses_nonempty_unmarked_directory(tmp_path: Path) -> None:
    deployment = tmp_path / "deployment"
    deployment.mkdir()
    (deployment / "unrelated").write_text("keep")
    with pytest.raises(SetupError, match="nonempty unowned"):
        owned_directory(deployment)
    assert (deployment / "unrelated").read_text() == "keep"


def test_owned_deployment_is_repeatable_only_with_ltcook_marker(tmp_path: Path) -> None:
    deployment = owned_directory(tmp_path / "deployment")
    assert owned_directory(deployment) == deployment
    assert (deployment / ".ltcook-owned").read_text() == "ltcook\n"


def test_archive_member_rejects_traversal_and_drive_paths() -> None:
    for name in ("../outside", "/absolute", "C:/outside", "team\\..\\outside"):
        with pytest.raises(SetupError):
            safe_member(name)


def test_tar_extraction_rejects_traversal_before_writing(tmp_path: Path) -> None:
    archive = tmp_path / "bad.tar"
    with tarfile.open(archive, "w") as output:
        member = tarfile.TarInfo("../outside")
        member.size = 1
        from io import BytesIO

        output.addfile(member, BytesIO(b"x"))
    destination = tmp_path / "extract"
    with pytest.raises(SetupError, match="Unsafe archive"):
        extract_archive(archive, destination)
    assert not (tmp_path / "outside").exists()


def test_remote_service_mode_does_not_install_or_select_local_podman(
    tmp_path: Path,
) -> None:
    receipt_path = prepare_services(
        tmp_path / "appdata", environment={"LTCOOK_SERVICE_CONNECTION": "direct"}
    )
    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    assert receipt["connection"] == "direct"
    assert receipt["podman_executable"] == ""
    assert receipt["compose_provider"] == ""


def test_local_service_setup_checks_engine_and_selects_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    podman = tmp_path / "podman"
    provider = tmp_path / "compose-provider"
    podman.write_text("podman")
    provider.write_text("provider")
    calls: list[list[str]] = []

    def fake_run(arguments, *, environment, cwd=None, required=True):
        calls.append(list(arguments))
        return type("Result", (), {"stdout": ""})()

    monkeypatch.setattr(
        "ltcook_distr.payload.app_lifecycle.prepare_services.platform.system",
        lambda: "Linux",
    )
    monkeypatch.setattr(
        "ltcook_distr.payload.app_lifecycle.prepare_services.run", fake_run
    )
    receipt_path = prepare_services(
        tmp_path / "appdata",
        environment={
            "LTCOOK_PODMAN_EXECUTABLE": str(podman),
            "PODMAN_COMPOSE_PROVIDER": str(provider),
            "PATH": "",
        },
    )
    assert calls == [
        [str(podman), "info", "--format", "json"],
        [str(provider), "--version"],
    ]
    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    assert receipt["podman_executable"] == str(podman)
    deployment = tmp_path / "appdata" / "deployment"
    identity = (
        (deployment / ".ltcook-compose-project").read_text(encoding="utf-8").strip()
    )
    assert receipt["compose_project"] == identity
    retry = prepare_services(
        tmp_path / "appdata",
        environment={
            "LTCOOK_PODMAN_EXECUTABLE": str(podman),
            "PODMAN_COMPOSE_PROVIDER": str(provider),
            "PATH": "",
        },
    )
    retried_receipt = json.loads(retry.read_text(encoding="utf-8"))
    assert retried_receipt["compose_project"] == identity
    second = prepare_services(
        tmp_path / "other-appdata", environment={"LTCOOK_SERVICE_CONNECTION": "direct"}
    )
    second_receipt = json.loads(second.read_text(encoding="utf-8"))
    assert second_receipt["compose_project"] != identity


def test_missing_compose_provider_is_installed_under_ltcook_deployment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    uv = tmp_path / "uv"
    uv.write_text("uv")
    deployment = tmp_path / "deployment"
    calls: list[list[str]] = []

    def fake_run(arguments, *, environment, cwd=None, required=True):
        calls.append(list(arguments))
        if arguments[1:3] == ["tool", "install"]:
            provider_bin = Path(arguments[arguments.index("--bin-dir") + 1])
            provider_bin.mkdir(parents=True, exist_ok=True)
            (provider_bin / "podman-compose").write_text("private provider")
        return type("Result", (), {"stdout": ""})()

    monkeypatch.setattr(
        "ltcook_distr.payload.app_lifecycle.prepare_services.run", fake_run
    )
    provider = _provider({"APPRC_UV_PATH": str(uv), "PATH": ""}, deployment)
    assert provider == str(deployment / "compose-provider/bin/podman-compose")
    assert calls[0][-1] == "podman-compose==1.6.0"
    assert calls[1][1] == "--version"


def test_runtime_readiness_requires_matching_python_bundle_and_deployed_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from zipfile import ZipFile

    from ltcook_distr.payload.app_lifecycle import _build

    deployment = tmp_path / "deployment"
    app = deployment / "app"
    node_directory = deployment / "node"
    node = node_directory / ("node.exe" if os.name == "nt" else "bin/node")
    npm = node_directory / ("npm.cmd" if os.name == "nt" else "bin/npm")
    main = app / "runtime/dist/main.js"
    main.parent.mkdir(parents=True)
    (app / "node_modules").mkdir()
    node.parent.mkdir(parents=True)
    node.write_text("node")
    npm.write_text("npm")
    (node_directory / ".ltcook-owned-node").write_text(
        "LTCook Node installation\n26.13.1\n"
    )
    assets = {
        "runtime/dist/main.js": "compiled",
        "package.json": "{}",
        "package-lock.json": "{}",
        ".node-version": "26.13.1",
    }
    bundle = tmp_path / "bundle.zip"
    with ZipFile(bundle, "w") as archive:
        for name, contents in assets.items():
            archive.writestr(name, contents)
            (app / name).write_text(contents)
    monkeypatch.setattr(_build.resources, "files", lambda _: tmp_path)
    expected = packaged_build()
    assert source_build(app) == expected
    (app / BUILD_MANIFEST).write_text(json.dumps(expected))
    record = {
        "schema": 1,
        "fingerprint": expected["fingerprint"],
        "node": str(node),
        "node_version": "26.13.1",
        "app": str(app),
        "browser_available": True,
    }
    (deployment / "runtime.json").write_text(json.dumps(record))
    assert installed_runtime_record(deployment, expected) == record

    main.write_text("stale compiled program")
    assert not installed_runtime_record(deployment, expected)
    main.write_text("compiled")
    (app / "node_modules").rmdir()
    assert not installed_runtime_record(deployment, expected)


def test_brief_setup_uses_pinned_digest_and_repairs_only_missing_binary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from ltcook_distr.payload.app_lifecycle.prepare_runtime import (
        _BRIEF_DIGESTS,
        _prepare_brief,
    )

    deployment = owned_directory(tmp_path / "deployment")
    record: dict[str, object] = {"schema": 1}
    downloads: list[str] = []

    def download_asset(_url: str, archive: Path, digest: str) -> None:
        assert digest == _BRIEF_DIGESTS[("Linux", "x86_64")]
        downloads.append(digest)
        archive.write_bytes(b"archive")

    def extract(_archive: Path, stage: Path) -> None:
        (stage / "brief").write_text("fixture executable")

    monkeypatch.setattr(prepare_runtime.platform, "system", lambda: "Linux")
    monkeypatch.setattr(prepare_runtime.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(prepare_runtime, "download", download_asset)
    monkeypatch.setattr(prepare_runtime, "extract_archive", extract)
    _prepare_brief(deployment, record)
    binary = deployment / "brief/brief"
    assert binary.is_file()
    assert record["brief_version"] == "0.16.0"
    _prepare_brief(deployment, record)
    assert len(downloads) == 1
    binary.unlink()
    _prepare_brief(deployment, record)
    assert len(downloads) == 2
    assert binary.is_file()


def test_brief_checksum_failure_leaves_runtime_usable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from ltcook_distr.payload.app_lifecycle.prepare_runtime import _prepare_brief

    deployment = owned_directory(tmp_path / "deployment")
    record: dict[str, object] = {"schema": 1}
    monkeypatch.setattr(prepare_runtime.platform, "system", lambda: "Linux")
    monkeypatch.setattr(prepare_runtime.platform, "machine", lambda: "x86_64")

    def fail_download(*_args: object) -> None:
        raise SetupError("Prerequisite download failed its SHA-256 check.")

    monkeypatch.setattr(prepare_runtime, "download", fail_download)
    _prepare_brief(deployment, record)
    assert "brief_version" not in record
    assert "SHA-256" in str(record["brief_unavailable_reason"])


def test_colgrep_repairs_damaged_assets_and_publishes_verified_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    deployment = owned_directory(tmp_path / "deployment")
    model = b"model fixture"
    model_digest = hashlib.sha256(model).hexdigest()
    monkeypatch.setattr(_colgrep.platform, "system", lambda: "Linux")
    monkeypatch.setattr(_colgrep.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(_colgrep, "_MODEL_FILES", {"model.onnx": model_digest})
    executable = tmp_path / "colgrep"
    executable.write_bytes(b"executable fixture")
    downloads: list[str] = []

    def download_asset(url: str, path: Path, digest: str) -> None:
        downloads.append(url)
        if path.suffix == ".whl":
            with zipfile.ZipFile(path, "w") as wheel:
                for name in _colgrep._ORT_FILES["Linux"]:
                    wheel.writestr(f"onnxruntime/capi/{name}", b"library fixture")
        elif path.suffix == ".onnx":
            assert digest == model_digest
            path.write_bytes(model)
        else:
            with tarfile.open(path, "w:xz") as archive:
                archive.add(executable, arcname="colgrep-linux/colgrep")

    monkeypatch.setattr(_colgrep, "download", download_asset)
    target = _colgrep.prepare_colgrep(deployment)
    manifest = json.loads((target / "assets.json").read_text(encoding="utf-8"))
    assert manifest["files"]["model/model.onnx"] == model_digest
    assert (target / manifest["binary"]).read_bytes() == executable.read_bytes()
    library = target / manifest["library"]
    assert library.read_bytes() == b"library fixture"
    assert len(downloads) == 3
    assert _colgrep.prepare_colgrep(deployment) == target
    assert len(downloads) == 3

    library.write_bytes(b"damaged")
    assert _colgrep.prepare_colgrep(deployment) == target
    assert len(downloads) == 6
    assert library.read_bytes() == b"library fixture"


def test_colgrep_setup_failure_preserves_core_runtime_receipt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    deployment = owned_directory(tmp_path / "deployment")
    record: dict[str, object] = {"schema": 1, "node": "fixture"}
    monkeypatch.setattr(_colgrep.platform, "system", lambda: "Plan9")

    prepare_runtime._prepare_repo_search(deployment, record, "auto")

    updated = json.loads((deployment / "runtime.json").read_text(encoding="utf-8"))
    assert updated["node"] == "fixture"
    assert "No pinned ColGREP assets" in updated["colgrep_unavailable_reason"]
    assert "colgrep_assets" not in updated


def test_browser_failure_is_retryable_without_invalidating_core(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from ltcook_distr.payload.app_lifecycle.prepare_runtime import _retry_browser

    deployment = tmp_path / "deployment"
    app = deployment / "app"
    node = deployment / "node" / ("node.exe" if os.name == "nt" else "bin/node")
    browser = (
        app
        / "node_modules/.bin"
        / ("agent-browser.cmd" if os.name == "nt" else "agent-browser")
    )
    browser.parent.mkdir(parents=True)
    browser.write_text("browser command")
    node.parent.mkdir(parents=True)
    node.write_text("node")
    (app / "runtime/dist").mkdir(parents=True)
    (app / "runtime/dist/main.js").write_text("compiled")
    (app / "teams/default/resources").mkdir(parents=True)
    (app / "teams/default-minimal/resources").mkdir(parents=True)
    (app / "node_modules").mkdir(exist_ok=True)
    record = {
        "schema": 1,
        "fingerprint": "payload",
        "node": str(node),
        "app": str(app),
        "browser_available": False,
        "browser_unavailable_reason": "browser download failed",
    }
    (deployment / "runtime.json").write_text(json.dumps(record))
    monkeypatch.setattr(prepare_runtime, "_chrome_binary", lambda _home: None)
    calls: list[list[str]] = []

    def fake_run(arguments, *, environment, cwd=None, required=True):
        calls.append(list(arguments))
        return type("Result", (), {"stdout": ""})()

    monkeypatch.setattr(prepare_runtime, "run", fake_run)
    monkeypatch.setattr(prepare_runtime, "_chrome_binary", lambda _home: node)
    _retry_browser(deployment, record, {})
    assert calls[0][-1] == "install"
    updated = json.loads((deployment / "runtime.json").read_text(encoding="utf-8"))
    assert updated["browser_available"] is True
    assert updated["browser_executable"] == str(node)


@pytest.mark.parametrize(
    ("browser_setting", "expected_browser_install"),
    [("false", False), ("true", True), (None, True)],
)
def test_browser_flag_controls_optional_setup_without_skipping_node(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    browser_setting: str | None,
    expected_browser_install: bool,
) -> None:
    root = tmp_path / ".cache" / "bundle"
    for name in ("package.json", "package-lock.json", ".node-version"):
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text("26.13.1" if name == ".node-version" else "{}")
    (root / "runtime/dist").mkdir(parents=True)
    (root / "runtime/dist/main.js").write_text("runtime")
    (root / "runtime/package.json").write_text("{}")
    for team in ("default", "default-minimal"):
        (root / "teams" / team / "resources").mkdir(parents=True)
        (root / "teams" / team / "resources/rules.md").write_text("rules")

    for private_directory in (
        "runtime/node_modules/private",
        "runtime/.cache/private",
        "runtime/.git/private",
    ):
        directory = root / private_directory
        directory.mkdir(parents=True)
        (directory / "marker").write_text("not shipped")
    calls: list[list[str]] = []
    chrome = tmp_path / "chrome"
    chrome.write_text("browser")

    def extract(_archive: Path, stage: Path) -> None:
        extracted = stage / "selected-node"
        bin_directory = extracted if os.name == "nt" else extracted / "bin"
        bin_directory.mkdir(parents=True)
        (bin_directory / ("node.exe" if os.name == "nt" else "node")).write_text("node")
        (bin_directory / ("npm.cmd" if os.name == "nt" else "npm")).write_text("npm")

    def fake_run(arguments, *, environment, cwd=None, required=True):
        calls.append(list(arguments))
        if "ci" in " ".join(arguments):
            browser_directory = cwd / "node_modules/.bin"
            browser_directory.mkdir(parents=True, exist_ok=True)
            (
                browser_directory
                / ("agent-browser.cmd" if os.name == "nt" else "agent-browser")
            ).write_text("browser")

    monkeypatch.setattr(
        prepare_runtime,
        "_node_asset",
        lambda *_args: ("https://node.invalid/archive", "selected-node", ".tar.gz"),
    )
    monkeypatch.setattr(
        prepare_runtime, "download", lambda _url, archive: archive.write_text("archive")
    )
    monkeypatch.setattr(prepare_runtime, "extract_archive", extract)
    monkeypatch.setattr(prepare_runtime, "_prepare_brief", lambda *_args: None)
    monkeypatch.setattr(prepare_runtime, "_prepare_repo_search", lambda *_args: None)
    monkeypatch.setattr(prepare_runtime, "run", fake_run)
    monkeypatch.setattr(prepare_runtime, "_chrome_binary", lambda _home: chrome)
    environment = (
        {} if browser_setting is None else {"LTCOOK_BROWSER_ENABLED": browser_setting}
    )

    deployment = prepare_runtime.prepare_runtime(
        root, tmp_path / "appdata", environment=environment
    )

    assert any("ci" in " ".join(command) for command in calls)
    browser_calls = [
        command for command in calls if "agent-browser" in " ".join(command)
    ]
    assert bool(browser_calls) is expected_browser_install
    assert all("--with-deps" not in command for command in calls)
    record = json.loads((deployment / "runtime.json").read_text(encoding="utf-8"))
    assert record["browser_available"] is expected_browser_install
    app = deployment / "app"
    assert (app / "runtime/dist/main.js").read_text(encoding="utf-8") == "runtime"
    assert (app / "package.json").read_text(encoding="utf-8") == "{}"
    assert (app / "package-lock.json").read_text(encoding="utf-8") == "{}"
    assert (app / ".node-version").read_text(encoding="utf-8") == "26.13.1"
    assert not (app / "runtime/node_modules").exists()
    assert not (app / "runtime/.cache").exists()
    assert not (app / "runtime/.git").exists()
    if browser_setting == "false":
        previous_calls = len(calls)
        prepare_runtime.prepare_runtime(
            root,
            tmp_path / "appdata",
            environment=environment,
        )
        assert len(calls) == previous_calls
        retries: list[bool] = []
        monkeypatch.setattr(
            prepare_runtime, "_retry_browser", lambda *_args: retries.append(True)
        )
        prepare_runtime.prepare_runtime(
            root,
            tmp_path / "appdata",
            environment={"LTCOOK_BROWSER_ENABLED": "true"},
        )
        assert retries == [True]

        source_main = root / "runtime/dist/main.js"
        source_main.write_text("replacement")
        old_build = source_build(app)
        publish = prepare_runtime.write_json

        def fail_receipt(path: Path, value: object) -> None:
            if path == deployment / "runtime.json":
                raise OSError("simulated interrupted receipt publication")
            publish(path, value)

        with monkeypatch.context() as interrupted:
            interrupted.setattr(prepare_runtime, "write_json", fail_receipt)
            with pytest.raises(OSError, match="interrupted receipt publication"):
                prepare_runtime.prepare_runtime(
                    root, tmp_path / "appdata", environment=environment
                )
        assert installed_runtime_record(deployment, old_build)
        assert not installed_runtime_record(deployment, source_build(root))
        attempt = "1" * 32
        prepare_runtime.prepare_runtime(
            root,
            tmp_path / "appdata",
            environment={**environment, prepare_runtime.UPDATE_ATTEMPT_ENV: attempt},
        )
        assert not installed_runtime_record(deployment, old_build)
        assert (
            installed_runtime_record(deployment, source_build(root))["update_attempt"]
            == attempt
        )


def test_service_secrets_preserve_shell_values(tmp_path: Path) -> None:
    from ltcook_distr.payload.app_lifecycle.actions import ensure_service_secrets

    environment = {
        "HOME": str(tmp_path / "home"),
        "USERPROFILE": str(tmp_path / "home"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
        "LTCOOK_API_TOKEN": "existing-runtime-token",
        "CRAWL4AI_API_TOKEN": "existing-crawl-token",
        "SEARXNG_SECRET": "existing-search-secret",
    }
    ensure_service_secrets(environment)

    from ltcook.config.app import APP_RC
    from ltcook.config.bundle import LtcookConfig

    configuration = (
        APP_RC.manage(environment=environment)
        .inspect(include_workspace=False)
        .resolved.build(LtcookConfig)
    )
    assert configuration.runtime.api_token == "existing-runtime-token"
    assert configuration.crawl4ai.api_token == "existing-crawl-token"
    assert configuration.searxng.secret == "existing-search-secret"


@pytest.mark.parametrize("mode", ["on", "off"])
def test_initialize_uses_pending_appdata_and_keeps_extracted_bundle_alive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    from ltcook.config.app import APP_RC
    from ltcook_distr.payload.app_lifecycle import actions

    archive = tmp_path / "bundle.zip"
    with zipfile.ZipFile(archive, "w") as payload:
        payload.writestr("package.json", "{}")
    appdata = tmp_path / "appdata"
    appdata.mkdir()
    owner = appdata / ".apprc-owner.json"
    owner.write_text("pending-owner", encoding="utf-8")
    config = tmp_path / "install-config"
    config.mkdir()
    user_dotenv = APP_RC.schema.user_dotenv_filename
    assert user_dotenv is not None
    (config / user_dotenv).write_text("LTCOOK_COLGREP_MODE=off\n", encoding="utf-8")
    placement = InstallationPlacement(
        layout=Layout(),
        config_dir=config,
        appdata_dir=appdata,
        cache_dir=tmp_path / "cache",
        state_dir=tmp_path / "state",
        capabilities=frozenset({"config", "appdata", "cache", "state"}),
    )
    identity = InstallationIdentity("ltcook", "ltcook", "ltcook", None, ("ltcook",))
    context = OperationContext(tmp_path / "installation", uuid4(), uuid4(), placement)
    record = InstallationRecord(
        schema_version=3,
        identity=identity,
        command_name="ltcook",
        generation_id=context.generation_id,
        support_version="fixture",
        placement=placement,
        status="provisional",
        operation=InstallationOperation(
            operation_id=context.operation_id,
            kind="install",
            phase="running",
            intended=InstallationTarget(
                identity,
                placement,
                RuntimeSlot(
                    uuid4(),
                    ProjectSnapshot("1" * 64, "2" * 64, "3" * 40),
                    RuntimeSelection("3.13"),
                ),
            ),
            placement=placement,
        ),
    )
    with installation_lock(context.directory):
        write_record(context.directory, record, expected_revision=None)
    observed: dict[str, Path] = {}

    monkeypatch.setattr(actions.resources, "files", lambda _package: tmp_path)

    def prepare_runtime(bundle: Path, root: Path, *, environment: dict[str, str]):
        assert (bundle / "package.json").is_file()
        assert environment["LTCOOK_COLGREP_MODE"] == "off"
        observed["bundle"] = bundle
        observed["appdata"] = root

    monkeypatch.setattr(
        "ltcook_distr.payload.app_lifecycle.prepare_runtime.prepare_runtime",
        prepare_runtime,
    )
    monkeypatch.setattr(
        "ltcook_distr.payload.app_lifecycle.prepare_services.prepare_services",
        lambda root, *, environment: observed.update(services_appdata=root),
    )
    monkeypatch.setattr(
        "ltcook_distr.payload.app_lifecycle.prepare_ollama.prepare_ollama",
        lambda root, *, environment: observed.update(ollama_appdata=root),
    )

    monkeypatch.setenv("LTCOOK_LOCAL_INFERENCE", mode)
    monkeypatch.delenv("LTCOOK_COLGREP_MODE", raising=False)
    actions.initialize(context)

    assert observed["appdata"] == appdata
    assert observed["services_appdata"] == appdata
    assert observed.get("ollama_appdata") == (appdata if mode == "on" else None)
    assert not observed["bundle"].exists()
    assert owner.read_text(encoding="utf-8") == "pending-owner"
    assert not (tmp_path / "config").exists()


def test_initialize_requires_enabled_appdata() -> None:
    from types import SimpleNamespace

    from ltcook_distr.payload.app_lifecycle.actions import initialize

    with pytest.raises(SetupError, match="appdata path is required"):
        initialize(SimpleNamespace(placement=SimpleNamespace(appdata_dir=None)))


def test_appdata_purge_removes_only_ltcook_deployment(tmp_path: Path) -> None:
    from ltcook_distr.payload.app_lifecycle.actions import maintenance_handlers

    root = tmp_path / "appdata"
    deployment = root / "deployment"
    deployment.mkdir(parents=True)
    (deployment / "services.json").write_text(
        json.dumps({"schema": 1, "connection": "direct"})
    )
    unrelated = root / "another-app"
    unrelated.mkdir()
    (unrelated / "keep").write_text("preserve")
    handlers = maintenance_handlers()
    assert handlers.appdata is not None and handlers.appdata.purge is not None
    operation = handlers.appdata.purge
    result = operation.apply(operation.plan(root))
    assert result.removed == (deployment,)
    assert not deployment.exists()
    assert (unrelated / "keep").read_text() == "preserve"


def test_cache_clear_removes_only_ltcook_cache(tmp_path: Path) -> None:
    from ltcook_distr.payload.app_lifecycle.actions import maintenance_handlers

    root = tmp_path / "cache"
    owned = root / "ltcook"
    owned.mkdir(parents=True)
    (owned / "temporary").write_text("discard")
    unrelated = root / "other-tool"
    unrelated.mkdir()
    (unrelated / "keep").write_text("preserve")
    handlers = maintenance_handlers()
    assert handlers.cache is not None and handlers.cache.clear is not None
    operation = handlers.cache.clear
    result = operation.apply(operation.plan(root))
    assert result.removed == (owned,)
    assert (unrelated / "keep").read_text() == "preserve"


@pytest.fixture
def pending_uninstall(tmp_path: Path) -> OperationContext:
    directory = tmp_path / "installation"
    state = tmp_path / "state"
    state.mkdir()
    placement = InstallationPlacement(
        layout=Layout(),
        appdata_dir=tmp_path / "appdata",
        state_dir=state,
        capabilities=frozenset({"appdata", "state"}),
    )
    generation_id = uuid4()
    operation_id = uuid4()
    record = InstallationRecord(
        schema_version=3,
        identity=InstallationIdentity("ltcook", "ltcook", "ltcook", None, ("ltcook",)),
        command_name="ltcook",
        generation_id=generation_id,
        support_version="fixture",
        placement=placement,
        status="incomplete",
        active_runtime=EditableCheckout(
            tmp_path / "checkout", tmp_path / "environment"
        ),
        operation=InstallationOperation(
            operation_id=operation_id,
            kind="uninstall",
            phase="pending",
            intended=None,
            placement=placement,
            categories=frozenset({"appdata", "state"}),
            complete=True,
        ),
    )
    with installation_lock(directory):
        write_record(directory, record, expected_revision=None)
    return OperationContext(directory, operation_id, generation_id, placement)


@pytest.mark.parametrize("kind", ["replace", "repair"])
def test_runtime_admission_preserves_recovery_of_the_active_runtime(
    pending_uninstall: OperationContext, kind: Literal["replace", "repair"]
) -> None:
    from ltcook._runtime_lifecycle import (
        INSTALLATION_DIR,
        INSTALLATION_GENERATION,
        runtime_start_admission,
    )

    directory = pending_uninstall.directory
    with installation_lock(directory):
        inspection = inspect_installation(directory, app_id="ltcook")
        record = inspection.record
        assert record is not None
        active = RuntimeSlot(
            uuid4(),
            ProjectSnapshot("1" * 64, "2" * 64, "3" * 40),
            RuntimeSelection("3.13"),
            version="0.1.0",
            python_version="3.13.1",
        )
        recovered = replace(
            record,
            active_runtime=active,
            operation=InstallationOperation(
                operation_id=uuid4(),
                kind=kind,
                phase="failed",
                intended=InstallationTarget(
                    record.identity,
                    record.placement,
                    replace(active, slot_id=uuid4(), version=None, python_version=None),
                ),
                placement=record.placement,
            ),
        )
        write_record(directory, recovered, expected_revision=inspection.revision)
    environment = {
        INSTALLATION_DIR: str(directory),
        INSTALLATION_GENERATION: str(record.generation_id),
    }

    with runtime_start_admission(environment) as admitted:
        assert admitted == (record.generation_id, record.placement)


def test_uninstall_cleanup_stops_owned_services_without_removing_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pending_uninstall: OperationContext
) -> None:
    from ltcook_distr.payload.app_lifecycle import actions

    appdata = tmp_path / "appdata"
    deployment = appdata / "deployment"
    deployment.mkdir(parents=True)
    sentinel = deployment / "keep-until-sdk-removal"
    sentinel.write_text("owned")
    stopped = []
    monkeypatch.setattr(actions, "_stop_owned_services", stopped.append)
    actions.cleanup(pending_uninstall)

    assert stopped == [deployment]
    assert sentinel.read_text() == "owned"


def test_uninstall_cleanup_preserves_data_when_services_cannot_be_stopped(
    tmp_path: Path, pending_uninstall: OperationContext
) -> None:
    from ltcook_distr.payload.app_lifecycle.actions import cleanup

    deployment = tmp_path / "appdata" / "deployment"
    deployment.mkdir(parents=True)
    receipt = deployment / "services.json"
    receipt.write_text("invalid receipt")
    with pytest.raises(SetupError, match="invalid LTCook receipt"):
        cleanup(pending_uninstall)

    assert receipt.read_text() == "invalid receipt"


def test_uninstall_cleanup_rejects_unproven_previous_runtime_before_services(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pending_uninstall: OperationContext
) -> None:
    from ltcook_distr.payload.app_lifecycle import actions

    deployment = tmp_path / "appdata" / "deployment"
    deployment.mkdir(parents=True)
    previous_runtime = deployment / "runtime.json"
    previous_runtime.write_text("{}", encoding="utf-8")
    monkeypatch.setattr(
        actions, "_stop_owned_services", lambda _path: pytest.fail("services altered")
    )

    with pytest.raises(ValueError, match="runtime ownership is unavailable"):
        actions.cleanup(pending_uninstall)

    assert previous_runtime.is_file()


@pytest.mark.skipif(
    sys.platform not in {"linux", "win32", "darwin"},
    reason="AppRC process-exit handles are limited to supported native platforms.",
)
def test_process_exit_wait_is_bound_to_the_recorded_process_start() -> None:
    from apprc.distribution.runtime._process_waiter import process_start_token

    from ltcook._runtime_lifecycle import RuntimeOwner, _boot_id, _process_exit

    with subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(20)"]
    ) as child:
        try:
            owner = RuntimeOwner(
                child.pid, process_start_token(child.pid), _boot_id(), uuid4(), {}
            )
            stale = replace(owner, process_start=owner.process_start + "-stale")
            with _process_exit(stale) as exited:
                assert exited(0)
            if owner.boot_id is not None:
                with _process_exit(replace(owner, boot_id=uuid4())) as exited:
                    assert exited(0)
            with _process_exit(owner) as exited:
                assert not exited(0)
                assert child.poll() is None
                child.terminate()
                assert exited(5)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)


def test_uninstall_cleanup_needs_no_business_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pending_uninstall: OperationContext
) -> None:
    from ltcook.config.app import APP_RC
    from ltcook_distr.payload.app_lifecycle import actions

    deployment = tmp_path / "appdata" / "deployment"
    compose = deployment / "app" / "containers" / "compose.yaml"
    compose.parent.mkdir(parents=True)
    compose.write_text("services: {}")
    podman = tmp_path / "podman"
    provider = tmp_path / "compose-provider"
    podman.touch()
    provider.touch()
    project = "ltcook-0123456789ab"
    (deployment / ".ltcook-compose-project").write_text(project)
    receipt = deployment / "services.json"
    receipt.write_text(
        json.dumps(
            {
                "schema": 1,
                "connection": "local",
                "compose_project": project,
                "podman_executable": str(podman),
                "compose_provider": str(provider),
                "compose_file": str(compose),
            }
        )
    )
    monkeypatch.delenv("CRAWL4AI_API_TOKEN", raising=False)
    monkeypatch.delenv("SEARXNG_SECRET", raising=False)
    monkeypatch.setattr(
        APP_RC,
        "manage",
        lambda **_kwargs: pytest.fail("cleanup must not resolve business config"),
    )
    calls = []
    monkeypatch.setattr(
        actions, "run", lambda *args, **kwargs: calls.append((args, kwargs))
    )
    actions.cleanup(pending_uninstall)

    assert len(calls) == 1
    arguments, options = calls[0]
    assert arguments == (
        [
            str(podman),
            "compose",
            "--project-name",
            project,
            "-f",
            str(compose),
            "down",
            "--remove-orphans",
        ],
    )
    environment = options["environment"]
    assert environment["CRAWL4AI_API_TOKEN"]
    assert environment["SEARXNG_SECRET"]
    assert environment["PODMAN_COMPOSE_PROVIDER"] == str(provider)
    assert options["cwd"] == compose.parent
    assert "CRAWL4AI_API_TOKEN" not in os.environ
    assert "SEARXNG_SECRET" not in os.environ
    assert not (tmp_path / "config").exists()
    assert receipt.is_file()
    assert compose.is_file()


@pytest.mark.parametrize(
    "mode", ["default", "configured", "external", "late-worktree", "unreadable-only"]
)
def test_conversation_retention_uses_owned_native_data_and_clears_launch_settings(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
) -> None:
    from types import SimpleNamespace

    from apprc.definition.installation import (
        CleanupInventory,
        InstallationError,
        InstallationHooks,
        InventoryEntry,
    )
    from apprc.user_files.installation.inventory import tree_revision

    from ltcook_distr.payload.app_lifecycle.conversation_retention import (
        conversation_choices,
        prepare_retained_conversations,
    )

    directory = tmp_path / "installation"
    appdata = tmp_path / "data"
    deployment = appdata / "deployment"
    deployment.mkdir(parents=True)
    owned = deployment / ".ltcook-owned"
    owned.write_text("ltcook\n")
    default_home = deployment / "paseo"
    paseo = deployment / "configured-paseo" if mode == "configured" else default_home
    configured_home = tmp_path / "external-paseo" if mode == "external" else paseo
    if mode == "external":
        (configured_home / "agents").mkdir(parents=True)
        (configured_home / "agents" / "external.json").write_text("{}")
    monkeypatch.setattr(
        "ltcook.launch.resolve_launch",
        lambda: SimpleNamespace(
            environment={
                "LTCOOK_INTERNAL_INSTALLATION_DIR": str(directory),
                "LTCOOK_DEPLOYMENT_DIR": str(deployment),
                "PASEO_HOME": str(configured_home),
                "PI_CODING_AGENT_DIR": str(deployment / "pi"),
            }
        ),
    )
    agents = paseo / "agents/project"
    agents.mkdir(parents=True)
    server_id = paseo / "server-id"
    server_id.write_text("native-server-id")
    projects = paseo / "projects"
    projects.mkdir()
    worktree = paseo / "worktrees/project/chat"
    worktree.mkdir(parents=True)
    (worktree / "uncommitted").write_text("local edits")
    unrelated_tree = worktree.with_name("another")
    unrelated_tree.mkdir()
    unowned = tmp_path / "external"
    unowned.mkdir()
    records = projects / "workspaces.json"
    records.write_text(
        json.dumps(
            [
                {
                    "workspaceId": workspace_id,
                    "kind": "worktree",
                    "isPaseoOwnedWorktree": True,
                    "worktreeRoot": str(root),
                }
                for workspace_id, root in (
                    ("chat", worktree),
                    ("unrelated", unrelated_tree),
                    ("external", unowned),
                )
            ]
        )
    )
    history = deployment / "workspaces/current/pi/sessions"
    history.mkdir(parents=True)
    (history / "cwd").mkdir()
    transcript = history / "cwd" / "chat.jsonl"
    transcript.write_text("native messages")
    agent = agents / "a.json"
    keys = {
        "provider": "pi",
        "workspaceId": "chat",
        "cwd": str(worktree),
        "persistence": {"nativeHandle": str(transcript)},
        "launchEnv": {"LTCOOK_AGENT_API_TOKEN": "fixture secret"},
        "resumeOnStartup": True,
        "config": {"provider": "pi", "mcpServers": {"fixture": {"secret": "value"}}},
    }
    agent.write_text(json.dumps(keys))
    invalid = agents / "broken.json"
    invalid.write_bytes(b"bad history bytes")

    generation = uuid4()
    identity = InstallationIdentity("ltcook", "ltcook", "ltcook", None, ("ltcook",))
    placement = InstallationPlacement(
        Layout.native(), appdata_dir=appdata, capabilities=frozenset({"appdata"})
    )
    record = InstallationRecord(
        3,
        identity,
        "ltcook",
        generation,
        "test",
        placement,
        "ready",
        active_runtime=EditableCheckout(
            tmp_path / "project", tmp_path / "environment", InstallationHooks()
        ),
    )
    with installation_lock(directory):
        write_record(directory, record, expected_revision=None)
    inspection = inspect_installation(directory, app_id="ltcook")
    if mode == "unreadable-only":
        agent.unlink()
        archived = invalid.with_name(invalid.name + ".unreadable-fixture")
        invalid.rename(archived)
        transcript.unlink()
        transcript.parent.rmdir()
        registry_archive = records.with_name(records.name + ".unreadable-fixture")
        records.rename(registry_archive)
        (choice,) = conversation_choices(inspection)
        assert set(choice.paths) == {owned, agents.parent, server_id, registry_archive}
        assert archived.read_bytes() == b"bad history bytes"
        return
    (choice,) = conversation_choices(inspection)
    assert choice.key == "conversations"
    assert set(choice.paths) == {
        owned,
        agents.parent,
        server_id,
        records,
        history,
        transcript,
        worktree,
    }
    assert json.loads(agent.read_text()) == keys

    operation = InstallationOperation(
        uuid4(),
        "uninstall",
        "pending",
        None,
        placement,
        complete=True,
        forget_retained=True,
        inventory=CleanupInventory(
            retained=tuple(
                InventoryEntry(
                    path,
                    "tree" if path.is_dir() else "file",
                    tree_revision(path) if path.is_dir() else None,
                    "appdata",
                )
                for path in choice.paths
            )
        ),
        retention=frozenset({"conversations"}),
    )
    with installation_lock(directory):
        write_record(
            directory,
            replace(record, status="incomplete", operation=operation),
            expected_revision=inspection.revision,
        )
    context = OperationContext(directory, operation.operation_id, generation, placement)
    if mode == "late-worktree":
        (agents / "late.json").write_text(
            json.dumps({"workspaceId": "unrelated", "cwd": str(unrelated_tree)})
        )
        with pytest.raises(
            InstallationError, match="changed after the uninstall preview"
        ):
            prepare_retained_conversations(context)
        assert json.loads(agent.read_text()) == keys
        assert not (paseo / "agents" / ".ltcook-retained").exists()
        return
    prepare_retained_conversations(context)
    preserved = json.loads(agent.read_text())
    assert preserved == {
        "provider": "pi",
        "workspaceId": "chat",
        "cwd": str(worktree),
        "persistence": keys["persistence"],
        "config": {"provider": "pi"},
    }
    assert (paseo / "agents" / ".ltcook-retained").is_file()
    assert invalid.read_bytes() == b"bad history bytes"
    if mode == "external":
        assert (configured_home / "agents" / "external.json").read_text() == "{}"
    assert transcript.read_text() == "native messages"
    assert (worktree / "uncommitted").read_text() == "local edits"
