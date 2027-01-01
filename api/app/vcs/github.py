from __future__ import annotations

import re
from dataclasses import dataclass

import httpx

from app.config import get_settings

_HTTP_TIMEOUT = 8.0
_PAGE = 100
MAX_PULL_FILES = 3000  # GitHub lists no more of a pull request's files
# owner/repo from https://github.com/o/r(.git) or git@github.com:o/r(.git)
_OWNER_REPO = re.compile(r"[:/](?P<owner>[^/:]+)/(?P<repo>[^/]+?)(?:\.git)?/?$")


def parse_owner_repo(repo_url: str) -> tuple[str, str] | None:
    m = _OWNER_REPO.search((repo_url or "").strip())
    return (m.group("owner"), m.group("repo")) if m else None


def refused(exc: httpx.HTTPStatusError) -> bool:
    """Whether GitHub said no to this credential or this object, for good: not a 5xx nor a rate
    limit (a 429, or a 403 that says when to come back), which are worth retrying."""
    resp = exc.response
    limited = resp.status_code == 403 and (
        resp.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in resp.headers
    )
    return resp.status_code < 500 and resp.status_code != 429 and not limited


def _headers(token: str | None) -> dict[str, str]:
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
    if token:
        headers["Authorization"] = f"token {token}"
    return headers


def _api() -> str:
    return get_settings().stackd_github_api_url.rstrip("/")


def client() -> httpx.AsyncClient:
    """A GitHub API client. The dispatcher opens one per drained batch so every post-back in the
    batch reuses a single pooled TLS connection instead of handshaking per call."""
    return httpx.AsyncClient(timeout=_HTTP_TIMEOUT)


async def set_status(
    token: str,
    owner: str,
    repo: str,
    sha: str,
    *,
    state: str,
    target_url: str | None,
    context: str,
    description: str,
    http: httpx.AsyncClient,
) -> None:
    """Commit Status API (PAT-compatible). `state` ∈ {pending,success,failure,error}."""
    body: dict[str, str] = {"state": state, "context": context, "description": description[:140]}
    if target_url:
        body["target_url"] = target_url
    resp = await http.post(
        f"{_api()}/repos/{owner}/{repo}/statuses/{sha}", headers=_headers(token), json=body
    )
    resp.raise_for_status()


async def upsert_comment(
    token: str,
    owner: str,
    repo: str,
    pr_number: int,
    body: str,
    comment_id: int | None,
    *,
    http: httpx.AsyncClient,
) -> int:
    """Edit the existing PR comment if `comment_id`, else create one — also when someone deleted
    it on GitHub. Returns the comment id."""
    if comment_id:
        resp = await http.patch(
            f"{_api()}/repos/{owner}/{repo}/issues/comments/{comment_id}",
            headers=_headers(token),
            json={"body": body},
        )
        if resp.status_code not in (404, 410):
            resp.raise_for_status()
            return comment_id
    resp = await http.post(
        f"{_api()}/repos/{owner}/{repo}/issues/{pr_number}/comments",
        headers=_headers(token),
        json={"body": body},
    )
    resp.raise_for_status()
    return int(resp.json()["id"])


@dataclass(frozen=True)
class PullFiles:
    paths: list[str]
    complete: bool  # False: GitHub cut the list, other files changed too


async def list_pull_files(
    token: str | None, owner: str, repo: str, number: int, *, http: httpx.AsyncClient
) -> PullFiles:
    """The files a pull request changes, against its base. A renamed file counts under both its
    names, like in a push."""
    paths: list[str] = []
    listed = 0
    for page in range(1, MAX_PULL_FILES // _PAGE + 1):
        resp = await http.get(
            f"{_api()}/repos/{owner}/{repo}/pulls/{number}/files",
            headers=_headers(token),
            params={"per_page": _PAGE, "page": page},
        )
        resp.raise_for_status()
        items = resp.json()
        listed += len(items)
        for item in items:
            paths.append(item["filename"])
            if previous := item.get("previous_filename"):
                paths.append(previous)
        if len(items) < _PAGE:
            return PullFiles(paths, complete=True)
    return PullFiles(paths, complete=listed < MAX_PULL_FILES)
