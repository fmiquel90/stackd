from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.auth.deps import CurrentUser, require_role
from app.db import get_session
from app.enums import AuditActorKind, Role, UserKind
from app.errors import ProblemException
from app.models.space import Space
from app.models.space_membership import SpaceMembership
from app.models.tier import Tier
from app.models.user import User
from app.spaces.service import (
    get_membership,
    membership_from_defaults,
    require_space_access,
)

router = APIRouter(prefix="/api/v1/spaces", tags=["spaces"])
DbSession = Annotated[AsyncSession, Depends(get_session)]
InstanceAdmin = Depends(require_role(Role.admin))


class SpaceOut(BaseModel):
    id: uuid.UUID
    name: str
    description: str | None
    created_at: datetime
    # The caller's effective role in the space (§2.4): their membership's, `admin` for an instance
    # admin. What they may do there — never read from `GET /auth/me`, the instance default.
    my_role: Role


class SpaceCreate(BaseModel):
    name: str
    description: str | None = None


class MemberOut(BaseModel):
    user_id: uuid.UUID
    kind: UserKind
    email: str
    display_name: str | None
    role: Role
    allowed_tiers: list[str]
    can_destroy: bool


class MemberUpsert(BaseModel):
    user_id: uuid.UUID
    role: Role = Role.reader
    allowed_tiers: list[str] = []
    can_destroy: bool = False


def _space_out(space: Space, role: Role) -> SpaceOut:
    return SpaceOut(
        id=space.id,
        name=space.name,
        description=space.description,
        created_at=space.created_at,
        my_role=role,
    )


@router.get("", response_model=list[SpaceOut])
async def list_spaces(user: CurrentUser, session: DbSession) -> list[SpaceOut]:
    """Spaces the caller can reach (member of, or all for an instance admin)."""
    if user.role == Role.admin:
        spaces = (await session.execute(select(Space).order_by(Space.name))).scalars()
        return [_space_out(s, Role.admin) for s in spaces]
    rows = await session.execute(
        select(Space, SpaceMembership.role)
        .join(SpaceMembership, SpaceMembership.space_id == Space.id)
        .where(SpaceMembership.user_id == user.id)
        .order_by(Space.name)
    )
    return [_space_out(s, role) for s, role in rows]


@router.post("", response_model=SpaceOut, status_code=201, dependencies=[InstanceAdmin])
async def create_space(body: SpaceCreate, user: CurrentUser, session: DbSession) -> SpaceOut:
    space = Space(name=body.name, description=body.description)
    session.add(space)
    try:
        await session.flush()
    except IntegrityError as exc:
        await session.rollback()
        raise ProblemException(409, "Space exists", f"A space named '{body.name}' exists.") from exc
    # The creator becomes a space admin so the space isn't immediately unreachable.
    session.add(membership_from_defaults(space.id, user, role=Role.admin))
    await record_audit(
        session,
        action="space.created",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="space",
        target_id=space.id,
        context={"name": space.name},
    )
    await session.commit()
    await session.refresh(space)
    return _space_out(space, Role.admin)


@router.get("/{space_id}/members", response_model=list[MemberOut])
async def list_members(
    space_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> list[MemberOut]:
    await require_space_access(session, user, space_id, min_role=Role.admin)
    rows = (
        await session.execute(
            select(SpaceMembership, User)
            .join(User, User.id == SpaceMembership.user_id)
            .where(SpaceMembership.space_id == space_id)
            .order_by(User.email)
        )
    ).all()
    return [
        MemberOut(
            user_id=m.user_id,
            kind=u.kind,
            email=u.email,
            display_name=u.display_name,
            role=m.role,
            allowed_tiers=m.allowed_tiers,
            can_destroy=m.can_destroy,
        )
        for m, u in rows
    ]


@router.put("/{space_id}/members", response_model=MemberOut)
async def upsert_member(
    space_id: uuid.UUID, body: MemberUpsert, user: CurrentUser, session: DbSession
) -> MemberOut:
    """Grant or update a member's space role, allowed tier set and destroy right (space admin or
    instance admin) — the effective values `can_apply` reads in this space (§2.4)."""
    await require_space_access(session, user, space_id, min_role=Role.admin)
    target = await session.get(User, body.user_id)
    if target is None:
        raise ProblemException(404, "User not found", None)
    # allowed_tiers carries no FK: every entry must name a catalog tier, as for a user's instance
    # tiers and an environment's tier (§2.4).
    known = set((await session.execute(select(Tier.name))).scalars().all())
    unknown = sorted(set(body.allowed_tiers) - known)
    if unknown:
        raise ProblemException(422, "Unknown tier", f"No such tier(s): {', '.join(unknown)}.")
    allowed_tiers = sorted(set(body.allowed_tiers))
    membership = await get_membership(session, body.user_id, space_id)
    if membership is None:
        membership = SpaceMembership(space_id=space_id, user_id=body.user_id)
        session.add(membership)
    membership.role = body.role
    membership.allowed_tiers = allowed_tiers
    membership.can_destroy = body.can_destroy
    await record_audit(
        session,
        action="space.member_set",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="space",
        target_id=space_id,
        context={
            "user_id": str(body.user_id),
            "role": body.role.value,
            "allowed_tiers": allowed_tiers,
            "can_destroy": body.can_destroy,
        },
    )
    await session.commit()
    return MemberOut(
        user_id=body.user_id,
        kind=target.kind,
        email=target.email,
        display_name=target.display_name,
        role=membership.role,
        allowed_tiers=membership.allowed_tiers,
        can_destroy=membership.can_destroy,
    )


@router.delete("/{space_id}/members/{user_id}", status_code=204)
async def remove_member(
    space_id: uuid.UUID, user_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> None:
    await require_space_access(session, user, space_id, min_role=Role.admin)
    membership = await get_membership(session, user_id, space_id)
    if membership is not None:
        await session.delete(membership)
        await record_audit(
            session,
            action="space.member_removed",
            actor_kind=AuditActorKind.user,
            actor_id=user.id,
            actor_email=user.email,
            target_kind="space",
            target_id=space_id,
            context={"user_id": str(user_id)},
        )
        await session.commit()
