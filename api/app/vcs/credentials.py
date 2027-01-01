"""Talking to GitHub about a pull request on behalf of the stacks it concerns (SPECS §18)."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable

import httpx
from cryptography.exceptions import InvalidTag

from app.enums import RepoAuthKind
from app.github_app.client import GithubAppError
from app.models.github_app import GithubApp
from app.models.stack import Stack
from app.stacks.access import credential_of
from app.vcs import github

# What makes one credential unusable without saying anything of the others: undecryptable (key
# rotation, corrupt blob), an App nobody installed, or GitHub's refusal.
REFUSALS = (InvalidTag, GithubAppError, httpx.HTTPStatusError)


async def first_accepted[T](
    stacks: Iterable[Stack],
    apps: dict[str, GithubApp],
    call: Callable[[str, str, str], Awaitable[T]],
) -> T | None:
    """`call(token, owner, repo)` with the stacks' credentials, the GitHub App first, until GitHub
    accepts one. None when no stack has a token; the last refusal is raised when none is accepted.
    A failure worth retrying (network, 5xx, rate limit) is raised at once."""
    tried = set()
    refusal: Exception | None = None
    for stack in sorted(stacks, key=lambda s: (s.repo_auth_kind != RepoAuthKind.github_app, s.id)):
        owner_repo = github.parse_owner_repo(stack.repo_url)
        if owner_repo is None:
            continue
        try:
            credential = credential_of(stack, apps)
            key = (credential.kind, credential.secret, credential.app, owner_repo)
            if key in tried:
                continue
            tried.add(key)
            token = await credential.post_back_token()
            if token is not None:
                return await call(token, *owner_repo)
        except REFUSALS as exc:
            if isinstance(exc, httpx.HTTPStatusError) and not github.refused(exc):
                raise
            refusal = exc
    if refusal is not None:
        raise refusal
    return None
