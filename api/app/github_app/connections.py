"""Which App serves which stack (SPECS §18.2): the account owning the repository names the App, and
the App's space, if it has one, must be the stack's."""

from __future__ import annotations

import re
import uuid
from collections.abc import Iterable
from urllib.parse import urlsplit

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.crypto import decrypt
from app.errors import ProblemException
from app.github_app.client import AppKey
from app.models.github_app import GithubApp

_SEGMENT = re.compile(r"^[A-Za-z0-9_.-]+$")


def github_repo(repo_url: str) -> tuple[str, str] | None:
    """(owner, repository) of an https URL on the configured GitHub host, else None. Strict: an
    installation token is only ever sent to that host, so nothing else may pass for it."""
    base = urlsplit(get_settings().stackd_github_url)
    try:
        url = urlsplit(repo_url)
    except ValueError:
        return None
    if (url.scheme, url.netloc.lower()) != (base.scheme, base.netloc.lower()):
        return None
    if url.query or url.fragment:
        return None
    parts = url.path.removesuffix("/").removesuffix(".git").split("/")
    if len(parts) != 3 or parts[0]:
        return None
    owner, name = parts[1], parts[2]
    if not all(_SEGMENT.match(p) and p not in (".", "..") for p in (owner, name)):
        return None
    return owner, name


def covers(app: GithubApp, space_id: uuid.UUID) -> bool:
    return app.space_id is None or app.space_id == space_id


def app_key(app: GithubApp) -> AppKey:
    return AppKey(
        app_id=app.app_id,
        installation_id=app.installation_id,
        owner=app.owner_login,
        private_key=decrypt(app.private_key_encrypted),
    )


async def apps_by_owner(session: AsyncSession, owners: Iterable[str]) -> dict[str, GithubApp]:
    """The connections of these accounts, keyed by lower-case login."""
    wanted = {o.lower() for o in owners}
    if not wanted:
        return {}
    rows = await session.execute(
        select(GithubApp).where(func.lower(GithubApp.owner_login).in_(wanted))
    )
    return {a.owner_login.lower(): a for a in rows.scalars()}


async def app_for(session: AsyncSession, repo_url: str, space_id: uuid.UUID) -> GithubApp | None:
    """The connection a stack of `space_id` uses for this repository, if there is one."""
    repo = github_repo(repo_url)
    if repo is None:
        return None
    app = (await apps_by_owner(session, [repo[0]])).get(repo[0].lower())
    return app if app is not None and covers(app, space_id) else None


async def require_app(session: AsyncSession, repo_url: str, space_id: uuid.UUID) -> GithubApp:
    """Writing a stack that authenticates with the App: refused (422) when none serves it."""
    app = await app_for(session, repo_url, space_id)
    if app is None:
        repo = github_repo(repo_url)
        account = f"'{repo[0]}'" if repo else "this repository"
        raise ProblemException(
            422,
            "Invalid repository credential",
            f"No GitHub connection serves {account} in this space. An instance admin connects "
            "GitHub from the settings.",
        )
    return app
