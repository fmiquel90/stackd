from __future__ import annotations

import asyncio
import uuid
from typing import Annotated

import boto3
from fastapi import APIRouter, Depends
from pydantic import BaseModel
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
from app.models.stack import Stack
from app.oidc.issuer import (
    ensure_active_key,
    jwks,
    openid_configuration,
    rotate_key,
    sign_workload_token,
)
from app.oidc.precedence import SHADOWED_WARNING, split_shadowed
from app.oidc.profiles import CloudIntegrationSpec, backend_profile_conflict
from app.oidc.profiles import stored as stored_profiles
from app.spaces import guard_env_id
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


async def _warnings(session: AsyncSession, env_id: uuid.UUID) -> list[dict]:
    """Configuration warnings (SPECS §10.5): static AWS credentials resolved for the env are
    shadowed by the integration — dropped from every job. Names only, never values."""
    env = await session.get(Environment, env_id)
    if env is None:
        return []
    resolved = await resolve_variables(session, env, reveal_sensitive=False)
    _, shadowed = split_shadowed(resolved)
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
    return _out(ci, await _warnings(session, env_id))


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
    return _out(ci, await _warnings(session, env_id))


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


@cloud_router.post("/{env_id}/cloud-integration/test", dependencies=[Admin])
async def test_assume_role(env_id: uuid.UUID, _: CurrentUser, session: DbSession) -> dict:
    """Verify the plan role is assumable with a freshly signed workload token (§10.4)."""
    env = await session.get(Environment, env_id)
    ci = (
        await session.execute(
            select(CloudIntegration).where(CloudIntegration.environment_id == env_id)
        )
    ).scalar_one_or_none()
    if env is None or ci is None:
        raise ProblemException(404, "No cloud integration", None)
    stack = await session.get(Stack, env.stack_id)

    probe = Run(environment_id=env.id, triggered_by=TriggeredBy.manual)
    probe.id = uuid7()
    token = await sign_workload_token(session, env, stack, probe, JobPhase.plan, ttl=900)

    def _assume() -> dict:
        sts = boto3.session.Session().client(
            "sts", region_name=ci.region or "us-east-1", config=client_config()
        )
        resp = sts.assume_role_with_web_identity(
            RoleArn=ci.plan_role_arn,
            RoleSessionName=f"stackd-test-{probe.id}",
            WebIdentityToken=token,
        )
        return {"assumed_role": resp["AssumedRoleUser"]["Arn"]}

    try:
        return await asyncio.to_thread(_assume)
    except Exception as exc:
        raise ProblemException(422, "AssumeRole failed", str(exc)) from exc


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
