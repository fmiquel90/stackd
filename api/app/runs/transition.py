from __future__ import annotations

import json
import logging
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.enums import TERMINAL_STATES, AuditActorKind, RunEventActor, RunState
from app.errors import ProblemException
from app.logging import get_logger
from app.models.notification import NotificationOutbox
from app.models.run import Run, RunEvent
from app.models.state import StateLock
from app.models.vcs import VcsOutbox
from app.runs.artifacts import discard_saved_plan

_log = get_logger("stackd.runs")

# States that enqueue an outbound notification (the human-relevant ones): a decision is awaited,
# or the run reached a terminal outcome. Per-target filtering happens in the dispatcher.
NOTIFY_STATES: frozenset[RunState] = frozenset(
    {RunState.unconfirmed, RunState.finished, RunState.failed}
)

# States that post back to the VCS (Phase A / §18) for a PR-originated run: `planning` → a pending
# status, then the terminal outcome. Intermediate queued/preparing/checking are elided to avoid
# status churn. Only enqueued when the run carries `vcs_provider`.
VCS_POST_STATES: frozenset[RunState] = frozenset(
    {
        RunState.planning,
        RunState.finished,
        RunState.failed,
        RunState.canceled,
        RunState.discarded,
    }
)

# Legal state-machine edges (SPECS §4.1). `checking` is skipped when there are no after_plan hooks,
# so planning has the same outgoing edges as checking.
ALLOWED: dict[RunState, set[RunState]] = {
    RunState.queued: {RunState.preparing, RunState.canceled},
    # `running` is reached only by a RunType.command run (a one-off subcommand, no plan/apply).
    RunState.preparing: {RunState.planning, RunState.running, RunState.failed, RunState.canceled},
    RunState.running: {RunState.finished, RunState.failed, RunState.canceled},
    RunState.planning: {
        RunState.checking,
        RunState.unconfirmed,
        RunState.confirmed,
        RunState.finished,
        RunState.failed,
        RunState.canceled,
    },
    RunState.checking: {
        RunState.unconfirmed,
        RunState.confirmed,
        RunState.finished,
        RunState.failed,
        RunState.canceled,
    },
    # No `failed` from the two waiting states: no worker executes them, so no failure report can
    # end them (§7.3) — an apply claim that fails closed fails the run from `applying`.
    RunState.unconfirmed: {RunState.confirmed, RunState.discarded, RunState.canceled},
    RunState.confirmed: {RunState.applying, RunState.canceled},
    RunState.applying: {RunState.finished, RunState.failed},
}

_ACTOR_KIND = {
    RunEventActor.user: AuditActorKind.user,
    RunEventActor.worker: AuditActorKind.worker,
    RunEventActor.system: AuditActorKind.system,
}


async def transition(
    session: AsyncSession,
    run: Run,
    to_state: RunState,
    *,
    actor: RunEventActor,
    actor_id: uuid.UUID | None = None,
    actor_email: str | None = None,
    payload: dict | None = None,
    fields: dict[str, Any] | None = None,
    audit_action: str | None = None,
    audit_context: dict | None = None,
) -> None:
    """The ONLY way a run's state changes (CLAUDE invariant #1, SPECS §4.2).

    Verifies legality, performs an atomic guarded update on `from_state` (row lock + state check),
    writes the run_event, writes an audit_event in the SAME transaction when `audit_action` is
    given (mutating/human/terminal actions), and emits a LISTEN/NOTIFY signal for WS fan-out
    (§5.3). Flushes so a one_active_run_per_env violation (23505) surfaces to the caller.
    Does not commit — the caller owns the transaction.
    """
    from_state = run.state
    if to_state not in ALLOWED.get(from_state, set()):
        raise ProblemException(
            409, "Illegal transition", f"{from_state.value} → {to_state.value} is not allowed."
        )

    # Lock order (§21.3): a rollout member's run locks its rollout BEFORE its own row, as the
    # rollout's own paths do (approve, cancel, retry: the rollout, then its runs) — so a worker
    # claim or event, a human confirm and a cancel never wait on each other in a cycle.
    if run.rollout_id is not None:
        from app.rollouts.service import lock_rollout

        await lock_rollout(session, run.rollout_id)

    # Guarded, atomic: lock the row and re-check the state we believe we are leaving.
    locked = (
        await session.execute(
            select(Run).where(Run.id == run.id, Run.state == from_state).with_for_update()
        )
    ).scalar_one_or_none()
    if locked is None:
        raise ProblemException(409, "Concurrent modification", "Run state changed underneath.")

    locked.state = to_state
    for key, value in (fields or {}).items():
        setattr(locked, key, value)
    if to_state in TERMINAL_STATES and locked.finished_at is None:
        locked.finished_at = datetime.now(UTC)
        # Run duration histogram (§H): claim → terminal, labeled by job phase (a run with a
        # confirmation went through apply, otherwise it was plan-only).
        if locked.claimed_at is not None:
            from app.observability import metrics

            phase = "apply" if locked.confirmed_at is not None else "plan"
            metrics.run_duration.labels(phase=phase).observe(
                (locked.finished_at - locked.claimed_at).total_seconds()
            )
    if to_state in TERMINAL_STATES:
        # Saved-plan retention (§11.3): a terminal run is never applied, and its plan file holds
        # secrets — drop it (pointer now, S3 object once this transaction commits).
        discard_saved_plan(session, locked)
        # Break-glass overrides (§15.4) are for this run only: no job reads them once it is
        # terminal, so the sealed values don't outlive it.
        locked.secret_overrides_encrypted = None
        # A state lock this run's token took ends with the run (§11.2): a worker lost mid-plan or
        # mid-apply never UNLOCKs, and its lock would block every later run on the env. Only this
        # run's lock — never one held by another run or a run-less holder. Safe: an apply is only
        # reclaimed once its `rw` token has expired, and a plan token never writes state.
        released = (
            await session.execute(
                delete(StateLock)
                .where(
                    StateLock.environment_id == locked.environment_id,
                    StateLock.run_id == locked.id,
                )
                .returning(StateLock.lock_id)
            )
        ).scalar_one_or_none()
        if released is not None:
            await record_audit(
                session,
                action="state.lock_released",
                actor_kind=AuditActorKind.system,
                target_kind="environment",
                target_id=locked.environment_id,
                context={
                    "reason": "run_ended",
                    "run_id": str(locked.id),
                    "run_state": to_state.value,
                    "lock_id": released,
                },
            )

    session.add(
        RunEvent(
            run_id=run.id,
            from_state=from_state,
            to_state=to_state,
            actor=actor,
            actor_id=actor_id,
            payload=payload,
        )
    )

    if audit_action is not None:
        await record_audit(
            session,
            action=audit_action,
            actor_kind=_ACTOR_KIND[actor],
            actor_id=actor_id,
            actor_email=actor_email,
            target_kind="run",
            target_id=run.id,
            context={"from": from_state.value, "to": to_state.value, **(audit_context or {})},
        )

    # Transactional outbox: enqueue an outbound notification in the SAME txn (no I/O here);
    # the scheduler drains it after commit, so a rolled-back transition never notifies.
    # Not for a bulk plan (§24): hundreds of runs, whose page is the one place to read them.
    if to_state in NOTIFY_STATES and locked.bulk_plan_id is None:
        session.add(NotificationOutbox(run_id=run.id, to_state=to_state.value))

    # VCS post-back outbox (§18): only for PR-originated runs; drained by the scheduler post-commit.
    if locked.vcs_provider and to_state in VCS_POST_STATES:
        session.add(VcsOutbox(run_id=run.id, to_state=to_state.value))

    # In-app notification center (§17): fan out to approvers / the triggerer, same txn.
    from app.inbox.service import enqueue_for_transition

    if locked.bulk_plan_id is None:
        await enqueue_for_transition(session, run, to_state)

    # Environment rollouts (§21): a member follows its run, and the rollout advances — same txn.
    if locked.rollout_id is not None:
        from app.rollouts.service import on_run_transition

        await session.flush()
        await on_run_transition(session, locked, to_state)

    # Light WS fan-out signal in the same transaction (§5.3) — content is re-read by replicas.
    signal = json.dumps({"kind": "run_event", "run_id": str(run.id), "to_state": to_state.value})
    await session.execute(
        text("SELECT pg_notify(:chan, :payload)").bindparams(chan=f"run_{run.id}", payload=signal)
    )
    await session.execute(
        text("SELECT pg_notify(:chan, :payload)").bindparams(
            chan=f"env_{run.environment_id}", payload=signal
        )
    )
    if locked.bulk_plan_id is not None:
        await session.execute(
            text("SELECT pg_notify(:chan, :payload)").bindparams(
                chan=f"bulk_plan_{locked.bulk_plan_id}", payload=signal
            )
        )

    await session.flush()
    _log.log(
        logging.WARNING if to_state == RunState.failed else logging.INFO,
        "run transition",
        extra={
            "event": "run.transition",
            "run_id": str(run.id),
            "environment_id": str(run.environment_id),
            "from": from_state.value,
            "to": to_state.value,
            "actor": actor.value,
            "actor_id": str(actor_id) if actor_id else None,
        },
    )
