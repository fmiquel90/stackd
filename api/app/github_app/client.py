"""The GitHub App side of the GitHub API (SPECS §18.2): the App's own JWT, its installation tokens
(short-lived, down-scoped to what each use needs) and the manifest exchange. No database here."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import Any

import httpx
import jwt

from app.config import get_settings
from app.errors import ProblemException


def _no_registration_code(record: logging.LogRecord) -> bool:
    """httpx logs every URL it requests: the manifest exchange's holds the one-time code that
    gives the App's private key."""
    return "/app-manifests/" not in record.getMessage()


logging.getLogger("httpx").addFilter(_no_registration_code)

_TIMEOUT = 10.0
_PAGE = 100
# Repositories listed at most: past it the picker says so, and the admin narrows the installation.
MAX_REPOSITORIES = 1000

# What a token is minted for (§18.2). The App holds the union of these.
CONTENTS_READ = {"contents": "read"}
POST_BACK = {"statuses": "write", "pull_requests": "write"}
METADATA_READ = {"metadata": "read"}
APP_PERMISSIONS = {**METADATA_READ, **CONTENTS_READ, **POST_BACK}


class GithubAppError(ProblemException):
    """A repository the App cannot reach until someone changes something (App deleted, not
    installed, repository not granted): a run needing it fails with `code`. Never carries a
    token."""

    def __init__(self, code: str, detail: str) -> None:
        self.code = code
        super().__init__(422, "GitHub App error", detail, code=code)


class GithubUnavailable(ProblemException):
    """GitHub does not answer, or not now (network, 5xx, rate limit): worth retrying."""

    code = "github_unavailable"

    def __init__(self, detail: str) -> None:
        super().__init__(503, "GitHub unavailable", detail, code=self.code, retryable=True)


@dataclass(frozen=True)
class AppKey:
    """What authenticates as an App, detached from the database row."""

    app_id: int
    installation_id: int | None
    owner: str
    private_key: str = field(repr=False)

    def jwt(self) -> str:
        now = int(time.time())
        # Backdated for clock drift; GitHub refuses more than 10 minutes.
        claims = {"iat": now - 60, "exp": now + 540, "iss": str(self.app_id)}
        return jwt.encode(claims, self.private_key, algorithm="RS256")


def _headers(credential: str | None) -> dict[str, str]:
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
    if credential:
        headers["Authorization"] = f"Bearer {credential}"
    return headers


def http_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        base_url=get_settings().stackd_github_api_url.rstrip("/"), timeout=_TIMEOUT
    )


async def _call(
    method: str,
    path: str,
    credential: str | None,
    *,
    json: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
) -> httpx.Response:
    """One request; a transport error, a 5xx or a rate limit raises GithubUnavailable."""
    try:
        async with http_client() as http:
            resp = await http.request(
                method, path, headers=_headers(credential), json=json, params=params
            )
    except httpx.HTTPError as exc:
        # The type only: a transport error's message can carry the request.
        raise GithubUnavailable(f"GitHub could not be reached ({type(exc).__name__}).") from exc
    limited = resp.status_code == 403 and (
        resp.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in resp.headers
    )
    if resp.status_code >= 500 or resp.status_code == 429 or limited:
        raise GithubUnavailable(f"GitHub answered HTTP {resp.status_code}.")
    return resp


async def convert_manifest(code: str) -> dict[str, Any]:
    """Exchange the one-time code of the manifest flow for the App's id and private key."""
    resp = await _call("POST", f"/app-manifests/{code}/conversions", None)
    if resp.status_code != 201:
        raise GithubAppError(
            "manifest_refused",
            f"GitHub refused the registration code (HTTP {resp.status_code}): it is valid once, "
            "for one hour. Start the connection again.",
        )
    data: dict[str, Any] = resp.json()
    return data


async def find_installation(app: AppKey) -> int | None:
    """The App's active installation on the account that owns it, asked to GitHub: the
    `installation_id` GitHub puts in the setup URL can be forged and is never read."""
    resp = await _call("GET", "/app/installations", app.jwt(), params={"per_page": _PAGE})
    if resp.status_code != 200:
        raise GithubAppError(
            "app_refused",
            f"GitHub refused the App (HTTP {resp.status_code}). If it was deleted on GitHub, "
            "remove the connection and connect again.",
        )
    for item in resp.json():
        login = str((item.get("account") or {}).get("login", ""))
        if login.lower() == app.owner.lower() and item.get("suspended_at") is None:
            return int(item["id"])
    return None


# Tokens in memory only, for the API's own calls: GitHub makes them last one hour, and the head
# poll would otherwise mint one per repository at each poll. Keyed by everything a token carries.
_CacheKey = tuple[int, int, tuple[str, ...], tuple[tuple[str, str], ...]]
_tokens: dict[_CacheKey, tuple[str, float]] = {}
_TOKEN_TTL = 3600.0
_MIN_LEFT = 600.0


def forget_tokens() -> None:
    _tokens.clear()


async def installation_token(
    app: AppKey,
    permissions: dict[str, str],
    repositories: tuple[str, ...] = (),
    *,
    fresh: bool = False,
) -> str:
    """A token for the installation, limited to `permissions` and to `repositories` (their names
    in the account; none = every repository granted to the App). `fresh`: never a cached one — a
    job's clone must have the whole hour ahead of it."""
    if app.installation_id is None:
        raise GithubAppError(
            "app_not_installed",
            f"The GitHub App is not installed on '{app.owner}': install it from the settings.",
        )
    names = tuple(sorted(set(repositories)))
    key = (app.app_id, app.installation_id, names, tuple(sorted(permissions.items())))
    now = time.monotonic()
    cached = _tokens.get(key)
    if cached is not None and not fresh and cached[1] - now > _MIN_LEFT:
        return cached[0]
    body: dict[str, Any] = {"permissions": permissions}
    if names:
        body["repositories"] = list(names)
    resp = await _call(
        "POST", f"/app/installations/{app.installation_id}/access_tokens", app.jwt(), json=body
    )
    if resp.status_code == 422 and names:
        raise GithubAppError(
            "repository_not_granted",
            f"The GitHub App of '{app.owner}' has no access to one of: {', '.join(names)}. "
            "Grant it in the App's installation settings on GitHub.",
        )
    if resp.status_code != 201:
        raise GithubAppError(
            "app_refused",
            f"GitHub refused the App of '{app.owner}' (HTTP {resp.status_code}): it may be "
            "uninstalled, suspended or deleted. Check it in the settings.",
        )
    token = str(resp.json()["token"])
    for stale in [k for k, (_, expires) in _tokens.items() if expires <= now]:
        del _tokens[stale]
    _tokens[key] = (token, now + _TOKEN_TTL)
    return token


@dataclass(frozen=True)
class Repository:
    name: str
    full_name: str
    html_url: str
    default_branch: str
    private: bool
    archived: bool


async def list_repositories(app: AppKey) -> tuple[list[Repository], bool]:
    """The repositories granted to the App, by name, and whether the list was cut."""
    token = await installation_token(app, METADATA_READ)
    out: list[Repository] = []
    total = 0
    for page in range(1, MAX_REPOSITORIES // _PAGE + 1):
        resp = await _call(
            "GET", "/installation/repositories", token, params={"per_page": _PAGE, "page": page}
        )
        if resp.status_code != 200:
            raise GithubAppError(
                "app_refused", f"GitHub refused the repository list (HTTP {resp.status_code})."
            )
        data = resp.json()
        total = int(data.get("total_count", 0))
        items = data.get("repositories", [])
        out.extend(
            Repository(
                name=r["name"],
                full_name=r["full_name"],
                html_url=r["html_url"],
                default_branch=r.get("default_branch") or "main",
                private=bool(r.get("private")),
                archived=bool(r.get("archived")),
            )
            for r in items
        )
        if len(items) < _PAGE:
            break
    return sorted(out, key=lambda r: r.full_name.lower()), total > len(out)
