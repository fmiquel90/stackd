"""Creating a stack (SPECS §3.1), in the caller's transaction: the API's own route and the GitHub
import (§18.3) go through it."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.crypto import encrypt
from app.enums import AuditActorKind, RepoAuthKind
from app.errors import ProblemException
from app.github_app.connections import require_app
from app.models.stack import Stack
from app.models.user import User
from app.stacks.credentials import check_repo_auth, prepare_repo_secret
from app.stacks.schemas import StackCreate


async def add_stack(
    session: AsyncSession,
    user: User,
    space_id: uuid.UUID,
    body: StackCreate,
    context: dict[str, Any],
) -> Stack:
    """Stage the stack and its audit event. The caller has checked the user's role in the space,
    and commits."""
    check_repo_auth(body.repo_auth_kind, body.repo_url)
    if body.repo_auth_kind == RepoAuthKind.github_app:
        await require_app(session, body.repo_url, space_id)
    stack = Stack(
        space_id=space_id,
        name=body.name,
        description=body.description,
        repo_url=body.repo_url,
        repo_auth_kind=body.repo_auth_kind,
        project_root=body.project_root,
        trigger_paths=body.trigger_paths,
        module_repos=body.module_repos,
        tool=body.tool,
        tool_version=body.tool_version,
        labels=body.labels,
    )
    if body.repo_auth_kind != RepoAuthKind.none and body.repo_secret:
        stack.repo_secret_encrypted = encrypt(
            prepare_repo_secret(body.repo_auth_kind, body.repo_secret)
        )
    session.add(stack)
    try:
        await session.flush()
    except IntegrityError as exc:
        raise ProblemException(
            409, "Stack already exists", f"'{body.name}' exists in this space."
        ) from exc
    await record_audit(
        session,
        action="stack.created",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="stack",
        target_id=stack.id,
        context={"name": stack.name, "repo_url": stack.repo_url, **context},
    )
    return stack
