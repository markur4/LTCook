"""Keep compiled payloads intact across SDK cleanup, wheel building, and setup."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest
from apprc.distribution import build_project_snapshot, read_distribution_spec

from ltcook_dev.packaging.package_assets import REQUIRED_PASEO_PLUGIN_ASSETS
from ltcook_distr import build_native

ROOT = Path(__file__).resolve().parents[3]
INSTALLATION_ICONS = ("assets/LTCook-Icon-Final.png", "assets/LTCook-Icon-Final.ico")


def _committed_project(root: Path) -> str:
    """Commit maintained Python sources without any live generated payload.

    :param root: Private fixture repository, separate from the working checkout.
    :return: Full immutable fixture commit consumed by the SDK exporter.
    """
    root.mkdir()
    for name in ("pyproject.toml", "uv.lock", "README.md", "LICENSE"):
        source = ROOT / name
        if source.is_file():
            shutil.copyfile(source, root / name)
    for name in INSTALLATION_ICONS:
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, target)
    for package in ("ltcook", "ltcook_distr", "ltcook_dev"):
        shutil.copytree(
            ROOT / "src" / package,
            root / "src" / package,
            ignore=shutil.ignore_patterns(
                "__pycache__", "*.pyc", "bundle", "bundle.zip", "artifacts", "_support"
            ),
        )
    shutil.copytree(ROOT / "modules/modes", root / "modules/modes")
    shutil.copytree(ROOT / "runtime/resources/modes", root / "runtime/resources/modes")
    declarations = {
        "package.json": '{"name":"snapshot-fixture","private":true}',
        "package-lock.json": '{"name":"snapshot-fixture","lockfileVersion":3}',
        ".node-version": "26.13.1\n",
        "runtime/package.json": '{"name":"runtime-fixture"}',
        "containers/compose.yaml": "services: {}\n",
        "paseo-patches/build-check.js": "// snapshot update notice\n",
    }
    declarations["modules/modes/test-mode/package.json"] = json.dumps(
        {
            "name": "@ltcook/test-mode",
            "ltcookMode": {
                "apiVersion": 1,
                "id": "test-mode",
                "name": "Test Mode",
                "guidance": "guidance.md",
                "skills": [],
                "templates": [],
                "actions": [],
            },
        }
    )
    declarations["modules/modes/test-mode/guidance.md"] = (
        "Use the installed Test Mode guidance.\n"
    )
    for team in ("default", "default-minimal"):
        declarations[f"teams/{team}/package.json"] = '{"name":"' + team + '"}'
        declarations[f"teams/{team}/resources/rules.md"] = f"{team} rules\n"
    for name, content in declarations.items():
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    environment = dict(os.environ)
    for key in tuple(environment):
        if key.startswith("GIT_"):
            environment.pop(key)
    environment.update(
        {
            "GIT_AUTHOR_NAME": "Snapshot fixture",
            "GIT_AUTHOR_EMAIL": "snapshot@example.invalid",
            "GIT_COMMITTER_NAME": "Snapshot fixture",
            "GIT_COMMITTER_EMAIL": "snapshot@example.invalid",
        }
    )
    for arguments in (
        ("init", "--quiet"),
        ("add", "."),
        ("commit", "--quiet", "--no-gpg-sign", "-m", "snapshot fixture"),
    ):
        subprocess.run(
            ["git", "-C", str(root), *arguments],
            env=environment,
            check=True,
            capture_output=True,
            text=True,
        )
    return subprocess.check_output(
        ["git", "-C", str(root), "rev-parse", "HEAD"],
        env=environment,
        text=True,
    ).strip()


INITIALIZE_WHEEL = r"""
import importlib
import io
import os
import sys
import tarfile
from pathlib import Path
from uuid import uuid4
from unittest.mock import patch

wheel, appdata = map(Path, sys.argv[1:])
sys.path.insert(0, str(wheel))
from apprc.definition.installation import InstallationPlacement, OperationContext
from apprc.definition.paths import Layout
from ltcook.config.pi_config import resolve_global_config
from ltcook.config.sections.runtime import RuntimeSettings
from ltcook_distr.payload.app_lifecycle import actions
runtime = importlib.import_module('ltcook_distr.payload.app_lifecycle.prepare_runtime')
ollama = importlib.import_module('ltcook_distr.payload.app_lifecycle.prepare_ollama')
assert actions.__file__.startswith(str(wheel)), actions.__file__

def download_node(url, destination, digest=None):
    basename = destination.name.removesuffix('.tar.gz')
    with tarfile.open(destination, 'w:gz') as archive:
        if digest is not None:
            data = b'fixture brief executable\n'
            member = tarfile.TarInfo('brief')
            member.size = len(data)
            member.mode = 0o755
            archive.addfile(member, io.BytesIO(data))
            return
        for name in ('node', 'npm'):
            data = b'fixture external executable\n'
            member = tarfile.TarInfo(f'{basename}/bin/{name}')
            member.size = len(data)
            member.mode = 0o755
            archive.addfile(member, io.BytesIO(data))

def install_dependencies(arguments, *, environment, cwd=None, required=True):
    assert cwd is not None
    assert arguments[1:] == ['ci', '--omit=dev', '--no-audit', '--no-fund']
    (cwd / 'node_modules').mkdir()

context = OperationContext(
    appdata.parent / 'authority', uuid4(), uuid4(),
    InstallationPlacement(Layout(), appdata_dir=appdata, capabilities=frozenset({'appdata'})),
)
with patch.dict(os.environ, {'LTCOOK_BROWSER_ENABLED': 'false', 'LTCOOK_SERVICE_CONNECTION': 'direct'}):
    with (
        patch.object(actions, '_installation_runtime_settings',
                     lambda _, environment: resolve_global_config(environment=environment).build(RuntimeSettings)),
        patch.object(runtime, 'download', download_node),
        patch.object(runtime, 'run', install_dependencies),
        patch.object(runtime, 'prepare_colgrep', side_effect=runtime.SetupError('Offline fixture')),
        patch.object(ollama, 'prepare_ollama'),
        patch('socket.create_connection', side_effect=AssertionError('Unexpected network in package fixture')),
    ):
        actions.initialize(context)
        actions.initialize(context)
"""


def _initialize_snapshot_wheel(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Build and install an offline snapshot wheel and check the deployed payload.

    :param tmp_path: Isolated repository, package build, and deployment workspace.
    :param monkeypatch: Replace Bun calls with the prepared offline fixture.
    """
    source = tmp_path / "project"
    commit = _committed_project(source)
    expected = {
        "runtime/dist/evals/worker.js": "// evaluation worker\n",
        "runtime/dist/repository/inspect/worker.js": "// Inspect worker\n",
        "runtime/resources/evals/manifest.json": "{}",
        "runtime/resources/evals/verify.cjs": "// evaluation verifier\n",
        "runtime/dist/main.js": "export const runtime = 'snapshot-runtime';\n",
        "runtime/dist/paseo-idle-restart/register.mjs": "export {};\n",
        "runtime/dist/paseo-idle-restart/patch.mjs": "export {};\n",
        "runtime/dist/paseo-idle-restart/gate.mjs": "export {};\n",
        "runtime/dist/paseo-idle-restart/team-transition.mjs": "export {};\n",
        "runtime/dist/paseo-idle-restart/workspace-naming.mjs": "export {};\n",
        "runtime/dist/paseo-idle-restart/workflow-policy.mjs": "export {};\n",
        "runtime/dist/tools/web-mcp.js": "// snapshot web MCP bridge\n",
        "runtime/dist/tools/pi-web-access.LICENSE": "MIT fixture\n",
        "runtime/dist/team-api/index.js": "export const teamApiVersion = 2;\n",
        "runtime/dist/mode-api/index.js": "export const mode = true;\n",
        "runtime/dist/guidance-api/index.js": "export const guidance = true;\n",
        "runtime/dist/workflow-api/index.js": "export const workflow = true;\n",
        "runtime/src/team-api/index.ts": "export interface TeamPackage {}\n",
        "runtime/src/mode-api/index.ts": "export interface ModeManifest {}\n",
        "runtime/src/paseo-plugin/shared/mode-selection.ts": "export {};\n",
        "runtime/src/guidance-api/index.ts": "export interface GuidanceResource {}\n",
        "runtime/src/workflow-api/index.ts": "export interface PlanningRecord {}\n",
        "runtime/src/workflow-api/commands.ts": "export type RuntimeCommand = never;\n",
        "runtime/src/models/contracts/package.json": '{"name":"@ltcook/model-contracts"}\n',
        "runtime/src/models/contracts/index.ts": "export interface ModelContract {}\n",
        "runtime/src/models/contracts/token-estimation.ts": "export {};\n",
        "runtime/src/models/contracts/dist/index.js": "export const modelContract = true;\n",
        "runtime/src/inspection-contracts/package.json": '{"name":"@ltcook/inspection-contracts"}\n',
        **{
            f"runtime/src/inspection-contracts/{entry}": "export {};\n"
            for module in ("catalog", "instruction-audit", "diagnostic-redaction")
            for entry in (f"{module}.ts", f"dist/{module}.js")
        },
        "runtime/resources/rules/planning.md": "Required planning rule\n",
        "runtime/resources/skills/ltcook-planning/SKILL.md": "Planning skill\n",
        "runtime/dist/integrations/pi-rpc.js": "// snapshot Pi RPC\n",
        "runtime/dist/paseo-web/index.html": "<!doctype html><html><head></head></html>\n",
        "runtime/dist/paseo-web/ltcook-paseo-build.json": "{}",
        "runtime/dist/paseo-web/_expo/static/js/web/fixture.js": "// snapshot web bundle\n",
        "runtime/dist/paseo-plugin/paseo-plugin.json": '{"id":"snapshot-plugin"}',
        "runtime/dist/paseo-plugin/index.server.ts": "// snapshot server plugin\n",
        "runtime/dist/paseo-plugin/index.client.tsx": "// snapshot client plugin\n",
        "teams/default/dist/index.js": "export const team = 'default';\n",
        "teams/default-minimal/dist/index.js": "export const team = 'default-minimal';\n",
        "teams/default/resources/rules.md": "default rules\n",
        "teams/default-minimal/resources/rules.md": "default-minimal rules\n",
        "containers/compose.yaml": "services: {}\n",
    }

    def prepare(exported: Path) -> None:
        for asset in REQUIRED_PASEO_PLUGIN_ASSETS:
            name = f"runtime/dist/paseo-plugin/{asset}"
            target = exported / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(
                expected.get(name, "// snapshot plugin resource\n"), encoding="utf-8"
            )
        for name, content in expected.items():
            target = exported / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        with monkeypatch.context() as patch:
            patch.setattr(
                build_native.subprocess, "run", lambda *_args, **_kwargs: None
            )
            build_native._prepare(exported, tmp_path, commit)

    project = build_project_snapshot(
        read_distribution_spec(source),
        revision=commit,
        destination=tmp_path / "snapshot.zip",
        prepare=prepare,
    )
    assert project.source.commit == commit
    finished = tmp_path / "finished"
    with zipfile.ZipFile(project.archive) as snapshot:
        assert "src/ltcook_distr/bundle.zip" in snapshot.namelist()
        for name in INSTALLATION_ICONS:
            assert snapshot.read(name) == (ROOT / name).read_bytes()
        assert not any("dist" in Path(name).parts for name in snapshot.namelist())
        snapshot.extractall(finished)
    wheel_directory = tmp_path / "wheels"
    wheel_directory.mkdir()
    environment = dict(os.environ)
    environment.pop("PYTHONPATH", None)
    build = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "from setuptools.build_meta import build_wheel; "
                "import sys; build_wheel(sys.argv[1])"
            ),
            str(wheel_directory),
        ],
        cwd=finished,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
        timeout=120,
    )
    assert build.returncode == 0, build.stdout + build.stderr
    wheels = tuple(wheel_directory.glob("*.whl"))
    assert len(wheels) == 1
    with zipfile.ZipFile(wheels[0]) as wheel:
        assert "ltcook_distr/bundle.zip" in wheel.namelist()
        assert not any(
            name.startswith("ltcook_distr/bundle/") for name in wheel.namelist()
        )
    appdata = tmp_path / "appdata"
    appdata.mkdir()
    initialized = subprocess.run(
        [sys.executable, "-I", "-c", INITIALIZE_WHEEL, str(wheels[0]), str(appdata)],
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert initialized.returncode == 0, initialized.stdout + initialized.stderr
    deployment = appdata / "deployment"
    provenance = "runtime/dist/source-revision"
    assert (deployment / "app" / provenance).read_text(
        encoding="ascii"
    ) == f"{commit}\n"
    manifest = json.loads(
        (deployment / "app/.ltcook-build.json").read_text(encoding="utf-8")
    )
    assert provenance in manifest["files"]
    for name, content in expected.items():
        deployed = (deployment / "app" / name).read_text(encoding="utf-8")
        if name == "runtime/dist/paseo-web/index.html":
            build = json.loads(
                (deployment / "app/runtime/dist/paseo-web/ltcook-build.json").read_text(
                    encoding="utf-8"
                )
            )["build"]
            assert f'name="ltcook-web-build" content="{build}"' in deployed
        else:
            assert deployed == content
    mode_resources = [Path("runtime/resources/modes/scope.md")]
    for name in ("design", "plan", "goal"):
        package = Path("modules/modes") / f"ltcook-{name}"
        mode_resources.extend(
            (
                package / "skills" / f"{name}.md",
                package / "templates" / f"{name.upper()}.md",
            )
        )
    for resource in mode_resources:
        assert resource.as_posix() in manifest["files"]
        assert (deployment / "app" / resource).read_bytes() == (
            ROOT / resource
        ).read_bytes()
    runtime = json.loads((deployment / "runtime.json").read_text(encoding="utf-8"))
    services = json.loads((deployment / "services.json").read_text(encoding="utf-8"))
    assert runtime["node_version"] == "26.13.1"
    assert runtime["browser_available"] is False
    assert services["connection"] == "direct"

    return deployment


@pytest.mark.skipif(sys.platform != "linux", reason="Linux native payload contract.")
def test_finished_snapshot_wheel_initializes_compiled_assets(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Exercise the final SDK snapshot rather than the pre-cleanup export tree."""
    _initialize_snapshot_wheel(tmp_path, monkeypatch)


@pytest.mark.system
@pytest.mark.skipif(sys.platform != "linux", reason="Linux native payload contract.")
def test_installed_mode_is_selectable_through_the_runtime_api(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Exercise a contributed package from the clean deployed app through Core."""
    bun = shutil.which(os.environ.get("BUN", "bun"))
    assert bun, "Run the locked repository setup before checking an installed Mode"
    deployment = _initialize_snapshot_wheel(tmp_path, monkeypatch)
    selected = subprocess.run(
        [bun, "tests/runtime/system/installed-mode-catalog.ts", str(deployment)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert selected.returncode == 0, selected.stdout + selected.stderr
