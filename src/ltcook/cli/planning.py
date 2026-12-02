"""Explicit, authenticated user operations for planning and guidance."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated

import typer

from ltcook._runtime_client import RuntimeClientError, send_runtime_command
from ltcook.launch import resolve_launch

planning_cli = typer.Typer(no_args_is_help=True)
guidance_cli = typer.Typer(no_args_is_help=True)

Session = Annotated[str, typer.Option("--session", help="Explicit runtime Session ID.")]
Plan = Annotated[
    str,
    typer.Option("--plan", help="Registered Plan ID."),
]
Checkout = Annotated[
    Path | None,
    typer.Option("--checkout", help="JSON file describing the preparation checkout."),
]
ValidationPaths = Annotated[
    list[str] | None,
    typer.Option(
        "--validation-path",
        help="Authorize a repository-relative preparation validation path.",
    ),
]


def _checkout_intent(checkout: Path) -> dict[str, object]:
    try:
        intent = json.loads(checkout.expanduser().read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError) as error:
        raise typer.BadParameter(f"Cannot read the checkout intent: {error}") from error
    if not isinstance(intent, dict):
        raise typer.BadParameter("The checkout intent must be a JSON object.")
    return intent


def _result(session: str, command: dict[str, object]) -> object:
    try:
        return send_runtime_command(resolve_launch(None).environment, session, command)
    except (RuntimeClientError, ValueError) as error:
        raise typer.BadParameter(str(error)) from error


def _command(session: str, command: dict[str, object]) -> None:
    result = _result(session, command)
    typer.echo(json.dumps(result, ensure_ascii=False, indent=2))


@planning_cli.command("start")
def start(
    session: Session,
    design: Annotated[
        Path, typer.Option("--design", help="Existing Design Markdown path.")
    ],
    title: Annotated[
        str, typer.Option("--title", help="Concise title for the new Plan.")
    ],
    checkout: Checkout = None,
    prepare_only: Annotated[
        bool,
        typer.Option(
            "--prepare-only", help="Register preparation before starting Planning."
        ),
    ] = False,
    validation_paths: ValidationPaths = None,
) -> None:
    """Register preparation or start Planning for an explicit Design."""
    command: dict[str, object] = {
        "type": "planning.start",
        "designPath": str(design.expanduser().resolve()),
        "title": title,
    }
    if checkout is not None:
        command["checkout"] = _checkout_intent(checkout)
    if prepare_only:
        command["prepareOnly"] = True
    if validation_paths:
        command["validationPaths"] = validation_paths
    _command(session, command)


@planning_cli.command("continue")
def continue_planning(
    session: Session,
    plan: Plan,
    checkout: Checkout = None,
    validation_paths: ValidationPaths = None,
) -> None:
    """Start Planning from registered preparation."""
    command: dict[str, object] = {"type": "planning.continue", "planId": plan}
    if checkout is not None:
        command["checkout"] = _checkout_intent(checkout)
    if validation_paths:
        command["validationPaths"] = validation_paths
    _command(session, command)


@planning_cli.command("abandon")
def abandon(
    session: Session,
    plan: Annotated[str | None, typer.Option("--plan")] = None,
    pass_id: Annotated[str | None, typer.Option("--pass")] = None,
) -> None:
    """Discontinue an identified preparation or Pass with its records preserved."""
    if plan and not pass_id:
        _command(session, {"type": "planning.abandon", "planId": plan})
    elif pass_id and not plan:
        _command(session, {"type": "pass.abandon", "passId": pass_id})
    else:
        raise typer.BadParameter("Choose one registered Plan or Pass.")


@planning_cli.command("show")
def show(
    session: Session,
    plan: Plan,
    json_output: Annotated[
        bool, typer.Option("--json", help="Emit raw registered workflow state.")
    ] = False,
) -> None:
    """Show the registered Plan state and its exact approval revision."""
    result = _result(session, {"type": "planning.show", "planId": plan})
    if json_output:
        typer.echo(json.dumps(result, ensure_ascii=False, indent=2))
        return
    record = result.get("value") if isinstance(result, dict) else None
    if not isinstance(record, dict):
        raise typer.BadParameter("The runtime returned no registered Plan.")
    presented = record.get("presented")
    stage = record.get("stage")
    if isinstance(presented, dict):
        revision = presented.get("revision")
        markdown = presented.get("markdown")
        scope = presented.get("passSpecs")
        if (
            not isinstance(revision, str)
            or not isinstance(markdown, str)
            or not isinstance(scope, list)
        ):
            raise typer.BadParameter("The runtime returned an invalid Plan revision.")
        typer.echo(
            f"{plan} [{stage}]\nPlan revision: {revision}\n\n"
            f"Pass scope:\n{json.dumps(scope, ensure_ascii=False, indent=2)}\n\n{markdown}"
        )
        return
    if stage in ("awaiting-approval", "approved", "rejected"):
        raise typer.BadParameter("The registered Plan revision is unavailable.")
    document = record.get("plan")
    location = document.get("path") if isinstance(document, dict) else None
    if not isinstance(location, str):
        raise typer.BadParameter("The runtime returned no registered Plan path.")
    path = Path(location)
    if (
        not path.is_absolute()
        or path.name not in (f"{plan}.md", "PLAN.md")
        or path.is_symlink()
    ):
        raise typer.BadParameter("The runtime returned an unsafe Plan path.")
    try:
        content = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as error:
        raise typer.BadParameter(f"Cannot read the registered Plan: {error}") from error
    typer.echo(f"{plan} [{record['stage']}]\n{path}\n\n{content}")


@planning_cli.command("questions")
def questions(session: Session, plan: Plan) -> None:
    """Show decisions that remain pending or have recorded answers."""
    _command(session, {"type": "planning.questions", "planId": plan})


@planning_cli.command("answer")
def answer(
    session: Session,
    plan: Plan,
    decision: Annotated[
        str, typer.Option("--decision", help="Registered decision ID.")
    ],
    answer: Annotated[str, typer.Option("--answer", help="Your explicit answer.")],
) -> None:
    """Record a user answer for this Session, Plan and decision."""
    _command(
        session,
        {
            "type": "decision.answer",
            "planId": plan,
            "decisionId": decision,
            "answer": answer,
        },
    )


@planning_cli.command("approve")
def approve(
    session: Session,
    plan: Plan,
    revision: Annotated[
        str, typer.Option("--revision", help="Exact revision shown by planning show.")
    ],
) -> None:
    """Approve execution of the displayed Plan revision."""
    _command(
        session, {"type": "planning.approve", "planId": plan, "revision": revision}
    )


@planning_cli.command("reject")
def reject(
    session: Session,
    plan: Plan,
    revision: Annotated[
        str | None,
        typer.Option("--revision", help="Exact revision shown by planning show."),
    ] = None,
) -> None:
    """Reject execution of the registered Plan revision."""
    command: dict[str, object] = {"type": "planning.reject", "planId": plan}
    if revision is not None:
        command["revision"] = revision
    _command(session, command)


@guidance_cli.command("inspect")
def inspect(
    session: Session,
    agent: Annotated[
        str | None, typer.Option("--agent", help="Inspect one bound native agent.")
    ] = None,
) -> None:
    """Inspect guidance sources, applicability and actual native loading."""
    command: dict[str, object] = {"type": "guidance.inspect"}
    if agent is not None:
        command["nativeAgentId"] = agent
    _command(session, command)
