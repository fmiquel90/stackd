from __future__ import annotations

import asyncio
import shutil
import uuid
from pathlib import Path
from typing import Annotated, Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Request
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.auth.deps import CurrentUser, require_role
from app.config import get_settings
from app.db import get_session
from app.enums import AuditActorKind, RepoAuthKind, Role
from app.environments.schemas import EnvironmentCreate
from app.environments.service import add_environment
from app.errors import ProblemException
from app.github_app import client
from app.github_app.connections import app_key, covers, github_repo
from app.github_app.schemas import (
    DetectedEnvironmentOut,
    DetectedStackOut,
    DetectIn,
    DetectOut,
    GithubAppOut,
    GithubAppUpdate,
    ImportIn,
    ImportOut,
    RegistrationFinish,
    RegistrationOut,
    RegistrationStart,
    RepositoriesOut,
    RepositoryOut,
)
from app.github_app.service import finish_registration, start_registration, sync_installation
from app.models.github_app import GithubApp
from app.models.space import Space
from app.models.stack import Stack
from app.models.tier import Tier
from app.models.user import User
from app.ratelimit import rate_limit
from app.spaces import accessible_space_ids, resolve_target_space
from app.stacks.detection import DetectedStack, detect_stacks, guess_tier
from app.stacks.git import clone_shallow, enforce_clone_budget
from app.stacks.schemas import StackCreate
from app.stacks.service import add_stack

router = APIRouter(prefix="/api/v1/github/apps", tags=["github"])
DbSession = Annotated[AsyncSession, Depends(get_session)]
Admin = Annotated[User, Depends(require_role(Role.admin))]


def _client_ctx(request: Request) -> dict[str, Any]:
    return {
        "ip": request.client.host if request.client else None,
        "user_agent": request.headers.get("user-agent"),
    }


async def _load(session: AsyncSession, app_id: uuid.UUID) -> GithubApp:
    app = await session.get(GithubApp, app_id)
    if app is None:
        raise ProblemException(404, "GitHub connection not found", None)
    return app


async def _usable(
    session: AsyncSession, user: User, app_id: uuid.UUID, space_id: uuid.UUID
) -> GithubApp:
    """The connection, for a writer of a space it serves."""
    await resolve_target_space(session, user, space_id, min_role=Role.writer)
    app = await _load(session, app_id)
    if not covers(app, space_id):
        raise ProblemException(404, "GitHub connection not found", None)
    return app


def _repo_of(app: GithubApp, repository: str) -> tuple[str, str]:
    """(name, URL) of a repository of the connection's own account."""
    owner, _, name = repository.partition("/")
    if owner.lower() != app.owner_login.lower():
        raise ProblemException(
            422, "Wrong GitHub account", f"This connection serves '{app.owner_login}' only."
        )
    return name, f"{get_settings().stackd_github_url.rstrip('/')}/{app.owner_login}/{name}"


# --- the connection ------------------------------------------------------------------------------


@router.get("", response_model=list[GithubAppOut])
async def list_apps(user: CurrentUser, session: DbSession) -> list[GithubAppOut]:
    q = select(GithubApp).order_by(GithubApp.owner_login)
    ids = await accessible_space_ids(session, user)  # None = instance admin (all spaces)
    if ids is not None:
        if not ids:
            return []
        q = q.where(or_(GithubApp.space_id.is_(None), GithubApp.space_id.in_(ids)))
    return [GithubAppOut.of(a) for a in (await session.execute(q)).scalars()]


@router.post("/registration", response_model=RegistrationOut)
async def start(body: RegistrationStart, user: Admin, session: DbSession) -> RegistrationOut:
    """What the browser posts to GitHub to register the App (the manifest flow)."""
    if body.replace_app_id is not None:
        replaced = await _load(session, body.replace_app_id)
        if body.organization and body.organization.lower() != replaced.owner_login.lower():
            raise ProblemException(
                422,
                "Wrong GitHub account",
                f"This connection serves '{replaced.owner_login}': its new App must be there.",
            )
        return start_registration(user, body.organization, None, replaces=replaced.id)
    if body.space_id is not None and await session.get(Space, body.space_id) is None:
        raise ProblemException(404, "Space not found", None)
    if body.organization is not None:
        existing = await session.execute(
            select(GithubApp.id).where(
                func.lower(GithubApp.owner_login) == body.organization.lower()
            )
        )
        if existing.first() is not None:
            raise ProblemException(
                409, "Already connected", f"'{body.organization}' already has a connection."
            )
    return start_registration(user, body.organization, body.space_id)


@router.post("", response_model=GithubAppOut, status_code=201)
async def finish(
    body: RegistrationFinish, user: Admin, session: DbSession, request: Request
) -> GithubAppOut:
    """Exchange GitHub's one-time code for the App's key. Called by the SPA, so the caller is the
    signed-in admin the `state` was issued to."""
    app = await finish_registration(session, user, body.code, body.state, _client_ctx(request))
    return GithubAppOut.of(app)


@router.post("/{app_id}/sync", response_model=GithubAppOut)
async def sync(app_id: uuid.UUID, user: Admin, session: DbSession) -> GithubAppOut:
    """Ask GitHub where the App is installed (after an install, or to check it)."""
    return GithubAppOut.of(await sync_installation(session, await _load(session, app_id), user))


async def _stacks_using(session: AsyncSession, app: GithubApp) -> list[Stack]:
    rows = await session.execute(
        select(Stack).where(Stack.repo_auth_kind == RepoAuthKind.github_app).order_by(Stack.name)
    )
    owner = app.owner_login.lower()
    return [s for s in rows.scalars() if (r := github_repo(s.repo_url)) and r[0].lower() == owner]


def _refuse_if_used(stacks: list[Stack], what: str) -> None:
    if stacks:
        names = ", ".join(s.name for s in stacks[:5]) + (", …" if len(stacks) > 5 else "")
        raise ProblemException(
            409, "Connection in use", f"{len(stacks)} stack(s) {what} use it: {names}."
        )


@router.patch("/{app_id}", response_model=GithubAppOut)
async def update_app(
    app_id: uuid.UUID, body: GithubAppUpdate, user: Admin, session: DbSession
) -> GithubAppOut:
    app = await _load(session, app_id)
    if body.space_id is not None:
        if await session.get(Space, body.space_id) is None:
            raise ProblemException(404, "Space not found", None)
        others = [s for s in await _stacks_using(session, app) if s.space_id != body.space_id]
        _refuse_if_used(others, "of other spaces")
    if app.space_id != body.space_id:
        app.space_id = body.space_id
        await record_audit(
            session,
            action="github_app.updated",
            actor_kind=AuditActorKind.user,
            actor_id=user.id,
            actor_email=user.email,
            target_kind="github_app",
            target_id=app.id,
            context={
                "owner": app.owner_login,
                "space_id": str(body.space_id) if body.space_id else None,
            },
        )
    await session.commit()
    await session.refresh(app)
    return GithubAppOut.of(app)


@router.delete("/{app_id}", status_code=204)
async def delete_app(app_id: uuid.UUID, user: Admin, session: DbSession) -> None:
    """Forget the App's key. The App itself stays on GitHub until its owner deletes it there."""
    app = await _load(session, app_id)
    _refuse_if_used(await _stacks_using(session, app), "still")
    await session.delete(app)
    await record_audit(
        session,
        action="github_app.disconnected",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="github_app",
        target_id=app_id,
        context={"owner": app.owner_login, "app_id": app.app_id},
    )
    await session.commit()
    client.forget_tokens()


# --- using it ------------------------------------------------------------------------------------


@router.get("/{app_id}/repositories", response_model=RepositoriesOut)
async def repositories(
    app_id: uuid.UUID, space_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> RepositoriesOut:
    key = app_key(await _usable(session, user, app_id, space_id))
    await session.commit()
    repos, truncated = await client.list_repositories(key)
    return RepositoriesOut(
        repositories=[
            RepositoryOut(
                full_name=r.full_name,
                default_branch=r.default_branch,
                private=r.private,
                archived=r.archived,
            )
            for r in repos
        ],
        truncated=truncated,
    )


def _scan(
    dest: Path, *, owner: str, name: str, taken: set[str]
) -> tuple[list[DetectedStack], bool]:
    settings = get_settings()
    enforce_clone_budget(dest, max_mb=settings.stackd_discovery_max_repo_mb)
    return detect_stacks(
        dest,
        owner=owner,
        name=name,
        host=urlsplit(settings.stackd_github_url).netloc,
        max_tf_files=settings.stackd_detection_max_tf_files,
        taken=taken,
    )


def _root(project_root: str) -> str:
    return project_root.strip().removeprefix("./").strip("/") or "."


@router.post(
    "/{app_id}/detect",
    response_model=DetectOut,
    dependencies=[Depends(rate_limit("discover", per_minute=10, burst=5))],
)
async def detect(
    app_id: uuid.UUID, body: DetectIn, user: CurrentUser, session: DbSession
) -> DetectOut:
    """Read a branch of a repository (shallow clone, nothing executed) and propose its stacks and
    environments (§18.7). Creates nothing."""
    app = await _usable(session, user, app_id, body.space_id)
    name, repo_url = _repo_of(app, body.repository)
    owner, key = app.owner_login, app_key(app)
    in_space = (
        (await session.execute(select(Stack).where(Stack.space_id == body.space_id)))
        .scalars()
        .all()
    )
    tiers = list((await session.execute(select(Tier.name).order_by(Tier.position))).scalars())
    await session.commit()  # no DB transaction held across GitHub and git

    token = await client.installation_token(key, client.CONTENTS_READ, (name,))
    dest = await clone_shallow(repo_url, RepoAuthKind.token, token, body.branch)
    try:
        found, truncated = await asyncio.to_thread(
            _scan, dest, owner=owner, name=name, taken={s.name for s in in_space}
        )
    finally:
        await asyncio.to_thread(shutil.rmtree, dest, ignore_errors=True)

    # A module repository the App was not granted would make every job's token refused: leave it
    # out and say so (a public one needs no grant).
    if any(s.module_repos for s in found):
        granted = {r.name.lower() for r in (await client.list_repositories(key))[0]}
        for stack in found:
            refused = [r for r in stack.module_repos if r.lower() not in granted]
            stack.module_repos = [r for r in stack.module_repos if r.lower() in granted]
            if refused:
                stack.warnings.append(
                    f"Its modules come from {', '.join(refused)}, which the GitHub App can't "
                    "read. If private, grant it on GitHub and detect again."
                )

    here = {
        _root(s.project_root): s.name
        for s in in_space
        if (r := github_repo(s.repo_url))
        and (r[0].lower(), r[1].lower()) == (owner.lower(), name.lower())
    }
    return DetectOut(
        stacks=[
            DetectedStackOut(
                name=s.name,
                project_root=s.project_root,
                backend=s.backend,
                tool=s.tool,
                tool_version=s.tool_version,
                trigger_paths=s.trigger_paths,
                module_repos=s.module_repos,
                warnings=s.warnings,
                existing_stack=here.get(s.project_root),
                environments=[
                    DetectedEnvironmentOut(
                        name=e.name,
                        tier=guess_tier(e.name, tiers),
                        backend_config_file=e.backend_config_file,
                        var_files=e.var_files,
                    )
                    for e in s.environments
                ],
            )
            for s in found
        ],
        truncated=truncated,
    )


@router.post("/{app_id}/import", response_model=ImportOut, status_code=201)
async def import_stacks(
    app_id: uuid.UUID, body: ImportIn, user: CurrentUser, session: DbSession, request: Request
) -> ImportOut:
    """Create the reviewed stacks and environments, all or nothing. Starts no run."""
    app = await _usable(session, user, app_id, body.space_id)
    _, repo_url = _repo_of(app, body.repository)
    context = {**_client_ctx(request), "via": "github_import"}
    ids: list[uuid.UUID] = []
    environments = 0
    for item in body.stacks:
        values = item.model_dump(exclude={"environments", "repo_secret", "space_id"})
        values.update(repo_url=repo_url, repo_auth_kind=RepoAuthKind.github_app)
        stack = await add_stack(session, user, body.space_id, StackCreate(**values), context)
        for position, env in enumerate(item.environments):
            env = EnvironmentCreate(**{**env.model_dump(), "position": env.position or position})
            await add_environment(session, user, stack, env, {"via": "github_import"})
            environments += 1
        ids.append(stack.id)
    await session.commit()
    return ImportOut(stack_ids=ids, environments=environments)
