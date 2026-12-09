"""Shared pytest configuration for LTCook's Python Traditional Tests."""

from __future__ import annotations

import os

import pytest

#: Codex is frozen: LTCook keeps its Codex integration but no longer tests it by
#: default. Set ``LTCOOK_TEST_CODEX=1`` to run the ``codex``-marked tests explicitly.
CODEX_TESTS_ENABLED = os.environ.get("LTCOOK_TEST_CODEX") == "1"


def pytest_collection_modifyitems(
    config: pytest.Config, items: list[pytest.Item]
) -> None:
    """Deselect ``codex``-marked tests unless ``LTCOOK_TEST_CODEX=1`` opts in."""
    if CODEX_TESTS_ENABLED:
        return
    selected: list[pytest.Item] = []
    deselected: list[pytest.Item] = []
    for item in items:
        (deselected if item.get_closest_marker("codex") else selected).append(item)
    if deselected:
        config.hook.pytest_deselected(items=deselected)
        items[:] = selected
