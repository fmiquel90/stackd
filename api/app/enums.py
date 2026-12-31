from __future__ import annotations

import enum


class Role(enum.StrEnum):
    reader = "reader"
    writer = "writer"
    approver = "approver"
    admin = "admin"


# The single role ordering — used by both the instance-level gate (auth.deps.require_role) and the
# space-level gate (spaces.service.require_space_access); they must never rank roles differently.
ROLE_RANK: dict[Role, int] = {Role.reader: 0, Role.writer: 1, Role.approver: 2, Role.admin: 3}


# Tiers are no longer a fixed linear enum — they're a configurable, non-ordered catalog (the `tiers`
# table, app.models.tier). A tier is referenced by name (str); apply permission is set membership
# (user.allowed_tiers), not a rank ceiling. Defaults live here for the seed/migration.
DEFAULT_TIERS: tuple[str, ...] = ("dev", "staging", "prod")
FOUR_EYES_DEFAULT_TIERS: frozenset[str] = frozenset({"prod"})


class AuditActorKind(enum.StrEnum):
    user = "user"
    worker = "worker"
    system = "system"
    webhook = "webhook"


class RepoAuthKind(enum.StrEnum):
    none = "none"
    token = "token"
    deploy_key = "deploy_key"
    github_app = "github_app"  # the account's GitHub App (§18.2): no secret on the stack


class Tool(enum.StrEnum):
    opentofu = "opentofu"
    terraform = "terraform"


class VariableKind(enum.StrEnum):
    terraform = "terraform"  # → TF_VAR_/tfvars
    environment = "environment"  # → process env var


class UserKind(enum.StrEnum):
    human = "human"  # a Google identity (§2.1)
    service = "service"  # a service account: API tokens only, never confirms (§23)


class AttachmentTarget(enum.StrEnum):
    stack = "stack"
    environment = "environment"
    tier = "tier"  # → all environments of that tier (target_id = tiers.id)


class RunType(enum.StrEnum):
    tracked = "tracked"
    proposed = "proposed"
    destroy = "destroy"
    command = "command"  # a single allowlisted tofu/terraform subcommand (import, state rm, …)


class RunState(enum.StrEnum):
    queued = "queued"
    preparing = "preparing"
    planning = "planning"
    checking = "checking"
    unconfirmed = "unconfirmed"
    confirmed = "confirmed"
    applying = "applying"
    running = "running"  # executing a `command` run (no plan/apply phases)
    finished = "finished"
    failed = "failed"
    discarded = "discarded"
    canceled = "canceled"


# States that count as "active" — the one_active_run_per_env partial unique index (§3.5).
ACTIVE_STATES: frozenset[RunState] = frozenset(
    {
        RunState.preparing,
        RunState.planning,
        RunState.checking,
        RunState.unconfirmed,
        RunState.confirmed,
        RunState.applying,
        RunState.running,
    }
)
# Active states in which a worker is executing the run's job (§4.1): the claim moved the run there
# and only that worker's reports move it on. `unconfirmed`/`confirmed` wait on a human or a claim.
WORKER_EXECUTING_STATES: frozenset[RunState] = frozenset(
    {
        RunState.preparing,
        RunState.planning,
        RunState.checking,
        RunState.applying,
        RunState.running,
    }
)
TERMINAL_STATES: frozenset[RunState] = frozenset(
    {RunState.finished, RunState.failed, RunState.discarded, RunState.canceled}
)


class TriggeredBy(enum.StrEnum):
    manual = "manual"
    webhook = "webhook"
    dependency = "dependency"
    api = "api"
    schedule = "schedule"  # a scheduler-driven run (e.g. drift detection, §19)
    rollout = "rollout"  # a member run of an environment rollout (§21)


class RolloutState(enum.StrEnum):
    awaiting_approval = "awaiting_approval"
    running = "running"
    paused = "paused"
    succeeded = "succeeded"
    failed = "failed"
    canceled = "canceled"


class RolloutMemberStatus(enum.StrEnum):
    pending = "pending"
    planning = "planning"
    needs_confirmation = "needs_confirmation"
    applying = "applying"
    done = "done"
    failed = "failed"
    skipped = "skipped"
    canceled = "canceled"


class DriftStatus(enum.StrEnum):
    unknown = "unknown"  # never checked, or no applied state to compare against yet
    in_sync = "in_sync"
    drifted = "drifted"
    error = "error"  # the drift plan itself failed


class RunEventActor(enum.StrEnum):
    system = "system"
    user = "user"
    worker = "worker"


class WorkerStatus(enum.StrEnum):
    idle = "idle"
    busy = "busy"
    offline = "offline"


class LaunchState(enum.StrEnum):
    """An on-demand worker launch (SPECS §7.6): stored as text under a CHECK, not a PG enum."""

    pending = "pending"
    launched = "launched"
    registered = "registered"
    done = "done"
    failed = "failed"


ACTIVE_LAUNCH_STATES: frozenset[LaunchState] = frozenset(
    {LaunchState.pending, LaunchState.launched, LaunchState.registered}
)


class HookStage(enum.StrEnum):
    before_init = "before_init"
    after_init = "after_init"
    before_plan = "before_plan"
    after_plan = "after_plan"
    before_apply = "before_apply"
    after_apply = "after_apply"


class HookOnFailure(enum.StrEnum):
    fail = "fail"
    warn = "warn"


# Job phase in the claim payload (§7.2) — the EXECUTION type, distinct from the fine run/log phases.
class JobPhase(enum.StrEnum):
    plan = "plan"
    apply = "apply"
    command = "command"  # one-off allowlisted subcommand


class TriggerPolicy(enum.StrEnum):
    on_output_change = "on_output_change"
    always = "always"
    never = "never"


class OidcKeyStatus(enum.StrEnum):
    active = "active"  # signs; exactly one at a time
    retiring = "retiring"  # still in JWKS, no longer signs
    retired = "retired"  # out of JWKS


class CloudProvider(enum.StrEnum):
    aws = "aws"  # gcp/azure in Phase 7


class NotificationKind(enum.StrEnum):
    slack = "slack"  # POST {"text": ...} — Slack/Mattermost incoming webhook
    webhook = "webhook"  # POST a structured JSON envelope


class SecretProvider(enum.StrEnum):
    proton_pass = "proton_pass"  # via pass-cli; vault/aws_secrets_manager/... follow (§15)


class SecretFallback(enum.StrEnum):
    error = "error"  # provider down → run fails closed (default, §15.2)
    static = "static"  # use a pre-stored operator-chosen value
    break_glass = "break_glass"  # use an inline override supplied at trigger time
