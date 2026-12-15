from __future__ import annotations

import csv
import io
import json
import uuid
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from sqlalchemy import Select, and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.labels import actor_labels, target_labels
from app.auth.deps import require_role
from app.db import get_session
from app.enums import Role
from app.models.audit import AuditEvent
from app.models.run import Run

router = APIRouter(prefix="/api/v1/audit", tags=["audit"])
DbSession = Annotated[AsyncSession, Depends(get_session)]


def _filtered(
    *,
    actor: uuid.UUID | None,
    action: str | None,
    target_kind: str | None,
    target_id: uuid.UUID | None,
    from_: datetime | None,
    to: datetime | None,
):  # type: ignore[no-untyped-def]
    stmt = select(AuditEvent)
    if actor:
        stmt = stmt.where(AuditEvent.actor_id == actor)
    if action:
        stmt = stmt.where(AuditEvent.action == action)
    if target_kind == "environment" and target_id:
        # An environment's trail includes its runs' events (§6.4): `run.confirmed` targets the
        # run, and "who confirmed on prod" is asked of the environment.
        stmt = stmt.where(
            or_(
                and_(AuditEvent.target_kind == "environment", AuditEvent.target_id == target_id),
                and_(
                    AuditEvent.target_kind == "run",
                    AuditEvent.target_id.in_(
                        select(Run.id).where(Run.environment_id == target_id).scalar_subquery()
                    ),
                ),
            )
        )
    else:
        if target_kind:
            stmt = stmt.where(AuditEvent.target_kind == target_kind)
        if target_id:
            stmt = stmt.where(AuditEvent.target_id == target_id)
    if from_:
        stmt = stmt.where(AuditEvent.created_at >= from_)
    if to:
        stmt = stmt.where(AuditEvent.created_at <= to)
    return stmt.order_by(AuditEvent.created_at.desc())


@router.get("", dependencies=[Depends(require_role(Role.admin))])
async def list_audit(
    session: DbSession,
    actor: uuid.UUID | None = None,
    action: str | None = None,
    target_kind: str | None = None,
    target_id: uuid.UUID | None = None,
    from_: datetime | None = None,
    to: datetime | None = None,
    limit: int = 200,
) -> list[dict]:
    stmt = _filtered(
        actor=actor, action=action, target_kind=target_kind, target_id=target_id, from_=from_, to=to
    ).limit(min(limit, 1000))
    rows = (await session.execute(stmt)).scalars().all()
    targets = await target_labels(session, rows)
    actors = await actor_labels(session, rows)
    return [
        {
            "id": str(e.id),
            "actor_kind": e.actor_kind.value,
            "actor_email": e.actor_email,
            # Who acted, readable for every kind: the email, `worker <name>`, `system`, `webhook`.
            "actor_label": actors[e.id],
            "action": e.action,
            "target_kind": e.target_kind,
            "target_id": str(e.target_id) if e.target_id else None,
            # What was acted on, readable (§6.4): `demo-network/prod`, `run a638484c · …`, …
            "target_label": targets[e.id],
            "context": e.context,
            "created_at": e.created_at.isoformat(),
        }
        for e in rows
    ]


@router.get("/export", dependencies=[Depends(require_role(Role.admin))])
async def export_csv(
    session: DbSession,
    actor: uuid.UUID | None = None,
    action: str | None = None,
    target_kind: str | None = None,
    target_id: uuid.UUID | None = None,
    from_: datetime | None = None,
    to: datetime | None = None,
) -> StreamingResponse:
    stmt = _filtered(
        actor=actor, action=action, target_kind=target_kind, target_id=target_id, from_=from_, to=to
    )
    # The session dependency stays open until the response has been sent, so the rows can be read
    # through a server-side cursor while the CSV streams out.
    return StreamingResponse(
        _csv_rows(session, stmt),
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=audit.csv"},
    )


_EXPORT_BATCH = 500


async def _csv_rows(session: AsyncSession, stmt: Select[tuple[AuditEvent]]) -> AsyncIterator[str]:
    buf = io.StringIO()
    writer = csv.writer(buf)
    # `context` (JSON): what the list endpoint returns to the same admins — the "who" of a system
    # action lives there, e.g. the approver of a rollout's auto-confirmation (§21.5).
    # `actor_email` holds the actor's label (§6.4): the email for a user, `system`, `webhook`,
    # `worker <name>` — never an empty cell. `target_label` names the target for a human reader.
    writer.writerow(
        [
            "created_at",
            "actor_email",
            "action",
            "target_kind",
            "target_id",
            "target_label",
            "context",
        ]
    )
    result = await session.stream_scalars(stmt.execution_options(yield_per=_EXPORT_BATCH))
    async for batch in result.partitions():
        targets = await target_labels(session, batch)
        actors = await actor_labels(session, batch)
        for e in batch:
            writer.writerow(
                [
                    e.created_at.isoformat(),
                    actors[e.id],
                    e.action,
                    e.target_kind or "",
                    str(e.target_id or ""),
                    targets[e.id] or "",
                    json.dumps(e.context, sort_keys=True, default=str) if e.context else "",
                ]
            )
        yield buf.getvalue()
        buf.seek(0)
        buf.truncate()
    if buf.tell():
        yield buf.getvalue()
