from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import (
    Boolean,
    Enum,
    ForeignKey,
    Integer,
    LargeBinary,
    SmallInteger,
    String,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base, created_at_col, pk_uuid
from app.enums import RunEventActor, RunState, RunType, TriggeredBy


class Run(Base):
    """A run belongs to an environment (SPECS §3.5). State changes ONLY via transition() (§4.2)."""

    __tablename__ = "runs"

    id: Mapped[uuid.UUID] = pk_uuid()
    environment_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("environments.id", ondelete="CASCADE")
    )
    type: Mapped[RunType] = mapped_column(Enum(RunType, name="run_type"), default=RunType.tracked)
    state: Mapped[RunState] = mapped_column(
        Enum(RunState, name="run_state"), default=RunState.queued
    )

    commit_sha: Mapped[str | None] = mapped_column(String, default=None)
    commit_message: Mapped[str | None] = mapped_column(String, default=None)
    commit_author: Mapped[str | None] = mapped_column(String, default=None)

    # VCS feedback (§18/Phase A): set on a `proposed` run spawned by a PR. The post-back (one commit
    # status and one comment for all of the PR's runs) is driven off `transition()` via the
    # vcs_outbox.
    pull_request_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("pull_requests.id", ondelete="SET NULL"), default=None
    )
    pr_number: Mapped[int | None] = mapped_column(Integer, default=None)
    vcs_provider: Mapped[str | None] = mapped_column(String, default=None)  # 'github'
    vcs_head_sha: Mapped[str | None] = mapped_column(String, default=None)

    triggered_by: Mapped[TriggeredBy] = mapped_column(Enum(TriggeredBy, name="triggered_by"))
    trigger_user_id: Mapped[uuid.UUID | None] = mapped_column(PGUUID(as_uuid=True), default=None)
    confirmed_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), default=None
    )

    # A scheduler-spawned read-only drift plan (§19): proposed + `-refresh-only`, queued behind user
    # runs in the claim, routes to a drift-status update instead of a normal proposed outcome.
    is_drift: Mapped[bool] = mapped_column(Boolean, default=False)

    parent_run_id: Mapped[uuid.UUID | None] = mapped_column(PGUUID(as_uuid=True), default=None)
    run_group_id: Mapped[uuid.UUID | None] = mapped_column(PGUUID(as_uuid=True), default=None)
    # The environment rollout this run belongs to (§21), if any.
    rollout_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("env_rollouts.id", ondelete="SET NULL"), default=None
    )
    # The bulk plan this run belongs to (§24), if any: a `proposed` run that never applies.
    bulk_plan_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("bulk_plans.id", ondelete="SET NULL"), default=None
    )
    worker_id: Mapped[uuid.UUID | None] = mapped_column(PGUUID(as_uuid=True), default=None)

    # For RunType.command: {"name": "<subcommand>", "args": [...]} (SPECS §4.3).
    command: Mapped[dict | None] = mapped_column(JSONB, default=None)
    # Plan options (§3.5): {"targets": [...], "replace": [...]} — only the non-empty keys — passed
    # as `-target=`/`-replace=` to the plan job only (§7.4). SQL NULL for a full plan (none_as_null:
    # never the JSON `null`, so `IS NULL` is the "no options" test).
    plan_options: Mapped[dict[str, list[str]] | None] = mapped_column(
        JSONB(none_as_null=True), default=None
    )

    plan_summary: Mapped[dict | None] = mapped_column(JSONB, default=None)
    check_results: Mapped[dict | None] = mapped_column(JSONB, default=None)
    resolved_inputs: Mapped[dict | None] = mapped_column(JSONB, default=None)
    used_mocks: Mapped[bool] = mapped_column(Boolean, default=False)
    # A secret reference resolved via fallback (static value or break-glass override) — blocks apply
    # unless environment.allow_fallback_apply (§15.5), exactly like used_mocks.
    used_secret_fallback: Mapped[bool] = mapped_column(Boolean, default=False)
    # Break-glass override values supplied at trigger time, AES-GCM, used only for this run (§15.4).
    secret_overrides_encrypted: Mapped[bytes | None] = mapped_column(LargeBinary, default=None)
    variable_provenance: Mapped[dict | None] = mapped_column(JSONB, default=None)
    # S3 key of the run's saved plan (§7.4/§11.3) — AES-256-GCM, the exact plan the apply job
    # applies. Set by the plan job's upload; cleared, and the object deleted, once the run is
    # terminal (app.runs.artifacts, called by transition()).
    plan_artifact_key: Mapped[str | None] = mapped_column(String, default=None)

    claimed_at: Mapped[datetime | None] = mapped_column(default=None)
    # Claim backoff (§7.2): a run whose job could not be built for a transient reason is not
    # offered again before `claimable_after`; `claim_attempts` (reset by a claim) grows the delay.
    claimable_after: Mapped[datetime | None] = mapped_column(default=None)
    claim_attempts: Mapped[int] = mapped_column(Integer, default=0)
    confirmed_at: Mapped[datetime | None] = mapped_column(default=None)
    finished_at: Mapped[datetime | None] = mapped_column(default=None)
    # A user asked to stop the run while a worker executes it (§4.1): the worker is signalled via
    # its heartbeat and reports `job_canceled`; the state itself only changes through transition().
    cancel_requested_at: Mapped[datetime | None] = mapped_column(default=None)
    # Consecutive heartbeats of its worker that did not list the run's job (§3.7, §7.1); reset when
    # one lists it. The scheduler fails an executing run its live worker no longer runs.
    unlisted_heartbeats: Mapped[int] = mapped_column(SmallInteger, default=0, server_default="0")
    # Set once the run's logs are archived to S3 (app.runs.logs_archive, §5.2).
    logs_archived_at: Mapped[datetime | None] = mapped_column(default=None)
    error: Mapped[str | None] = mapped_column(String, default=None)
    created_at: Mapped[datetime] = created_at_col()

    @property
    def is_targeted(self) -> bool:
        """A `-target` plan (§3.5): its apply is partial — it neither clears drift (§19.4) nor
        is a promotion source (§9.7). A replace-only plan is not partial."""
        return bool((self.plan_options or {}).get("targets"))

    @property
    def plans_unreviewed_code(self) -> bool:
        """A pull request's plan (§18): its code may come from anyone. The other `proposed` runs
        plan code the environment already trusts — a drift check its last applied commit (§19.2), a
        bulk plan the head of its own branch, as any plan a writer triggers (§24)."""
        return self.type == RunType.proposed and not self.is_drift and self.bulk_plan_id is None

    @property
    def withheld_secrets(self) -> list[str]:
        """Names of the secrets this run's job did not get (§13). Known once it is claimed."""
        provenance = self.variable_provenance or {}
        return sorted(n for n, p in provenance.items() if str(p).startswith("withheld:"))


class RunEvent(Base):
    """Fine-grained state-machine record (SPECS §3.6). Written by transition() in the same txn."""

    __tablename__ = "run_events"

    id: Mapped[uuid.UUID] = pk_uuid()
    run_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("runs.id", ondelete="CASCADE")
    )
    from_state: Mapped[RunState | None] = mapped_column(
        Enum(RunState, name="run_state"), default=None
    )
    to_state: Mapped[RunState] = mapped_column(Enum(RunState, name="run_state"))
    actor: Mapped[RunEventActor] = mapped_column(Enum(RunEventActor, name="run_event_actor"))
    actor_id: Mapped[uuid.UUID | None] = mapped_column(PGUUID(as_uuid=True), default=None)
    payload: Mapped[dict | None] = mapped_column(JSONB, default=None)
    created_at: Mapped[datetime] = created_at_col()
