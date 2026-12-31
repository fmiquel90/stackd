"""GitHub connections (SPECS §18.2): registering the App through the manifest flow, and keeping
track of its installation."""

from __future__ import annotations

import json
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import quote, urlsplit

import jwt
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.config import get_settings
from app.crypto import encrypt
from app.enums import AuditActorKind
from app.errors import ProblemException
from app.github_app.client import APP_PERMISSIONS, AppKey, convert_manifest, find_installation
from app.github_app.connections import app_key
from app.github_app.schemas import RegistrationOut
from app.models.github_app import GithubApp
from app.models.user import User

_STATE_TYPE = "github_app"
_STATE_TTL = timedelta(hours=1)  # as long as GitHub keeps the code


def _app_url() -> str:
    settings = get_settings()
    return (settings.stackd_app_url or settings.stackd_public_url).rstrip("/")


def _webhook_url() -> str | None:
    """Where GitHub delivers events; None for an instance it can't reach (GitHub refuses such a
    URL): Stackd then reads the branch heads itself (§9.6)."""
    public = get_settings().stackd_public_url.rstrip("/")
    url = urlsplit(public)
    if url.scheme != "https" or url.hostname in (None, "localhost", "127.0.0.1", "::1"):
        return None
    return f"{public}/api/v1/webhooks/github"


def start_registration(
    user: User, organization: str | None, space_id: uuid.UUID | None
) -> RegistrationOut:
    app_url = _app_url()
    manifest: dict[str, Any] = {
        # Unique across GitHub, at most 34 characters; the admin can change it on GitHub's page.
        "name": f"stackd-{(organization or 'personal')[:18]}-{secrets.token_hex(3)}",
        "url": app_url,
        "redirect_url": f"{app_url}/github/callback",
        "setup_url": f"{app_url}/github/installed",
        "setup_on_update": True,
        # Private: only the account that owns it can install it.
        "public": False,
        "default_permissions": APP_PERMISSIONS,
    }
    if webhook := _webhook_url():
        manifest["hook_attributes"] = {"url": webhook, "active": True}
        manifest["default_events"] = ["push", "pull_request"]
    # Ties GitHub's answer to the admin who asked for it (CSRF) and carries their choices.
    state = jwt.encode(
        {
            "typ": _STATE_TYPE,
            "sub": str(user.id),
            "org": organization,
            "space": str(space_id) if space_id else None,
            "exp": int((datetime.now(UTC) + _STATE_TTL).timestamp()),
        },
        get_settings().stackd_jwt_secret,
        algorithm="HS256",
    )
    base = get_settings().stackd_github_url.rstrip("/")
    path = f"/organizations/{quote(organization, safe='')}" if organization else ""
    return RegistrationOut(
        action_url=f"{base}{path}/settings/apps/new?state={quote(state, safe='')}",
        manifest=json.dumps(manifest),
    )


def _read_state(user: User, state: str) -> dict[str, Any]:
    refused = ProblemException(
        400,
        "GitHub connection refused",
        "This answer does not match a connection you started in the last hour. Start it again.",
    )
    try:
        claims: dict[str, Any] = jwt.decode(
            state,
            get_settings().stackd_jwt_secret,
            algorithms=["HS256"],
            options={"require": ["exp", "typ", "sub"]},
        )
    except jwt.PyJWTError as exc:
        raise refused from exc
    if claims["typ"] != _STATE_TYPE or claims["sub"] != str(user.id):
        raise refused
    return claims


async def finish_registration(
    session: AsyncSession, user: User, code: str, state: str, context: dict[str, Any]
) -> GithubApp:
    claims = _read_state(user, state)
    data = await convert_manifest(code)
    owner = str(data["owner"]["login"])
    webhook_secret = data.get("webhook_secret")
    app = GithubApp(
        space_id=uuid.UUID(claims["space"]) if claims.get("space") else None,
        app_id=int(data["id"]),
        slug=str(data["slug"]),
        owner_login=owner,
        html_url=str(data["html_url"]),
        private_key_encrypted=encrypt(str(data["pem"])),
        webhook_secret_encrypted=(
            encrypt(str(webhook_secret)) if webhook_secret and _webhook_url() else None
        ),
    )
    session.add(app)
    try:
        await session.flush()
    except IntegrityError as exc:
        raise ProblemException(
            409,
            "Already connected",
            f"'{owner}' already has a connection, or its space is gone. The App just created on "
            f"GitHub is unused: delete it there ({data['html_url']}).",
        ) from exc
    await record_audit(
        session,
        action="github_app.connected",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="github_app",
        target_id=app.id,
        context={
            "owner": owner,
            "app_id": app.app_id,
            "space_id": str(app.space_id) if app.space_id else None,
            **context,
        },
    )
    await session.commit()
    return app


async def record_installation(
    session: AsyncSession, app_row_id: uuid.UUID, installation_id: int | None, *, actor: User | None
) -> GithubApp | None:
    """Store what GitHub says of the installation, audited when it changed. The caller commits."""
    app = (
        await session.execute(
            select(GithubApp)
            .where(GithubApp.id == app_row_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if app is None or app.installation_id == installation_id:
        return app
    app.installation_id = installation_id
    await record_audit(
        session,
        action="github_app.installed" if installation_id else "github_app.uninstalled",
        actor_kind=AuditActorKind.user if actor else AuditActorKind.system,
        actor_id=actor.id if actor else None,
        actor_email=actor.email if actor else None,
        target_kind="github_app",
        target_id=app.id,
        context={"owner": app.owner_login, "installation_id": installation_id},
    )
    return app


async def sync_installation(session: AsyncSession, app: GithubApp, user: User) -> GithubApp:
    key: AppKey = app_key(app)
    await session.commit()  # no DB transaction held across the call to GitHub
    updated = await record_installation(session, app.id, await find_installation(key), actor=user)
    await session.commit()
    if updated is None:
        raise ProblemException(404, "GitHub connection not found", None)
    return updated
