"""How a stack's repository is reached (SPECS §3.1, §18.2) — the one place that turns its
`repo_auth_kind` into what git or the GitHub API is given. The stored credential (a token or a
deploy key) as is; for `github_app`, a short-lived token minted for the use at hand.

Two steps, so that no database transaction is held across a call to GitHub: `credential_of` reads
the rows, `RepoCredential` does the network."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field

from sqlalchemy.ext.asyncio import AsyncSession

from app.crypto import decrypt
from app.enums import RepoAuthKind
from app.github_app import client
from app.github_app.client import AppKey, GithubAppError
from app.github_app.connections import app_key, apps_by_owner, covers, github_repo
from app.models.github_app import GithubApp
from app.models.stack import Stack

GitAuth = tuple[RepoAuthKind, str | None]


@dataclass(frozen=True)
class RepoCredential:
    kind: RepoAuthKind
    secret: str | None = field(default=None, repr=False)
    app: AppKey | None = None
    repo: str = ""  # its name in the App's account
    module_repos: tuple[str, ...] = ()

    async def git(self, *, for_job: bool = False) -> GitAuth:
        """What git authenticates with: (`none`, None), a token or a deploy key. A job's token also
        reads the stack's `module_repos` (`init` downloads them) and is always a new one."""
        if self.kind != RepoAuthKind.github_app:
            return self.kind, None if self.kind == RepoAuthKind.none else self.secret
        repos = (self.repo, *self.module_repos) if for_job else (self.repo,)
        token = await client.installation_token(
            self._app(), client.CONTENTS_READ, repos, fresh=for_job
        )
        return RepoAuthKind.token, token

    async def post_back_token(self) -> str | None:
        """What posts a commit status and a PR comment (§18.4), None when nothing can. A deploy key
        is never sent to the VCS API."""
        if self.kind == RepoAuthKind.github_app:
            return await client.installation_token(self._app(), client.POST_BACK, (self.repo,))
        return None if self.kind == RepoAuthKind.deploy_key else self.secret

    def _app(self) -> AppKey:
        if self.app is None:
            raise GithubAppError(
                "app_missing",
                "No GitHub connection serves this stack's repository. An instance admin connects "
                "GitHub from the settings.",
            )
        return self.app


def credential_of(stack: Stack, apps: dict[str, GithubApp]) -> RepoCredential:
    """`apps`: the connections by lower-case account (`load_apps`)."""
    if stack.repo_auth_kind != RepoAuthKind.github_app:
        encrypted = stack.repo_secret_encrypted
        return RepoCredential(stack.repo_auth_kind, decrypt(encrypted) if encrypted else None)
    repo = github_repo(stack.repo_url)
    app = apps.get(repo[0].lower()) if repo else None
    if repo is None or app is None or not covers(app, stack.space_id):
        return RepoCredential(RepoAuthKind.github_app)
    return RepoCredential(
        RepoAuthKind.github_app,
        app=app_key(app),
        repo=repo[1],
        module_repos=tuple(stack.module_repos or ()),
    )


async def load_apps(session: AsyncSession, stacks: Iterable[Stack]) -> dict[str, GithubApp]:
    repos = [github_repo(s.repo_url) for s in stacks if s.repo_auth_kind == RepoAuthKind.github_app]
    return await apps_by_owner(session, [r[0] for r in repos if r])


async def load_credential(session: AsyncSession, stack: Stack) -> RepoCredential:
    return credential_of(stack, await load_apps(session, [stack]))
