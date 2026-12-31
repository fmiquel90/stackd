from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.auth.deps import CurrentUser
from app.comments.schemas import CommentCreate, CommentOut, CommentUpdate
from app.db import get_session
from app.enums import AuditActorKind, Role
from app.errors import ProblemException
from app.models.run_comment import RunComment
from app.permissions import effective_role
from app.spaces import guard_run, guard_run_id

router = APIRouter(prefix="/api/v1/runs/{run_id}/comments", tags=["comments"])
DbSession = Annotated[AsyncSession, Depends(get_session)]

_APPROVERS = {Role.approver, Role.admin}


async def _role_on(session: AsyncSession, user: CurrentUser, run_id: uuid.UUID) -> Role:
    """The caller's role in the run's space (§2.4); 403/404 if they can't see the run."""
    run = await guard_run_id(session, user, run_id)
    return effective_role(user, await guard_run(session, user, run))


async def _publish(session: AsyncSession, run_id: uuid.UUID) -> None:
    """Light WS fan-out so the run page's subscription invalidates its comment query (§5.3)."""
    signal = json.dumps({"kind": "comment_event", "run_id": str(run_id)})
    await session.execute(
        text("SELECT pg_notify(:chan, :payload)").bindparams(chan=f"run_{run_id}", payload=signal)
    )


async def _audit(
    session: AsyncSession, user: CurrentUser, action: str, comment: RunComment
) -> None:
    """Stage the comment's audit event in the caller's transaction (§6.3, §16.5). Targets the
    comment; the context says where it lives (run, thread, anchor kind) — never the body, which is
    free text a reviewer may have pasted anything into."""
    context: dict[str, str] = {"run_id": str(comment.run_id)}
    if comment.parent_id is not None:
        context["parent_id"] = str(comment.parent_id)
    if comment.anchor:
        context["anchor_kind"] = str(comment.anchor.get("kind"))
    await record_audit(
        session,
        action=action,
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="comment",
        target_id=comment.id,
        context=context,
    )


async def _get_comment(session: AsyncSession, run_id: uuid.UUID, cid: uuid.UUID) -> RunComment:
    c = await session.get(RunComment, cid)
    if c is None or c.run_id != run_id:
        raise ProblemException(404, "Comment not found", None)
    return c


@router.get("", response_model=list[CommentOut])
async def list_comments(
    run_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> list[CommentOut]:
    await guard_run_id(session, user, run_id)
    rows = (
        (
            await session.execute(
                select(RunComment)
                .where(RunComment.run_id == run_id)
                .order_by(RunComment.created_at)
            )
        )
        .scalars()
        .all()
    )
    return [CommentOut.of(c) for c in rows]


@router.post("", response_model=CommentOut, status_code=201)
async def create_comment(
    run_id: uuid.UUID, body: CommentCreate, user: CurrentUser, session: DbSession
) -> CommentOut:
    run = await guard_run_id(session, user, run_id)
    parent_author_id = None
    if body.parent_id is not None:
        parent = await _get_comment(session, run_id, body.parent_id)  # must be on this run
        if parent.parent_id is not None:
            raise ProblemException(422, "Nested reply", "Reply to the root comment, not a reply.")
        parent_author_id = parent.author_user_id
    comment = RunComment(
        run_id=run_id,
        parent_id=body.parent_id,
        author_user_id=user.id,
        author_email=user.email,
        body=body.body,
        anchor=body.anchor.model_dump(exclude_none=True) if body.anchor else None,
    )
    session.add(comment)
    await session.flush()  # assigns comment.id, the audit target
    await _audit(session, user, "comment.created", comment)
    from app.inbox.service import enqueue_for_comment

    await enqueue_for_comment(
        session,
        run,
        author_id=user.id,
        author_email=user.email,
        body=body.body,
        parent_author_id=parent_author_id,
    )
    await _publish(session, run_id)
    await session.commit()
    await session.refresh(comment)
    return CommentOut.of(comment)


@router.patch("/{cid}", response_model=CommentOut)
async def update_comment(
    run_id: uuid.UUID, cid: uuid.UUID, body: CommentUpdate, user: CurrentUser, session: DbSession
) -> CommentOut:
    role = await _role_on(session, user, run_id)
    comment = await _get_comment(session, run_id, cid)
    is_author = comment.author_user_id == user.id
    if body.body is not None:
        if not is_author:
            raise ProblemException(403, "Forbidden", "Only the author can edit a comment.")
        comment.body = body.body
        comment.edited_at = datetime.now(UTC)
        await _audit(session, user, "comment.updated", comment)
    if body.resolved is not None:
        if not (is_author or role in _APPROVERS):
            raise ProblemException(403, "Forbidden", "Resolving needs the author or an approver.")
        if body.resolved:
            comment.resolved_at = datetime.now(UTC)
            comment.resolved_by_user_id = user.id
            await _audit(session, user, "comment.resolved", comment)
        else:
            comment.resolved_at = None
            comment.resolved_by_user_id = None
            await _audit(session, user, "comment.reopened", comment)
    await _publish(session, run_id)
    await session.commit()
    await session.refresh(comment)
    return CommentOut.of(comment)


@router.delete("/{cid}", status_code=204)
async def delete_comment(
    run_id: uuid.UUID, cid: uuid.UUID, user: CurrentUser, session: DbSession
) -> None:
    role = await _role_on(session, user, run_id)
    comment = await _get_comment(session, run_id, cid)
    if comment.author_user_id != user.id and role != Role.admin:
        raise ProblemException(403, "Forbidden", "Only the author or an admin can delete.")
    # Deleting a root cascades its replies (FK). Don't let an author silently nuke other people's
    # replies — a thread with replies can only be deleted by an admin.
    if comment.parent_id is None and role != Role.admin:
        has_replies = (
            await session.execute(select(RunComment.id).where(RunComment.parent_id == cid).limit(1))
        ).scalar_one_or_none()
        if has_replies is not None:
            raise ProblemException(
                409, "Thread has replies", "Only an admin can delete a thread that has replies."
            )
    await _audit(session, user, "comment.deleted", comment)
    await session.delete(comment)
    await _publish(session, run_id)
    await session.commit()
