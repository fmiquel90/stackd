from __future__ import annotations

import asyncio
import uuid
from typing import Annotated, Any

import boto3
from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.auth.deps import CurrentUser, require_role
from app.aws import client_config
from app.config import get_settings
from app.db import get_session
from app.enums import AuditActorKind, JobPhase, Role, TriggeredBy
from app.errors import ProblemException
from app.ids import uuid7
from app.models.environment import Environment
from app.models.oidc import CloudIntegration, OidcSigningKey
from app.models.run import Run
from app.models.space import Space
from app.models.stack import Stack
from app.models.tier import Tier
from app.models.user import User
from app.oidc.aws_setup import aws_setup, space_aws_setup
from app.oidc.identity import effective_identity, lock_space_profiles
from app.oidc.issuer import (
    ensure_active_key,
    jwks,
    openid_configuration,
    rotate_key,
    sign_workload_token,
)
from app.oidc.precedence import SHADOWED_WARNING, split_shadowed
from app.oidc.profiles import (
    CloudIntegrationSpec,
    CloudProfiles,
    backend_profile_conflict,
    changed_names,
)
from app.oidc.profiles import stored as stored_profiles
from app.spaces import guard_env_id, require_space_access
from app.variables.resolution import resolve_variables

issuer_router = APIRouter(tags=["oidc"])
cloud_router = APIRouter(prefix="/api/v1/environments", tags=["cloud-integration"])
DbSession = Annotated[AsyncSession, Depends(get_session)]
Admin = Depends(require_role(Role.admin))


@issuer_router.get("/.well-known/openid-configuration")
async def openid_config() -> dict:
    return openid_configuration()


@issuer_router.get("/oidc/jwks")
async def get_jwks(session: DbSession) -> dict:
    await ensure_active_key(session)  # the issuer always publishes a key (AWS fetches it)
    return await jwks(session)


async def _warnings(session: AsyncSession, env_id: uuid.UUID, ci: CloudIntegration) -> list[dict]:
    """Configuration warnings (SPECS §10.5): static AWS credentials resolved for the env are
    shadowed by the integration — dropped from every job. Names only, never values."""
    env = await session.get(Environment, env_id)
    if env is None:
        return []
    resolved = await resolve_variables(session, env, reveal_sensitive=False)
    _, shadowed = split_shadowed(resolved, default_role=ci.plan_role_arn is not None)
    if not shadowed:
        return []
    return [
        {
            "code": SHADOWED_WARNING,
            "variables": sorted({rv.name for rv in shadowed}),
            "detail": "These static AWS credentials are not passed to runs: "
            "the OIDC role credentials replace them.",
        }
    ]


def _out(ci: CloudIntegration, warnings: list[dict] | None = None) -> dict:
    return {
        "warnings": warnings or [],
        "id": str(ci.id),
        "provider": ci.provider.value,
        "plan_role_arn": ci.plan_role_arn,
        "apply_role_arn": ci.apply_role_arn,
        "region": ci.region,
        "session_duration": ci.session_duration,
        "profiles": dict(sorted((ci.profiles or {}).items())),
        "state_profile": ci.state_profile,
    }


@cloud_router.get("/{env_id}/cloud-integration")
async def get_integration(env_id: uuid.UUID, user: CurrentUser, session: DbSession) -> dict:
    await guard_env_id(session, user, env_id)
    ci = (
        await session.execute(
            select(CloudIntegration).where(CloudIntegration.environment_id == env_id)
        )
    ).scalar_one_or_none()
    if ci is None:
        raise ProblemException(404, "No cloud integration", None)
    return _out(ci, await _warnings(session, env_id, ci))


@cloud_router.put("/{env_id}/cloud-integration", dependencies=[Admin])
async def put_integration(
    env_id: uuid.UUID, body: CloudIntegrationSpec, user: CurrentUser, session: DbSession
) -> dict:
    env = await session.get(Environment, env_id)
    if env is None:
        raise ProblemException(404, "Environment not found", None)
    conflict = backend_profile_conflict(env.backend_config, body.state_profile)
    if conflict:
        raise ProblemException(422, "Conflicting backend profile", conflict)
    ci = (
        await session.execute(
            select(CloudIntegration).where(CloudIntegration.environment_id == env_id)
        )
    ).scalar_one_or_none()
    action = "cloud_integration.updated" if ci else "cloud_integration.created"
    if ci is None:
        ci = CloudIntegration(environment_id=env_id)
        session.add(ci)
    ci.provider = body.provider
    ci.plan_role_arn = body.plan_role_arn
    ci.apply_role_arn = body.apply_role_arn
    ci.region = body.region
    ci.session_duration = body.session_duration
    ci.profiles = stored_profiles(body.profiles)
    ci.state_profile = body.state_profile
    await record_audit(
        session,
        action=action,
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="environment",
        target_id=env_id,
        context={"profiles": sorted(body.profiles), "state_profile": body.state_profile},
    )
    await session.commit()
    await session.refresh(ci)
    return _out(ci, await _warnings(session, env_id, ci))


@cloud_router.delete("/{env_id}/cloud-integration", status_code=204, dependencies=[Admin])
async def delete_integration(env_id: uuid.UUID, user: CurrentUser, session: DbSession) -> None:
    ci = (
        await session.execute(
            select(CloudIntegration).where(CloudIntegration.environment_id == env_id)
        )
    ).scalar_one_or_none()
    if ci is not None:
        await session.delete(ci)
    await record_audit(
        session,
        action="cloud_integration.deleted",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="environment",
        target_id=env_id,
    )
    await session.commit()


@cloud_router.get("/{env_id}/cloud-integration/aws-setup")
async def get_aws_setup(env_id: uuid.UUID, user: CurrentUser, session: DbSession) -> dict[str, Any]:
    """The IAM documents the integration needs on the AWS side (§10.3): OIDC providers, trust
    policies with the tier and phase pinned, the state roles' permission templates."""
    env = await guard_env_id(session, user, env_id)
    ci = (
        await session.execute(
            select(CloudIntegration).where(CloudIntegration.environment_id == env_id)
        )
    ).scalar_one_or_none()
    if ci is None:
        raise ProblemException(404, "No cloud integration", None)
    return aws_setup(env, ci)


# STS has an endpoint per partition: a role outside `aws` is unreachable through us-east-1.
_PARTITION_REGION = {"aws": "us-east-1", "aws-us-gov": "us-gov-west-1", "aws-cn": "cn-north-1"}
_TEST_CONCURRENCY = 8


def _test_region(role_arn: str, *regions: str | None) -> str:
    partition = role_arn.split(":")[1] if role_arn.count(":") >= 5 else "aws"
    return next((r for r in regions if r), _PARTITION_REGION.get(partition, "us-east-1"))


@cloud_router.post("/{env_id}/cloud-integration/test", dependencies=[Admin])
async def test_assume_roles(
    env_id: uuid.UUID, _: CurrentUser, session: DbSession
) -> dict[str, Any]:
    """AssumeRoleWithWebIdentity of every plan role the environment's jobs may use — the default
    one, then each named profile's, the space's included (§10.6) — with one freshly signed
    plan-phase token (§10.4). Always a 200: each target carries its own outcome, one refusal never
    hides the others. Apply roles are never tried: that would take signing an apply-phase token
    outside an apply job (§10.2)."""
    env = await session.get(Environment, env_id)
    identity = await effective_identity(session, env) if env is not None else None
    if env is None or identity is None:
        raise ProblemException(404, "No cloud integration", None)
    stack = await session.get(Stack, env.stack_id)

    probe = Run(environment_id=env.id, triggered_by=TriggeredBy.manual)
    probe.id = uuid7()
    token = await sign_workload_token(session, env, stack, probe, JobPhase.plan, ttl=900)

    region = identity.region
    targets: list[tuple[str, str, str]] = []
    if identity.plan_role_arn is not None:
        arn = identity.plan_role_arn
        targets.append(("default", arn, _test_region(arn, region)))
    for name, p in sorted(identity.profiles.items()):
        arn = str(p["plan_role_arn"])
        targets.append((name, arn, _test_region(arn, p.get("region"), region)))

    limit = asyncio.Semaphore(_TEST_CONCURRENCY)

    def _assume(role_arn: str, region: str) -> str:
        sts = boto3.session.Session().client("sts", region_name=region, config=client_config())
        resp = sts.assume_role_with_web_identity(
            RoleArn=role_arn,
            RoleSessionName=f"stackd-test-{probe.id}",
            WebIdentityToken=token,
        )
        return str(resp["AssumedRoleUser"]["Arn"])

    async def _one(target: str, role_arn: str, region: str) -> dict[str, Any]:
        out: dict[str, Any] = {
            "target": target,
            "state_backend": target == identity.state_profile,
            "inherited": target in identity.inherited,
            "role_arn": role_arn,
            "region": region,
        }
        try:
            async with limit:
                assumed = await asyncio.to_thread(_assume, role_arn, region)
        except Exception as exc:
            return {**out, "ok": False, "error": str(exc)}
        return {**out, "ok": True, "assumed_role": assumed}

    results = await asyncio.gather(*(_one(*t) for t in targets))
    # A profile of the space is refused wherever its role trusts other tiers: an expected answer,
    # reported in its own result only.
    return {"ok": all(r["ok"] for r in results if not r["inherited"]), "results": results}


space_profiles_router = APIRouter(prefix="/api/v1/spaces", tags=["cloud-integration"])


class SpaceProfiles(BaseModel):
    model_config = ConfigDict(extra="forbid")

    profiles: CloudProfiles
    # The set the edit started from: a 409 when it is no longer the stored one, rather than
    # dropping what someone else saved in between. Optional.
    expected: CloudProfiles | None = None


async def _space(
    session: AsyncSession, user: User, space_id: uuid.UUID, *, for_update: bool = False
) -> Space:
    await require_space_access(session, user, space_id)
    space = await (
        lock_space_profiles(session, space_id) if for_update else session.get(Space, space_id)
    )
    if space is None:
        raise ProblemException(404, "Space not found", None)
    return space


def _space_profiles_out(space: Space) -> dict[str, Any]:
    return {"profiles": dict(sorted(space.aws_profiles.items()))}


@space_profiles_router.get("/{space_id}/aws-profiles")
async def get_space_profiles(
    space_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> dict[str, Any]:
    """The named AWS profiles every environment of the space inherits (§10.6)."""
    return _space_profiles_out(await _space(session, user, space_id))


@space_profiles_router.put("/{space_id}/aws-profiles", dependencies=[Admin])
async def put_space_profiles(
    space_id: uuid.UUID, body: SpaceProfiles, user: CurrentUser, session: DbSession
) -> dict[str, Any]:
    """Replaces the whole set. Instance admin, as for an environment's integration: the token's
    `sub` names no space, so AWS cannot tell two spaces apart (§10.2)."""
    space = await _space(session, user, space_id, for_update=True)
    if body.expected is not None and stored_profiles(body.expected) != space.aws_profiles:
        raise ProblemException(
            409,
            "AWS profiles changed",
            "This space's AWS profiles changed since you loaded them. Reload, then edit again.",
        )
    profiles = stored_profiles(body.profiles)
    context = changed_names(space.aws_profiles, profiles)
    if any(context.values()):
        space.aws_profiles = profiles
        await record_audit(
            session,
            action="space.aws_profiles_updated",
            actor_kind=AuditActorKind.user,
            actor_id=user.id,
            actor_email=user.email,
            target_kind="space",
            target_id=space_id,
            context=context,
        )
        await session.commit()
        await session.refresh(space)
    return _space_profiles_out(space)


@space_profiles_router.get("/{space_id}/aws-profiles/aws-setup")
async def get_space_aws_setup(
    space_id: uuid.UUID,
    user: CurrentUser,
    session: DbSession,
    tier: Annotated[list[str], Query(min_length=1)],
) -> dict[str, Any]:
    """The IAM documents of the space's profiles (§10.3), for the tiers named in the query."""
    space = await _space(session, user, space_id)
    known = (await session.execute(select(Tier.name).order_by(Tier.position, Tier.name))).scalars()
    tiers = [t for t in known if t in tier]
    unknown = sorted(set(tier) - set(tiers))
    if unknown:
        raise ProblemException(422, "Unknown tier", f"No such tier(s): {', '.join(unknown)}.")
    return space_aws_setup(space.aws_profiles, tiers)


keys_router = APIRouter(prefix="/api/v1/oidc", tags=["oidc"])


class RotateIn(BaseModel):
    # The KMS key to sign with from now on; omitted → a new local key (STACKD_OIDC_SIGNER=local),
    # refused on a KMS issuer (name the new KMS key).
    kms_key_arn: str | None = None


def _key_out(k: OidcSigningKey) -> dict[str, str | None]:
    return {
        "kid": k.kid,
        "status": k.status.value,
        "backend": "kms" if k.kms_key_arn else "local",
        "kms_key_arn": k.kms_key_arn,
        "created_at": k.created_at.isoformat() if k.created_at else None,
        "retiring_at": k.retiring_at.isoformat() if k.retiring_at else None,
        "retired_at": k.retired_at.isoformat() if k.retired_at else None,
    }


@keys_router.get("/keys", dependencies=[Admin])
async def list_keys(session: DbSession) -> list[dict[str, str | None]]:
    """The issuer's signing keys (§3.11), newest first — public metadata only."""
    keys = (
        (await session.execute(select(OidcSigningKey).order_by(OidcSigningKey.created_at.desc())))
        .scalars()
        .all()
    )
    return [_key_out(k) for k in keys]


@keys_router.post("/keys/rotate", dependencies=[Admin])
async def rotate(body: RotateIn, user: CurrentUser, session: DbSession) -> dict[str, str | None]:
    """Rotate the signing key (§3.11): the new key signs from now on, the previous one stays in
    the JWKS until the tokens it signed have expired. Audited (`oidc_key.rotated`)."""
    if body.kms_key_arn is None and get_settings().stackd_oidc_signer == "kms":
        raise ProblemException(
            422, "KMS key required", "STACKD_OIDC_SIGNER=kms: name the new key in `kms_key_arn`"
        )
    key = await rotate_key(
        session,
        kms_key_arn=body.kms_key_arn,
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
    )
    await session.commit()
    await session.refresh(key)
    return _key_out(key)
