"""Explicit, authenticated user operations for planning and guidance."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Literal
from urllib.error import URLError

import typer

from ltcook._runtime_client import (
    RuntimeClientError,
    open_runtime_request,
    send_runtime_command,
)
from ltcook.launch import resolve_launch

planning_cli = typer.Typer(no_args_is_help=True)
guidance_cli = typer.Typer(no_args_is_help=True)
goal_cli = typer.Typer(no_args_is_help=True)
planning_cli.add_typer(goal_cli, name="goal")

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
Goal = Annotated[str, typer.Option("--goal", help="Registered Goal ID.")]
GoalVersion = Annotated[int, typer.Option("--expected-version", min=1)]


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


@planning_cli.command("open-codex")
def open_codex(
    session: Session,
    workspace: Annotated[
        Path, typer.Option("--workspace", help="Managed repository workspace.")
    ],
    team: Annotated[str, typer.Option("--team")] = "default",
    model: Annotated[str | None, typer.Option("--model")] = None,
) -> None:
    """Open a Session with an authenticated managed Codex Leader."""
    request = {
        "sessionId": session,
        "workspaceRoot": str(workspace.expanduser().resolve()),
        "teamSelection": team,
        "codex": {"model": model} if model else {},
    }
    try:
        environment = resolve_launch(None).environment
        with open_runtime_request(
            environment, "/v1/session/open", request, timeout=30
        ) as reply:
            result = json.load(reply)
    except (RuntimeClientError, ValueError, URLError) as error:
        raise typer.BadParameter(str(error)) from error
    typer.echo(json.dumps(result, ensure_ascii=False, indent=2))


@planning_cli.command("start")
def start(
    session: Session,
    title: Annotated[
        str, typer.Option("--title", help="Concise title for the new Plan.")
    ],
    design: Annotated[
        Path | None,
        typer.Option("--design", help="Optional registered Design Markdown path."),
    ] = None,
    checkout: Checkout = None,
    prepare_only: Annotated[
        bool,
        typer.Option(
            "--prepare-only", help="Register preparation before starting Planning."
        ),
    ] = False,
    validation_paths: ValidationPaths = None,
    goal: Annotated[str | None, typer.Option("--goal")] = None,
) -> None:
    """Register preparation or start Planning for an explicit Design."""
    command: dict[str, object] = {
        "type": "planning.start",
        "title": title,
    }
    if design is not None:
        command["designPath"] = str(design.expanduser().resolve())
    if checkout is not None:
        command["checkout"] = _checkout_intent(checkout)
    if prepare_only:
        command["prepareOnly"] = True
    if validation_paths:
        command["validationPaths"] = validation_paths
    if goal is not None:
        command["goalId"] = goal
    _command(session, command)


@planning_cli.command("design")
def start_design(
    session: Session,
    title: Annotated[str, typer.Option("--title", help="Title for the Design.")],
    checkout: Checkout = None,
    validation_paths: ValidationPaths = None,
    goal: Annotated[str | None, typer.Option("--goal")] = None,
) -> None:
    """Register a Design for Pass-Preparation."""
    command: dict[str, object] = {"type": "planning.design.start", "title": title}
    if checkout is not None:
        command["checkout"] = _checkout_intent(checkout)
    if validation_paths:
        command["validationPaths"] = validation_paths
    if goal is not None:
        command["goalId"] = goal
    _command(session, command)


@planning_cli.command("mode")
def mode(
    session: Session,
    selected: Annotated[
        str | None,
        typer.Option(
            "--set", help="Select a Mode by ID (see the current Mode catalog)."
        ),
    ] = None,
    revision: Annotated[int | None, typer.Option("--expected-revision", min=0)] = None,
    plan: Annotated[
        str | None, typer.Option("--plan", help="Choose a registered draft.")
    ] = None,
) -> None:
    """Show or change the authenticated Session Mode."""
    if selected is None:
        if plan is not None:
            raise typer.BadParameter("--plan requires --set.")
        _command(session, {"type": "mode.show"})
        return
    if revision is None:
        raise typer.BadParameter("--expected-revision is required when changing Mode.")
    command: dict[str, object] = {
        "type": "mode.select",
        "mode": selected.lower(),
        "expectedRevision": revision,
    }
    if plan is not None:
        command["planId"] = plan
    _command(session, command)


@planning_cli.command("mode-action")
def mode_action(
    session: Session,
    name: Literal[
        "finish-design",
        "continue-to-plan",
        "present-plan",
        "pause-goal",
        "resume-goal",
        "complete-goal",
    ],
    revision: Annotated[int, typer.Option("--expected-revision", min=0)],
    plan: Annotated[str | None, typer.Option("--plan")] = None,
    presentation: Annotated[str | None, typer.Option("--presentation")] = None,
    digest: Annotated[str | None, typer.Option("--expected-digest")] = None,
    goal: Annotated[str | None, typer.Option("--goal")] = None,
    version: Annotated[int | None, typer.Option("--expected-version", min=1)] = None,
) -> None:
    """Run an action offered by the confirmed Session Mode."""
    action: dict[str, object] = {"name": name}
    if name in {"finish-design", "continue-to-plan", "present-plan"}:
        if plan is None or goal is not None or version is not None:
            raise typer.BadParameter("Specify the registered --plan ID.")
        action["planId"] = plan
        if name == "present-plan":
            if presentation is None:
                raise typer.BadParameter("Specify the frozen --presentation ID.")
            action["presentationId"] = presentation
        elif presentation is not None:
            raise typer.BadParameter("--presentation is only used for present-plan.")
        if name == "finish-design":
            if digest is None:
                raise typer.BadParameter(
                    "Specify the working Design's SHA-256 --expected-digest."
                )
            action["expectedDigest"] = digest
        elif digest is not None:
            raise typer.BadParameter(
                "--expected-digest is only used for finish-design."
            )
    else:
        if (
            plan is not None
            or presentation is not None
            or digest is not None
            or goal is None
            or version is None
        ):
            raise typer.BadParameter("Specify --goal and its --expected-version.")
        action.update(goalId=goal, expectedVersion=version)
    _command(
        session,
        {"type": "mode.action", "expectedRevision": revision, "action": action},
    )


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
        presentation_id = presented.get("id")
        agreed_scope = presented.get("scope")
        tree = agreed_scope.get("tree") if isinstance(agreed_scope, dict) else None
        if isinstance(tree, str) and tree not in markdown:
            markdown = f"{markdown}\n\n{tree}"
        reference = (
            f"Presentation: {presentation_id}\n"
            if isinstance(presentation_id, str)
            else ""
        )
        typer.echo(
            f"{plan} [{stage}]\nPlan revision: {revision}\n{reference}\n"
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
def questions(
    session: Session, plan: Annotated[str | None, typer.Option("--plan")] = None
) -> None:
    """Show the Session's Questions or legacy decisions for a selected Plan."""
    command: dict[str, object] = (
        {"type": "planning.questions", "planId": plan}
        if plan
        else {"type": "question.list"}
    )
    _command(session, command)


@planning_cli.command("answer-question")
def answer_question(
    session: Session,
    question: Annotated[str, typer.Argument(help="Registered Question ID.")],
    revision: Annotated[int, typer.Option("--expected-revision", min=1)],
    option: Annotated[str | None, typer.Option("--option")] = None,
    text: Annotated[str | None, typer.Option("--text")] = None,
) -> None:
    """Record an explicit selection or reply for the current Question revision."""
    if (option is None) == (text is None):
        raise typer.BadParameter("Choose one of --option and --text.")
    _command(
        session,
        {
            "type": "question.answer",
            "questionId": question,
            "expectedRevision": revision,
            "answer": (
                {"kind": "option", "optionId": option}
                if option is not None
                else {"kind": "text", "text": text}
            ),
        },
    )


@planning_cli.command("scope")
def scope(session: Session, plan: Plan) -> None:
    """Show the expected file changes and the confirmed scope state."""
    _command(session, {"type": "scope.show", "planId": plan})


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
    presentation_id: Annotated[
        str | None,
        typer.Option("--presentation", help="ID of the displayed Plan presentation."),
    ] = None,
    goal: Annotated[str | None, typer.Option("--goal")] = None,
    goal_revision: Annotated[str | None, typer.Option("--goal-revision")] = None,
    goal_version: Annotated[int | None, typer.Option("--goal-version", min=1)] = None,
) -> None:
    """Approve execution of the displayed Plan revision."""
    command: dict[str, object] = {
        "type": "planning.approve",
        "planId": plan,
        "revision": revision,
    }
    if presentation_id is not None:
        command["presentationId"] = presentation_id
    if any(value is not None for value in (goal, goal_revision, goal_version)):
        if goal is None or goal_revision is None or goal_version is None:
            raise typer.BadParameter(
                "Provide --goal, --goal-revision and --goal-version together."
            )
        command["goal"] = {
            "goalId": goal,
            "revision": goal_revision,
            "expectedVersion": goal_version,
        }
    _command(session, command)


@goal_cli.command("show")
def show_goal(
    session: Session,
    goal: Annotated[str | None, typer.Option("--goal")] = None,
) -> None:
    """Read Goal state and any exact revision available for review."""
    command: dict[str, object] = {"type": "goal.show"}
    if goal is not None:
        command["goalId"] = goal
    _command(session, command)


@goal_cli.command("register")
def register_goal(
    session: Session,
    title: Annotated[str, typer.Option("--title")],
    markdown: Annotated[Path | None, typer.Option("--markdown")] = None,
    plan: Annotated[str | None, typer.Option("--plan")] = None,
    strategy: Annotated[
        Path | None,
        typer.Option(
            "--strategy", help="JSON with strategy and requiredEvidence fields."
        ),
    ] = None,
) -> None:
    """Register a working Goal in the Session."""
    command: dict[str, object] = {"type": "goal.register", "title": title}
    try:
        if markdown is not None:
            command["markdown"] = markdown.expanduser().read_text(encoding="utf-8")
        if strategy is not None:
            policy = json.loads(strategy.expanduser().read_text(encoding="utf-8"))
            if not isinstance(policy, dict) or set(policy).difference(
                {"strategy", "requiredEvidence"}
            ):
                raise ValueError("Expected strategy and requiredEvidence fields.")
            command.update(policy)
    except (OSError, UnicodeError, ValueError) as error:
        raise typer.BadParameter(f"Cannot read Goal preparation: {error}") from error
    if plan is not None:
        command["planId"] = plan
    _command(session, command)


@goal_cli.command("start")
def start_goal(
    session: Session,
    goal: Goal,
    version: GoalVersion,
    plan: Plan,
    revision: Annotated[str, typer.Option("--revision")],
    goal_revision: Annotated[str, typer.Option("--goal-revision")],
    presentation_id: Annotated[str | None, typer.Option("--presentation")] = None,
) -> None:
    """Start a Goal with the compatible approved Plan."""
    command: dict[str, object] = {
        "type": "goal.start",
        "goalId": goal,
        "expectedVersion": version,
        "planId": plan,
        "revision": revision,
        "goalRevision": goal_revision,
    }
    if presentation_id is not None:
        command["presentationId"] = presentation_id
    _command(session, command)


@goal_cli.command("pause")
def pause_goal(session: Session, goal: Goal, version: GoalVersion) -> None:
    """Pause new Goal dispatch at the current safe boundary."""
    _control_goal(session, goal, version, "pause")


@goal_cli.command("resume")
def resume_goal(session: Session, goal: Goal, version: GoalVersion) -> None:
    """Resume eligible work under the recorded Plan approval."""
    _control_goal(session, goal, version, "resume")


@goal_cli.command("abandon")
def abandon_goal(session: Session, goal: Goal, version: GoalVersion) -> None:
    """Stop future Goal dispatch and keep recovery evidence."""
    _control_goal(session, goal, version, "abandon")


def _control_goal(session: str, goal: str, version: int, action: str) -> None:
    _command(
        session,
        {
            "type": "goal.control",
            "goalId": goal,
            "expectedVersion": version,
            "action": action,
        },
    )


@planning_cli.command("reject")
def reject(
    session: Session,
    plan: Plan,
    revision: Annotated[
        str | None,
        typer.Option("--revision", help="Exact revision shown by planning show."),
    ] = None,
    presentation_id: Annotated[
        str | None,
        typer.Option("--presentation", help="ID of the displayed Plan presentation."),
    ] = None,
) -> None:
    """Reject execution of the registered Plan revision."""
    command: dict[str, object] = {"type": "planning.reject", "planId": plan}
    if revision is not None:
        command["revision"] = revision
    if presentation_id is not None:
        command["presentationId"] = presentation_id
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
