"""Creating an environment (SPECS §3.2), in the caller's transaction: the API's own route and the
GitHub import (§18.7) go through it."""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.enums import AuditActorKind
from app.environments.schemas import EnvironmentCreate
from app.environments.var_files import require_inside_checkout
from app.errors import ProblemException
from app.models.environment import Environment
from app.models.stack import Stack
from app.models.tier import Tier
from app.models.user import User


def env_audit_ctx(env: Environment) -> dict[str, Any]:
    return {"name": env.name, "tier": env.tier}


async def require_tier(session: AsyncSession, name: str) -> None:
    exists = (await session.execute(select(Tier).where(Tier.name == name))).scalar_one_or_none()
    if exists is None:
        raise ProblemException(422, "Unknown tier", f"No tier named '{name}'. Define it first.")


async def add_environment(
    session: AsyncSession,
    user: User,
    stack: Stack,
    body: EnvironmentCreate,
    context: dict[str, Any] | None = None,
) -> Environment:
    """Stage the environment and its audit event. The caller has checked the user's role in the
    stack's space, and commits."""
    await require_tier(session, body.tier)
    require_inside_checkout(stack.project_root, body.var_files)
    env = Environment(stack_id=stack.id, **body.model_dump())
    if env.protected:
        env.autodeploy = False  # protected forces manual confirmation (§3.2)
    session.add(env)
    try:
        await session.flush()
    except IntegrityError as exc:
        raise ProblemException(
            409, "Environment already exists", f"'{body.name}' exists on this stack."
        ) from exc
    await record_audit(
        session,
        action="environment.created",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="environment",
        target_id=env.id,
        context={**env_audit_ctx(env), **(context or {})},
    )
    return env
