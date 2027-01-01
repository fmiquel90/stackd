from __future__ import annotations

import re
import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, field_validator, model_validator

from app.enums import RunState, RunType, TriggeredBy
from app.runs.commands import check_addresses
from app.runs.relations import RunRelations

# A git ref/SHA must start alphanumeric (so it can never be parsed as a git `-option`) and stay
# within a safe charset — blocks argument injection into the worker's git fetch/checkout.
_SAFE_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$")


def _validate_commit_sha(v: str | None) -> str | None:
    if v is not None and not _SAFE_REF.match(v):
        raise ValueError("commit_sha contains invalid characters")
    return v


class TriggerRunIn(BaseModel):
    type: RunType = RunType.tracked
    with_downstream: bool = False  # start a cascade run group (§9.4)
    commit_sha: str | None = None
    # Break-glass overrides for down secret sources (§15.4): variable name → value. Requires apply.
    secret_overrides: dict[str, str] | None = None
    # Plan options (§3.5, §7.4): resource addresses passed as `-target=` / `-replace=` to the plan.
    # `targets` on tracked and destroy runs, `replace` on tracked runs only. Validated, deduplicated
    # (first kept), at most 50 each; an empty list is the same as none.
    targets: list[str] | None = None
    replace: list[str] | None = None

    _check_sha = field_validator("commit_sha")(_validate_commit_sha)

    @field_validator("targets")
    @classmethod
    def _check_targets(cls, v: list[str] | None) -> list[str] | None:
        return (check_addresses(v, "targets") or None) if v is not None else None

    @field_validator("replace")
    @classmethod
    def _check_replace(cls, v: list[str] | None) -> list[str] | None:
        return (check_addresses(v, "replace") or None) if v is not None else None

    @model_validator(mode="after")
    def _replace_only_tracked(self) -> TriggerRunIn:
        if self.replace and self.type != RunType.tracked:
            raise ValueError("replace is only allowed on a tracked run")
        return self

    def plan_options(self) -> dict[str, list[str]] | None:
        """The `runs.plan_options` value: only the non-empty keys, None when there are none."""
        opts = {k: v for k, v in (("targets", self.targets), ("replace", self.replace)) if v}
        return opts or None

    @field_validator("type")
    @classmethod
    def _plan_apply_types(cls, v: RunType) -> RunType:
        # A command run has its own endpoint (`…/commands`, §4.3) and a proposed run comes from a
        # pull-request webhook (§18.3) or the drift scheduler (§19): never triggered here.
        if v not in (RunType.tracked, RunType.destroy):
            raise ValueError("type must be tracked or destroy")
        return v


class CommandTriggerIn(BaseModel):
    command: str  # one of the allowlisted subcommands (app.runs.commands.ALLOWED_COMMANDS)
    args: list[str] = []
    commit_sha: str | None = None

    _check_sha = field_validator("commit_sha")(_validate_commit_sha)


class PromoteIn(BaseModel):
    from_environment_id: uuid.UUID  # promote that env's currently-applied commit to this one


class RunGroupOut(BaseModel):
    """A run group (§9.4) and its computed status (§9.2)."""

    id: uuid.UUID
    status: str  # running | partial_failure | succeeded


class RunSummaryOut(BaseModel):
    """A run without its heavy JSONB (`check_results`, `variable_provenance`): an item of
    `GET /environments/{id}/runs?view=summary` (§3.5). `plan_summary` stays: a few counters."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    environment_id: uuid.UUID
    type: RunType
    state: RunState
    command: dict | None
    # §3.5: {"targets": [...], "replace": [...]} — a targeted / replace plan; None for a full plan.
    plan_options: dict[str, list[str]] | None = None
    commit_sha: str | None
    commit_message: str | None
    commit_author: str | None
    triggered_by: TriggeredBy
    trigger_user_id: uuid.UUID | None
    cancel_requested_at: datetime | None = None  # a stop was asked of the worker (§4.1)
    confirmed_by_user_id: uuid.UUID | None
    worker_id: uuid.UUID | None
    parent_run_id: uuid.UUID | None = None
    run_group_id: uuid.UUID | None = None
    rollout_id: uuid.UUID | None = None  # §21: the environment rollout the run belongs to
    bulk_plan_id: uuid.UUID | None = None  # §24: the bulk plan the run belongs to
    plan_summary: dict | None
    used_mocks: bool
    used_secret_fallback: bool
    error: str | None
    claimed_at: datetime | None
    confirmed_at: datetime | None
    finished_at: datetime | None
    created_at: datetime
    # Run relations (§3.5), derived at read time (app.runs.relations), on every run response:
    # the human who discarded / canceled it (else None); the runs it triggered (parent_run_id);
    # for a queued run, the run holding its environment's active slot; for the slot's holder, the
    # queued runs of its environment waiting behind it.
    ended_by_user_id: uuid.UUID | None = None
    triggered_run_ids: list[uuid.UUID] = []
    blocked_by_run_id: uuid.UUID | None = None
    waiting_run_ids: list[uuid.UUID] = []

    def set_relations(self, rel: RunRelations) -> None:
        self.ended_by_user_id = rel.ended_by_user_id
        self.triggered_run_ids = rel.triggered_run_ids
        self.blocked_by_run_id = rel.blocked_by_run_id
        self.waiting_run_ids = rel.waiting_run_ids


class RunOut(RunSummaryOut):
    # Only on GET /runs/{id}: the group the run belongs to (root or member), with its status.
    run_group: RunGroupOut | None = None
    # Only on GET /runs/{id}: who confirmed it — a user on this plan, the system on the env's
    # autodeploy, or the system under a rollout's approval (§21.5: `confirmed_by_user_id` is then
    # the approver, who never saw this plan).
    confirmed_via: Literal["user", "autodeploy", "rollout"] | None = None
    check_results: dict | None
    variable_provenance: dict | None


class LogChunkOut(BaseModel):
    phase: str
    section: str | None
    seq: int
    lines: list
