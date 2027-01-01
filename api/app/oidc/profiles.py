"""Named AWS profiles of a space or of a cloud integration (SPECS §10.6).

Terraform written for humans names its identities (`provider "aws" { profile = "…" }`, a backend
config's `profile`). A profile maps such a name to a plan and an apply role; the worker writes them
into a generated AWS config file, each assumed with the job's one workload token. One model serves
the route and the configuration document (§22): the same rules everywhere.
"""

from __future__ import annotations

from typing import Annotated, Any

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)

from app.enums import CloudProvider, JobPhase

MAX_PROFILES = 50
# Every value below lands in an INI file the worker generates: no character that could end a line
# or a section header may get through.
_PROFILE_NAME = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"
_ROLE_ARN = r"^arn:aws[a-z-]*:iam::\d{12}:role/[A-Za-z0-9+=,.@_/-]{1,512}$"
_REGION = r"^[a-z]{2}(-[a-z]+)+-\d+$"
# The generated file's [default] section mirrors the integration's default role.
RESERVED_PROFILE_NAMES = frozenset({"default"})
# AssumeRoleWithWebIdentity's own DurationSeconds bounds.
MIN_SESSION_SECONDS = 900
MAX_SESSION_SECONDS = 43200
DEFAULT_SESSION_SECONDS = 3600

RoleArn = Annotated[str, StringConstraints(pattern=_ROLE_ARN)]
Region = Annotated[str, StringConstraints(pattern=_REGION)]


def _not_reserved(name: str) -> str:
    if name in RESERVED_PROFILE_NAMES:
        raise ValueError(f"`{name}` is reserved: it is the integration's default role")
    return name


ProfileName = Annotated[
    str, StringConstraints(pattern=_PROFILE_NAME), AfterValidator(_not_reserved)
]


class CloudProfile(BaseModel):
    model_config = ConfigDict(extra="forbid")

    plan_role_arn: RoleArn
    apply_role_arn: RoleArn
    region: Region | None = None


CloudProfiles = Annotated[dict[ProfileName, CloudProfile], Field(max_length=MAX_PROFILES)]


class CloudIntegrationSpec(BaseModel):
    """A cloud integration as written (`PUT …/cloud-integration`, the configuration document §22):
    one model, so the route and an import refuse the same values."""

    provider: CloudProvider = CloudProvider.aws
    # The default roles: the job's identity when the code names no profile. Both or neither.
    plan_role_arn: RoleArn | None = None
    apply_role_arn: RoleArn | None = None
    region: Region | None = None
    session_duration: int = Field(
        default=DEFAULT_SESSION_SECONDS, ge=MIN_SESSION_SECONDS, le=MAX_SESSION_SECONDS
    )
    profiles: CloudProfiles = {}
    # The state backend identity (§10.6): one of `profiles`, appended last to an unmanaged
    # backend's `init` as `-backend-config=profile=<name>`.
    state_profile: str | None = None

    @model_validator(mode="after")
    def _default_roles(self) -> CloudIntegrationSpec:
        if (self.plan_role_arn is None) != (self.apply_role_arn is None):
            raise ValueError("plan_role_arn and apply_role_arn go together: set both or neither")
        if self.plan_role_arn is None and not self.profiles:
            raise ValueError("set the default plan and apply roles, or at least one named profile")
        return self

    @model_validator(mode="after")
    def _state_profile_is_a_profile(self) -> CloudIntegrationSpec:
        if self.state_profile is not None and self.state_profile not in self.profiles:
            raise ValueError(
                f"state_profile `{self.state_profile}` is not one of the integration's profiles"
            )
        return self


def backend_profile_conflict(
    backend_config: dict[str, Any] | None, state_profile: str | None
) -> str | None:
    """Why an env's inline backend config and its integration's state profile cannot coexist
    (§10.6): both would name the backend's `profile`, and the state profile silently wins."""
    if state_profile is None or "profile" not in (backend_config or {}):
        return None
    return (
        f"The cloud integration designates `{state_profile}` as the state backend identity: "
        "remove `profile` from the environment's backend config, or clear `state_profile`."
    )


def stored(profiles: dict[str, CloudProfile]) -> dict[str, dict[str, str | None]]:
    """The JSONB value of `cloud_integrations.profiles` (JSONB keeps no key order: readers sort)."""
    return {name: p.model_dump() for name, p in profiles.items()}


def changed_names(
    before: dict[str, dict[str, str | None]], after: dict[str, dict[str, str | None]]
) -> dict[str, list[str]]:
    """What a write changes, by profile name: the audit context."""
    return {
        "added": sorted(after.keys() - before.keys()),
        "removed": sorted(before.keys() - after.keys()),
        "changed": sorted(n for n in before.keys() & after.keys() if before[n] != after[n]),
    }


def for_phase(
    profiles: dict[str, dict[str, str | None]], phase: JobPhase
) -> dict[str, dict[str, str | None]]:
    """The claim payload's profiles (§7.2): each with the role of the job's credential phase —
    the same rule as the default role (§10.2)."""
    key = "plan_role_arn" if phase == JobPhase.plan else "apply_role_arn"
    return {name: {"role_arn": p[key], "region": p.get("region")} for name, p in profiles.items()}
