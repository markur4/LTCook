"""Inspect and edit the AppRC fields that back LTCook model aliases."""

from collections.abc import Mapping
from hashlib import sha256
from pathlib import Path
from typing import TypedDict

from apprc import ResolvedConfig

# > AppRC exports StaleEditError through an imported __all__.
from apprc.files import StaleEditError  # pyright: ignore[reportPrivateImportUsage]

from ltcook.config.app import APP_RC
from ltcook.config.pi_config import resolve_config, resolve_global_config
from ltcook.config.sections.runtime import RuntimeSettings

_GLOBAL_FIELDS = (
    "LTCOOK_MODEL_TINY_LOCAL",
    "LTCOOK_MODEL_LOCAL_CPU",
    "LTCOOK_MODEL_LOCAL_EVALS",
)
_MODEL_SETTINGS = (
    "LTCOOK_MODEL_SMOL",
    "LTCOOK_MODEL_MEDIUM",
    "LTCOOK_MODEL_SMART",
    "LTCOOK_MODEL_EXPENSIVE",
    *_GLOBAL_FIELDS,
)
_SOURCES = {
    "shell_dotenv_user": "user",
    "shell_dotenv_workspace": "workspace",
    "shell_dotenv_explicit": "dotenv",
    "shell_export_variable": "shell",
}


class AliasSetting(TypedDict):
    """The saved user value and effective value for one model setting."""

    savedValue: str | None
    effectiveValue: str | None
    source: str


def global_model_alias_environment(runtime: RuntimeSettings) -> dict[str, str]:
    """Return the model settings that always resolve from the user scope.

    :param runtime: The global runtime settings section.
    :return: Model settings keyed by environment variable.
    """
    return dict(
        zip(
            _GLOBAL_FIELDS,
            (
                runtime.tiny_local_model,
                runtime.local_cpu_model,
                runtime.local_evals_model,
            ),
            strict=True,
        )
    )


def _saved_values(global_config: ResolvedConfig, path: Path) -> Mapping[str, str]:
    return next(
        (layer.source.values for layer in global_config.layers if layer.path == path),
        {},
    )


def read_model_alias_settings(
    shell: Mapping[str, str], workspace: Path | None = None
) -> dict[str, AliasSetting]:
    """Read model fields using the same scope as a native launch.

    :param shell: Original environment before AppRC resolution.
    :param workspace: Optional workspace directory for read-only inspection.
    :return: Saved user and effective values of allowlisted model settings.
    """
    global_config = resolve_global_config(environment=shell)
    scoped = (
        global_config
        if workspace is None
        else resolve_config(workspace, environment=shell)
    )
    manager = APP_RC.manage(environment=dict(shell))
    saved = _saved_values(global_config, manager.writable_path("user"))
    global_runtime = global_config.build(RuntimeSettings)
    runtime = (
        global_runtime if scoped is global_config else scoped.build(RuntimeSettings)
    )
    effective = runtime.current_env_mapping(prefixed=True, include_empty=True)
    effective.update(global_model_alias_environment(global_runtime))
    result: dict[str, AliasSetting] = {}
    for key in _MODEL_SETTINGS:
        source = global_config.source if key in _GLOBAL_FIELDS else scoped.source
        origin = source.origins.get(key)
        result[key] = {
            "savedValue": saved.get(key),
            "effectiveValue": effective.get(key),
            "source": _SOURCES.get(origin.origin, "default") if origin else "default",
        }
    return result


def edit_model_alias_setting(
    shell: Mapping[str, str],
    key: str,
    value: str | None,
    expected_saved_value: str | None,
) -> None:
    """Apply one revision-checked edit to an allowlisted user model setting.

    :param shell: Original environment before AppRC resolution.
    :param key: Environment key of the model setting to edit.
    :param value: Exact model setting, or None to remove the override.
    :param expected_saved_value: User-layer value when the edit was opened.
    """
    if key not in _MODEL_SETTINGS:
        raise ValueError("This AppRC setting is unavailable in the model alias editor.")
    manager = APP_RC.manage(environment=dict(shell))
    path = manager.writable_path("user")
    try:
        revision = sha256(path.read_bytes()).hexdigest()
    except FileNotFoundError:
        revision = None
    current = _saved_values(resolve_global_config(environment=shell), path).get(key)
    stale_message = "The saved model setting changed. Refresh the editor and try again."
    if current != expected_saved_value:
        raise ValueError(stale_message)
    if value is None:
        plan = manager.plan_removal(key, scope="user")
    else:
        if revision is None:
            raise ValueError(
                "Run ltcook config setup to initialize user defaults before saving."
            )
        plan = manager.plan_update(key, value, scope="user")
    if plan is not None:
        if plan.revision != revision:
            raise ValueError(stale_message)
        try:
            manager.apply_edit(plan)
        except StaleEditError:
            raise ValueError(stale_message) from None
