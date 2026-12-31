from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.auth.deps import CurrentUser
from app.crypto import encrypt
from app.db import get_session
from app.enums import AuditActorKind, RepoAuthKind, Role
from app.environments.router import drop_target_references, lock_envs_for_deletion
from app.errors import ProblemException
from app.github_app.client import GithubAppError, GithubUnavailable
from app.github_app.connections import require_app
from app.models.environment import Environment
from app.models.stack import Stack
from app.names import check_rename
from app.spaces import accessible_space_ids, guard_stack_id, resolve_target_space
from app.stacks.access import load_credential
from app.stacks.credentials import check_repo_auth, prepare_repo_secret
from app.stacks.git import check_repo
from app.stacks.schemas import CheckRepoResult, StackCreate, StackOut, StackUpdate
from app.stacks.service import add_stack
from app.variables.crud import (
    create_variable,
    get_variable,
    update_variable,
    variables_for,
)
from app.variables.schemas import VariableCreate, VariableOut, VariableUpdate

router = APIRouter(prefix="/api/v1/stacks", tags=["stacks"])
DbSession = Annotated[AsyncSession, Depends(get_session)]


def _client_ctx(request: Request) -> dict:
    return {
        "ip": request.client.host if request.client else None,
        "user_agent": request.headers.get("user-agent"),
    }


@router.get("", response_model=list[StackOut])
async def list_stacks(user: CurrentUser, session: DbSession) -> list[StackOut]:
    q = select(Stack).order_by(Stack.name)
    ids = await accessible_space_ids(session, user)  # None = instance admin (all spaces)
    if ids is not None:
        q = q.where(Stack.space_id.in_(ids))
    rows = (await session.execute(q)).scalars().all()
    return [StackOut.of(s) for s in rows]


@router.post("", response_model=StackOut, status_code=201)
async def create_stack(
    body: StackCreate, user: CurrentUser, session: DbSession, request: Request
) -> StackOut:
    # Target space: explicit space_id, else the default space (bootstrap fallback). Access is
    # membership-gated either way (§6, Phase F) — writer+ required to create.
    space_id = await resolve_target_space(session, user, body.space_id, min_role=Role.writer)
    stack = await add_stack(session, user, space_id, body, _client_ctx(request))
    await session.commit()
    await session.refresh(stack)
    return StackOut.of(stack)


@router.get("/{stack_id}", response_model=StackOut)
async def get_stack(stack_id: uuid.UUID, user: CurrentUser, session: DbSession) -> StackOut:
    return StackOut.of(await guard_stack_id(session, user, stack_id))


@router.patch("/{stack_id}", response_model=StackOut)
async def update_stack(
    stack_id: uuid.UUID, body: StackUpdate, user: CurrentUser, session: DbSession
) -> StackOut:
    stack = await guard_stack_id(session, user, stack_id, min_role=Role.writer)
    changes = body.model_dump(exclude_unset=True)
    check_rename("name", changes.get("name"), stack.name)
    secret = changes.pop("repo_secret", None)
    webhook_secret = changes.pop("webhook_secret", None)
    kind = changes.get("repo_auth_kind") or stack.repo_auth_kind
    repo_url = changes.get("repo_url") or stack.repo_url
    check_repo_auth(kind, repo_url)
    if kind == RepoAuthKind.github_app and (kind, repo_url) != (
        stack.repo_auth_kind,
        stack.repo_url,
    ):
        await require_app(session, repo_url, stack.space_id)
    # A token is no deploy key, nor the reverse: switching between them needs the new credential.
    if (
        secret is None
        and stack.repo_secret_encrypted is not None
        and {kind, stack.repo_auth_kind} == {RepoAuthKind.token, RepoAuthKind.deploy_key}
    ):
        raise ProblemException(
            422,
            "Invalid repository credential",
            f"Switching the repository auth to {kind.value} needs its credential (repo_secret).",
        )
    for field, value in changes.items():
        setattr(stack, field, value)
    if secret is not None:
        stack.repo_secret_encrypted = encrypt(prepare_repo_secret(kind, secret)) if secret else None
    if kind == RepoAuthKind.github_app:
        stack.repo_secret_encrypted = None  # the App replaces it (§18.2): nothing left to leak
    if webhook_secret is not None:
        stack.webhook_secret_encrypted = encrypt(webhook_secret) if webhook_secret else None
    await record_audit(
        session,
        action="stack.updated",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="stack",
        target_id=stack.id,
        context={
            "fields": sorted(changes)
            + (["repo_secret"] if secret is not None else [])
            + (["webhook_secret"] if webhook_secret is not None else [])
        },
    )
    await session.commit()
    await session.refresh(stack)
    return StackOut.of(stack)


@router.delete("/{stack_id}", status_code=204)
async def delete_stack(stack_id: uuid.UUID, user: CurrentUser, session: DbSession) -> None:
    stack = await guard_stack_id(session, user, stack_id, min_role=Role.writer)
    # Lock the stack first, so no env is added to it meanwhile, then its envs: 409 while one runs.
    await session.execute(select(Stack.id).where(Stack.id == stack.id).with_for_update())
    env_ids = await lock_envs_for_deletion(session, Environment.stack_id == stack.id)
    await drop_target_references(session, user, env_ids=env_ids, stack_id=stack.id)
    name = stack.name
    await session.delete(stack)
    await record_audit(
        session,
        action="stack.deleted",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="stack",
        target_id=stack_id,
        context={"name": name},
    )
    await session.commit()


@router.post("/{stack_id}/check-repo", response_model=CheckRepoResult)
async def check_stack_repo(
    stack_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> CheckRepoResult:
    stack = await guard_stack_id(session, user, stack_id, min_role=Role.writer)
    credential = await load_credential(session, stack)
    await session.commit()  # no DB transaction held across the calls to GitHub and git
    try:
        kind, secret = await credential.git()
    except (GithubAppError, GithubUnavailable) as exc:
        return CheckRepoResult(ok=False, detail=exc.detail)
    ok, branches, detail = await check_repo(stack.repo_url, kind, secret)
    return CheckRepoResult(ok=ok, branches=branches, detail=detail)


# --- stack-level variables (environment_id NULL) ---


@router.get("/{stack_id}/variables", response_model=list[VariableOut])
async def list_stack_variables(
    stack_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> list[VariableOut]:
    await guard_stack_id(session, user, stack_id)
    return [VariableOut.of(v) for v in await variables_for(session, stack_id=stack_id)]


@router.post("/{stack_id}/variables", response_model=VariableOut, status_code=201)
async def create_stack_variable(
    stack_id: uuid.UUID, body: VariableCreate, user: CurrentUser, session: DbSession
) -> VariableOut:
    await guard_stack_id(session, user, stack_id, min_role=Role.writer)
    var = await create_variable(session, body, stack_id=stack_id)
    await record_audit(
        session,
        action="variable.created",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="variable",
        target_id=var.id,
        context={
            "name": var.name,
            "kind": var.kind.value,
            "sensitive": var.sensitive,
            "scope": "stack",
        },
    )
    await session.commit()
    await session.refresh(var)
    return VariableOut.of(var)


@router.patch("/{stack_id}/variables/{var_id}", response_model=VariableOut)
async def update_stack_variable(
    stack_id: uuid.UUID,
    var_id: uuid.UUID,
    body: VariableUpdate,
    user: CurrentUser,
    session: DbSession,
) -> VariableOut:
    await guard_stack_id(session, user, stack_id, min_role=Role.writer)
    var = await get_variable(session, var_id)
    if var.stack_id != stack_id or var.environment_id is not None:
        raise ProblemException(404, "Variable not found", None)
    await update_variable(session, var, body)
    await record_audit(
        session,
        action="variable.updated",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="variable",
        target_id=var.id,
        context={"name": var.name, "kind": var.kind.value, "sensitive": var.sensitive},
    )
    await session.commit()
    await session.refresh(var)
    return VariableOut.of(var)


@router.delete("/{stack_id}/variables/{var_id}", status_code=204)
async def delete_stack_variable(
    stack_id: uuid.UUID, var_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> None:
    await guard_stack_id(session, user, stack_id, min_role=Role.writer)
    var = await get_variable(session, var_id)
    if var.stack_id != stack_id or var.environment_id is not None:
        raise ProblemException(404, "Variable not found", None)
    name = var.name
    await session.delete(var)
    await record_audit(
        session,
        action="variable.deleted",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="variable",
        target_id=var_id,
        context={"name": name, "scope": "stack"},
    )
    await session.commit()
