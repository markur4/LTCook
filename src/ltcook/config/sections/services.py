"""Host-wide organization and naming services in the LTCook runtime."""

import apprc as rc

from ltcook.config.app import APP_RC


@APP_RC.config(
    "workspace_organizer",
    prefix="LTCOOK_WORKSPACE_ORGANIZER_",
    title="Workspace Organizer",
    rc_path=("runtime", "services", "workspace_organizer"),
)
class WorkspaceOrganizerSettings(rc.Config):
    """Standard workspace labels and automatic archival on this host."""

    enabled: bool = rc.field(
        "LTCOOK_WORKSPACE_ORGANIZER_ENABLED",
        default=True,
        title="Workspace Organizer",
        explanation_short="Maintain standard labels on this Paseo host.",
    )
    auto_archive: bool = rc.field(
        "LTCOOK_WORKSPACE_ORGANIZER_AUTO_ARCHIVE",
        default=True,
        title="Archive inactive workspaces",
        explanation_short=(
            "Set the period in Services → Workspace Organizer → Auto-archive."
        ),
    )


@APP_RC.config(
    "renamer",
    prefix="LTCOOK_RENAMER_",
    title="Renamer",
    rc_path=("runtime", "services", "renamer"),
)
class RenamerSettings(rc.Config):
    """Automatic workspace and agent-session titles on this host."""

    enabled: bool = rc.field(
        "LTCOOK_RENAMER_ENABLED",
        default=True,
        title="Renamer",
        explanation_short="Name workspaces and agent tabs from their first user prompts.",
    )
    workspaces: bool = rc.field(
        "LTCOOK_RENAMER_WORKSPACES",
        default=True,
        title="Rename workspaces",
        explanation_short="Name workspaces from their first user prompt.",
    )
    tabs: bool = rc.field(
        "LTCOOK_RENAMER_TABS",
        default=True,
        title="Rename agent tabs",
        explanation_short="Name agent tabs from their first user prompt.",
    )


@APP_RC.config(
    "bughunter",
    prefix="LTCOOK_BUGHUNTER_",
    title="BugHunter",
    rc_path=("runtime", "services", "bughunter"),
)
class BugHunterSettings(rc.Config):
    """Host-wide permission to investigate LTCook diagnostics."""

    enabled: bool = rc.field(
        "LTCOOK_BUGHUNTER_ENABLED",
        default=False,
        explanation_short="Override the startup default of on in dev mode and off in user mode.",
    )
    workspace: str = rc.field("LTCOOK_BUGHUNTER_WORKSPACE", default="")
    mode: str = rc.field(
        "LTCOOK_BUGHUNTER_MODE",
        default="user",
        explanation_short="Override the startup mode, which defaults to dev for editable installations.",
    )
    active_minutes: int = rc.field("LTCOOK_BUGHUNTER_ACTIVE_MINUTES", default=45)
    manual_model_requests: int = rc.field(
        "LTCOOK_BUGHUNTER_MANUAL_MODEL_REQUESTS", default=12
    )


@APP_RC.config(
    "instruction_audit",
    prefix="LTCOOK_INSTRUCTION_AUDIT_",
    title="Instruction Audit",
    rc_path=("runtime", "services", "instruction_audit"),
)
class InstructionAuditSettings(rc.Config):
    """Host-wide inference limits for the Instruction Audit service."""

    concurrent_requests: int = rc.field(
        "LTCOOK_INSTRUCTION_AUDIT_CONCURRENT_REQUESTS", default=1
    )
    cooldown_ms: int = rc.field("LTCOOK_INSTRUCTION_AUDIT_COOLDOWN_MS", default=60_000)
    workspace_requests_per_hour: int = rc.field(
        "LTCOOK_INSTRUCTION_AUDIT_WORKSPACE_REQUESTS_PER_HOUR", default=6
    )
    runtime_requests_per_hour: int = rc.field(
        "LTCOOK_INSTRUCTION_AUDIT_RUNTIME_REQUESTS_PER_HOUR", default=12
    )
    runtime_requests_per_day: int = rc.field(
        "LTCOOK_INSTRUCTION_AUDIT_RUNTIME_REQUESTS_PER_DAY", default=24
    )
    max_input_tokens: int = rc.field(
        "LTCOOK_INSTRUCTION_AUDIT_MAX_INPUT_TOKENS", default=16_384
    )
    max_output_tokens: int = rc.field(
        "LTCOOK_INSTRUCTION_AUDIT_MAX_OUTPUT_TOKENS", default=4_096
    )
