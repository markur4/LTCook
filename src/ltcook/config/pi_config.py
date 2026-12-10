"""Translate AppRC declarations into LTCook-owned Pi configuration."""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from apprc import ResolveOptions
from filelock import FileLock, Timeout

from ltcook.config.app import APP_RC
from ltcook.config.bundle import LtcookConfig
from ltcook_distr.payload.app_lifecycle.prepare_ollama import (
    CONTEXT_TOKENS,
    ENDPOINT,
    EVAL_MODEL,
    local_ollama_endpoint,
)


def resolve_global_config(*, environment: Mapping[str, str] | None = None):
    """Read user settings without consulting workspace selectors or registry.

    :param environment: Original shell environment for global settings.
    :return: AppRC's immutable snapshot of user-level configuration.
    """
    return (
        APP_RC.manage(
            environment=dict(os.environ if environment is None else environment)
        )
        .inspect(include_workspace=False)
        .resolved
    )


def resolve_config(
    workspace_root: str | Path | None = None,
    *,
    environment: Mapping[str, str] | None = None,
):
    """Resolve an existing directory, retaining initialized AppRC project layers.

    :param workspace_root: Explicit project directory, or None for global settings.
    :param environment: Original shell environment, never AppRC's prior output.
    :return: An immutable AppRC snapshot, without creating project files.
    """
    shell = dict(os.environ if environment is None else environment)
    if workspace_root is None:
        return resolve_global_config(environment=shell)
    root = Path(workspace_root).expanduser().resolve()
    if not root.is_dir():
        raise ValueError(f"Workspace directory does not exist: {root}")
    if not (root / APP_RC.schema.workspace_dotenv_filename).is_file():
        return resolve_global_config(environment=shell)
    return APP_RC.resolve(ResolveOptions(workspace=str(root)), environment=shell)


def pi_documents(
    config: LtcookConfig,
    *,
    owned_dir: str | Path,
    pi_home: str | Path | None = None,
    runtime_environment: Mapping[str, str] | None = None,
) -> dict[Path, dict[str, object]]:
    """Build the Pi web configuration under LTCook-owned paths only.

    :param config: Settings resolved for one workspace.
    :param owned_dir: AppRC-owned deployment application directory.
    :param pi_home: AppRC-owned Pi home specific to this workspace.
    :param runtime_environment: Launch settings after applying global model scope.
    :return: Exact native target and JSON body.
    """
    deployment_root = Path(owned_dir).expanduser().parent.resolve()
    agent_home = (
        Path(pi_home or config.pi.home or deployment_root / "pi").expanduser().resolve()
    )
    if not agent_home.is_relative_to(deployment_root):
        raise ValueError(
            "PI_CODING_AGENT_DIR must resolve inside the LTCook deployment."
        )
    web: dict[str, object] = {
        "provider": "searxng",
        "searxngBaseUrl": config.web.searxng_url,
        "crawl4aiBaseUrl": config.web.crawl4ai_url,
        "crawl4aiApiToken": "$CRAWL4AI_API_TOKEN",
        "webSearch": {"allowedProviders": ["searxng"]},
        "workflow": "none",
        "fetch": {"allowedModes": ["readable", "raw"], "defaultMode": "readable"},
        "fetchRouting": {
            "providers": ["http", "crawl4ai"],
            "allowRemoteHostedProviders": False,
        },
        "image": {"enabled": False},
        "pdf": {"enabled": False},
        "tools": {"sourceCheck": {"enabled": False}, "curator": {"enabled": False}},
        "commands": {"curator": {"enabled": False}},
        "ssrf": {
            "allowRanges": [
                item.strip()
                for item in config.web.ssrf_allow_ranges.split(",")
                if item.strip()
            ]
        },
    }
    sol = {
        "id": "gpt-6.2-sol",
        "name": "GPT-6.2 Sol",
        "reasoning": True,
        "input": ["text", "image"],
        "thinkingLevelMap": {
            "off": None,
            "minimal": None,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": "xhigh",
            "max": "max",
        },
    }
    effective = runtime_environment or {}
    ollama_endpoint = local_ollama_endpoint(
        effective.get("LTCOOK_OLLAMA_ENDPOINT", config.runtime.ollama_endpoint)
    )
    ollama_models: list[dict[str, object]] = [
        {
            "id": EVAL_MODEL,
            "name": "LTCook Bonsai 2 27B (65536 context)",
            "contextWindow": CONTEXT_TOKENS,
            "maxTokens": 2048,
            "reasoning": True,
            "thinkingLevelMap": {"off": "none", "low": "low", "high": "high"},
        }
    ]
    configured_models = (
        ("LTCOOK_MODEL_TINY_LOCAL", config.runtime.tiny_local_model, 32768),
        ("LTCOOK_MODEL_LOCAL_CPU", config.runtime.local_cpu_model, 16384),
        ("LTCOOK_MODEL_LOCAL_EVALS", config.runtime.local_evals_model, 32768),
    )
    registered_ids = {EVAL_MODEL}
    for setting, configured_model, context_window in configured_models:
        model = effective.get(setting, configured_model).strip()
        if not model or model in registered_ids:
            continue
        registered_ids.add(model)
        ollama_models.append(
            {
                "id": model,
                "baseUrl": f"{ollama_endpoint}/v1",
                "contextWindow": context_window,
                "maxTokens": 4096,
                "reasoning": True,
                "compat": {"supportsReasoningEffort": True},
                "thinkingLevelMap": {
                    "off": "none",
                    "minimal": None,
                    "low": "low",
                    "medium": None,
                    "high": "high",
                    "xhigh": None,
                    "max": None,
                },
            }
        )
    providers: dict[str, object] = {
        "openai-codex": {
            "models": [
                {
                    **sol,
                    "api": "openai-codex-responses",
                    "baseUrl": "https://chatgpt.com/backend-api",
                },
                {
                    "id": "gpt-6.1-terra",
                    "name": "GPT-6.1 Terra",
                    "api": "openai-codex-responses",
                    "baseUrl": "https://chatgpt.com/backend-api",
                    "reasoning": True,
                    "input": ["text"],
                    "thinkingLevelMap": {
                        "off": None,
                        "minimal": None,
                        "low": None,
                        "medium": None,
                        "high": "high",
                        "xhigh": None,
                        "max": None,
                    },
                },
            ],
        },
        "openai": {
            "models": [
                {
                    **sol,
                    "api": "openai-responses",
                    "baseUrl": "https://api.openai.com/v1",
                }
            ],
        },
        "ollama": {
            "baseUrl": f"{ENDPOINT}/v1",
            "api": "openai-completions",
            "apiKey": "ollama",
            "models": ollama_models,
        },
    }
    if effective.get("LTCOOK_ANTHROPIC_API_KEY", "").strip():
        # > Pi interpolates the AppRC key at request time; models.json holds no secret.
        providers["anthropic"] = {"apiKey": "$LTCOOK_ANTHROPIC_API_KEY"}
    policy = json.loads(effective.get("LTCOOK_INTERNAL_LOCAL_INFERENCE", "null"))
    if isinstance(policy, dict) and policy.get("enabled") is False:
        providers.pop("ollama", None)
    return {
        agent_home / "web-search.json": web,
        agent_home / "models.json": {"providers": providers},
    }


def _merge_model_providers(old: dict, new: dict) -> dict:
    """Keep existing model IDs usable when a configured alias is edited."""
    providers = {**old}
    for name, managed in new.items():
        existing = old.get(name)
        if not isinstance(existing, dict):
            providers[name] = managed
            continue
        if "models" not in managed:
            providers[name] = {**existing, **managed}
            continue
        configured = existing.get("models")
        managed_models = managed["models"]
        if isinstance(configured, list):
            managed_ids = {model["id"] for model in managed_models}
            managed_models = [
                *(
                    entry
                    for entry in configured
                    if isinstance(entry, dict)
                    and isinstance(entry.get("id"), str)
                    and entry["id"] not in managed_ids
                ),
                *managed_models,
            ]
        providers[name] = {**existing, **managed, "models": managed_models}
    return providers


def _merge_existing_models(
    path: Path, document: dict[str, object]
) -> dict[str, object]:
    if not path.exists():
        return document
    try:
        existing = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("Managed Pi models.json is not valid JSON.") from exc
    if isinstance(existing, dict):
        existing_providers = existing.get("providers", {})
        new_providers = document.get("providers", {})
        if isinstance(existing_providers, dict) and isinstance(new_providers, dict):
            if "ollama" not in new_providers:
                existing_providers.pop("ollama", None)
            return {
                **existing,
                "providers": _merge_model_providers(existing_providers, new_providers),
            }
    return document


def _publish_pi_document(path: Path, document: dict[str, object]) -> str:
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(document, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        # > Hash the same bytes that will be published, including native newlines.
        with open(temporary, "rb") as published:
            digest = hashlib.file_digest(published, "sha256").hexdigest()
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return digest


@dataclass(frozen=True, slots=True)
class PiConfigPublication:
    """Record the generated files and whether their writer lock was contended."""

    output_hashes: dict[Path, str]
    waited_for_lock: bool


def write_pi_config(
    config: LtcookConfig,
    *,
    owned_dir: str | Path,
    pi_home: str | Path | None = None,
    runtime_environment: Mapping[str, str] | None = None,
) -> PiConfigPublication:
    """Serialize preparation by canonical Pi home and atomically publish each file.

    :param config: Settings for the selected workspace.
    :param owned_dir: AppRC-owned deployment application directory.
    :param pi_home: Workspace-specific AppRC-owned Pi home.
    :param runtime_environment: Launch settings after applying global model scope.
    :return: Published file digests and whether lock acquisition had to wait.
    """
    documents = pi_documents(
        config,
        owned_dir=owned_dir,
        pi_home=pi_home,
        runtime_environment=runtime_environment,
    )
    agent_home = next(iter(documents)).parent
    agent_home.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock = FileLock(agent_home / ".ltcook-pi-config.lock", timeout=10, mode=0o600)
    waited_for_lock = False
    try:
        try:
            acquisition = lock.acquire(blocking=False)
        except Timeout:
            waited_for_lock = True
            acquisition = lock.acquire()
    except Timeout as exc:
        raise ValueError("Timed out waiting to write Pi configuration.") from exc

    written: dict[Path, str] = {}
    with acquisition:
        models_path = agent_home / "models.json"
        documents[models_path] = _merge_existing_models(
            models_path, documents[models_path]
        )
        for path, document in documents.items():
            written[path] = _publish_pi_document(path, document)
    return PiConfigPublication(written, waited_for_lock)
