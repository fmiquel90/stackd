"""What the plugin cache needs to be of use to a stack that commits no dependency lock file (SPECS
§7.4): tofu takes a package from its cache only when the lock file records its checksum. So the
worker remembers the versions it resolved for a day, with checksums it got from the registry
itself, and gives them to the next `init` as a lock file. tofu still checks every package.

Kept next to the cache, where no command of a job can write. Every method is called with the cache's
lock held."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# How long a resolved version is used before the registry is asked again.
MAX_AGE_SECONDS = 24 * 3600
_FORGET_SECONDS = 90 * 24 * 3600

_BLOCK = re.compile(r'^provider "([^"\n]+)" \{\n(.*?)^\}', re.M | re.S)
_VERSION = re.compile(r'^\s*version\s*=\s*"([^"\n]*)"', re.M)
_CONSTRAINTS = re.compile(r'^\s*constraints\s*=\s*"([^"\n]*)"', re.M)
_HASH = re.compile(r'"((?:h1|zh):[A-Za-z0-9+/=]+)"')

# A lock file's content comes from a repository: only these go into a file the agent writes.
_ADDRESS = re.compile(
    r"[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9_-]*", re.I
)
_SAFE_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?")
_SAFE_CONSTRAINTS = re.compile(r"[0-9A-Za-z ,.~<>=!+-]*")

# A provider no configuration asks for. `init` drops it, and so writes the lock file again, with
# the constraints of the configuration: left alone, it keeps those it was given.
_UNUSED = "stackd.invalid/stackd/unused"


@dataclass(frozen=True)
class Locked:
    """One provider of a lock file."""

    version: str
    constraints: str
    hashes: tuple[str, ...]

    @property
    def from_registry(self) -> bool:
        """`zh:` checksums are those a registry publishes: a local mirror (the checkout's
        `terraform.d/plugins`…) has none."""
        return any(h.startswith("zh:") for h in self.hashes)


def parse_lock(text: str) -> dict[str, Locked]:
    """The providers of a lock file that tofu wrote, those with an unexpected value left out."""
    found: dict[str, Locked] = {}
    for address, body in _BLOCK.findall(text):
        version, constraints = _VERSION.search(body), _CONSTRAINTS.search(body)
        wanted = constraints[1] if constraints else ""
        if (
            version
            and _ADDRESS.fullmatch(address)
            and _SAFE_VERSION.fullmatch(version[1])
            and _SAFE_CONSTRAINTS.fullmatch(wanted)
        ):
            found[address] = Locked(version[1], wanted, tuple(_HASH.findall(body)))
    return found


def render_lock(providers: Mapping[str, Locked]) -> bytes:
    """The lock file to give an `init`."""
    unused = Locked("0.0.0", "", ("h1:" + "A" * 43 + "=",))
    blocks = []
    for address, p in sorted({**providers, _UNUSED: unused}.items()):
        lines = [f'provider "{address}" {{', f'  version = "{p.version}"']
        if p.constraints:
            lines.append(f'  constraints = "{p.constraints}"')
        lines += ["  hashes = [", *(f'    "{h}",' for h in p.hashes), "  ]", "}"]
        blocks.append("\n".join(lines) + "\n")
    return "\n".join(blocks).encode()


def package_config(address: str, version: str) -> bytes:
    """A configuration that needs this package and nothing else."""
    return (
        "terraform {\n  required_providers {\n    package = {\n"
        f'      source  = "{address}"\n      version = "{version}"\n'
        "    }\n  }\n}\n"
    ).encode()


def _newest(versions: list[str]) -> str | None:
    """The highest release; a pre-release is only used by a configuration that names it."""
    releases = [v for v in versions if re.fullmatch(r"[0-9.]+", v)]
    return max(releases, key=lambda v: tuple(map(int, v.split("."))), default=None)


class KnownProviders:
    """`packages`: address → version → its checksums (none: the registry did not give them).
    `resolved`: address → version constraints → the version the registry gave for them.
    `stacks`: stack → the constraints of each of its providers, at its last `init`."""

    def __init__(self, path: Path, now: float) -> None:
        self._path = path
        self._now = now
        try:
            data = json.loads(path.read_text())
            self._packages: dict[str, Any] = dict(data["packages"])
            self._resolved: dict[str, Any] = dict(data["resolved"])
            self._stacks: dict[str, Any] = dict(data["stacks"])
        except (OSError, ValueError, KeyError, TypeError):  # none yet, or unreadable: start again
            self._packages, self._resolved, self._stacks = {}, {}, {}

    def _fresh(self, entry: dict[str, Any], age: float = MAX_AGE_SECONDS) -> bool:
        return 0 <= self._now - entry["at"] < age

    def _version_for(self, address: str, constraints: str) -> str | None:
        entry = self._resolved.get(address, {}).get(constraints)
        return entry["version"] if entry and self._fresh(entry) else None

    def _locked(self, address: str, version: str | None, constraints: str) -> Locked | None:
        package = self._packages.get(address, {}).get(version)
        if version is None or not package or not package["hashes"]:
            return None
        return Locked(version, constraints, tuple(package["hashes"]))

    def seed(self, stack: str) -> dict[str, Locked]:
        """The versions to give this stack's `init`: those its constraints resolved to. For a stack
        not seen yet, a guess, the newest of each provider: `confirms` tells if it was right."""
        known = self._stacks.get(stack)
        if known:
            wanted = {a: (self._version_for(a, c), c) for a, c in known["providers"].items()}
        else:
            wanted = {
                address: (_newest([e["version"] for e in by.values() if self._fresh(e)]), "")
                for address, by in self._resolved.items()
            }
        found = {a: self._locked(a, version, c) for a, (version, c) in wanted.items()}
        return {a: locked for a, locked in found.items() if locked}

    def confirms(self, seed: Mapping[str, Locked], result: Mapping[str, Locked]) -> bool:
        """True when each version taken from `seed` is the one the registry gave, less than a day
        ago, for the constraints the configuration turned out to have."""
        return _UNUSED not in result and all(
            self._version_for(address, p.constraints) == p.version
            for address, p in result.items()
            if address in seed
        )

    def unknown_package(self, address: str, version: str) -> bool:
        """True when this package's checksums are still to be asked from the registry."""
        package = self._packages.get(address, {}).get(version)
        return not package or not (package["hashes"] or self._fresh(package))

    def add_package(self, address: str, version: str, hashes: tuple[str, ...]) -> None:
        entry = {"hashes": list(hashes), "at": self._now}
        self._packages.setdefault(address, {})[version] = entry

    def record(self, stack: str, seed: Mapping[str, Locked], result: Mapping[str, Locked]) -> None:
        """Remember what an `init` resolved: the constraints of the stack, and the version of each
        provider that did not come from `seed`."""
        for address, p in result.items():
            package = self._packages.get(address, {}).get(p.version)
            if address in seed or not p.from_registry or not package or not package["hashes"]:
                continue
            package["at"] = self._now
            entry = {"version": p.version, "at": self._now}
            self._resolved.setdefault(address, {})[p.constraints] = entry
        providers = {address: p.constraints for address, p in result.items()}
        self._stacks[stack] = {"providers": providers, "at": self._now}

    def save(self) -> None:
        def kept(entries: dict[str, Any]) -> dict[str, Any]:
            return {k: e for k, e in entries.items() if self._fresh(e, _FORGET_SECONDS)}

        data = {
            "packages": {a: kept(v) for a, v in self._packages.items()},
            "resolved": {a: kept(v) for a, v in self._resolved.items()},
            "stacks": kept(self._stacks),
        }
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data))
        os.replace(tmp, self._path)
