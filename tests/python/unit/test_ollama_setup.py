"""Offline behavior checks for local-model policy, setup, and first use."""

import json
from types import SimpleNamespace

import pytest

from ltcook.cli.app import _ollama_resource_diagnostics
from ltcook.config import local_inference
from ltcook_distr.payload.app_lifecycle import prepare_ollama


@pytest.mark.parametrize(
    "configured", [prepare_ollama.ENDPOINT, "http://127.0.0.1:20408"]
)
def test_setup_checks_service_without_requesting_any_models(
    tmp_path, monkeypatch, configured
):
    calls = []

    def request(url, **_):
        calls.append(url)
        assert url == f"{configured}/api/version"
        return {"version": "fixture"}

    monkeypatch.setattr(prepare_ollama, "_json", request)
    environment = {"PATH": "", "LTCOOK_OLLAMA_ENDPOINT": configured}
    for _ in range(2):
        receipt = prepare_ollama.prepare_ollama(tmp_path, environment=environment)
        assert json.loads(receipt.read_text())["endpoint"] == configured
    assert calls == [f"{configured}/api/version"] * 2


@pytest.mark.parametrize("base_installed", [False, True])
def test_first_use_prepares_only_missing_model(tmp_path, monkeypatch, base_installed):
    models = {prepare_ollama.BASE_MODEL} if base_installed else set()
    writes = []

    def request(url, *, data=None, **_):
        route = url.rsplit("/", 1)[-1]
        if route == "tags":
            return {"models": [{"name": model} for model in models]}
        if route == "show":
            assert data["model"] in models
            return {"modelfile": "FROM fixture\nPARAMETER num_ctx 65536\n"}
        writes.append((route, data))
        models.add(data["model"])
        return {"status": "success"}

    monkeypatch.setattr(prepare_ollama, "_json", request)
    for _ in range(2):
        prepare_ollama.prepare_model(
            tmp_path, prepare_ollama.ENDPOINT, prepare_ollama.EVAL_MODEL
        )
    expected = []
    if not base_installed:
        expected.append(("pull", {"model": prepare_ollama.BASE_MODEL, "stream": False}))
    expected.append(
        (
            "create",
            {
                "model": prepare_ollama.EVAL_MODEL,
                "from": prepare_ollama.BASE_MODEL,
                "stream": False,
                "parameters": {"num_ctx": 65536},
            },
        )
    )
    assert writes == expected


def test_reuses_prepared_summary_tag_without_pulling(tmp_path, monkeypatch):
    def request(url, **_):
        assert url.endswith("/api/tags")
        return {"models": [{"name": "summary:latest"}]}

    monkeypatch.setattr(prepare_ollama, "_json", request)
    prepare_ollama.prepare_model(tmp_path, prepare_ollama.ENDPOINT, "summary")


@pytest.mark.parametrize(
    "mode,detect,enabled",
    [
        ("off", True, False),
        ("on", False, True),
        ("auto", False, False),
        ("auto", True, True),
    ],
)
def test_policy_skips_detection_for_explicit_values(monkeypatch, mode, detect, enabled):
    calls = []
    monkeypatch.setattr(
        local_inference,
        "compute_gpu_available",
        lambda env: calls.append(env) or detect,
    )
    settings = SimpleNamespace(local_inference=mode)
    policy = local_inference.resolve_local_inference(
        settings, {"LTCOOK_LOCAL_INFERENCE": mode}
    )
    assert policy.enabled is enabled
    assert policy.source == "environment"
    assert len(calls) == int(mode == "auto")


def test_doctor_treats_an_empty_model_store_as_normal(tmp_path, monkeypatch):
    monkeypatch.delenv("LTCOOK_SHELL_PROVENANCE", raising=False)
    monkeypatch.setenv("LTCOOK_LOCAL_INFERENCE", "on")

    def request(url, **_):
        assert url.endswith("/api/tags")
        return {"models": []}

    monkeypatch.setattr(prepare_ollama, "_json", request)
    report = _ollama_resource_diagnostics(tmp_path)
    assert report["local_inference"]["enabled"] is True
    assert report["ollama"]["summarizer_cached"] is False
