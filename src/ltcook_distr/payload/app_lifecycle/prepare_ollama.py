"""Prepare LTCook's host-local Ollama service and acquire models on demand."""

from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import time
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from filelock import FileLock

from ._common import SetupError, download, no_links, run, write_json

BASE_MODEL = "bonsai-2:27b"
EVAL_MODEL = "ltcook-bonsai-2-27b-ctx65536:latest"
CONTEXT_TOKENS = 65536
ENDPOINT = "http://127.0.0.1:11434"


def _has_expected_context(modelfile: object) -> bool:
    return isinstance(modelfile, str) and any(
        re.fullmatch(rf"\s*PARAMETER\s+num_ctx\s+{CONTEXT_TOKENS}\s*", line)
        for line in modelfile.splitlines()
    )


def _port_is_open() -> bool:
    with socket.socket() as probe:
        return probe.connect_ex(("127.0.0.1", 11434)) == 0


class _NoOllamaRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise SetupError(
            "The configured Ollama service redirected its loopback request."
        )


_HTTP = build_opener(ProxyHandler({}), _NoOllamaRedirect())


def _json(url: str, *, timeout: float = 3, data: object | None = None) -> dict:
    request = Request(
        url,
        data=json.dumps(data).encode() if data is not None else None,
        headers={"Content-Type": "application/json"},
    )
    try:
        with _HTTP.open(request, timeout=timeout) as response:
            value = json.load(response)
    except (OSError, URLError, json.JSONDecodeError) as exc:
        raise SetupError(f"Ollama endpoint is unavailable or invalid: {url}") from exc
    if not isinstance(value, dict):
        raise SetupError("Ollama returned an invalid JSON response.")
    return value


def local_ollama_endpoint(value: str) -> str:
    """Validate and normalize the Ollama origin used for local models.

    :param value: AppRC's Ollama endpoint.
    :return: HTTP loopback origin with an explicit port.
    """
    parsed = urlsplit(value.strip())
    if (
        parsed.scheme != "http"
        or parsed.hostname not in {"127.0.0.1", "::1", "localhost"}
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
        or not parsed.port
    ):
        raise ValueError(
            "Configure the Ollama endpoint as an HTTP loopback URL with a port."
        )
    return f"{parsed.scheme}://{parsed.netloc}"


def _install_ollama(deployment: Path, environment: dict[str, str]) -> str:
    """Use Ollama's official platform installer; never invoke Windows from WSL."""
    system = platform.system()
    if system == "Linux":
        script = deployment / "ollama-install.sh"
        download("https://ollama.com/install.sh", script)
        run(["sh", str(script)], environment=environment)
        executable = shutil.which("ollama", path=environment.get("PATH"))
    elif system == "Windows":
        if platform.machine().lower() not in {"amd64", "x86_64"}:
            raise SetupError("The official Ollama Windows installer supports x64 only.")
        installer = deployment / "OllamaSetup.exe"
        download("https://ollama.com/download/OllamaSetup.exe", installer)
        run([str(installer)], environment=environment)
        executable = shutil.which("ollama.exe", path=environment.get("PATH"))
    elif system == "Darwin":
        raise SetupError(
            "Ollama is missing. Install the official macOS application from "
            "https://ollama.com/download/macOS, then rerun LTCook setup."
        )
    else:
        raise SetupError(f"Official Ollama installation is unsupported on {system}.")
    if not executable:
        raise SetupError(
            "Official Ollama installer completed but ollama was not found."
        )
    return executable


def _wait_for_server(
    environment: dict[str, str], executable: str | None
) -> tuple[bool, str, int | None]:
    try:
        version = _json(f"{ENDPOINT}/api/version")["version"]
        return False, str(version), None
    except (SetupError, KeyError):
        pass
    if _port_is_open():
        raise SetupError("Port 11434 is occupied by a non-Ollama local service.")
    if executable is None:
        raise SetupError("A healthy Ollama API exists, but no executable is available.")
    if os.name != "nt" and executable.lower().endswith((".exe", ".cmd", ".bat")):
        raise SetupError(
            "Select a native Linux Ollama executable for this installation."
        )
    try:
        child = subprocess.Popen(
            [executable, "serve"],
            env={**environment, "OLLAMA_HOST": "127.0.0.1:11434"},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=os.name != "nt",
        )
    except OSError as exc:
        raise SetupError("Could not start the LTCook Ollama service.") from exc
    for _ in range(60):
        if child.poll() is not None:
            raise SetupError("LTCook-owned Ollama exited before becoming ready.")
        try:
            version = _json(f"{ENDPOINT}/api/version")["version"]
            return True, str(version), child.pid
        except (SetupError, KeyError):
            time.sleep(0.5)
    child.terminate()
    child.wait(timeout=5)
    raise SetupError("Ollama did not become ready on the loopback endpoint.")


def prepare_ollama(appdata: Path, *, environment: dict[str, str] | None = None) -> Path:
    """Reuse or install the service without downloading or inspecting models."""
    env = dict(os.environ if environment is None else environment)
    deployment = appdata / "deployment"
    deployment.mkdir(parents=True, exist_ok=True, mode=0o700)
    receipt_path = deployment / "ollama.json"
    no_links(receipt_path)
    executable = (
        env.get("LTCOOK_OLLAMA_EXECUTABLE")
        or shutil.which("ollama", path=env.get("PATH"))
        or shutil.which("ollama.exe", path=env.get("PATH"))
    )
    endpoint = local_ollama_endpoint(env.get("LTCOOK_OLLAMA_ENDPOINT", ENDPOINT))
    installed = False
    try:
        server_version = str(_json(f"{endpoint}/api/version")["version"])
        owned_process, version, process_id = False, server_version, None
    except (SetupError, KeyError):
        if endpoint != ENDPOINT:
            raise SetupError(
                f"Start the configured Ollama service at {endpoint}."
            ) from None
        if _port_is_open():
            raise SetupError("Port 11434 is occupied by a non-Ollama local service.")
        if executable is None:
            executable = _install_ollama(deployment, env)
            installed = True
        owned_process, version, process_id = _wait_for_server(env, executable)
    write_json(
        receipt_path,
        {
            "schema": 2,
            "endpoint": endpoint,
            "executable": str(Path(executable).resolve()) if executable else None,
            "version": version,
            "ollama_installed_by_ltcook": installed,
            "server_started_by_ltcook": owned_process,
            "server_process_id": process_id,
            "ready": True,
        },
    )
    return receipt_path


def _installed(endpoint: str, model: str) -> bool:
    models = _json(f"{endpoint}/api/tags").get("models")
    if not isinstance(models, list):
        raise SetupError("Ollama returned an invalid model inventory.")
    canonical = model if ":" in model.rsplit("/", 1)[-1] else f"{model}:latest"
    return any(
        isinstance(entry, dict) and entry.get("name") in {model, canonical}
        for entry in models
    )


def prepare_model(deployment: Path, endpoint: str, model: str) -> None:
    """Acquire one exact Ollama model under the installation's shared lock.

    :param deployment: Installation-owned deployment directory.
    :param endpoint: AppRC-selected loopback endpoint.
    :param model: Configured model tag admitted by the caller.
    """
    endpoint = local_ollama_endpoint(endpoint)
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}", model):
        raise SetupError("Configure a valid Ollama model tag.")
    deployment.mkdir(parents=True, exist_ok=True, mode=0o700)
    no_links(deployment)
    # > Lock the endpoint, since the base and derived Bonsai tags share weights.
    identity = hashlib.sha256(endpoint.encode()).hexdigest()[:16]
    lock = deployment / f".ollama-models-{identity}.lock"
    no_links(lock)
    with FileLock(lock, timeout=3600, mode=0o600):
        present = _installed(endpoint, model)
        if present and model != EVAL_MODEL:
            return

        def pull(tag: str) -> None:
            print(f"Downloading Ollama model {tag}", flush=True)
            result = _json(
                f"{endpoint}/api/pull",
                timeout=3600,
                data={"model": tag, "stream": False},
            )
            if result.get("status") != "success":
                raise SetupError(f"Ollama could not download {tag}.")

        if model != EVAL_MODEL:
            pull(model)
        elif not present:
            if not _installed(endpoint, BASE_MODEL):
                pull(BASE_MODEL)
            print(f"Preparing Ollama model {model}", flush=True)
            result = _json(
                f"{endpoint}/api/create",
                timeout=3600,
                data={
                    "model": model,
                    "from": BASE_MODEL,
                    "stream": False,
                    "parameters": {"num_ctx": CONTEXT_TOKENS},
                },
            )
            if result.get("status") != "success":
                raise SetupError(f"Ollama could not prepare {model}.")
        if not _installed(endpoint, model):
            raise SetupError(f"Ollama did not publish {model}.")
        if model == EVAL_MODEL:
            detail = _json(f"{endpoint}/api/show", data={"model": model})
            if not _has_expected_context(detail.get("modelfile")):
                raise SetupError(
                    f"Ollama did not confirm the {CONTEXT_TOKENS}-token context."
                )


def main() -> None:
    """Run the private model preparation command used by the runtime."""
    import sys

    if len(sys.argv) != 4:
        raise SystemExit(
            "Expected deployment directory, local endpoint, and model tag."
        )
    try:
        from ltcook.config.local_inference import resolve_local_inference
        from ltcook.config.pi_config import resolve_global_config
        from ltcook.config.sections.runtime import RuntimeSettings

        resolved = os.environ.get("LTCOOK_INTERNAL_LOCAL_INFERENCE")
        global_config = (
            resolve_global_config() if not resolved or not sys.argv[1] else None
        )
        if resolved:
            selected = json.loads(resolved)
            enabled = isinstance(selected, dict) and selected.get("enabled") is True
        else:
            assert global_config is not None
            enabled = resolve_local_inference(
                global_config.build(RuntimeSettings), os.environ
            ).enabled
        if not enabled:
            raise SetupError("Local LLM inference is disabled by installation policy.")
        if sys.argv[1]:
            deployment = Path(sys.argv[1])
        else:
            assert global_config is not None
            deployment = global_config.paths.require("appdata") / "deployment"
        prepare_model(deployment, sys.argv[2], sys.argv[3])
    except (OSError, RuntimeError, ValueError) as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
