from __future__ import annotations

import re
import uuid
from datetime import datetime

from pydantic import BaseModel, Field, field_validator

from app.enums import Tool
from app.environments.schemas import EnvironmentCreate
from app.models.github_app import GithubApp
from app.stacks.schemas import StackCreate

_LOGIN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$")
_REPOSITORY = re.compile(r"^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$")
_BRANCH = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$")
MAX_IMPORTED_STACKS = 100


def _check_branch(value: str) -> str:
    if not _BRANCH.match(value):
        raise ValueError("not a branch name")
    return value


def _check_repository(value: str) -> str:
    if not _REPOSITORY.match(value):
        raise ValueError("give the repository as owner/name")
    return value


class RegistrationStart(BaseModel):
    organization: str | None = None  # null = the GitHub user's own account
    space_id: uuid.UUID | None = None  # null = every space may use the connection
    # The connection whose App this one replaces (deleted on GitHub, or its key is compromised): its
    # stacks and its space stay as they are, and `space_id` is not read.
    replace_app_id: uuid.UUID | None = None

    @field_validator("organization")
    @classmethod
    def _organization(cls, v: str | None) -> str | None:
        if v is not None and not _LOGIN.match(v):
            raise ValueError("not a GitHub organization name")
        return v


class RegistrationOut(BaseModel):
    """What the browser POSTs to GitHub: a form with one field, `manifest`."""

    action_url: str
    manifest: str


class RegistrationFinish(BaseModel):
    code: str = Field(pattern=r"^[A-Za-z0-9_-]{1,200}$")
    state: str


class GithubAppUpdate(BaseModel):
    space_id: uuid.UUID | None  # null = every space


class GithubAppOut(BaseModel):
    id: uuid.UUID
    owner: str
    slug: str
    html_url: str
    install_url: str  # installs the App, or changes the repositories it is granted
    installed: bool
    receives_webhooks: bool
    space_id: uuid.UUID | None
    created_at: datetime

    @classmethod
    def of(cls, app: GithubApp) -> GithubAppOut:
        return cls(
            id=app.id,
            owner=app.owner_login,
            slug=app.slug,
            html_url=app.html_url,
            install_url=f"{app.html_url}/installations/new",
            installed=app.installation_id is not None,
            receives_webhooks=app.webhook_secret_encrypted is not None,
            space_id=app.space_id,
            created_at=app.created_at,
        )


class RepositoryOut(BaseModel):
    full_name: str
    default_branch: str
    private: bool
    archived: bool


class RepositoriesOut(BaseModel):
    repositories: list[RepositoryOut]
    truncated: bool


class DetectIn(BaseModel):
    space_id: uuid.UUID
    repository: str
    branch: str

    _repository = field_validator("repository")(_check_repository)
    _check = field_validator("branch")(_check_branch)


class DetectedEnvironmentOut(BaseModel):
    name: str
    tier: str | None  # null: nothing in the name points to one, a person chooses
    backend_config_file: str | None
    var_files: list[str]


class DetectedStackOut(BaseModel):
    name: str
    project_root: str
    backend: str
    tool: Tool
    tool_version: str
    trigger_paths: list[str]
    module_repos: list[str]
    warnings: list[str]
    existing_stack: str | None  # the space's stack that already covers this folder
    environments: list[DetectedEnvironmentOut]


class DetectOut(BaseModel):
    stacks: list[DetectedStackOut]
    truncated: bool


class ImportedStack(StackCreate):
    """A reviewed proposal: a stack and its environments. Its repository and credential come from
    the request, never from the item."""

    repo_url: str = ""
    environments: list[EnvironmentCreate] = Field(default=[], max_length=100)


class ImportIn(BaseModel):
    space_id: uuid.UUID
    repository: str
    stacks: list[ImportedStack] = Field(min_length=1, max_length=MAX_IMPORTED_STACKS)

    _repository = field_validator("repository")(_check_repository)


class ImportOut(BaseModel):
    stack_ids: list[uuid.UUID]
    environments: int
