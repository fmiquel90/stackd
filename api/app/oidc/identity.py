"""The AWS identity of an environment's jobs (SPECS §10.6): its cloud integration over the named
profiles of its space. One resolution, shared by the claim, the plan role test and the inputs
view, so what they say about a job is what the job gets."""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.enums import CloudProvider, JobPhase
from app.models.environment import Environment
from app.models.oidc import CloudIntegration
from app.models.space import Space
from app.models.stack import Stack
from app.oidc.profiles import MAX_SESSION_SECONDS


@dataclass(frozen=True)
class CloudIdentity:
    provider: CloudProvider
    # The job's identity when the code names no profile. None: such code gets no OIDC identity, and
    # the static credentials of the run's variables stay (§10.5).
    plan_role_arn: str | None
    apply_role_arn: str | None
    region: str | None
    session_duration: int
    profiles: dict[str, dict[str, str | None]]
    inherited: frozenset[str]  # the names of `profiles` that come from the space
    state_profile: str | None
    # Nothing but the profiles of the space, which the code may not name: no integration of its own.
    inherited_only: bool

    @property
    def has_default_role(self) -> bool:
        return self.plan_role_arn is not None

    def default_role(self, phase: JobPhase) -> str | None:
        return self.plan_role_arn if phase == JobPhase.plan else self.apply_role_arn


async def get_integration(session: AsyncSession, env: Environment) -> CloudIntegration | None:
    return (
        await session.execute(
            select(CloudIntegration).where(CloudIntegration.environment_id == env.id)
        )
    ).scalar_one_or_none()


async def effective_identity(session: AsyncSession, env: Environment) -> CloudIdentity | None:
    """None when neither the environment nor its space gives its jobs an AWS identity."""
    ci = await get_integration(session, env)
    of_space = (
        await session.execute(
            select(Space.aws_profiles)
            .join(Stack, Stack.space_id == Space.id)
            .where(Stack.id == env.stack_id)
        )
    ).scalar_one()
    if ci is None and not of_space:
        return None
    own = ci.profiles or {} if ci else {}
    return CloudIdentity(
        provider=ci.provider if ci else CloudProvider.aws,
        plan_role_arn=ci.plan_role_arn if ci else None,
        apply_role_arn=ci.apply_role_arn if ci else None,
        region=ci.region if ci else None,
        # Without an integration nothing sets a duration: the phase cap alone applies.
        session_duration=ci.session_duration if ci else MAX_SESSION_SECONDS,
        profiles={**of_space, **own},
        inherited=frozenset(of_space.keys() - own.keys()),
        state_profile=ci.state_profile if ci else None,
        inherited_only=ci is None,
    )


async def lock_space_profiles(session: AsyncSession, space_id: uuid.UUID) -> Space | None:
    """The space, re-read under a row lock: its `aws_profiles` are one JSON value, written back
    whole, so a write starts from what the last one committed. `key_share`: the inserts that
    reference the space are not blocked."""
    return await session.get(
        Space, space_id, with_for_update={"key_share": True}, populate_existing=True
    )
