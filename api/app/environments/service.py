"""Creating an environment (SPECS §3.2), in the caller's transaction: the API's own route and the
GitHub import (§18.7) go through it. And serializing a batch of them, for every route that lists
environments."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import literal, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.enums import AuditActorKind, RunState, RunType
from app.environments.schemas import EnvironmentCreate, EnvironmentOut
from app.environments.var_files import require_inside_checkout
from app.errors import ProblemException
from app.models.environment import Environment
from app.models.run import Run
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


async def environments_out(
    session: AsyncSession, envs: Sequence[Environment]
) -> list[EnvironmentOut]:
    """Serialize envs with their git staleness (§9.6). `last_applied_sha` is the commit of each
    env's last finished tracked run — a tracked run only finishes after an apply or an empty plan —
    fetched for the whole batch in one query. A targeted apply (§3.5) is skipped: it deployed only
    part of its commit, so the env still lags behind it."""
    last_applied: dict[uuid.UUID, str | None] = {}
    if envs:
        # One probe per env of the partial index ix_runs_last_finished_tracked. Its predicate is
        # rendered as literals: a generic plan of a prepared statement can't match it to bind
        # parameters.
        last_sha = (
            select(Run.commit_sha)
            .where(
                Run.environment_id == Environment.id,
                Run.type == literal(RunType.tracked, Run.type.type, literal_execute=True),
                Run.state == literal(RunState.finished, Run.state.type, literal_execute=True),
                or_(Run.plan_options.is_(None), ~Run.plan_options.has_key("targets")),
            )
            .order_by(Run.finished_at.desc(), Run.id.desc())
            .limit(1)
            .correlate(Environment)
            .scalar_subquery()
        )
        rows = await session.execute(
            select(Environment.id, last_sha).where(Environment.id.in_([e.id for e in envs]))
        )
        last_applied = {env_id: sha for env_id, sha in rows.all()}
    return [EnvironmentOut.of(e, last_applied_sha=last_applied.get(e.id)) for e in envs]
