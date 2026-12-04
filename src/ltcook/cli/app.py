"""Typer commands for ltcook."""

from __future__ import annotations

import json
import logging
import os
import sys
from dataclasses import asdict
from importlib import metadata
from pathlib import Path
from typing import Annotated

import apprc as rc
import typer

import ltcook
from ltcook._app_update import (
    inspect_installed_build,
    last_restart_result,
    read_registered_build,
    registration,
    restart_stopped_runtime,
    save_restart_result,
)
from ltcook._runtime_client import (
    RuntimeClientError,
    RuntimeStatus,
    probe_runtime,
    stop_runtime,
)
from ltcook.auth import auth_cli
from ltcook.cli.eval import eval_cli
from ltcook.cli.planning import guidance_cli, planning_cli
from ltcook.config.app import APP_RC
from ltcook.config.bundle import LtcookConfig
from ltcook.launch import (
    _shell_environment,
    desktop_command,
    launch_cli,
    resolve_launch,
    retire_linked_worktree,
    services_cli,
)
from ltcook_distr.payload.app_lifecycle.actions import maintenance_handlers

PACKAGE_NAME = "ltcook"
VERSION_FALLBACK = "0.1.0"
LOG = logging.getLogger(__name__)

app = typer.Typer(
    cls=rc.cli.AppRCRootGroup,
    add_completion=True,
    help="Command-line tools for ltcook.",
    no_args_is_help=True,
    pretty_exceptions_show_locals=False,
)
app.add_typer(launch_cli, name="launch", help="Launch native runtime components.")
app.add_typer(auth_cli, name="auth", help="Manage Pi provider authentication.")
app.add_typer(
    planning_cli, name="planning", help="Plan work and record user decisions."
)
app.add_typer(guidance_cli, name="guidance", help="Inspect rules and skills.")
app.add_typer(
    services_cli,
    name="services",
    help="Manage local and configured remote service connections.",
)
app.add_typer(eval_cli, name="eval", help="Run and inspect Agent Evals.")


@app.command("worktree-retire")
def worktree_retire(
    repository: Annotated[
        Path, typer.Argument(help="Repository root outside the checkout.")
    ],
    checkout: Annotated[
        Path, typer.Argument(help="Absolute path of the linked checkout.")
    ],
) -> None:
    """Preserve local work and retire one idle linked Git checkout."""
    retire_linked_worktree(repository, checkout)


def _package_version() -> str:
    """Return installed package metadata, or the source-checkout version."""
    try:
        return metadata.version(PACKAGE_NAME)
    except metadata.PackageNotFoundError:
        return VERSION_FALLBACK


def _version_callback(value: bool, ctx: typer.Context) -> bool:
    """Print the package version before AppRC runtime preparation.

    :param value: Whether the version option was selected.
    :param ctx: Root CLI context for this invocation.
    :return: The parsed value during resilient parsing, or the ordinary value.
    """
    if value and not ctx.resilient_parsing:
        typer.echo(_package_version())
        raise typer.Exit()
    return value


def _host_diagnostics() -> dict[str, object]:
    """Supply package metadata for AppRC's verbose application doctor."""
    return {
        "package": PACKAGE_NAME,
        "package_file": str(Path(ltcook.__file__).resolve()),
        "python_executable": sys.executable,
        "python_version": sys.version,
        "version": _package_version(),
    }


def _config_show_payload(
    state: rc.cli.DefaultConfigCliState,
) -> dict[str, object]:
    """Build a report from this command's captured path and config snapshot.

    :param state: CLI state containing the current resolution.
    :return: Application settings, paths, and workspace selection.
    """
    assert state.resolved is not None
    resolved = state.resolved
    config = resolved.build(LtcookConfig)
    workspace = resolved.workspace
    return {
        "package": PACKAGE_NAME,
        "version": _package_version(),
        "paths": {
            kind: str(path) if path is not None else None
            for kind, path in (
                ("config", resolved.paths.config_dir),
                ("appdata", resolved.paths.appdata_dir),
                ("cache", resolved.paths.cache_dir),
                ("state", resolved.paths.state_dir),
                ("logs", resolved.paths.logs_dir),
            )
        },
        "workspace": (
            {
                "name": workspace.workspace_name,
                "root": str(workspace.root),
            }
            if workspace is not None
            else None
        ),
        "config": config.app.to_dict(),
    }


def _setup_app_logging(level: str | int = "INFO", **_: object) -> None:
    """Configure stdlib logging for one invocation.

    :param level: Logging level supplied by AppRC.
    :param _: Unused additional logging options.
    """
    logging.basicConfig(level=level)


def _ollama_resource_diagnostics(appdata: Path) -> dict[str, object]:
    """Expose local inference readiness in AppRC's existing application doctor."""
    receipt = appdata / "deployment" / "ollama.json"
    if not receipt.is_file():
        raise ValueError("Ollama setup receipt is missing.")
    try:
        data = json.loads(receipt.read_text(encoding="utf-8"))
        from ltcook_distr.payload.app_lifecycle.prepare_ollama import (
            CONTEXT_TOKENS,
            ENDPOINT,
            EVAL_MODEL,
            _has_expected_context,
            _json,
            summarizer_readiness,
        )

        version = _json(f"{ENDPOINT}/api/version").get("version")
        models = _json(f"{ENDPOINT}/api/tags").get("models", [])
        model_details = _json(
            f"{ENDPOINT}/api/show", data={"name": EVAL_MODEL, "verbose": False}
        )
        names = {item.get("name") for item in models if isinstance(item, dict)}
        ready = (
            data.get("ready") is True
            and data.get("eval_model") == EVAL_MODEL
            and data.get("context_tokens") == CONTEXT_TOKENS
            and EVAL_MODEL in names
            and _has_expected_context(model_details.get("modelfile"))
            and version == data.get("version")
        )
        if not ready:
            raise ValueError("Ollama service or required Bonsai model is not ready.")
        return {
            "ollama": {
                "ready": True,
                "version": version,
                "eval_model": EVAL_MODEL,
                "eval_model_present": True,
                "context_tokens": CONTEXT_TOKENS,
                "endpoint": ENDPOINT,
            },
            "summarizer": summarizer_readiness(),
        }
    except (OSError, RuntimeError, ValueError) as error:
        raise ValueError(f"Ollama readiness check failed: {error}") from error


runtime = rc.cli.CliRuntime(
    APP_RC,
    runtime_policy=rc.cli.CliRuntimePolicy(
        runtime_independent_commands={
            "serve": rc.cli.RuntimeIndependentCommand(skip_empty=True),
            "stop": rc.cli.RuntimeIndependentCommand(skip_empty=True),
            "restart": rc.cli.RuntimeIndependentCommand(skip_empty=True),
            "planning": rc.cli.RuntimeIndependentCommand(skip_empty=True),
            "guidance": rc.cli.RuntimeIndependentCommand(skip_empty=True),
            "auth": rc.cli.RuntimeIndependentCommand(
                action_prefixes={("login",), ("logout",), ("check",)},
                skip_empty=True,
            ),
            "launch": rc.cli.RuntimeIndependentCommand(
                action_prefixes={
                    ("runtime",),
                    ("model",),
                    ("environment",),
                    ("write-native-config",),
                    ("_installed-build",),
                },
                skip_empty=True,
            ),
            "services": rc.cli.RuntimeIndependentCommand(
                action_prefixes={("start",), ("stop",), ("status",), ("logs",)},
                skip_empty=True,
            ),
            "eval": rc.cli.RuntimeIndependentCommand(skip_empty=True),
        },
        extra_cli_flag_options={"--json"},
    ),
    runtime_payload=_config_show_payload,
    setup_logging=_setup_app_logging,
)
runtime.mount_app_groups(
    app,
    handlers=maintenance_handlers(),
    installation_management=True,
    host_diagnostics=_host_diagnostics,
    resource_diagnostics={"appdata": _ollama_resource_diagnostics},
)


@app.callback()
def app_callback(
    ctx: typer.Context,
    version: Annotated[
        bool,
        typer.Option(
            "--version",
            "-V",
            is_eager=True,
            callback=_version_callback,
            help="Show the package version and exit.",
        ),
    ] = False,
    verbose: Annotated[
        bool,
        typer.Option(
            "--verbose",
            help="Show complete diagnostics for bare desktop startup.",
        ),
    ] = False,
    env_files: rc.cli.EnvFilesOption = None,
    env_file_overrides_os_environ: rc.cli.EnvFileOverridesOption = False,
    skip_dotenv_layers: rc.cli.SkipDotenvLayersOption = False,
    workspace: rc.cli.WorkspaceOption = None,
    layout: rc.cli.LayoutOption = None,
    app_root: rc.cli.AppRootOption = None,
    log_level: rc.cli.LogLevelOption = None,
) -> None:
    """Capture AppRC bootstrap inputs before optional runtime preparation."""
    if verbose and ctx.invoked_subcommand is not None:
        raise typer.BadParameter(
            "--verbose is supported only for bare desktop startup; use "
            "`ltcook launch runtime --verbose` for the foreground viewer."
        )
    try:
        options = rc.cli.CliRuntimeOptions.from_typer(
            env_files=env_files,
            env_file_overrides_os_environ=env_file_overrides_os_environ,
            load_dotenv_layers=not skip_dotenv_layers,
            workspace=workspace,
            layout=layout,
            app_root=app_root,
            log_level=log_level,
        )
    except ValueError as error:
        raise typer.BadParameter(str(error)) from error
    runtime.prepare(ctx, options)


def _stop_desktop_runtime() -> int:
    """Stop the authenticated runtime using the same placement as desktop startup."""
    try:
        return stop_runtime(resolve_launch(None).environment)
    except RuntimeClientError as error:
        raise typer.BadParameter(str(error)) from error


@app.command("stop")
def stop_cmd() -> None:
    """Stop only the authenticated runtime instance for this installation."""
    raise typer.Exit(_stop_desktop_runtime())


@app.command("serve")
def serve_cmd() -> None:
    """Start or reuse the desktop runtime, matching bare ``ltcook``."""
    raise typer.Exit(desktop_command())


def _registered_launcher(*, required: bool = True) -> Path | None:
    """Find the recorded public command so it can select the refreshed runtime."""
    record = APP_RC.installation().inspect().require_usable()
    if record is not None:
        commands = (
            Path(item.path) for item in record.owned_outputs if item.kind == "command"
        )
        launcher = next(
            (path for path in commands if path.name == record.command_name), None
        )
        if launcher is not None and launcher.is_file():
            return launcher
    if not required and record is None:
        return None
    raise ValueError("This restart requires the registered LTCook command.")


@launch_cli.command("_installed-build", hidden=True)
def _installed_build_cmd(revision: str) -> None:
    """Report the registered Python and deployed runtime build to the restart caller."""
    try:
        build = inspect_installed_build(_shell_environment(os.environ), revision)
    except (OSError, ValueError) as error:
        raise typer.BadParameter(str(error)) from error
    typer.echo(json.dumps(asdict(build)))


@app.command("restart")
def restart_cmd(
    update: Annotated[
        bool,
        typer.Option(
            "--update",
            "-u",
            help="Apply the registered AppRC update before starting.",
        ),
    ] = False,
    when_idle: Annotated[
        bool, typer.Option("--when-idle", help="Queue the restart until Paseo is idle.")
    ] = False,
    yes: Annotated[
        bool, typer.Option("--yes", "-y", help="Confirm the registered AppRC update.")
    ] = False,
    status: Annotated[
        bool,
        typer.Option("--status", help="Show the queued or most recent idle restart."),
    ] = False,
    cancel: Annotated[
        bool,
        typer.Option("--cancel", help="Cancel a queued idle restart before it starts."),
    ] = False,
    last_result: Annotated[
        bool,
        typer.Option("--last-result", help="Show the last completed restart result."),
    ] = False,
    output_json: Annotated[
        bool,
        typer.Option("--json", help="Print restart status or the last result as JSON."),
    ] = False,
) -> None:
    """Stop the local runtime and reopen Paseo or queue an idle restart.

    :param update: Apply the registered installation's update before starting.
    :param when_idle: Run independently after Paseo finishes its active turns.
    :param yes: Approve the update without a caller-side prompt.
    :param status: Display the most recent deferred restart.
    :param cancel: Cancel a pending deferred restart.
    :param last_result: Display the last completed registered restart.
    :param output_json: Emit status or a recorded result in machine-readable form.
    """
    if sum((status, cancel, last_result)) > 1 or (
        (status or cancel or last_result) and (update or when_idle or yes)
    ):
        raise typer.BadParameter(
            "Use --status, --cancel, or --last-result by itself with optional --json."
        )
    if output_json and not (when_idle or status or cancel or last_result):
        raise typer.BadParameter(
            "--json requires --when-idle, --status, --cancel, or --last-result."
        )
    if yes and not update:
        raise typer.BadParameter("--yes requires --update.")
    if last_result:
        try:
            shell = _shell_environment(os.environ)
            installed = registration(shell, recovery=True)
            environment = resolve_launch(None, original_environment=shell).environment
            recorded = last_restart_result(environment, installed)
        except (OSError, ValueError) as error:
            raise typer.BadParameter(str(error)) from error
        if output_json:
            typer.echo(json.dumps(recorded))
        elif recorded is None:
            typer.echo("No completed restart has been recorded for this installation.")
        else:
            if recorded.get("update_exit") is not None:
                typer.echo(recorded.get("update_error") or "AppRC update completed.")
            if recorded.get("instance_id") is not None:
                typer.echo(
                    f"LTCook restarted on build {recorded.get('build_fingerprint')}."
                )
                typer.echo(
                    f"AppRC registration revision {recorded.get('registration_revision')}."
                )
            elif recorded.get("runtime_error"):
                typer.echo(recorded["runtime_error"])
        return
    if when_idle or status or cancel:
        from ltcook._idle_restart import cancel_restart, queue_restart, restart_status

        if sys.platform != "linux":
            raise typer.BadParameter("Idle restarts currently require Linux or WSL.")
        try:
            environment = resolve_launch(None).environment
            if status:
                result = restart_status(environment)
            elif cancel:
                result = cancel_restart(environment)
            else:
                launcher = _registered_launcher()
                assert launcher is not None
                if update and not yes:
                    if not sys.stdin.isatty():
                        raise typer.BadParameter(
                            "A noninteractive deferred AppRC update requires --yes."
                        )
                    typer.confirm(
                        "Allow AppRC to apply the registered update once Paseo is idle?",
                        abort=True,
                        err=True,
                    )
                result = queue_restart(environment, launcher, update=update)
        except (OSError, ValueError) as error:
            raise typer.BadParameter(str(error)) from error
        typer.echo(json.dumps(result) if output_json else result["message"])
        return

    if update and sys.platform == "win32":
        raise typer.BadParameter(
            "AppRC updates finish in the background on Windows. Stop LTCook, "
            "run ltcook app update, then run ltcook serve after the update finishes.",
            param_hint="--update",
        )
    try:
        launcher = _registered_launcher(required=update)
        if launcher is None:
            stopped = _stop_desktop_runtime()
            raise typer.Exit(stopped or desktop_command())
        shell = _shell_environment(os.environ)
        environment = resolve_launch(None, original_environment=shell).environment
        installed = registration(shell, launcher)
        try:
            build = read_registered_build(launcher, shell, installed)
        except RuntimeClientError:
            if not update:
                raise
            # > An explicit update may replace a build that predates attestation.
            build = None
        owner = probe_runtime(environment)
        if owner == "starting":
            raise RuntimeClientError(
                "The runtime is still starting or unresponsive; retry ltcook restart when ready."
            )
        previous = None
        if isinstance(owner, RuntimeStatus):
            previous = owner.instance_id
            stopped = stop_runtime(
                environment,
                expected_instance_id=previous,
                expected_build_fingerprint=build.fingerprint
                if build is not None
                else None,
            )
            if stopped:
                raise typer.Exit(stopped)
        result = restart_stopped_runtime(
            launcher,
            environment,
            shell,
            previous,
            installed,
            build,
            update=update,
            assume_yes=yes,
            detached=True,
        )
        try:
            save_restart_result(environment, installed, result, update=update)
        except RuntimeClientError as error:
            typer.echo(str(error), err=True)
        if result.update_error is not None:
            typer.echo(result.update_error, err=True)
        if result.start_error is not None:
            typer.echo(result.start_error, err=True)
        if result.update_error is not None and result.status is not None:
            typer.echo("LTCook is running again.", err=True)
        if result.update_exit or result.status is None:
            raise typer.Exit(result.update_exit or 1)
        typer.echo(f"Verified LTCook build {result.status.build_fingerprint}.")
        os.execv(launcher, [str(launcher), "serve"])
    except (OSError, ValueError) as error:
        raise typer.BadParameter(str(error)) from error


def main(argv: list[str] | None = None) -> None:
    """Dispatch bare startup separately while preserving all Typer argument routing."""
    arguments = sys.argv[1:] if argv is None else argv
    completion_requested = any(
        key.startswith("_") and key.endswith("_COMPLETE") and value
        for key, value in os.environ.items()
    )
    if not arguments or arguments == ["serve"]:
        if completion_requested:
            if arguments:
                app(args=arguments)
            else:
                app()
            return
        raise SystemExit(desktop_command())
    if arguments and arguments[0] == "--verbose":
        if completion_requested or any(
            argument in {"--help", "--version", "-V"} for argument in arguments
        ):
            app(args=arguments)
            return
        if len(arguments) == 1:
            raise SystemExit(desktop_command(verbose=True))
        raise SystemExit(
            "`ltcook --verbose` is supported only without a command; "
            "use `ltcook launch runtime --verbose` for foreground logs."
        )
    app(args=arguments)


if __name__ == "__main__":
    main()
