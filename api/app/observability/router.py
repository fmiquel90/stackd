from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import bindparam, func, select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from sqlalchemy.ext.asyncio import AsyncSession

from app import __version__
from app.auth.deps import get_current_user, require_role
from app.config import get_settings
from app.db import get_session
from app.enums import ACTIVE_STATES, TERMINAL_STATES, Role, RunState, WorkerStatus
from app.errors import ProblemException
from app.logging import ring_buffer
from app.models.run import Run
from app.models.worker import Worker, WorkerPool
from app.observability import metrics
from app.service_accounts.tokens import is_api_token

router = APIRouter(prefix="/api/v1", tags=["observability"])
# Prometheus scrapes `GET /metrics` (no prefix, unauthenticated — restrict at the network layer; it
# exposes only bounded counts, never secrets or tfvars). Kept separate from the /api/v1 router.
metrics_router = APIRouter(tags=["observability"])
DbSession = Annotated[AsyncSession, Depends(get_session)]


# Terminal runs are most of the table and only ever grow: counted at most this often per process.
_TERMINAL_COUNTS_TTL_SECONDS = 300.0
_terminal_counts: tuple[float, dict[str, int]] | None = None


async def _state_counts(session: AsyncSession) -> dict[str, int]:
    global _terminal_counts
    # Literal values, so even a generic plan matches the partial index ix_runs_non_terminal_state.
    terminal = bindparam(
        "terminal",
        [st for st in RunState if st in TERMINAL_STATES],
        type_=Run.state.type,
        expanding=True,
        literal_execute=True,
    )
    live = (
        await session.execute(
            select(Run.state, func.count()).where(Run.state.notin_(terminal)).group_by(Run.state)
        )
    ).all()
    counts = {state.value: int(n) for state, n in live}
    now = time.monotonic()
    if _terminal_counts is None or now - _terminal_counts[0] >= _TERMINAL_COUNTS_TTL_SECONDS:
        done = (
            await session.execute(
                select(Run.state, func.count())
                .where(Run.state.in_(TERMINAL_STATES))
                .group_by(Run.state)
            )
        ).all()
        _terminal_counts = (now, {state.value: int(n) for state, n in done})
    return counts | _terminal_counts[1]


@metrics_router.get("/metrics")
async def prometheus_metrics(session: DbSession) -> Response:
    # Refresh the gauges from the DB at scrape time; counters/histograms are kept up to date at
    # their code points.
    counts = await _state_counts(session)
    for st in RunState:
        metrics.runs_total.labels(state=st.value).set(counts.get(st.value, 0))

    # queued + confirmed are already in the per-state counts — no second aggregate needed.
    metrics.queue_depth.set(
        counts.get(RunState.queued.value, 0) + counts.get(RunState.confirmed.value, 0)
    )

    settings = get_settings()
    cutoff = datetime.now(UTC) - timedelta(seconds=settings.stackd_worker_offline_seconds)
    online = (
        await session.execute(
            select(func.count())
            .select_from(Worker)
            .where(Worker.last_heartbeat_at.is_not(None), Worker.last_heartbeat_at >= cutoff)
        )
    ).scalar_one()
    metrics.workers_online.set(int(online))

    body, content_type = metrics.render()
    return Response(content=body, media_type=content_type)


# What a query raises when the database can't be reached: refused or reset connections come as the
# driver's own OSError, the rest wrapped by SQLAlchemy.
_DB_UNREACHABLE = (DBAPIError, PoolTimeoutError, OSError)


@router.get("/health")
async def health(request: Request, session: DbSession) -> dict[str, Any]:
    """One-glance system health (DB, workers, queue, recent errors). Still answers `degraded` when
    the database is down, to whoever holds a valid access token: its signature needs no query. An
    API token can't be checked then."""
    now = datetime.now(UTC)
    workers: dict[str, Any] = {"total": 0, "online": 0, "items": []}
    runs = {"active": 0, "queued": 0}
    db_ok = True
    try:
        await get_current_user(request, session)
        workers = await _worker_health(session, now)
        runs = await _run_counts(session)
    except _DB_UNREACHABLE as exc:
        token = request.headers.get("authorization", "").removeprefix("Bearer ")
        if is_api_token(token):
            raise ProblemException(503, "Database unavailable", None) from exc
        db_ok = False

    recent_errors = sum(1 for r in ring_buffer().buffer if r.get("level") in ("ERROR", "WARNING"))
    return {
        "status": "ok" if db_ok else "degraded",
        "env": get_settings().stackd_env,
        "version": __version__,
        "checks": {"database": "ok" if db_ok else "error"},
        "workers": workers,
        "runs": runs,
        "log_buffer": {"size": len(ring_buffer().buffer), "recent_warn_error": recent_errors},
    }


async def _worker_health(session: AsyncSession, now: datetime) -> dict[str, Any]:
    workers = (await session.execute(select(Worker))).scalars().all()
    # Workers are heterogeneous and routed by pool + labels (SPECS §7), so the UI groups by pool and
    # shows each worker's labels (its declared, routable capability — e.g. tool/version/arch).
    pools = {p.id: p for p in (await session.execute(select(WorkerPool))).scalars().all()}
    offline_after = get_settings().stackd_worker_offline_seconds
    worker_rows = []
    online = 0
    for w in workers:
        secs = (now - w.last_heartbeat_at).total_seconds() if w.last_heartbeat_at else None
        is_online = secs is not None and secs <= offline_after and w.status != WorkerStatus.offline
        online += 1 if is_online else 0
        pool = pools.get(w.pool_id)
        worker_rows.append(
            {
                "id": str(w.id),
                "name": w.name,
                "pool_id": str(w.pool_id),
                "pool": pool.name if pool else None,
                "pool_labels": pool.labels if pool else None,
                "labels": w.labels,
                "status": w.status.value,
                "online": is_online,
                "last_heartbeat_at": w.last_heartbeat_at.isoformat()
                if w.last_heartbeat_at
                else None,
                "seconds_since_heartbeat": round(secs, 1) if secs is not None else None,
                "runner": w.runner,
                "version": w.version,
                # Set on a one-shot worker: the launch it registered for (§7.6).
                "launch_id": str(w.launch_id) if w.launch_id else None,
            }
        )

    return {"total": len(workers), "online": online, "items": worker_rows}


async def _run_counts(session: AsyncSession) -> dict[str, int]:
    active = (
        await session.execute(
            select(func.count()).select_from(Run).where(Run.state.in_(list(ACTIVE_STATES)))
        )
    ).scalar_one()
    queued = (
        await session.execute(
            select(func.count()).select_from(Run).where(Run.state == RunState.queued)
        )
    ).scalar_one()
    return {"active": int(active), "queued": int(queued)}


@router.get("/logs", dependencies=[Depends(require_role(Role.admin))])
async def logs(
    level: str | None = None,
    logger: str | None = None,
    event: str | None = None,
    worker_id: str | None = None,
    run_id: str | None = None,
    request_id: str | None = None,
    q: str | None = None,
    limit: int = 200,
) -> dict:
    """Recent structured log records from the in-process ring buffer (admin, §debug)."""
    records = list(ring_buffer().buffer)
    levels = None
    if level:
        order = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]
        levels = (
            set(order[order.index(level.upper()) :]) if level.upper() in order else {level.upper()}
        )

    def keep(r: dict) -> bool:
        if levels and r.get("level") not in levels:
            return False
        if logger and logger not in str(r.get("logger", "")):
            return False
        if event and r.get("event") != event:
            return False
        if worker_id and r.get("worker_id") != worker_id:
            return False
        if run_id and r.get("run_id") != run_id:
            return False
        if request_id and r.get("request_id") != request_id:
            return False
        if q and q.lower() not in str(r).lower():
            return False
        return True

    filtered = [r for r in records if keep(r)]
    return {"total": len(filtered), "items": filtered[-min(limit, 1000) :][::-1]}
