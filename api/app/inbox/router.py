from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import CurrentUser
from app.db import get_session
from app.enums import RunState
from app.errors import ProblemException
from app.models.environment import Environment
from app.models.run import Run
from app.models.user_notification import UserNotification

router = APIRouter(prefix="/api/v1/notifications", tags=["notifications-inbox"])
DbSession = Annotated[AsyncSession, Depends(get_session)]

# How many recent notifications the bell loads (older ones drop off the feed).
_FEED_LIMIT = 50
# Items asking the recipient to decide on a run: settled once the run is no longer `unconfirmed`.
DECISION_KINDS = frozenset({"approval_request"})


class NotificationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    kind: str
    run_id: uuid.UUID | None
    comment_id: uuid.UUID | None
    context: dict | None
    read: bool
    created_at: datetime
    # §17.3: the current state of the item's run (None without a run), and whether the decision
    # it asked for is already settled — an `approval_request` whose run left `unconfirmed`, an
    # `out_of_band_change` whose environment is no longer flagged (acknowledged or applied). A
    # resolved item is never counted unread.
    run_state: str | None = None
    resolved: bool = False

    @classmethod
    def of(
        cls, n: UserNotification, run_state: RunState | None = None, resolved: bool = False
    ) -> NotificationOut:
        return cls(
            id=n.id,
            kind=n.kind,
            run_id=n.run_id,
            comment_id=n.comment_id,
            context=n.context,
            read=n.read_at is not None,
            created_at=n.created_at,
            run_state=run_state.value if run_state is not None else None,
            resolved=resolved,
        )


class UnreadCountOut(BaseModel):
    unread: int  # unread and not resolved (§17.3)


class MarkRead(BaseModel):
    ids: list[uuid.UUID] | None = None  # None → mark all of the user's unread as read


async def _feed(session: AsyncSession, user_id: uuid.UUID) -> list[NotificationOut]:
    rows = (
        (
            await session.execute(
                select(UserNotification)
                .where(UserNotification.user_id == user_id)
                .order_by(UserNotification.created_at.desc())
                .limit(_FEED_LIMIT)
            )
        )
        .scalars()
        .all()
    )
    run_ids = {n.run_id for n in rows if n.run_id is not None}
    states: dict[uuid.UUID, RunState] = {}
    if run_ids:
        states = {
            rid: state
            for rid, state in await session.execute(
                select(Run.id, Run.state).where(Run.id.in_(run_ids))
            )
        }
    env_ids = {
        uuid.UUID(env_id)
        for n in rows
        if n.kind == "out_of_band_change"
        and isinstance(env_id := (n.context or {}).get("environment_id"), str)
    }
    flagged: set[str] = set()
    if env_ids:
        flagged = {
            str(eid)
            for eid in (
                await session.execute(
                    select(Environment.id).where(
                        Environment.id.in_(env_ids),
                        Environment.out_of_band_detected_at.is_not(None),
                    )
                )
            ).scalars()
        }
    out = []
    for n in rows:
        state = states.get(n.run_id) if n.run_id is not None else None
        resolved = False
        if n.kind in DECISION_KINDS:
            resolved = state is not None and state != RunState.unconfirmed
        elif n.kind == "out_of_band_change":
            resolved = (n.context or {}).get("environment_id") not in flagged
        out.append(NotificationOut.of(n, state, resolved))
    return out


@router.get("", response_model=list[NotificationOut])
async def list_notifications(user: CurrentUser, session: DbSession) -> list[NotificationOut]:
    return await _feed(session, user.id)


@router.get("/unread-count", response_model=UnreadCountOut)
async def unread_count(user: CurrentUser, session: DbSession) -> UnreadCountOut:
    """The bell's badge (§17.3): the feed's unread items that are not resolved."""
    return UnreadCountOut(
        unread=sum(1 for n in await _feed(session, user.id) if not n.read and not n.resolved)
    )


@router.post("/read", status_code=204)
async def mark_read(body: MarkRead, user: CurrentUser, session: DbSession) -> None:
    stmt = (
        update(UserNotification)
        .where(UserNotification.user_id == user.id, UserNotification.read_at.is_(None))
        .values(read_at=datetime.now(UTC))
    )
    if body.ids is not None:  # [] marks nothing
        stmt = stmt.where(UserNotification.id.in_(body.ids))
    await session.execute(stmt)
    await session.commit()


@router.delete("/{nid}", status_code=204)
async def delete_notification(nid: uuid.UUID, user: CurrentUser, session: DbSession) -> None:
    n = await session.get(UserNotification, nid)
    if n is None or n.user_id != user.id:
        raise ProblemException(404, "Notification not found", None)
    await session.delete(n)
    await session.commit()


@router.delete("", status_code=204)
async def clear_read(user: CurrentUser, session: DbSession) -> None:
    """Dismiss all already-read notifications (keep unread ones)."""
    await session.execute(
        delete(UserNotification).where(
            UserNotification.user_id == user.id, UserNotification.read_at.is_not(None)
        )
    )
    await session.commit()
