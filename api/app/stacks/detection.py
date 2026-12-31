"""Finding the stacks of a repository (SPECS §18.7): every folder whose Terraform files declare a
backend, with one environment per backend file (`prod.config`, paired with `prod.tfvars`). Reads a
clone, never runs anything in it, and proposes: a person reviews before anything is created.

Text-level parsing on purpose: a repository can hold thousands of files, and only the `backend`
block, the module sources and the version constraint are read."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

from app.enums import Tool
from app.environments.var_files import MAX_VAR_FILES
from app.errors import ProblemException
from app.names import SLUG_MAX
from app.stacks.credentials import MAX_MODULE_REPOS
from app.stacks.paths import MAX_TRIGGER_PATHS
from app.variables.discovery import tf_files

DEFAULT_VERSION = {Tool.opentofu: "1.12", Tool.terraform: "1.14"}
MAX_STACKS = 500
_MAX_FILE_BYTES = 1024 * 1024
_CONFIG_SUFFIXES = (".config", ".tfbackend")
_TFVARS_SUFFIXES = (".tfvars", ".tfvars.json")
# Loaded by the tool itself: never an environment's var file.
_AUTO_LOADED = re.compile(r"^terraform\.tfvars(\.json)?$|\.auto\.tfvars(\.json)?$")
_EXAMPLE = frozenset({"example", "examples", "sample", "template", "dist"})
# Folder and file words that say what a file is, not which environment it belongs to.
_GENERIC = frozenset(
    "backend backends config configs env envs environment environments main terraform tfvars tofu "
    "values variables vars".split()
)
_AFFIX = "|".join(sorted(_GENERIC))
_PREFIX = re.compile(rf"^(?:{_AFFIX})[._-]")
_SUFFIX = re.compile(rf"[._-](?:{_AFFIX}|s3|gcs|azurerm)$")
# Leading folders that hold stacks without naming them.
_HOLDERS = frozenset(
    "deploy deployments infra infrastructure live src stacks terraform tofu".split()
) | {"environments", "envs"}

_BACKEND = re.compile(r'\bbackend\s+"([A-Za-z0-9_-]+)"\s*\{')
_ATTRIBUTE = re.compile(r"^\s*([A-Za-z_]+)\s*=", re.M)
_TERRAFORM = re.compile(r"\bterraform\s*\{")
_SOURCE = re.compile(r'(?:^|\{)\s*source\s*=\s*"([^"]+)"', re.M)  # `module "m" { source = … }` too
_REQUIRED = re.compile(r'\brequired_version\s*=\s*"([^"]+)"')
_PINNED = re.compile(r"^(?:=\s*)?v?(\d+\.\d+\.\d+)$")
_SERIES = re.compile(r"^~>\s*(\d+)\.(\d+)(?:\.\d+)?$")
_VERSION_FILES = (
    (".opentofu-version", Tool.opentofu),
    (".terraform-version", Tool.terraform),
)
_VERSION = re.compile(r"\d+\.\d+(?:\.\d+)?")
# The attribute that names one state among others in a bucket: without it, the block is partial.
_STATE_KEY = {"s3": "key", "azurerm": "key"}


EnvKey = tuple[str, ...]


@dataclass
class DetectedEnvironment:
    name: str
    backend_config_file: str | None
    var_files: list[str]


@dataclass
class DetectedStack:
    name: str
    project_root: str
    backend: str
    tool: Tool
    tool_version: str
    environments: list[DetectedEnvironment]
    trigger_paths: list[str] = field(default_factory=list)
    module_repos: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def slugify(text: str) -> str:
    """The text as a stack or environment name (app.names); its end is kept when it is too long."""
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug[-SLUG_MAX:].strip("-")


def _strip_comments(text: str) -> str:
    """HCL without its comments; `//` and `#` inside a string are kept (module sources)."""
    return re.sub(
        r'"(?:\\.|[^"\\\n])*"|/\*.*?\*/|(?:#|//)[^\n]*',
        lambda m: m.group() if m.group().startswith('"') else " ",
        text,
        flags=re.S,
    )


def _block(text: str, start: int) -> str:
    """The body of the block whose `{` is right before `start`."""
    depth = 1
    for i in range(start, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                return text[start:i]
    return text[start:]


def _read(path: Path) -> str:
    with path.open("rb") as f:
        return f.read(_MAX_FILE_BYTES).decode(errors="replace")


@dataclass
class _Folder:
    path: Path
    hcl: str  # its .tf files, comments stripped


class _Repo:
    def __init__(self, root: Path, *, owner: str, name: str, host: str, max_tf_files: int) -> None:
        self.root = root.resolve()
        self.owner, self.name = owner, name
        self.folders: dict[Path, _Folder] = {}
        # `git::https://<host>/<owner>/<repo>`, `git@<host>:<owner>/<repo>` or the bare
        # `<host>/<owner>/<repo>`.
        self._remote = re.compile(
            rf"(?:^|@|//){re.escape(host)}[:/]{re.escape(owner)}/([A-Za-z0-9_.-]+)", re.I
        )
        count = 0
        for dirpath, dirnames, filenames in os.walk(self.root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            if not any(f.endswith(".tf") for f in filenames):
                continue
            folder = Path(dirpath)
            files = tf_files(folder, self.root)  # none that leads out of the clone
            count += len(files)
            if count > max_tf_files:
                raise ProblemException(
                    413,
                    "Too many Terraform files",
                    f"The repository has more than {max_tf_files} .tf files.",
                )
            text = "\n".join(_read(f) for f in files)
            self.folders[folder] = _Folder(folder, _strip_comments(text))

    def rel(self, path: Path) -> str:
        return path.relative_to(self.root).as_posix()

    # -- modules ----------------------------------------------------------------------------------

    def modules(self, folder: _Folder) -> tuple[list[str], list[str]]:
        """(folders of the repository outside `folder`, repositories of the same account) its
        modules come from, through the modules they use themselves."""
        local: set[str] = set()
        remote: set[str] = set()
        seen = {folder.path}
        todo = [folder]
        while todo:
            current = todo.pop()
            for source in _SOURCE.findall(current.hcl):
                if source.startswith(("./", "../")):
                    target = (current.path / source.split("//")[0]).resolve()
                    if target in seen or not target.is_relative_to(self.root):
                        continue
                    seen.add(target)
                    if not target.is_relative_to(folder.path) and target != self.root:
                        local.add(self.rel(target))
                    if target in self.folders:
                        todo.append(self.folders[target])
                elif match := self._remote.search(source):
                    repo = match.group(1).removesuffix(".git")
                    if repo.lower() != self.name.lower():
                        remote.add(repo)
        return sorted(local), sorted(remote)

    # -- tool -------------------------------------------------------------------------------------

    def tool(self, folder: _Folder) -> tuple[Tool, str, bool]:
        """(tool, version, whether a file of the repository names the tool)."""
        tool, version = self._version_file(folder.path)
        lock = folder.path / ".terraform.lock.hcl"
        if tool is None and lock.is_file() and not lock.is_symlink():
            text = _read(lock)
            if "registry.opentofu.org/" in text:
                tool = Tool.opentofu
            elif "registry.terraform.io/" in text:
                tool = Tool.terraform
        if version is None and (required := _REQUIRED.search(folder.hcl)):
            constraint = required.group(1).strip()
            if pinned := _PINNED.match(constraint):
                version = pinned.group(1)
            elif series := _SERIES.match(constraint):
                version = f"{series.group(1)}.{series.group(2)}"
        known = tool is not None
        tool = tool or Tool.opentofu
        return tool, version or DEFAULT_VERSION[tool], known

    def _version_file(self, folder: Path) -> tuple[Tool | None, str | None]:
        """The nearest tfenv, tofuenv or asdf version file, from the folder up to the root."""
        while True:
            for name, tool in _VERSION_FILES:
                path = folder / name
                if path.is_file() and not path.is_symlink():
                    found = _VERSION.fullmatch(_read(path).strip())
                    return tool, found.group() if found else None
            path = folder / ".tool-versions"
            if path.is_file() and not path.is_symlink():
                for line in _read(path).splitlines():
                    words = line.split("#")[0].split()
                    if len(words) > 1 and words[0] in ("opentofu", "terraform"):
                        found = _VERSION.fullmatch(words[1])
                        return Tool(words[0]), found.group() if found else None
            if folder == self.root:
                return None, None
            folder = folder.parent

    # -- environments -----------------------------------------------------------------------------

    def settings_files(self, folder: Path) -> tuple[dict[EnvKey, str], dict[EnvKey, list[str]]]:
        """The folder's backend files and tfvars files, relative to it, by environment key. Its
        subfolders are searched too, except those holding Terraform files of their own."""
        configs: dict[EnvKey, str] = {}
        tfvars: dict[EnvKey, list[str]] = {}
        for dirpath, dirnames, filenames in os.walk(folder, followlinks=False):
            here = Path(dirpath)
            dirnames[:] = sorted(
                d for d in dirnames if not d.startswith(".") and here / d not in self.folders
            )
            for name in sorted(filenames):
                rel = (here / name).relative_to(folder)
                if (here / name).is_symlink() or _AUTO_LOADED.search(name):
                    continue
                for suffix in (*_CONFIG_SUFFIXES, *_TFVARS_SUFFIXES):
                    if not name.endswith(suffix):
                        continue
                    key = _env_key(rel.parent, name.removesuffix(suffix))
                    if key is None:
                        break
                    if suffix in _CONFIG_SUFFIXES:
                        configs.setdefault(key, rel.as_posix())
                    else:
                        tfvars.setdefault(key, []).append(rel.as_posix())
                    break
        return configs, tfvars


def _env_key(parent: PurePosixPath | Path, stem: str) -> EnvKey | None:
    """What identifies a file's environment: its folders and its name, without the words that only
    say what the file is — `vars/prod.tfvars`, `backend/prod.config` and `prod/backend.config` all
    give ("prod",). None for an example."""
    key: list[str] = []
    for part in (*parent.parts, stem):
        word = part.lower()
        if _EXAMPLE & set(re.split(r"[._-]", word)):
            return None
        while (short := _SUFFIX.sub("", _PREFIX.sub("", word))) != word:
            word = short
        if word not in _GENERIC:
            key.append(word)
    return tuple(key)


def _env_name(key: EnvKey) -> str:
    # `ew1/prod.tfvars` and `prod.ew1.tfvars` give the same name: prod-ew1.
    return slugify("-".join((*key[-1:], *key[:-1]))) or "default"


def _environments(
    configs: dict[EnvKey, str], tfvars: dict[EnvKey, list[str]], partial: bool
) -> tuple[list[DetectedEnvironment], list[str]]:
    warnings: list[str] = []
    envs: list[DetectedEnvironment] = []
    if configs:
        for key, path in sorted(configs.items()):
            files = tfvars.pop(key, [])[:MAX_VAR_FILES]
            envs.append(DetectedEnvironment(_env_name(key), path, files))
        if tfvars:
            left = sorted(f for files in tfvars.values() for f in files)
            shown = ", ".join(left[:5]) + (", …" if len(left) > 5 else "")
            warnings.append(f"No backend file goes with {shown}: not used by any environment.")
    elif partial:
        warnings.append(
            "The backend block is partial and no backend file completes it: "
            "create the environments by hand."
        )
    elif len(tfvars) > 1:
        warnings.append(
            "The backend block names a single state for several tfvars files: "
            "create the environments by hand."
        )
    else:
        key, files = next(iter(tfvars.items()), ((), []))
        envs.append(DetectedEnvironment(_env_name(key), None, files[:MAX_VAR_FILES]))
    names: set[str] = set()
    for env in envs:
        env.name = _unique(env.name, names)
    return envs, warnings


def _unique(name: str, taken: set[str]) -> str:
    candidate, n = name, 2
    while candidate in taken:
        suffix = f"-{n}"
        candidate, n = name[: SLUG_MAX - len(suffix)] + suffix, n + 1
    taken.add(candidate)
    return candidate


def _stack_name(project_root: str, repo: str) -> str:
    parts = [p for p in project_root.split("/") if p != "."]
    while parts and parts[0].lower() in _HOLDERS:
        parts.pop(0)
    return slugify("-".join(parts)) or slugify(repo) or "stack"


def _trigger_paths(folders: list[str]) -> list[str]:
    """One pattern per module folder; past the limit (§3.1), their first folders instead."""
    paths = folders
    if len(paths) > MAX_TRIGGER_PATHS:
        paths = sorted({p.split("/")[0] for p in folders})
    return [f"{p}/**" for p in paths[:MAX_TRIGGER_PATHS]]


def detect_stacks(
    clone: Path, *, owner: str, name: str, host: str, max_tf_files: int, taken: set[str]
) -> tuple[list[DetectedStack], bool]:
    """The stacks a clone of `owner/name` holds, by project root, and whether the list was cut.
    `taken`: the stack names already used in the target space. Synchronous filesystem work: run it
    off the event loop."""
    repo = _Repo(clone, owner=owner, name=name, host=host, max_tf_files=max_tf_files)
    names = set(taken)
    out: list[DetectedStack] = []
    for path, folder in sorted(repo.folders.items()):
        backend = _BACKEND.search(folder.hcl)
        if backend is None or not _TERRAFORM.search(folder.hcl):
            continue
        if len(out) == MAX_STACKS:
            return out, True
        kind = backend.group(1)
        attributes = set(_ATTRIBUTE.findall(_block(folder.hcl, backend.end())))
        partial = not attributes or _STATE_KEY.get(kind, next(iter(attributes))) not in attributes
        environments, warnings = _environments(*repo.settings_files(path), partial)
        tool, version, known = repo.tool(folder)
        if not known:
            warnings.append(
                "No version file says which tool writes this state: check OpenTofu or Terraform "
                "before the first apply."
            )
        local, remote = repo.modules(folder)
        root = repo.rel(path)
        out.append(
            DetectedStack(
                name=_unique(_stack_name(root, name), names),
                project_root=root,
                backend=kind,
                tool=tool,
                tool_version=version,
                environments=environments,
                trigger_paths=_trigger_paths(local),
                module_repos=remote[:MAX_MODULE_REPOS],
                warnings=warnings,
            )
        )
    return out, False


# What an environment's name says of its tier, when the catalog has no tier of that very name.
_TIER_WORDS = (
    frozenset({"prod", "production", "prd", "live"}),
    frozenset({"staging", "stage", "stg", "preprod", "preproduction", "uat"}),
    frozenset({"dev", "development", "sandbox"}),
    frozenset({"test", "testing", "qa"}),
)


def guess_tier(env_name: str, tiers: list[str]) -> str | None:
    """The tier of the catalog an environment's name points to, or None: a person then chooses —
    a tier decides who may apply, so it is never a default."""
    words = set(env_name.split("-"))
    exact = [t for t in tiers if t == env_name or t in words]
    if exact:
        return exact[0] if len(exact) == 1 else None
    close = [t for t in tiers for group in _TIER_WORDS if t in group and words & group]
    return close[0] if len(close) == 1 else None
