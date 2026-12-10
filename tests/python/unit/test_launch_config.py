import errno
import hashlib
import json
import os
import urllib.error
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from apprc.definition.installation import (
    EditableCheckout,
    InstallationIdentity,
    InstallationPlacement,
    InstallationRecord,
    InstallationSnapshot,
    ProjectSnapshot,
    RuntimeSelection,
    RuntimeSlot,
)
from apprc.user_files.installation.coordination import installation_lock, write_record
from filelock import FileLock
from typer.testing import CliRunner

from ltcook import launch
from ltcook.config import pi_config
from ltcook.config.bundle import LtcookConfig
from ltcook.config.pi_config import pi_documents, write_pi_config


def test_native_preparation_reports_configuration_inputs_and_outputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from ltcook.config.app import APP_RC

    project = tmp_path / "project"
    project.mkdir()
    shell = {
        "HOME": str(tmp_path / "home"),
        "USERPROFILE": str(tmp_path / "home"),
        "APPDATA": str(tmp_path / "config"),
        "LOCALAPPDATA": str(tmp_path / "data"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
        "LTCOOK_MODEL_SMART": "fixture-model",
    }
    monkeypatch.setenv("LTCOOK_SHELL_PROVENANCE", json.dumps(shell))
    config = APP_RC.paths(environment=shell).require("config")
    resolve_launch = launch.resolve_launch
    resolutions = 0

    def resolve_once(*args, **kwargs):
        nonlocal resolutions
        resolutions += 1
        return resolve_launch(*args, **kwargs)

    monkeypatch.setattr(launch, "resolve_launch", resolve_once)
    launch.prepare_native_command(project)
    result = json.loads(capsys.readouterr().out)
    inputs = set(result["dependencies"])
    assert str(project) in result["identityPaths"]
    assert result["reusable"] is False
    assert result["inputGuards"] is None
    assert resolutions == 1
    marker = project / APP_RC.schema.workspace_dotenv_filename
    assert str(marker) in inputs
    assert str(marker.with_name(f"{marker.stem}.secret{marker.suffix}")) in inputs
    assert str(config / APP_RC.schema.user_dotenv_filename) in inputs
    assert str(config / APP_RC.schema.apprc_toml_filename) in inputs
    assert result["environment"]["LTCOOK_MODEL_SMART"] == "fixture-model"
    pi_home = Path(result["environment"]["PI_CODING_AGENT_DIR"]).resolve()
    output_paths = {pi_home / "models.json", pi_home / "web-search.json"}
    assert inputs.issuperset(map(str, output_paths))
    assert result["outputHashes"] == {
        str(path): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in output_paths
    }


def test_native_preparation_tracks_installed_authority_and_disables_unknown_guards(
    tmp_path: Path,
) -> None:
    shell = {
        "HOME": str(tmp_path / "home"),
        "USERPROFILE": str(tmp_path / "home"),
        "APPDATA": str(tmp_path / "config"),
        "LOCALAPPDATA": str(tmp_path / "data"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
    }
    snapshot = launch.resolve_global_config(environment=shell)
    installed = replace(
        snapshot,
        paths=replace(
            snapshot.paths,
            source="installation",
            installation=replace(
                snapshot.paths.installation,
                revision="fixture-revision",
                generation_id=uuid4(),
            ),
        ),
    )
    inputs = launch.NativePreparationInputs()
    inputs.capture(installed)
    inputs.guard_ancestors()
    assert inputs.reusable is (os.name == "posix")
    assert (
        installed.paths.installation.directory / "installation.json"
        in inputs.dependencies
    )
    for kind in ("config", "appdata", "cache", "state"):
        root = installed.paths.require(kind)
        assert root / ".apprc-owner.json" in inputs.dependencies
        assert root in inputs.identity_paths
        assert root.parent in inputs.identity_paths

    fallback = launch.NativePreparationInputs()
    fallback.capture(snapshot)
    assert fallback.reusable is False
    resource = replace(installed.layers[0], path=None, resource=("fixture", "defaults"))
    inaccessible = launch.NativePreparationInputs()
    inaccessible.capture(replace(installed, layers=(resource,)))
    assert inaccessible.reusable is False


@pytest.mark.skipif(os.name != "posix", reason="Installed source reuse requires POSIX")
@pytest.mark.parametrize("edit_during_resolution", [False, True])
def test_native_preparation_attests_the_second_configuration_resolution(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    edit_during_resolution: bool,
) -> None:
    workspace = (tmp_path / "workspace").resolve()
    workspace.mkdir()
    source = workspace / "workspace.env"
    optional = workspace / "workspace.secret.env"
    source.write_text("first", encoding="utf-8")
    deployment = tmp_path / "deployment"
    resolutions = 0

    def resolved_launch(
        requested: Path,
        *,
        original_environment,
        preparation_inputs: launch.NativePreparationInputs,
    ) -> launch.LaunchConfig:
        nonlocal resolutions
        resolutions += 1
        assert requested == workspace
        value = source.read_text(encoding="utf-8")
        preparation_inputs.dependencies.update((source, optional))
        preparation_inputs.identity_paths.add(workspace)
        if resolutions == 1:
            source.write_text("newer", encoding="utf-8")
            os.utime(source, (1_700_000_000, 1_700_000_000))
        elif edit_during_resolution:
            source.write_text("later", encoding="utf-8")
            os.utime(source, (1_700_000_001, 1_700_000_001))
        return launch.LaunchConfig(
            {
                "LTCOOK_DEPLOYMENT_DIR": str(deployment),
                "PI_CODING_AGENT_DIR": str(deployment / "pi"),
                "LTCOOK_MODEL_SMART": value,
            },
            _native_config(),
            workspace,
        )

    monkeypatch.setattr(launch, "resolve_launch", resolved_launch)
    launch.prepare_native_command(workspace)
    result = json.loads(capsys.readouterr().out)
    assert resolutions == 2
    assert result["environment"]["LTCOOK_MODEL_SMART"] == "newer"
    assert result["reusable"] is not edit_during_resolution
    if edit_during_resolution:
        assert result["inputGuards"] is None
    else:
        guards = result["inputGuards"]
        assert guards[str(optional)] is None
        for guarded in (source, workspace):
            observed = guarded.lstat()
            assert guards[str(guarded)]["version"] == [
                str(observed.st_size),
                str(observed.st_mtime_ns),
                str(observed.st_ctime_ns),
            ]


@pytest.mark.parametrize(
    ("installation_kind", "user_settings", "shell_settings", "mode", "enabled"),
    [
        ("unregistered", {}, {}, "user", "false"),
        ("managed", {}, {}, "user", "false"),
        ("managed", {}, {"MODE": "dev"}, "dev", "true"),
        ("stale-editable", {}, {}, "user", "false"),
        ("editable", {}, {}, "dev", "true"),
        ("editable", {"MODE": "user"}, {}, "user", "false"),
        ("editable", {}, {"MODE": "user"}, "user", "false"),
        ("editable", {"ENABLED": "false"}, {}, "dev", "false"),
        ("unregistered", {"MODE": "dev"}, {}, "dev", "true"),
        ("unregistered", {"MODE": "dev", "ENABLED": "false"}, {}, "dev", "false"),
        ("unregistered", {"MODE": "dev"}, {"ENABLED": "false"}, "dev", "false"),
        ("unregistered", {"ENABLED": "true"}, {}, "user", "true"),
    ],
)
def test_launch_resolves_bughunter_from_installation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    installation_kind: str,
    user_settings: dict[str, str],
    shell_settings: dict[str, str],
    mode: str,
    enabled: str,
) -> None:
    from ltcook.config.app import APP_RC

    environment = {
        "HOME": str(tmp_path),
        "USERPROFILE": str(tmp_path),
        "APPDATA": str(tmp_path / "config"),
        "LOCALAPPDATA": str(tmp_path / "data"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
        "LTCOOK_INTERNAL_EDITABLE_CHECKOUT": str(tmp_path / "inherited"),
        **{f"LTCOOK_BUGHUNTER_{key}": value for key, value in shell_settings.items()},
    }
    user_config = APP_RC.paths(environment=environment).require("config")
    user_config.mkdir(parents=True)
    (user_config / APP_RC.schema.user_dotenv_filename).write_text(
        "".join(
            f"LTCOOK_BUGHUNTER_{key}={value}\n" for key, value in user_settings.items()
        ),
        encoding="utf-8",
    )

    project = tmp_path / "project"
    project.mkdir()
    (project / APP_RC.schema.workspace_dotenv_filename).write_text(
        "LTCOOK_BUGHUNTER_MODE=user\nLTCOOK_BUGHUNTER_ENABLED=false\n",
        encoding="utf-8",
    )
    checkout = tmp_path / "registered-checkout"
    checkout.mkdir()
    if installation_kind != "unregistered":
        snapshot = launch.resolve_global_config(environment=environment)
        revision = "fixture-revision"
        installed = replace(
            snapshot,
            paths=replace(
                snapshot.paths,
                source="installation",
                installation=replace(snapshot.paths.installation, revision=revision),
            ),
        )
        active_runtime = (
            EditableCheckout(checkout, checkout / ".venv")
            if installation_kind in {"editable", "stale-editable"}
            else RuntimeSlot(
                uuid4(),
                ProjectSnapshot("1" * 64, "2" * 64, "3" * 40),
                RuntimeSelection("3.13"),
            )
        )
        inspection = SimpleNamespace(
            status="ready",
            revision="outdated" if installation_kind == "stale-editable" else revision,
            record=SimpleNamespace(active_runtime=active_runtime),
        )
        monkeypatch.setattr(launch, "resolve_global_config", lambda **_: installed)
        monkeypatch.setattr(
            launch,
            "APP_RC",
            SimpleNamespace(
                installation=lambda **_: SimpleNamespace(inspect=lambda: inspection)
            ),
        )

    result = launch.resolve_launch(project, original_environment=environment)

    assert result.environment["LTCOOK_BUGHUNTER_MODE"] == mode
    assert result.environment["LTCOOK_BUGHUNTER_ENABLED"] == enabled
    assert result.environment.get("LTCOOK_INTERNAL_EDITABLE_CHECKOUT") == (
        str(checkout) if installation_kind == "editable" else None
    )


def test_markerless_launch_uses_global_app_rc_without_creating_selection_files(
    tmp_path,
):
    from ltcook.config.app import APP_RC

    project = tmp_path / "existing-project"
    project.mkdir()
    user_home = tmp_path / "home"
    appdata_root = tmp_path / "data"
    config_root = tmp_path / "config"
    environment = {
        "HOME": str(user_home),
        "USERPROFILE": str(user_home),
        "APPDATA": str(config_root),
        "LOCALAPPDATA": str(appdata_root),
        "XDG_CONFIG_HOME": str(config_root),
        "XDG_DATA_HOME": str(appdata_root),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
        "LTCOOK_WORKSPACE": str(tmp_path / "stale-workspace"),
    }
    paths = APP_RC.paths(environment=environment)
    user_config = paths.require("config")
    user_config.mkdir(parents=True)
    global_auth = tmp_path / "global-auth"
    (user_config / APP_RC.schema.user_dotenv_filename).write_text(
        f"LTCOOK_TEAM=global-team\nLTCOOK_PI_AUTH_DIR={global_auth}\n"
        "LTCOOK_SESSION_MEMORY_DELEGATION=false\n",
        encoding="utf-8",
    )
    registry_file = APP_RC.workspaces(environment=environment).registry_path()
    marker_file = project / APP_RC.schema.workspace_dotenv_filename

    def inspect_setting(shell):
        result = CliRunner().invoke(
            launch.launch_cli,
            ["inspect-enabled", "--workspace", str(project)],
            env={
                "LTCOOK_INSPECT_ENABLED": "false",
                "LTCOOK_SHELL_PROVENANCE": json.dumps(shell),
            },
        )
        assert result.exit_code == 0, result.output
        return result.output

    global_launch = launch.resolve_launch(project, original_environment=environment)

    assert global_launch.environment["LTCOOK_TEAM"] == "global-team"
    assert global_launch.environment["LTCOOK_MODEL_LOCAL_CPU"] == "lfm3:1.7b-qad-q4_0"
    assert global_launch.environment["LTCOOK_MODEL_LOCAL_EVALS"] == "bonsai-2:27b"
    assert global_launch.environment["LTCOOK_SESSION_MEMORY_DELEGATION"] == "false"
    assert global_launch.environment["LTCOOK_INSPECT_ENABLED"] == "true"
    assert global_launch.environment["LTCOOK_TOOL_OUTPUT_COMPRESSION_ENABLED"] == "true"
    assert inspect_setting(environment) == "true\n"

    opted_out = launch.resolve_launch(
        project,
        original_environment={
            **environment,
            "LTCOOK_INSPECT_ENABLED": "false",
            "LTCOOK_TOOL_OUTPUT_COMPRESSION_ENABLED": "false",
        },
    )
    assert opted_out.environment["LTCOOK_INSPECT_ENABLED"] == "false"
    assert opted_out.environment["LTCOOK_TOOL_OUTPUT_COMPRESSION_ENABLED"] == "false"
    assert global_launch.environment["LTCOOK_SHARED_SKILLS_DIR"] == str(
        (user_home / ".agents" / "skills").resolve()
    )
    assert global_launch.environment["LTCOOK_PI_AUTH_DIR"] == str(global_auth.resolve())
    assert global_launch.environment["LTCOOK_WORKSPACE"] == str(project.resolve())
    assert not marker_file.exists()
    assert not registry_file.exists()
    assert global_launch.environment["LTCOOK_RUNTIME_STATE_DIR"] == str(
        paths.require("state") / "runtime"
    )
    assert global_launch.environment["LTCOOK_GUIDANCE_DIR"] == str(
        paths.require("config") / "guidance"
    )
    assert global_launch.environment["LTCOOK_DATABASE"] == str(
        paths.require("state") / "runtime" / "coordination.sqlite"
    )

    marker_file.write_text(
        f"LTCOOK_TEAM=project-team\nLTCOOK_PI_AUTH_DIR={tmp_path / 'project-auth'}\n"
        f"LTCOOK_RUNTIME_STATE_DIR={project / 'state'}\n"
        f"LTCOOK_GUIDANCE_DIR={project / 'guidance'}\n"
        f"LTCOOK_DATABASE={project / 'coordination.sqlite'}\n"
        "LTCOOK_INSPECT_ENABLED=false\n",
        encoding="utf-8",
    )
    project_launch = launch.resolve_launch(project, original_environment=environment)

    assert project_launch.environment["LTCOOK_TEAM"] == "project-team"
    assert inspect_setting(environment) == "false\n"
    assert (
        inspect_setting({**environment, "LTCOOK_INSPECT_ENABLED": "true"}) == "true\n"
    )
    assert project_launch.environment["LTCOOK_PI_AUTH_DIR"] == str(
        global_auth.resolve()
    )
    assert not registry_file.exists()
    for key in (
        "LTCOOK_RUNTIME_STATE_DIR",
        "LTCOOK_GUIDANCE_DIR",
        "LTCOOK_RIED_CACHE_DIR",
        "LTCOOK_DATABASE",
    ):
        assert project_launch.environment[key] == global_launch.environment[key]


@pytest.mark.parametrize("connection", [None, "", "named-podman-connection"])
def test_launch_exports_only_nonempty_podman_connection(tmp_path, connection):
    environment = {
        "HOME": str(tmp_path),
        "USERPROFILE": str(tmp_path),
        "APPDATA": str(tmp_path / "config"),
        "LOCALAPPDATA": str(tmp_path / "data"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
    }
    if connection is not None:
        environment["CONTAINER_CONNECTION"] = connection

    result = launch.resolve_launch(original_environment=environment)

    if connection:
        assert result.environment["CONTAINER_CONNECTION"] == connection
    else:
        assert "CONTAINER_CONNECTION" not in result.environment


@pytest.mark.parametrize("user_enabled", [None, False])
def test_workspace_services_use_global_settings_and_original_shell(
    tmp_path: Path, user_enabled: bool | None
) -> None:
    from ltcook.config.app import APP_RC

    project = tmp_path / "project"
    project.mkdir()
    shell = {
        "HOME": str(tmp_path / "home"),
        "USERPROFILE": str(tmp_path / "home"),
        "APPDATA": str(tmp_path / "config"),
        "LOCALAPPDATA": str(tmp_path / "data"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
    }
    keys = (
        "LTCOOK_WORKSPACE_ORGANIZER_ENABLED",
        "LTCOOK_WORKSPACE_ORGANIZER_AUTO_ARCHIVE",
        "LTCOOK_RENAMER_ENABLED",
        "LTCOOK_RENAMER_WORKSPACES",
        "LTCOOK_RENAMER_TABS",
    )
    if user_enabled is not None:
        config = APP_RC.paths(environment=shell).require("config")
        config.mkdir(parents=True)
        (config / APP_RC.schema.user_dotenv_filename).write_text(
            "".join(f"{key}={str(user_enabled).lower()}\n" for key in keys),
            encoding="utf-8",
        )
    expected = "true" if user_enabled is None else "false"
    project_value = "false" if user_enabled is None else "true"
    (project / APP_RC.schema.workspace_dotenv_filename).write_text(
        "".join(f"{key}={project_value}\n" for key in keys), encoding="utf-8"
    )

    resolved = launch.resolve_launch(project, original_environment=shell)
    assert {key: resolved.environment[key] for key in keys} == dict.fromkeys(
        keys, expected
    )

    shell["LTCOOK_RENAMER_TABS"] = project_value
    inherited = {
        **resolved.environment,
        "LTCOOK_SHELL_PROVENANCE": json.dumps(shell),
    }
    resumed = launch.resolve_launch(project, original_environment=inherited)
    assert resumed.environment["LTCOOK_RENAMER_TABS"] == project_value
    assert resumed.environment["LTCOOK_RENAMER_WORKSPACES"] == expected


class Section:
    def __init__(self, values, **attributes):
        self.values = values
        self.__dict__.update(attributes)

    def current_env_mapping(self, *, prefixed, include_empty):
        assert prefixed is True
        assert include_empty is True
        return self.values


def _native_config():
    return SimpleNamespace(
        paseo=SimpleNamespace(home=""),
        pi=SimpleNamespace(command="", home=""),
        runtime=SimpleNamespace(
            api_token="secret-value",
            paseo_listen="127.0.0.1:6767",
            paseo_password="secret-value",
            medium_model="anthropic/claude-sonnet-5-5",
            ollama_endpoint="http://localhost:11435/",
            tiny_local_model="hf.co/Test/model:Q8_0",
            local_cpu_model="lfm3:1.7b-qad-q4_0",
            local_evals_model="bonsai-2:27b",
        ),
        crawl4ai=SimpleNamespace(api_token="secret-value"),
        searxng=SimpleNamespace(secret="secret-value"),
        web=SimpleNamespace(
            searxng_url="http://127.0.0.1:8080",
            crawl4ai_url="http://127.0.0.1:11235",
            ssrf_allow_ranges="127.0.0.0/8,::1/128",
        ),
    )


def test_workspace_launch_uses_shell_provenance_before_resolving(monkeypatch, tmp_path):
    source_root = tmp_path / "source-root"
    original = {
        "LTCOOK_TEAM": "shell-team",
        "SHELL_ONLY": "preserved",
        "LTCOOK_JS_ROOT": str(source_root),
    }
    process_environment = {
        "LTCOOK_TEAM": "root-resolved-team",
        "LTCOOK_SHELL_PROVENANCE": json.dumps(original),
    }
    seen = {}
    config = SimpleNamespace(
        app=Section(
            {
                "LTCOOK_TEAM": "workspace-team",
                "LTCOOK_WORKSPACE": str(tmp_path / "root-workspace"),
            },
            deployment="",
        ),
        runtime=Section(
            {
                "LTCOOK_MODEL_SMOL": "workspace-model",
                "LTCOOK_MODEL_LOCAL_CPU": "workspace-cpu-model",
                "LTCOOK_MODEL_LOCAL_EVALS": "workspace-evals-model",
                "LTCOOK_TEAM": "workspace-team",
            },
            pi_auth_dir="~/.pi/agent",
            state_dir="",
            guidance_dir="",
            database="",
            local_inference="off",
            colgrep_mode="auto",
            ollama_endpoint="http://127.0.0.1:11434",
            tiny_local_model="fixture-model",
            local_cpu_model="global-cpu-model",
            local_evals_model="global-evals-model",
            summarizer_keep_alive=-1,
            summarizer_generation="",
            session_memory_delegation=False,
        ),
        web=Section({"LTCOOK_CRAWL4AI_URL": ""}),
        pi=Section({}),
        workspace_organizer=Section({"LTCOOK_WORKSPACE_ORGANIZER_ENABLED": "true"}),
        renamer=Section({"LTCOOK_RENAMER_ENABLED": "true"}),
        bughunter=Section({"LTCOOK_BUGHUNTER_ENABLED": "true"}),
    )

    class Resolved:
        workspace = tmp_path
        paths = SimpleNamespace(
            source="default",
            installation=InstallationSnapshot(tmp_path / "installation", None, None),
            require=lambda _kind: tmp_path / "appdata",
        )

        def build(self, bundle):
            return config

    def resolve_config(workspace_root, *, environment):
        seen["workspace"] = Path(workspace_root)
        seen["environment"] = environment
        return Resolved()

    class GlobalResolved(Resolved):
        def build(self, bundle):
            values = dict(vars(config))
            values["bughunter"] = Section({"LTCOOK_BUGHUNTER_ENABLED": "false"})
            return SimpleNamespace(**values)

    monkeypatch.setattr(
        launch, "resolve_global_config", lambda **_kwargs: GlobalResolved()
    )
    monkeypatch.setattr(launch, "resolve_config", resolve_config)
    result = launch.resolve_launch(tmp_path, original_environment=process_environment)

    assert seen["workspace"] == tmp_path
    assert seen["environment"] == original
    assert result.environment["LTCOOK_TEAM"] == "workspace-team"
    assert result.environment["LTCOOK_BUGHUNTER_ENABLED"] == "false"
    assert result.environment["LTCOOK_WORKSPACE"] == str(tmp_path.resolve())
    assert result.environment["LTCOOK_JS_ROOT"] == str(tmp_path / "source-root")
    assert result.environment["PATH"].split(os.pathsep)[1] == str(
        source_root / "node_modules" / ".bin"
    )
    assert result.environment["LTCOOK_MODEL_SMOL"] == "workspace-model"
    assert result.environment["LTCOOK_MODEL_TINY_LOCAL"] == "fixture-model"
    assert result.environment["LTCOOK_MODEL_LOCAL_CPU"] == "global-cpu-model"
    assert result.environment["LTCOOK_MODEL_LOCAL_EVALS"] == "global-evals-model"
    assert result.environment["SHELL_ONLY"] == "preserved"
    assert "LTCOOK_SHELL_PROVENANCE" not in result.environment
    next_launch = launch.resolve_launch(
        tmp_path, original_environment=process_environment
    )
    assert (
        result.environment["LTCOOK_SESSION"]
        != next_launch.environment["LTCOOK_SESSION"]
    )
    resumed = launch.resolve_launch(
        tmp_path,
        original_environment={
            **original,
            "LTCOOK_SESSION": result.environment["LTCOOK_SESSION"],
        },
    )
    assert resumed.environment["LTCOOK_SESSION"] == result.environment["LTCOOK_SESSION"]
    assert (
        resumed.environment["PI_CODING_AGENT_DIR"]
        == result.environment["PI_CODING_AGENT_DIR"]
    )


def test_production_javascript_root_defaults_under_deployment(monkeypatch, tmp_path):
    config = SimpleNamespace(
        app=Section({}, deployment=""),
        runtime=Section(
            {},
            pi_auth_dir="~/.pi/agent",
            state_dir="",
            guidance_dir="",
            database="",
            local_inference="off",
            colgrep_mode="auto",
            ollama_endpoint="http://127.0.0.1:11434",
            tiny_local_model="fixture-model",
            local_cpu_model="fixture-cpu-model",
            local_evals_model="fixture-evals-model",
            summarizer_keep_alive=-1,
            summarizer_generation="",
            session_memory_delegation=False,
        ),
        web=Section({}),
        pi=Section({}),
        workspace_organizer=Section({"LTCOOK_WORKSPACE_ORGANIZER_ENABLED": "true"}),
        renamer=Section({"LTCOOK_RENAMER_ENABLED": "true"}),
        bughunter=Section({"LTCOOK_BUGHUNTER_ENABLED": "false"}),
    )

    class Resolved:
        workspace = None
        paths = SimpleNamespace(
            source="default",
            installation=InstallationSnapshot(tmp_path / "installation", None, None),
            require=lambda _kind: tmp_path / "appdata",
        )

        def build(self, bundle):
            return config

    monkeypatch.setattr(launch, "resolve_global_config", lambda **_kwargs: Resolved())
    monkeypatch.setattr(
        launch, "resolve_config", lambda workspace, *, environment: Resolved()
    )
    user_home = tmp_path / "user-home"
    result = launch.resolve_launch(
        None,
        original_environment={
            "HOME": str(user_home),
            "LTCOOK_WORKSPACE": "stale-workspace",
            "LTCOOK_SESSION": "stale-session",
        },
    )

    assert result.environment["LTCOOK_JS_ROOT"] == str(
        tmp_path / "appdata" / "deployment" / "app"
    )
    assert result.environment["PASEO_HOME"] == str(
        tmp_path / "appdata" / "deployment" / "paseo"
    )
    assert Path(result.environment["PASEO_HOME"]).is_relative_to(
        tmp_path / "appdata" / "deployment"
    )
    assert result.workspace_root is None
    assert "LTCOOK_WORKSPACE" not in result.environment
    assert "LTCOOK_SESSION" not in result.environment
    assert result.environment["PI_CODING_AGENT_DIR"] == str(
        tmp_path / "appdata" / "deployment" / "pi"
    )
    assert result.environment["LTCOOK_PI_AUTH_DIR"] == str(
        (user_home / ".pi" / "agent").resolve()
    )


def test_pi_documents_keep_secrets_out_of_json_and_write_private_files(tmp_path):
    config = _native_config()
    deployment = tmp_path / "deployment"
    pi_home = deployment / "workspaces" / "workspace" / "pi"
    paseo_config = deployment / "paseo" / "config.json"
    paseo_config.parent.mkdir(parents=True)
    paseo_config.write_text('{"user-owned": true}\n', encoding="utf-8")
    documents = pi_documents(
        config,
        owned_dir=deployment / "app",
        pi_home=pi_home,
    )
    rendered = json.dumps(list(documents.values()))

    document = documents[pi_home / "web-search.json"]
    assert document["provider"] == "searxng"
    assert document["webSearch"] == {"allowedProviders": ["searxng"]}
    assert "searchRouting" not in document
    assert document["fetchRouting"] == {
        "providers": ["http", "crawl4ai"],
        "allowRemoteHostedProviders": False,
    }
    assert document["fetch"] == {
        "allowedModes": ["readable", "raw"],
        "defaultMode": "readable",
    }
    assert set(documents) == {pi_home / "web-search.json", pi_home / "models.json"}
    assert (
        documents[pi_home / "models.json"]["providers"]["ollama"]["models"][0][
            "contextWindow"
        ]
        == 65536
    )
    assert documents[pi_home / "models.json"]["providers"]["ollama"]["models"][0][
        "thinkingLevelMap"
    ] == {"off": "none", "low": "low", "high": "high"}
    providers = documents[pi_home / "models.json"]["providers"]
    local = providers["ollama"]["models"][1]
    assert local["id"] == config.runtime.tiny_local_model
    assert local["baseUrl"] == "http://localhost:11435/v1"
    assert local["thinkingLevelMap"] == {
        "off": "none",
        "minimal": None,
        "low": "low",
        "medium": None,
        "high": "high",
        "xhigh": None,
        "max": None,
    }
    local_models = {model["id"]: model for model in providers["ollama"]["models"]}
    for ollama_tag in (
        config.runtime.local_cpu_model,
        config.runtime.local_evals_model,
    ):
        assert local_models[ollama_tag]["baseUrl"] == "http://localhost:11435/v1"
        assert local_models[ollama_tag]["thinkingLevelMap"]["off"] == "none"
    for provider, api in (
        ("openai", "openai-responses"),
        ("openai-codex", "openai-codex-responses"),
    ):
        sol = providers[provider]["models"][0]
        assert sol["id"] == "gpt-6.2-sol"
        assert sol["api"] == api
        assert sol["thinkingLevelMap"]["xhigh"] == "xhigh"
    assert config.runtime.medium_model == "anthropic/claude-sonnet-5-5"
    terra = providers["openai-codex"]["models"][1]
    assert terra["id"] == "gpt-6.1-terra"
    assert terra["api"] == "openai-codex-responses"
    assert terra["thinkingLevelMap"]["high"] == "high"
    assert terra["thinkingLevelMap"]["xhigh"] is None
    assert "$CRAWL4AI_API_TOKEN" in rendered
    assert "secret-value" not in rendered
    assert all("context7" not in document for document in documents.values())

    written = write_pi_config(
        config,
        owned_dir=deployment / "app",
        pi_home=pi_home,
    ).output_hashes
    assert set(written) == set(documents)
    assert all(path.stat().st_mode & 0o777 == 0o600 for path in written)
    assert {path.parent for path in written} == {pi_home}
    assert json.loads(paseo_config.read_text(encoding="utf-8")) == {"user-owned": True}


def test_pi_writer_preserves_unrelated_local_models(tmp_path):
    config = _native_config()
    deployment = tmp_path / "deployment"
    pi_home = deployment / "workspaces" / "workspace" / "pi"
    pi_home.mkdir(parents=True)
    models_path = pi_home / "models.json"
    models_path.write_text(json.dumps({"providers": {"custom": {"models": []}}}))

    write_pi_config(config, owned_dir=deployment / "app", pi_home=pi_home)

    models = json.loads(models_path.read_text())
    assert "custom" in models["providers"]
    assert "ollama" in models["providers"]


def test_pi_writer_references_the_apprc_anthropic_key_without_storing_it(tmp_path):
    config = _native_config()
    deployment = tmp_path / "deployment"
    pi_home = deployment / "workspaces" / "workspace" / "pi"
    pi_home.mkdir(parents=True)
    models_path = pi_home / "models.json"
    models_path.write_text(
        json.dumps({"providers": {"anthropic": {"headers": {"x-user": "kept"}}}})
    )

    write_pi_config(config, owned_dir=deployment / "app", pi_home=pi_home)
    assert "apiKey" not in json.loads(models_path.read_text())["providers"]["anthropic"]

    write_pi_config(
        config,
        owned_dir=deployment / "app",
        pi_home=pi_home,
        runtime_environment={"LTCOOK_ANTHROPIC_API_KEY": "sk-ant-api-fixture"},
    )
    rendered = models_path.read_text()
    assert "sk-ant-api-fixture" not in rendered
    assert json.loads(rendered)["providers"]["anthropic"] == {
        "headers": {"x-user": "kept"},
        "apiKey": "$LTCOOK_ANTHROPIC_API_KEY",
    }


def test_pi_writer_waits_for_canonical_home_before_reading_or_publishing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = _native_config()
    deployment = tmp_path / "deployment"
    pi_home = (deployment / "pi").resolve()
    pi_home.mkdir(parents=True)
    aliased_home = deployment / "unused" / ".." / "pi"
    models_path = pi_home / "models.json"
    web_path = pi_home / "web-search.json"
    models_path.write_text("invalid JSON until the holder finishes", encoding="utf-8")
    web_path.write_text("held configuration", encoding="utf-8")

    def immediate_lock(path: Path, *, timeout: int, mode: int) -> FileLock:
        return FileLock(path, timeout=0, mode=mode)

    monkeypatch.setattr(pi_config, "FileLock", immediate_lock)
    with FileLock(pi_home / ".ltcook-pi-config.lock"):
        with pytest.raises(
            ValueError, match="Timed out waiting to write Pi configuration"
        ):
            write_pi_config(config, owned_dir=deployment / "app", pi_home=aliased_home)
        assert web_path.read_text(encoding="utf-8") == "held configuration"
        models_path.write_text(
            json.dumps({"providers": {"custom": {"models": []}}}), encoding="utf-8"
        )

    written = write_pi_config(
        config, owned_dir=deployment / "app", pi_home=aliased_home
    ).output_hashes
    assert written == {
        path: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in (models_path, web_path)
    }
    models = json.loads(models_path.read_text(encoding="utf-8"))
    assert models["providers"]["custom"] == {"models": []}


def test_native_preparation_discards_reuse_after_waiting_for_shared_writer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    deployment = tmp_path / "deployment"
    pi_home = (deployment / "pi").resolve()
    pi_home.mkdir(parents=True)
    lock_path = pi_home / ".ltcook-pi-config.lock"
    lock_holder = FileLock(lock_path)

    def resolved_launch(
        workspace: Path,
        *,
        original_environment,
        preparation_inputs: launch.NativePreparationInputs,
    ) -> launch.LaunchConfig:
        preparation_inputs.identity_paths.add(workspace)
        return launch.LaunchConfig(
            {
                "LTCOOK_DEPLOYMENT_DIR": str(deployment),
                "PI_CODING_AGENT_DIR": str(pi_home),
            },
            _native_config(),
            workspace,
        )

    monkeypatch.setattr(launch, "resolve_launch", resolved_launch)
    launch.prepare_native_command(tmp_path)
    assert json.loads(capsys.readouterr().out)["reusable"] is True

    def contended_lock(path: Path, *, timeout: int, mode: int) -> FileLock:
        writer = FileLock(path, timeout=timeout, mode=mode)
        acquire = writer.acquire

        def acquire_after_holder(*, blocking: bool = True):
            if blocking:
                lock_holder.release()
            return acquire(blocking=blocking)

        monkeypatch.setattr(writer, "acquire", acquire_after_holder)
        return writer

    monkeypatch.setattr(pi_config, "FileLock", contended_lock)
    with lock_holder:
        launch.prepare_native_command(tmp_path)

    result = json.loads(capsys.readouterr().out)
    assert result["reusable"] is False
    assert result["outputHashes"] == {
        str(path): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in (pi_home / "models.json", pi_home / "web-search.json")
    }


def test_pi_writer_retains_the_prior_local_model_after_alias_edit(tmp_path):
    config = _native_config()
    deployment = tmp_path / "deployment"
    pi_home = deployment / "workspaces" / "workspace" / "pi"
    write_pi_config(config, owned_dir=deployment / "app", pi_home=pi_home)

    write_pi_config(
        config,
        owned_dir=deployment / "app",
        pi_home=pi_home,
        runtime_environment={
            "LTCOOK_MODEL_TINY_LOCAL": "hf.co/Other/model:Q8_0",
            "LTCOOK_OLLAMA_ENDPOINT": "http://127.0.0.1:11436",
        },
    )

    providers = json.loads((pi_home / "models.json").read_text())["providers"]
    models = {model["id"]: model for model in providers["ollama"]["models"]}
    assert models["hf.co/Test/model:Q8_0"]["baseUrl"] == "http://localhost:11435/v1"
    assert models["hf.co/Other/model:Q8_0"]["baseUrl"] == "http://127.0.0.1:11436/v1"
    assert len(providers["ollama"]["models"]) == 5


@pytest.mark.parametrize(
    "harness", ["pi", pytest.param("codex", marks=pytest.mark.codex)]
)
def test_model_launcher_forwards_native_arguments_and_exit_code(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, harness: str
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    deployment = tmp_path / "deployment"
    js_root = deployment / "app"
    node = deployment / "node"
    native = js_root / "runtime/dist/main.js"
    native.parent.mkdir(parents=True)
    node.touch()
    native.touch()
    pi_home = deployment / "pi"
    environment = {
        "LTCOOK_NODE_EXECUTABLE": str(node),
        "LTCOOK_JS_ROOT": str(js_root),
        "LTCOOK_DEPLOYMENT_DIR": str(deployment),
        "PI_CODING_AGENT_DIR": str(pi_home),
    }
    monkeypatch.setattr(
        launch,
        "resolve_launch",
        lambda path: launch.LaunchConfig(environment, LtcookConfig(), path.resolve()),
    )
    calls = []

    def run(arguments, *, cwd, env, check):
        calls.append((arguments, cwd, dict(env)))
        assert check is False
        return SimpleNamespace(returncode=17)

    monkeypatch.setattr(launch.subprocess, "run", run)
    result = CliRunner().invoke(
        launch.launch_cli,
        [
            "model",
            harness,
            "@plan",
            "--workspace",
            str(workspace),
            "--reasoning",
            "high",
            "--",
            "--fixture-option",
            "prompt with spaces",
        ],
    )

    assert result.exit_code == 17, result.output
    [(arguments, cwd, child_environment)] = calls
    assert cwd == workspace
    assert arguments == [
        str(node),
        str(native),
        "model-launch",
        harness,
        "@plan",
        "high",
        "--",
        "--fixture-option",
        "prompt with spaces",
    ]
    if harness == "pi":
        assert child_environment["LTCOOK_PI_MODELS_PATH"] == str(
            pi_home / "models.json"
        )
        assert (pi_home / "models.json").is_file()
    else:
        assert "LTCOOK_PI_MODELS_PATH" not in child_environment
        assert not pi_home.exists()


def test_pi_writer_refuses_external_home_without_overwriting_files(tmp_path):
    deployment = tmp_path / "deployment"
    external_home = tmp_path / "outside"
    external_home.mkdir()
    existing_file = external_home / "web-search.json"
    existing_file.write_text("user-owned data\n", encoding="utf-8")

    with pytest.raises(
        ValueError,
        match=r"PI_CODING_AGENT_DIR must resolve inside the LTCook deployment\.",
    ):
        write_pi_config(
            _native_config(),
            owned_dir=deployment / "app",
            pi_home=external_home,
        )

    assert existing_file.read_text(encoding="utf-8") == "user-owned data\n"


def _runtime_environment(tmp_path):
    deployment = tmp_path / "deployment"
    return {
        "LTCOOK_TEAM": "default-minimal",
        "LTCOOK_API_LISTEN": "127.0.0.1:48731",
        "LTCOOK_API_TOKEN": "test-only-token",
        "LTCOOK_DEPLOYMENT_DIR": str(deployment),
        "LTCOOK_DATABASE": str(deployment / "coordination.sqlite"),
    }


def _record_ready_installation(shell: dict[str, str], tmp_path: Path):
    from ltcook.config.app import APP_RC

    paths = APP_RC.paths(environment=shell)
    record = InstallationRecord(
        schema_version=3,
        identity=InstallationIdentity("ltcook", "ltcook", "ltcook", None, ("ltcook",)),
        command_name="ltcook",
        generation_id=uuid4(),
        support_version="fixture",
        placement=InstallationPlacement.from_paths(paths, APP_RC.schema.paths),
        status="ready",
        active_runtime=EditableCheckout(
            tmp_path / "checkout", tmp_path / "environment"
        ),
    )
    with installation_lock(paths.installation.directory):
        write_record(paths.installation.directory, record, expected_revision=None)
    return paths.installation.directory, record.generation_id


@pytest.fixture
def admitted_runtime_environment(tmp_path: Path):
    home = tmp_path / "home"
    shell = {"HOME": str(home), "USERPROFILE": str(home)}
    directory, generation = _record_ready_installation(shell, tmp_path)
    return {
        **_runtime_environment(tmp_path),
        "LTCOOK_INTERNAL_INSTALLATION_DIR": str(directory),
        "LTCOOK_INTERNAL_INSTALLATION_GENERATION": str(generation),
    }


@pytest.mark.parametrize(
    ("address", "expected"),
    [
        ("127.0.0.1:48731", "http://127.0.0.1:48731"),
        ("[::1]:48731", "http://[::1]:48731"),
    ],
)
def test_runtime_api_url_accepts_only_loopback(address, expected):
    from ltcook._runtime_client import runtime_api_url

    assert runtime_api_url(address) == expected


@pytest.mark.parametrize(
    "address",
    [
        "localhost:48731",
        "0.0.0.0:48731",
        "127.0.0.1:0",
        "127.0.0.1:65536",
        "[::1]48731",
        "https://127.0.0.1:48731",
    ],
)
def test_runtime_api_url_rejects_non_loopback_or_malformed(address):
    from ltcook._runtime_client import RuntimeClientError, runtime_api_url

    with pytest.raises(RuntimeClientError):
        runtime_api_url(address)


def test_probe_requires_full_authenticated_installation_identity(monkeypatch, tmp_path):
    from ltcook import _runtime_client as client

    environment = _runtime_environment(tmp_path)
    payload = {
        "teamSelection": "default-minimal",
        "instanceId": "d30f894c-5fdc-4fa6-aa83-9829f64be3c4",
        "deploymentRoot": str(Path(environment["LTCOOK_DEPLOYMENT_DIR"]).resolve()),
        "databasePath": str(Path(environment["LTCOOK_DATABASE"]).resolve()),
        "paseoListen": "127.0.0.1:6767",
        "backendLogPath": None,
        "paseoLogPath": str(tmp_path / "paseo" / "daemon.log"),
        "telemetryLogPath": str(tmp_path / "runtime.jsonl"),
    }

    class Response:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self):
            return json.dumps(payload).encode()

    seen = []

    def open_request(request, *, timeout):
        seen.append((request, timeout))
        return Response()

    monkeypatch.setattr(client._HTTP, "open", open_request)
    status = client.probe_runtime(environment)
    assert isinstance(status, client.RuntimeStatus)
    assert status.instance_id == payload["instanceId"]
    request, timeout = seen[0]
    assert request.full_url.endswith("/v1/status")
    assert request.get_method() == "GET"
    assert request.get_header("Authorization") == "Bearer test-only-token"
    assert timeout == 1


@pytest.mark.parametrize(
    ("exception", "expected"),
    [
        (TimeoutError(), "starting"),
        (urllib.error.URLError(TimeoutError()), "starting"),
        (
            urllib.error.URLError(OSError(errno.ETIMEDOUT, "timed out")),
            "starting",
        ),
        (
            urllib.error.URLError(OSError(errno.ECONNREFUSED, "refused")),
            None,
        ),
    ],
)
def test_probe_distinguishes_starting_from_absent(
    monkeypatch, tmp_path, exception, expected
):
    import socket

    from ltcook import _runtime_client as client

    monkeypatch.setattr(
        client._HTTP, "open", lambda *_args, **_kwargs: (_ for _ in ()).throw(exception)
    )
    with socket.socket() as owner:
        owner.bind(("127.0.0.1", 0))
        owner.listen()
        environment = _runtime_environment(tmp_path)
        environment["LTCOOK_API_LISTEN"] = f"127.0.0.1:{owner.getsockname()[1]}"
        assert client.probe_runtime(environment) == expected


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("deploymentRoot", "/other/deployment"),
        ("databasePath", "/other/database.sqlite"),
        ("instanceId", "not-a-uuid"),
    ],
)
def test_probe_rejects_mismatched_or_incompatible_status(
    monkeypatch, tmp_path, field, value
):
    from ltcook import _runtime_client as client

    environment = _runtime_environment(tmp_path)
    payload = {
        "teamSelection": "default-minimal",
        "instanceId": "d30f894c-5fdc-4fa6-aa83-9829f64be3c4",
        "deploymentRoot": str(Path(environment["LTCOOK_DEPLOYMENT_DIR"]).resolve()),
        "databasePath": str(Path(environment["LTCOOK_DATABASE"]).resolve()),
        "paseoListen": "127.0.0.1:6767",
        "backendLogPath": None,
        "paseoLogPath": str(tmp_path / "paseo" / "daemon.log"),
        "telemetryLogPath": str(tmp_path / "runtime.jsonl"),
    }
    payload[field] = value

    class Response:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self):
            return json.dumps(payload).encode()

    monkeypatch.setattr(client._HTTP, "open", lambda *_args, **_kwargs: Response())
    with pytest.raises(client.RuntimeClientError):
        client.probe_runtime(environment)


@pytest.mark.parametrize("restart", [False, True])
def test_start_runtime_appends_private_capture_and_original_provenance(
    monkeypatch, tmp_path, restart, admitted_runtime_environment
):
    from ltcook import _runtime_client as client

    deployment = tmp_path / "deployment"
    node = tmp_path / "node"
    native = tmp_path / "app" / "runtime" / "dist" / "main.js"
    node.touch()
    native.parent.mkdir(parents=True)
    native.touch()
    environment = admitted_runtime_environment
    environment.update(
        {"LTCOOK_NODE_EXECUTABLE": str(node), "LTCOOK_JS_ROOT": str(tmp_path / "app")}
    )
    capture = deployment / "logs" / "backend.log"
    capture.parent.mkdir(parents=True)
    capture.write_bytes(b"prior output\n")
    observed = {}

    class Process:
        pass

    def spawn(arguments, **kwargs):
        observed["arguments"] = arguments
        observed["kwargs"] = kwargs
        return Process()

    monkeypatch.setattr(client.subprocess, "Popen", spawn)
    instance_id = uuid4() if restart else None
    started = client.start_runtime(
        environment,
        workspace_root=None,
        shell_environment={"SHELL_ONLY": "original"},
        detached=True,
        restart_instance_id=instance_id,
    )
    assert started.backend_offset == len(b"prior output\n")
    expected = [str(node), str(native)]
    if instance_id is not None:
        expected.extend(("--restart-instance-id", str(instance_id)))
    assert observed["arguments"] == expected
    assert observed["kwargs"]["stdin"] == client.subprocess.DEVNULL
    assert observed["kwargs"]["stderr"] == client.subprocess.STDOUT
    assert observed["kwargs"]["start_new_session"] == (os.name == "posix")
    assert (
        observed["kwargs"]["env"]["LTCOOK_SHELL_PROVENANCE"]
        == '{"SHELL_ONLY":"original"}'
    )
    assert observed["kwargs"]["env"]["LTCOOK_BACKEND_LOG_PATH"] == str(capture)
    assert capture.read_bytes() == b"prior output\n"
    if os.name == "posix":
        assert capture.stat().st_mode & 0o777 == 0o600


def test_start_runtime_retains_missing_prerequisite_evidence(
    tmp_path, admitted_runtime_environment
):
    from ltcook import _runtime_client as client

    environment = admitted_runtime_environment
    environment.update(
        {
            "LTCOOK_NODE_EXECUTABLE": str(tmp_path / "missing-node"),
            "LTCOOK_JS_ROOT": str(tmp_path / "app"),
        }
    )
    with pytest.raises(client.RuntimeClientError, match="prerequisites"):
        client.start_runtime(
            environment, workspace_root=None, shell_environment={}, detached=True
        )
    capture = tmp_path / "deployment" / "logs" / "backend.log"
    assert "[launcher.prerequisites-missing]" in capture.read_text()


def test_start_runtime_refuses_linked_capture(
    monkeypatch, tmp_path, admitted_runtime_environment
):
    from ltcook import _runtime_client as client

    deployment = tmp_path / "deployment"
    deployment.mkdir()
    (deployment / "logs").symlink_to(tmp_path, target_is_directory=True)
    node = tmp_path / "node"
    node.touch()
    native = tmp_path / "app" / "runtime" / "dist" / "main.js"
    native.parent.mkdir(parents=True)
    native.touch()
    environment = admitted_runtime_environment
    environment.update(
        {"LTCOOK_NODE_EXECUTABLE": str(node), "LTCOOK_JS_ROOT": str(tmp_path / "app")}
    )
    monkeypatch.setattr(
        client.subprocess,
        "Popen",
        lambda *_args, **_kwargs: pytest.fail("unsafe log path must prevent spawn"),
    )
    with pytest.raises(client.RuntimeClientError, match="unsafe runtime log directory"):
        client.start_runtime(
            environment, workspace_root=None, shell_environment={}, detached=True
        )


def test_start_runtime_refuses_an_old_generation_before_creating_logs(
    monkeypatch, tmp_path, admitted_runtime_environment
):
    from ltcook import _runtime_client as client

    environment = admitted_runtime_environment | {
        "LTCOOK_INTERNAL_INSTALLATION_GENERATION": str(uuid4()),
        "LTCOOK_JS_ROOT": str(tmp_path / "app"),
        "LTCOOK_NODE_EXECUTABLE": str(tmp_path / "node"),
    }
    monkeypatch.setattr(
        client.subprocess,
        "Popen",
        lambda *_args, **_kwargs: pytest.fail("stale authority must prevent spawn"),
    )

    with pytest.raises(client.RuntimeClientError, match="Ready LTCook installation"):
        client.start_runtime(
            environment, workspace_root=None, shell_environment={}, detached=True
        )

    assert not (tmp_path / "deployment" / "logs").exists()


def test_shell_provenance_cannot_be_nested_as_an_environment_value():
    provenance = json.dumps(
        {"SHELL_ONLY": "preserved", "LTCOOK_SHELL_PROVENANCE": "nested"}
    )
    assert launch._shell_environment({"LTCOOK_SHELL_PROVENANCE": provenance}) == {
        "SHELL_ONLY": "preserved"
    }


def test_explicit_global_runtime_reuses_ready_owner_without_session_or_spawn(
    monkeypatch, secret_start_environment
):
    from ltcook._runtime_client import RuntimeStatus

    status = RuntimeStatus(
        "d30f894c-5fdc-4fa6-aa83-9829f64be3c4",
        "/deployment",
        "/deployment/database.sqlite",
        "127.0.0.1:6767",
        "/deployment/logs/backend.log",
        "/deployment/paseo/daemon.log",
        "/deployment/logs/runtime.jsonl",
        local_inference={"requested": "off", "enabled": False},
        colgrep_mode="auto",
    )
    configuration = launch.LaunchConfig(
        {
            "LTCOOK_TEAM": "default-minimal",
            "LTCOOK_INTERNAL_LOCAL_INFERENCE": '{"requested":"off","enabled":false}',
            "LTCOOK_COLGREP_MODE": "auto",
        },
        None,
        None,
    )
    monkeypatch.setattr(
        launch, "_shell_environment", lambda _environment: secret_start_environment
    )
    monkeypatch.setattr(launch, "ensure_service_secrets", lambda _environment: None)
    monkeypatch.setattr(
        launch, "resolve_launch", lambda *_args, **_kwargs: configuration
    )
    monkeypatch.setattr(launch, "probe_runtime", lambda _environment: status)
    monkeypatch.setattr(
        launch,
        "_open_existing_runtime",
        lambda *_args: pytest.fail("global reuse must not open a project session"),
    )
    monkeypatch.setattr(
        launch,
        "start_runtime",
        lambda *_args, **_kwargs: pytest.fail("ready owner must not be spawned again"),
    )
    assert launch.launch_runtime(None) is None


@pytest.fixture
def secret_start_environment(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    native = tmp_path / "deployment/app/runtime/dist/main.js"
    native.parent.mkdir(parents=True)
    native.touch()
    node = tmp_path / "node"
    node.touch()
    shell = {
        "HOME": str(tmp_path / "home"),
        "USERPROFILE": str(tmp_path / "home"),
        "APPDATA": str(tmp_path / "config"),
        "LOCALAPPDATA": str(tmp_path / "data"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
        "LTCOOK_JS_ROOT": str(tmp_path / "deployment/app"),
        "LTCOOK_NODE_EXECUTABLE": str(node),
        "CRAWL4AI_API_TOKEN": "shell-crawl-token",
    }
    _record_ready_installation(shell, tmp_path)
    return shell


@pytest.mark.parametrize("command", ["runtime", "desktop", "service-start"])
def test_start_persists_missing_secrets_before_the_child_uses_them(
    monkeypatch, tmp_path, secret_start_environment, command
):
    from ltcook import _browser
    from ltcook._runtime_client import RuntimeStatus
    from ltcook.config.app import APP_RC
    from ltcook.config.bundle import LtcookConfig

    shell = {**secret_start_environment, "LTCOOK_LOCAL_INFERENCE": "off"}
    monkeypatch.setenv("LTCOOK_SHELL_PROVENANCE", json.dumps(shell))
    monkeypatch.setenv("LTCOOK_API_TOKEN", "overlay-must-not-be-used")
    captured = []
    status = RuntimeStatus(
        "d30f894c-5fdc-4fa6-aa83-9829f64be3c4",
        "/deployment",
        "/deployment/database.sqlite",
        "127.0.0.1:6767",
        "/deployment/logs/backend.log",
        "/deployment/paseo/daemon.log",
        "/deployment/logs/runtime.jsonl",
        local_inference={"requested": "off", "enabled": False},
        colgrep_mode="auto",
    )

    def probe(environment):
        captured.append(dict(environment))
        return status

    def service_process(*_arguments, env, **_kwargs):
        captured.append(dict(env))
        return SimpleNamespace(stdout="", stderr="", returncode=0)

    monkeypatch.setattr(launch, "probe_runtime", probe)
    monkeypatch.setattr(launch.subprocess, "run", service_process)
    monkeypatch.setattr(_browser, "open_paseo_url", lambda _url: None)
    monkeypatch.setattr(launch, "follow_runtime_logs", lambda *_args, **_kwargs: 0)

    def start():
        if command == "runtime":
            launch.launch_runtime(None)
        elif command == "desktop":
            assert launch.desktop_command() == 0
        else:
            launch.service_action("start", tmp_path / "workspace")

    start()
    configuration = (
        APP_RC.manage(environment=shell)
        .inspect(include_workspace=False)
        .resolved.build(LtcookConfig)
    )
    assert configuration.runtime.api_token
    assert configuration.runtime.api_token != "overlay-must-not-be-used"
    assert configuration.searxng.secret
    assert configuration.crawl4ai.api_token == "shell-crawl-token"
    assert captured[-1]["LTCOOK_API_TOKEN"] == configuration.runtime.api_token
    assert captured[-1]["SEARXNG_SECRET"] == configuration.searxng.secret
    assert captured[-1]["CRAWL4AI_API_TOKEN"] == "shell-crawl-token"
    config_root = Path(shell["XDG_CONFIG_HOME"])
    persisted = {
        path.relative_to(config_root): path.read_bytes()
        for path in config_root.rglob("*")
        if path.is_file()
    }
    assert any(
        configuration.runtime.api_token.encode() in content
        for content in persisted.values()
    )
    assert any(
        configuration.searxng.secret.encode() in content
        for content in persisted.values()
    )
    assert all(b"shell-crawl-token" not in content for content in persisted.values())
    start()
    assert captured[-1]["LTCOOK_API_TOKEN"] == configuration.runtime.api_token
    assert persisted == {
        path.relative_to(config_root): path.read_bytes()
        for path in config_root.rglob("*")
        if path.is_file()
    }


@pytest.mark.parametrize("action", ["status", "stop", "logs"])
def test_read_only_service_actions_leave_missing_secrets_unwritten(
    monkeypatch, tmp_path, secret_start_environment, action
):
    shell = secret_start_environment
    monkeypatch.setenv("LTCOOK_SHELL_PROVENANCE", json.dumps(shell))
    captured = []

    def service_process(*_arguments, env, **_kwargs):
        captured.append(dict(env))
        return SimpleNamespace(stdout="", stderr="", returncode=0)

    monkeypatch.setattr(launch.subprocess, "run", service_process)
    launch.service_action(action, tmp_path / "workspace")

    assert captured[-1]["LTCOOK_API_TOKEN"] == ""
    assert captured[-1]["SEARXNG_SECRET"] == ""
    assert not Path(shell["XDG_CONFIG_HOME"]).exists()


def test_bare_completion_dispatches_to_typer_without_starting_runtime(
    monkeypatch,
):
    import importlib

    app_module = importlib.import_module("ltcook.cli.app")
    calls = []
    monkeypatch.setenv("_LTCOOK_COMPLETE", "bash_source")
    monkeypatch.setattr(app_module.sys, "argv", ["ltcook"])
    monkeypatch.setattr(
        app_module, "app", lambda *args, **kwargs: calls.append((args, kwargs))
    )
    monkeypatch.setattr(
        app_module,
        "desktop_command",
        lambda: pytest.fail("completion must not start the desktop runtime"),
    )
    app_module.main()
    assert calls == [((), {})]


def test_inspection_and_authenticated_stop_do_not_initialize_secrets(monkeypatch):
    import importlib

    import typer

    app_module = importlib.import_module("ltcook.cli.app")
    monkeypatch.setattr(
        app_module, "resolve_launch", lambda *_args: SimpleNamespace(environment={})
    )
    monkeypatch.setattr(app_module, "stop_runtime", lambda _environment: 0)
    monkeypatch.setattr(
        launch,
        "ensure_service_secrets",
        lambda *_args: pytest.fail("read-only commands must not create secrets"),
    )

    assert app_module._host_diagnostics()["package"] == "ltcook"
    with pytest.raises(typer.Exit):
        app_module.stop_cmd()


def test_unavailable_or_incompatible_runtime_never_spawns_or_opens_browser(
    monkeypatch, capsys, secret_start_environment
):
    from ltcook._runtime_client import RuntimeClientError

    configuration = launch.LaunchConfig({"LTCOOK_TEAM": "default-minimal"}, None, None)
    monkeypatch.setattr(
        launch, "_shell_environment", lambda _environment: secret_start_environment
    )
    monkeypatch.setattr(launch, "ensure_service_secrets", lambda _environment: None)
    monkeypatch.setattr(
        launch, "resolve_launch", lambda *_args, **_kwargs: configuration
    )
    monkeypatch.setattr(
        launch,
        "probe_runtime",
        lambda _environment: (_ for _ in ()).throw(
            RuntimeClientError("The configured runtime token was rejected.")
        ),
    )
    monkeypatch.setattr(
        launch,
        "start_runtime",
        lambda *_args, **_kwargs: pytest.fail("incompatible owner must not spawn"),
    )
    assert launch.desktop_command() == 1
    assert "token was rejected" in capsys.readouterr().err


@pytest.mark.parametrize("transport", [ConnectionResetError, BrokenPipeError])
def test_pinned_owner_wait_handles_listener_close(monkeypatch, transport):
    from ltcook import _runtime_client as client

    def closing(_environment, **_kwargs):
        try:
            raise transport("listener closed during request")
        except OSError as error:
            raise client.RuntimeClientError("Could not read status") from error

    monkeypatch.setattr(client, "probe_runtime", closing)
    assert client._probe_pinned({}, "observed-instance") == "starting"


def test_timeout_on_unowned_port_allows_startup(monkeypatch, tmp_path):
    import socket

    from ltcook import _runtime_client as client

    with socket.socket() as unused:
        unused.bind(("127.0.0.1", 0))
        port = unused.getsockname()[1]
    environment = _runtime_environment(tmp_path)
    environment["LTCOOK_API_LISTEN"] = f"127.0.0.1:{port}"
    monkeypatch.setattr(
        client._HTTP,
        "open",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(TimeoutError()),
    )
    assert client.probe_runtime(environment) is None


@pytest.mark.parametrize("mode", ["on", "off"])
def test_evaluation_context_excludes_credentials_and_does_not_write_native_state(
    tmp_path, monkeypatch, capsys, mode
):
    for key in tuple(os.environ):
        if key.startswith(("LTCOOK_", "PI_", "PASEO_")):
            monkeypatch.delenv(key)
    for key, value in {
        "HOME": str(tmp_path / "home"),
        "USERPROFILE": str(tmp_path / "home"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
        "APPDATA": str(tmp_path / "config"),
        "LOCALAPPDATA": str(tmp_path / "data"),
        "OPENAI_API_KEY": "evaluation-secret-sentinel",
        "ANTHROPIC_API_KEY": "evaluation-secret-sentinel",
        "LTCOOK_ANTHROPIC_API_KEY": "evaluation-secret-sentinel",
        "LTCOOK_API_TOKEN": "evaluation-secret-sentinel",
        "LTCOOK_LOCAL_INFERENCE": mode,
        "LTCOOK_MODEL_LOCAL_EVALS": "fixture-local-evals:latest",
        "LTCOOK_SUMMARIZER_GENERATION": '{"think":false,"options":{"num_ctx":4096,"num_predict":128,"temperature":0.1}}',
    }.items():
        monkeypatch.setenv(key, value)
    launch.evaluation_context(None)
    output = capsys.readouterr().out
    context = json.loads(output)
    assert context["teamSelection"]
    assert context["sharedSkillsDirectory"]
    assert context["guidanceDirectory"]
    assert "webConfiguration" in context
    assert context["localInferenceEnabled"] is (mode == "on")
    if mode == "on":
        assert context["localEvalsModel"] == "fixture-local-evals:latest"
        assert (
            context["summarization"]["model"] == "hf.co/XHToken/Spark-X2.6-4B-GGUF:Q8_0"
        )
        assert (
            json.loads(context["summarization"]["generation"])["options"]["num_ctx"]
            == 4096
        )
    else:
        assert "localEvalsModel" not in context
        assert "summarization" not in context
    assert "evaluation-secret-sentinel" not in output
    assert not list(tmp_path.rglob("models.json"))
    assert not list(tmp_path.rglob("auth.json"))


def test_evaluation_context_rejects_unregistered_workspace_before_launch(
    tmp_path, monkeypatch
):
    import ltcook.config.app as app_config

    manager = SimpleNamespace(
        inspect=lambda **kwargs: SimpleNamespace(
            resolved=SimpleNamespace(workspace=None)
        )
    )
    monkeypatch.setattr(
        app_config, "APP_RC", SimpleNamespace(manage=lambda **kwargs: manager)
    )

    def unexpected_resolution(*args, **kwargs):
        raise AssertionError("unregistered workspace reached launch resolution")

    monkeypatch.setattr(launch, "resolve_launch", unexpected_resolution)
    with pytest.raises(ValueError, match="registered with AppRC"):
        launch.evaluation_context(tmp_path)


def test_runtime_requests_never_forward_credentials_across_redirects(
    monkeypatch, tmp_path
):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread
    from types import SimpleNamespace

    import ltcook.cli.eval as eval_cli
    from ltcook._runtime_client import RuntimeClientError

    seen = []
    source_tokens = []

    class Destination(BaseHTTPRequestHandler):
        def do_POST(self):
            seen.append(self.headers.get("Authorization"))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *_args):
            pass

    destination = ThreadingHTTPServer(("127.0.0.1", 0), Destination)

    class Source(BaseHTTPRequestHandler):
        def do_POST(self):
            source_tokens.append(self.headers.get("Authorization"))
            if self.path == "/success":
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok": true}')
                return
            if self.path == "/unauthorized":
                self.send_response(401)
                self.end_headers()
                return
            if self.path == "/echo-token":
                self.send_response(401, "private-test-token")
                self.end_headers()
                return
            if self.path == "/v1/command":
                self.send_response(400)
                self.end_headers()
                self.wfile.write(b'{"error":"echo private-test-token"}')
                return
            if self.path == "/malformed":
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"not JSON")
                return
            self.send_response(302)
            self.send_header(
                "Location", f"http://127.0.0.1:{destination.server_port}/stolen"
            )
            self.end_headers()

        def log_message(self, *_args):
            pass

    source = ThreadingHTTPServer(("127.0.0.1", 0), Source)
    threads = [
        Thread(target=server.serve_forever, daemon=True)
        for server in (source, destination)
    ]
    for thread in threads:
        thread.start()
    try:
        environment = {
            "LTCOOK_API_LISTEN": f"127.0.0.1:{source.server_port}",
            "LTCOOK_API_TOKEN": "private-test-token",
            "LTCOOK_INTERNAL_LOCAL_INFERENCE": '{"requested":"off","enabled":false}',
            "LTCOOK_COLGREP_MODE": "auto",
            "LTCOOK_SESSION": "session",
            "LTCOOK_TEAM": "default",
        }
        assert eval_cli._call(environment, "/success") == {"ok": True}
        with pytest.raises(RuntimeClientError, match="401"):
            eval_cli._call(environment, "/unauthorized")
        with pytest.raises(RuntimeClientError) as failure:
            eval_cli._call(environment, "/echo-token")
        assert "private-test-token" not in str(failure.value)
        assert "<redacted>" in str(failure.value)
        with pytest.raises(
            RuntimeClientError, match="Agent Evals runtime request failed"
        ):
            eval_cli._call(environment, "/malformed")
        with pytest.raises(RuntimeClientError, match="redirect"):
            eval_cli._call(environment, "/v1/evals/list")
        status = SimpleNamespace(
            local_inference={"requested": "off", "enabled": False}, colgrep_mode="auto"
        )
        monkeypatch.setattr(launch, "probe_runtime", lambda _environment: status)
        config = SimpleNamespace(environment=environment, workspace_root=tmp_path)
        with pytest.raises(RuntimeClientError, match="redirect"):
            launch._open_existing_runtime(config, {})
        from ltcook import _runtime_client

        monkeypatch.setattr(
            _runtime_client, "probe_runtime", lambda _environment: object()
        )
        with pytest.raises(RuntimeClientError) as failure:
            _runtime_client.send_runtime_command(
                environment, "session", {"type": "fixture"}
            )
        assert "private-test-token" not in str(failure.value)
        assert "<redacted>" in str(failure.value)
        assert seen == []
        assert source_tokens == ["Bearer private-test-token"] * 7
    finally:
        for server in (source, destination):
            server.shutdown()
            server.server_close()
        for thread in threads:
            thread.join()


def test_model_alias_settings_share_launch_precedence_and_save_only_user_values(
    tmp_path: Path,
) -> None:
    from ltcook.config.app import APP_RC

    shell = {
        "HOME": str(tmp_path / "home"),
        "USERPROFILE": str(tmp_path / "home"),
        "APPDATA": str(tmp_path / "config"),
        "LOCALAPPDATA": str(tmp_path / "data"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "XDG_DATA_HOME": str(tmp_path / "data"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "XDG_STATE_HOME": str(tmp_path / "state"),
    }
    user_file = APP_RC.manage(environment=shell).setup().user_dotenv
    assert user_file is not None
    user_file.write_text(
        "LTCOOK_TEAM=kept-team\nLTCOOK_MODEL_SMART=openai/user-model\n",
        encoding="utf-8",
    )
    workspace = tmp_path / "project"
    workspace.mkdir()
    marker = workspace / APP_RC.schema.workspace_dotenv_filename
    marker_text = (
        "LTCOOK_MODEL_SMART=openai/workspace-model\n"
        "LTCOOK_MODEL_TINY_LOCAL=workspace-ollama:tag\n"
    )
    marker.write_text(marker_text, encoding="utf-8")
    key = "LTCOOK_MODEL_SMART"

    def request(*args: str, payload: dict[str, str | None] | None = None):
        result = CliRunner().invoke(
            launch.launch_cli,
            ["model-alias-settings", *args],
            env={
                "LTCOOK_SHELL_PROVENANCE": json.dumps(shell),
                key: "ignored-startup-model",
            },
            input=json.dumps(payload) if payload is not None else None,
        )
        assert result.exit_code == 0, result.output
        return json.loads(result.stdout)

    scoped = request("--workspace", str(workspace))["settings"]
    assert scoped[key] == {
        "savedValue": "openai/user-model",
        "effectiveValue": "openai/workspace-model",
        "source": "workspace",
    }
    assert scoped["LTCOOK_MODEL_TINY_LOCAL"]["source"] == "default"
    assert (
        scoped["LTCOOK_MODEL_TINY_LOCAL"]["effectiveValue"]
        == launch.resolve_launch(workspace, original_environment=shell).environment[
            "LTCOOK_MODEL_TINY_LOCAL"
        ]
    )

    edit = {
        "setting": key,
        "value": "openai/new-release",
        "expectedSavedValue": "openai/user-model",
    }
    shell[key] = "openai/shell-model"
    result = request("--edit", payload=edit)["settings"][key]
    assert result == {
        "savedValue": "openai/new-release",
        "effectiveValue": "openai/shell-model",
        "source": "shell",
    }
    assert "Refresh the editor" in request("--edit", payload=edit)["error"]
    shell.pop(key)
    assert request()["settings"][key]["effectiveValue"] == "openai/new-release"
    reset = {**edit, "value": None, "expectedSavedValue": "openai/new-release"}
    result = request("--edit", payload=reset)["settings"][key]
    assert result["savedValue"] is None
    assert result["source"] == "default"
    assert (
        request("--workspace", str(workspace))["settings"][key]["source"] == "workspace"
    )
    assert "LTCOOK_TEAM=kept-team" in user_file.read_text(encoding="utf-8")
    assert marker.read_text(encoding="utf-8") == marker_text


def test_running_policy_conflict_requires_restart():
    from ltcook._runtime_client import (
        RuntimeClientError,
        check_runtime_inference_policy,
    )

    status = SimpleNamespace(
        local_inference={"requested": "on", "enabled": True},
        colgrep_mode="cpu",
    )
    environment = {
        "LTCOOK_INTERNAL_LOCAL_INFERENCE": '{"requested":"off","enabled":false}',
        "LTCOOK_COLGREP_MODE": "cpu",
    }
    with pytest.raises(
        RuntimeClientError, match="Restart LTCook.*LTCOOK_LOCAL_INFERENCE"
    ):
        check_runtime_inference_policy(status, environment)
