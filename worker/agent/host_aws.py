"""The worker host's own AWS files, for a job that has named profiles but no default role (SPECS
§10.6): code that names none of the job's profiles keeps the identity it had without them. Only
for the `local` runner, whose commands already read those files as the agent's user."""

from __future__ import annotations

import re
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from pathlib import Path

_SECTION = re.compile(r"^\s*\[([^\]]*)\]")


@dataclass(frozen=True)
class HostAws:
    config: str = ""
    credentials: str = ""


def read_host_aws(environ: Mapping[str, str], profiles: Collection[str]) -> HostAws:
    """The host's config and credentials files without the sections of `profiles`: the job's own
    definition of a name is the only one, and an SDK would read a key of the host's before the
    role. A file that is absent or unreadable is empty."""

    def read(var: str, default: str) -> str:
        try:
            text = Path(environ.get(var) or default).expanduser().read_text(errors="replace")
        except (OSError, RuntimeError):
            return ""
        return _without(text, profiles)

    return HostAws(
        config=read("AWS_CONFIG_FILE", "~/.aws/config"),
        credentials=read("AWS_SHARED_CREDENTIALS_FILE", "~/.aws/credentials"),
    )


def _without(text: str, profiles: Collection[str]) -> str:
    kept, keep = [], True
    for line in text.splitlines():
        if header := _SECTION.match(line):
            keep = _profile_name(header[1]) not in profiles
        if keep:
            kept.append(line)
    return "\n".join(kept).strip("\n") + "\n" if any(s.strip() for s in kept) else ""


def _profile_name(header: str) -> str | None:
    """`profile x` (config file) or `x` (credentials file); None for another kind of section."""
    kind, _, rest = header.strip().partition(" ")
    if not rest.strip():
        return kind.strip("\"'")
    return rest.strip().strip("\"'") if kind == "profile" else None
