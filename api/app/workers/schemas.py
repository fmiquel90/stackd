from __future__ import annotations

import re
import uuid
from datetime import datetime
from typing import Literal

from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.enums import LaunchState, RunType, Tool, WorkerStatus
from app.models.worker import Worker, WorkerPool
from app.runs.logs_archive import valid_phase
from app.workers.wakeup import API_KEY_RE, check_wakeup_url


class RegisterIn(BaseModel):
    name: str
    labels: dict | None = None
    version: str | None = None
    # The execution runner (§7.4). Absent from an agent that predates it: a production API treats
    # that as "not docker" and refuses the worker (fail closed).
    runner: Literal["local", "docker", "isolated"] | None = None
    # The tool versions it can run (§7.4), e.g. {"opentofu": ["1.12.2"]}: the claim hands it only
    # runs whose stack's tool_version it has.
    tools: dict[str, list[str]] | None = None


class LaunchTokenOut(BaseModel):
    registration_token: str  # `stkl_…`, single use (§7.6)
    expires_at: datetime


class LaunchStatusIn(BaseModel):
    state: Literal["launched", "failed"]
    external_id: str | None = Field(default=None, max_length=2048)  # e.g. the ECS task ARN
    error: str | None = None  # truncated when stored


class LaunchStatusOut(BaseModel):
    id: uuid.UUID
    state: LaunchState


class LaunchOut(BaseModel):
    """A launch as the pool's admins see it (§7.6) — never any token material."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    state: LaunchState
    run_id: uuid.UUID | None
    wakeups: int
    created_at: datetime
    launched_at: datetime | None
    registered_at: datetime | None
    finished_at: datetime | None
    external_id: str | None
    worker_id: uuid.UUID | None
    error: str | None  # `failed`: why
    last_wakeup_error: str | None  # the last wake-up's failure; None once one was accepted


class RegisterOut(BaseModel):
    worker_id: uuid.UUID
    worker_token: str


class HeartbeatIn(BaseModel):
    # Reported by the worker (§7, Phase E). in_flight drives busy/idle; capacity is advertised for
    # the scheduler to reason about (not persisted this phase — no schema change).
    in_flight: int | None = None
    capacity: int | None = None
    # The ids of the jobs it is running (§7.1): an executing run of this worker left out of it is
    # failed after a grace (§3.7). None from an agent that predates it — no reaping on that basis.
    job_ids: list[uuid.UUID] | None = Field(default=None, max_length=1024)


class HeartbeatOut(BaseModel):
    commands: list[dict] = []


class CommandResultIn(BaseModel):
    status: str = "done"  # done | failed
    result: dict | None = None


class EventIn(BaseModel):
    event: str  # phase_started | phase_finished | job_failed | job_canceled
    phase: str | None = None
    exit_code: int | None = None
    result: dict | None = None


class LogIn(BaseModel):
    phase: str
    section: str | None = None
    seq: int
    lines: list

    @field_validator("phase")
    @classmethod
    def _phase_is_a_key_segment(cls, v: str) -> str:
        # The phase names the chunk's archive object (logs/{run_id}/{phase}.log.gz, §5.2): refused
        # here (422) rather than stored and then unreadable, or a path, once archived.
        if not valid_phase(v):
            raise ValueError("phase must match [A-Za-z0-9_.-]{1,64}")
        return v


LaunchMode = Literal["manual", "on_demand"]
# What a launched worker will have installed: exact releases only — a series (`1.12`) names no
# binary (§7.4).
_EXACT_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$")


def check_tools(v: dict[str, list[str]] | None) -> dict[str, list[str]] | None:
    if v is None:
        return None
    known = {t.value for t in Tool}
    for tool, versions in v.items():
        if tool not in known:
            raise ValueError(f"unknown tool {tool!r} (expected one of {sorted(known)})")
        if not versions:
            raise ValueError(f"tools.{tool} must list at least one version")
        for version in versions:
            if not _EXACT_VERSION_RE.match(version):
                raise ValueError(f"tools.{tool}: {version!r} is not an exact MAJOR.MINOR.PATCH")
    return {tool: list(dict.fromkeys(versions)) for tool, versions in v.items()}


def check_launch_config(
    launch_mode: str, wakeup_url: str | None, key_set: bool, tools: dict[str, list[str]] | None
) -> None:
    """An on-demand pool needs everything a launch uses (§7.6) — the DB CHECK's rule, as a 422
    validation problem with one `errors[]` entry per missing field, located at `body.<field>`."""
    if launch_mode != "on_demand":
        return
    present = {
        "wakeup_url": wakeup_url is not None,
        "wakeup_api_key": key_set,
        "tools": bool(tools),
    }
    missing = [name for name, ok in present.items() if not ok]
    if missing:
        raise RequestValidationError(
            [
                {
                    "type": "missing",
                    "loc": ("body", name),
                    "msg": "Field required when launch_mode is on_demand",
                    "input": None,
                }
                for name in missing
            ]
        )


def check_labels(v: dict[str, str] | None) -> dict[str, str] | None:
    """Pool labels (§3.7): at most 32 `key: value` string pairs, each non-empty, ≤ 128
    characters, no control character. Empty → None (no labels)."""
    if not v:
        return None
    if len(v) > 32:
        raise ValueError("at most 32 labels")
    for key, value in v.items():
        for part in (key, value):
            if not part or len(part) > 128 or any(ord(c) < 32 or ord(c) == 127 for c in part):
                raise ValueError(
                    "label keys and values must be 1-128 characters, no control character"
                )
    return v


class _LaunchConfig(BaseModel):
    @field_validator("wakeup_url", check_fields=False)
    @classmethod
    def _wakeup_url(cls, v: str | None) -> str | None:
        return None if v is None else check_wakeup_url(v)

    @field_validator("wakeup_api_key", check_fields=False)
    @classmethod
    def _wakeup_api_key(cls, v: str | None) -> str | None:
        if v is not None and not API_KEY_RE.match(v):
            raise ValueError("wakeup_api_key must be 1-1024 printable ASCII characters, no spaces")
        return v

    @field_validator("tools", check_fields=False)
    @classmethod
    def _tools(cls, v: dict[str, list[str]] | None) -> dict[str, list[str]] | None:
        return check_tools(v)


class PoolCreate(_LaunchConfig):
    space_id: uuid.UUID | None = None  # target space (§6); defaults to the bootstrap space
    name: str
    labels: dict | None = None
    launch_mode: LaunchMode = "manual"
    wakeup_url: str | None = None
    wakeup_api_key: str | None = None  # write-only (§7.6)
    max_launches: int = Field(default=5, ge=1, le=100)
    tools: dict[str, list[str]] | None = None


class PoolUpdate(_LaunchConfig):
    """The launch configuration (§7.6). A field left out is unchanged; `wakeup_api_key` left out
    keeps the stored key, `null` clears it (the pool must then end up `manual`)."""

    model_config = ConfigDict(extra="forbid")

    launch_mode: LaunchMode | None = None
    wakeup_url: str | None = None
    wakeup_api_key: str | None = None
    max_launches: int | None = Field(default=None, ge=1, le=100)
    tools: dict[str, list[str]] | None = None
    # The pool's routing labels (§3.7): `{}` or `null` clears them. Not launch configuration.
    labels: dict[str, str] | None = None

    @field_validator("labels")
    @classmethod
    def _labels(cls, v: dict[str, str] | None) -> dict[str, str] | None:
        return check_labels(v)

    @model_validator(mode="after")
    def _not_null(self) -> PoolUpdate:
        for name in ("launch_mode", "max_launches"):
            if name in self.model_fields_set and getattr(self, name) is None:
                raise ValueError(f"{name} cannot be null")
        return self


class PoolOut(BaseModel):
    id: uuid.UUID
    space_id: uuid.UUID  # the only space whose runs its workers take (§3.7)
    name: str
    labels: dict | None
    launch_mode: LaunchMode
    wakeup_url: str | None
    wakeup_api_key_set: bool  # the key itself is never returned
    max_launches: int
    tools: dict[str, list[str]] | None
    created_at: datetime

    @classmethod
    def of(cls, p: WorkerPool) -> PoolOut:
        return cls(
            id=p.id,
            space_id=p.space_id,
            name=p.name,
            labels=p.labels,
            launch_mode=p.launch_mode,
            wakeup_url=p.wakeup_url,
            wakeup_api_key_set=p.wakeup_api_key_enc is not None,
            max_launches=p.max_launches,
            tools=p.tools,
            created_at=p.created_at,
        )


class WakeupProbeOut(BaseModel):
    ok: bool
    status: int | None
    error: str | None


class PoolCreated(PoolOut):
    token: str  # returned once at creation


class WorkerOut(BaseModel):
    id: uuid.UUID
    pool_id: uuid.UUID
    space_id: uuid.UUID  # its pool's: the only space whose runs it takes (§3.7)
    name: str
    status: WorkerStatus
    labels: dict | None
    version: str | None
    runner: str | None
    tools: dict | None
    last_heartbeat_at: datetime | None
    launch_id: uuid.UUID | None  # set on a one-shot worker: the launch it registered for (§7.6)

    @classmethod
    def of(cls, w: Worker, space_id: uuid.UUID) -> WorkerOut:
        fields = {name: getattr(w, name) for name in cls.model_fields if name != "space_id"}
        return cls(space_id=space_id, **fields)


class QueueEntry(BaseModel):
    run_id: uuid.UUID
    environment_id: uuid.UUID
    type: RunType
    bulk_plan_id: uuid.UUID | None = None  # §24: queued behind everyone else's runs
    state: str
    created_at: datetime
    claimed_at: datetime | None  # when a worker took its current job; None while it never had one
    worker_id: uuid.UUID | None
    # active_run|env_locked|claim_backoff|apply_affinity_hold|no_compatible_worker|launching|
    # launch_failed (§12)
    blocking_reason: str | None
    # `launch_failed`: the failed launch's error; `launching`: the active launch's last wake-up
    # failure, if any (§7.6).
    launch_error: str | None = None
    # The claim backoff (§7.2): not claimed before `claimable_after`, after `claim_attempts`
    # transient job-build failures. Set whatever the reason; `claim_backoff` while in the future.
    claimable_after: datetime | None
    claim_attempts: int
