"""Resolve installation-wide local LLM policy without loading a model."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from .sections.runtime import RuntimeSettings


@dataclass(frozen=True)
class LocalInferencePolicy:
    requested: str
    enabled: bool
    source: str
    reason: str


def compute_gpu_available(environment: Mapping[str, str]) -> bool:
    """Recognize positive compute-device evidence from native tools.

    :param environment: Host environment, excluding workspace overrides.
    :return: Whether a supported compute GPU was found.
    """
    search = environment.get("PATH", "")
    nvidia = shutil.which("nvidia-smi", path=search)
    wsl_nvidia = Path("/usr/lib/wsl/lib/nvidia-smi")
    if nvidia is None and wsl_nvidia.is_file():
        nvidia = str(wsl_nvidia)
    ollama = environment.get("LTCOOK_OLLAMA_EXECUTABLE") or shutil.which(
        "ollama", path=search
    )
    probes = []
    if nvidia:
        probes.append(([nvidia, "--query-gpu=uuid", "--format=csv,noheader"], "GPU-"))
    if ollama and (
        os.name == "nt" or not ollama.lower().endswith((".exe", ".cmd", ".bat"))
    ):
        root = Path(ollama).resolve().parent
        libraries = root.parent / "lib" / "ollama"
        library_flags = []
        if libraries.is_dir():
            for library in sorted(libraries.iterdir()):
                if library.is_dir() and library.name.startswith(
                    ("cuda", "rocm", "vulkan")
                ):
                    library_flags.extend(("--lib-dir", str(library)))
        probes.append(([ollama, "gpu-discover", *library_flags], None))
    for command, prefix in probes:
        try:
            result = subprocess.run(
                command,
                env=dict(environment),
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
        except (OSError, ValueError, subprocess.TimeoutExpired):
            continue
        if result.returncode:
            continue
        if prefix and any(
            line.startswith(prefix) for line in result.stdout.splitlines()
        ):
            return True
        if prefix is None:
            try:
                payload = json.loads(result.stdout)
            except ValueError:
                continue
            devices = payload.get("devices") if isinstance(payload, dict) else None
            if isinstance(devices, list) and any(
                isinstance(device, dict)
                and str(device.get("library", "")).lower()
                in {"cuda", "hip", "rocm", "vulkan", "metal"}
                and not device.get("unsupported")
                for device in devices
            ):
                return True
    return False


def resolve_local_inference(
    settings: RuntimeSettings, environment: Mapping[str, str]
) -> LocalInferencePolicy:
    """Resolve the AppRC selection and its effective policy for the host."""
    mode = settings.local_inference
    source = "environment" if "LTCOOK_LOCAL_INFERENCE" in environment else "AppRC"
    if mode == "auto":
        enabled = compute_gpu_available(environment)
        reason = (
            "Supported compute GPU detected."
            if enabled
            else "No supported compute GPU confirmed."
        )
        return LocalInferencePolicy(mode, enabled, source, reason)
    if mode not in {"on", "off"}:
        raise ValueError("Set LTCOOK_LOCAL_INFERENCE to auto, off, or on.")
    return LocalInferencePolicy(
        mode, mode == "on", source, f"Local LLM inference explicitly set to {mode}."
    )
