from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, field_validator

from app.enums import RepoAuthKind, Tool
from app.models.stack import Stack
from app.names import check_slug
from app.stacks.credentials import normalize_module_repos
from app.stacks.paths import normalize_trigger_paths
from app.workers.tools import valid_tool_version


class StackCreate(BaseModel):
    space_id: uuid.UUID | None = None  # target space (§6); defaults to the bootstrap space
    name: str
    description: str | None = None
    repo_url: str
    repo_auth_kind: RepoAuthKind = RepoAuthKind.none
    repo_secret: str | None = None  # write-only: token / deploy key (encrypted at rest)
    project_root: str = "."
    trigger_paths: list[str] = []
    module_repos: list[str] = []  # github_app: other repositories `init` reads (§18.2)
    tool: Tool = Tool.opentofu
    tool_version: str
    labels: dict | None = None

    @field_validator("name")
    @classmethod
    def _name(cls, v: str) -> str:
        return check_slug(v)  # §3.1: the environment/tier slug rule (app.names)

    @field_validator("tool_version")
    @classmethod
    def _tool_version(cls, v: str | None) -> str | None:
        return _check_tool_version(v)

    @field_validator("trigger_paths")
    @classmethod
    def _trigger_paths(cls, v: list[str] | None) -> list[str]:
        return normalize_trigger_paths(v)

    @field_validator("module_repos")
    @classmethod
    def _module_repos(cls, v: list[str] | None) -> list[str]:
        return normalize_module_repos(v)


def _check_tool_version(value: str | None) -> str | None:
    """`MAJOR.MINOR` (any patch of that series) or an exact `MAJOR.MINOR.PATCH[-pre]` (§7.4)."""
    if value is not None and not valid_tool_version(value):
        raise ValueError("tool_version must be MAJOR.MINOR (a series) or MAJOR.MINOR.PATCH")
    return value


class StackUpdate(BaseModel):
    name: str | None = None
    description: str | None = None
    repo_url: str | None = None
    repo_auth_kind: RepoAuthKind | None = None
    repo_secret: str | None = None
    webhook_secret: str | None = None  # write-only HMAC secret (§3.1, §5)
    project_root: str | None = None
    trigger_paths: list[str] | None = None  # null clears, like []
    module_repos: list[str] | None = None  # null clears, like []
    tool: Tool | None = None
    tool_version: str | None = None
    labels: dict | None = None

    @field_validator("tool_version")
    @classmethod
    def _tool_version(cls, v: str | None) -> str | None:
        return _check_tool_version(v)

    @field_validator("trigger_paths")
    @classmethod
    def _trigger_paths(cls, v: list[str] | None) -> list[str]:
        return normalize_trigger_paths(v)

    @field_validator("module_repos")
    @classmethod
    def _module_repos(cls, v: list[str] | None) -> list[str]:
        return normalize_module_repos(v)


class StackOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    space_id: uuid.UUID
    name: str
    description: str | None
    repo_url: str
    repo_auth_kind: RepoAuthKind
    has_repo_secret: bool
    has_webhook_secret: bool
    project_root: str
    trigger_paths: list[str]
    module_repos: list[str]
    tool: Tool
    tool_version: str
    labels: dict | None
    created_at: datetime
    updated_at: datetime

    @classmethod
    def of(cls, s: Stack) -> StackOut:
        return cls(
            id=s.id,
            space_id=s.space_id,
            name=s.name,
            description=s.description,
            repo_url=s.repo_url,
            repo_auth_kind=s.repo_auth_kind,
            has_repo_secret=s.repo_secret_encrypted is not None,
            has_webhook_secret=s.webhook_secret_encrypted is not None,
            project_root=s.project_root,
            trigger_paths=list(s.trigger_paths or []),
            module_repos=list(s.module_repos or []),
            tool=s.tool,
            tool_version=s.tool_version,
            labels=s.labels,
            created_at=s.created_at,
            updated_at=s.updated_at,
        )


class CheckRepoResult(BaseModel):
    ok: bool
    branches: list[str] = []
    detail: str | None = None
