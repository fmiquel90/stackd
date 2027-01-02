"""A stack without a dependency lock file still uses the worker's plugin cache (SPECS §7.4): `init`
gets the versions the worker resolved less than a day ago, never a version the configuration would
not have got, with checksums that never come from a job."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

import agent.main as main
from agent.known_providers import Locked, parse_lock, render_lock
from agent.runner import LOCAL
from agent.workspace import LOCK_FILE, Workspace

AWS = "registry.opentofu.org/hashicorp/aws"


def _key(version: str) -> tuple[int, ...]:
    return tuple(map(int, version.split(".")))


class Tofu:
    """`init` as both tools do it: a locked version is kept or refused, never replaced; the lock
    file is only written again when its list of providers changes. Constraints are `<major>` or
    `<major>.<minor>` prefixes; a configuration is one `address constraint` per line."""

    def __init__(self) -> None:
        self.published = {AWS: ["5.9.0", "6.56.1", "6.75.0"]}
        self.installed: list[tuple[str, str]] = []  # from the registry, not the cache
        self.runs: list[dict[str, str]] = []
        self.output: list[str] = []  # of the next `init`, which then fails
        self.mirror: str | None = None  # the version a local mirror gives

    def run(self, cmd: list[str], cwd: Path, env: dict[str, str], **kw: Any) -> int:
        self.runs.append(env)
        if self.output:
            for line in self.output:
                kw["tail"].add(line)
            self.output = []
            return 1
        config = (cwd / "main.tf").read_text()
        if "required_providers" in config:  # the agent's own, for one package
            source, version = (line.split('"')[1] for line in config.splitlines() if '"' in line)
            needs = {source: version}
        else:
            needs = dict(line.split(" ", 1) for line in config.splitlines())
        lock = cwd / LOCK_FILE
        before = parse_lock(lock.read_text()) if lock.exists() else {}
        after: dict[str, Locked] = {}
        for address, wanted in needs.items():
            fits = [v for v in self.published.get(address, []) if f"{v}.".startswith(f"{wanted}.")]
            if address in before:
                if before[address].version not in fits:
                    return 1
                after[address] = before[address]
            elif self.mirror:
                after[address] = Locked(self.mirror, wanted, ("h1:mirror",))
            elif not fits:
                return 1
            else:
                version = max(fits, key=_key)
                self.installed.append((address, version))
                hashes = (f"h1:{version.replace('.', '')}", "zh:abc")
                after[address] = Locked(version, wanted, hashes)
        if before.keys() != after.keys():
            kept = {a: Locked(p.version, needs[a], p.hashes) for a, p in after.items()}
            unused = render_lock({}).decode()
            lock.write_text(render_lock(kept).decode().replace(unused, ""))
        return 0


class Logs:
    def __init__(self) -> None:
        self.lines: list[str] = []

    def emit(self, phase: str, lines: list[str], section: str | None = None) -> None:
        self.lines += lines

    def mask(self, line: str) -> str:
        return line


class Worker:
    def __init__(self, tmp_path: Path) -> None:
        self.root, self.tofu, self.now, self.count = tmp_path, Tofu(), 1_000_000.0, 0
        self.logs = Logs()

    def init(
        self, stack: str, wants: str, *, files: dict[str, str] | None = None, **job: Any
    ) -> str | None:
        """One job's `init`; the version of the provider it got, None when it failed."""
        self.count += 1
        self.logs = Logs()
        ws = Workspace(str(self.root / "ws"), f"job-{self.count}")
        cwd = ws.path / "repo"
        for name, content in {"main.tf": f"{AWS} {wants}", **(files or {})}.items():
            (cwd / name).parent.mkdir(parents=True, exist_ok=True)
            (cwd / name).write_text(content)
        payload = {
            "job_id": f"job-{self.count}",
            "environment": {"repo_url": "file:///repo", "project_root": stack},
            "unreviewed_code": False,
            **job,
        }
        rc = main._init(
            ws, cwd, payload, "tofu", {}, phase="planning", streamer=self.logs, runner=LOCAL
        )  # type: ignore[arg-type]
        assert not (ws.path / ".scratch").exists()
        return parse_lock((cwd / LOCK_FILE).read_text())[AWS].version if rc == 0 else None

    def known(self) -> dict[str, Any]:
        path = self.root / "cache" / "known-providers.json"
        found: dict[str, Any] = json.loads(path.read_text()) if path.exists() else {}
        return found


@pytest.fixture
def worker(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Worker:
    w = Worker(tmp_path)
    monkeypatch.setenv("STACKD_PLUGIN_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setattr(main, "run_command", w.tofu.run)
    monkeypatch.setattr(main.time, "time", lambda: w.now)
    return w


def test_the_second_init_installs_nothing(worker: Worker) -> None:
    assert worker.init("network", "6") == "6.75.0"
    # Once for the job, once for its checksums, from a configuration of the agent's own.
    assert worker.tofu.installed == [(AWS, "6.75.0")] * 2
    worker.tofu.installed.clear()
    assert worker.init("network", "6") == "6.75.0"
    assert worker.init("another stack", "6") == "6.75.0"
    assert worker.tofu.installed == []


def test_a_stack_never_gets_the_version_of_anothers_constraints(worker: Worker) -> None:
    # 6.56.1 fits `6`, and the tool would keep it; this configuration would have got 6.75.0.
    assert worker.init("pinned", "6.56") == "6.56.1"
    assert worker.init("network", "6") == "6.75.0"
    assert any("init again" in line for line in worker.logs.lines)
    # Both are known from now on, each for its own constraints.
    worker.tofu.installed.clear()
    assert worker.init("pinned", "6.56") == "6.56.1"
    assert worker.init("network", "6") == "6.75.0"
    assert worker.tofu.installed == []
    # The constraints of a stack change: to known ones, to a version the tool refuses.
    assert worker.init("pinned", "6") == "6.75.0"
    assert worker.init("network", "5") == "5.9.0"


def test_a_new_version_is_used_within_a_day(worker: Worker) -> None:
    worker.init("network", "6")
    worker.init("app", "6")
    worker.tofu.published[AWS].append("6.76.0")
    worker.now += 23 * 3600
    assert worker.init("network", "6") == "6.75.0"
    worker.now += 2 * 3600  # using a version does not make it younger
    assert worker.init("network", "6") == "6.76.0"
    worker.tofu.installed.clear()
    assert worker.init("app", "6") == "6.76.0"  # asked once for every stack
    assert worker.tofu.installed == []


@pytest.mark.parametrize("flag", [{"unreviewed_code": True}, {"unreviewed_code": None}])
def test_nothing_is_learnt_from_unreviewed_code(worker: Worker, flag: dict[str, Any]) -> None:
    # None: an API that does not say.
    worker.init("network", "6", **flag)
    assert worker.known() == {}
    worker.init("network", "6")
    worker.tofu.installed.clear()
    assert worker.init("network", "6", **flag) == "6.75.0"  # it may use what is known
    assert worker.tofu.installed == []


def test_a_package_the_checkout_brings_is_not_learnt(worker: Worker) -> None:
    worker.init("network", "6")
    before = worker.known()["resolved"]
    worker.now += 25 * 3600
    worker.tofu.mirror = "6.56.1"
    assert worker.init("network", "6") == "6.56.1"
    assert worker.known()["resolved"] == before


def test_a_package_the_registry_does_not_give_is_asked_once_a_day(worker: Worker) -> None:
    def private(cmd: list[str], cwd: Path, env: dict[str, str], **kw: Any) -> int:
        own = "required_providers" in (cwd / "main.tf").read_text()
        return worker.tofu.run(cmd, cwd, env, **kw) if not own else asked.append(1) or 1

    asked: list[int] = []
    main.run_command = private  # type: ignore[assignment]  # put back by the fixture
    for _ in range(2):
        assert worker.init("network", "6") == "6.75.0"
    assert asked == [1] and worker.known()["resolved"] == {}


@pytest.mark.parametrize(
    "case",
    [
        {"files": {LOCK_FILE: render_lock({AWS: Locked("6.56.1", "6", ("zh:own",))}).decode()}},
        {"files": {"terraform.d/plugins/x": ""}},
        {"env": {"TF_CLI_ARGS_init": "-upgrade"}},
        {"sensitive_env": {"TF_CLI_CONFIG_FILE": "./rc"}},
    ],
)
def test_a_stack_with_its_own_way_keeps_it(worker: Worker, case: dict[str, Any]) -> None:
    worker.init("network", "6")
    known = worker.known()
    assert worker.init("network", "6", **case) == ("6.56.1" if LOCK_FILE in str(case) else "6.75.0")
    assert worker.logs.lines == [] and worker.known() == known


def test_the_checksums_are_asked_without_the_runs_variables(worker: Worker) -> None:
    worker.init("network", "6")
    job, own = worker.tofu.runs
    assert "TF_PLUGIN_CACHE_DIR" in own and not any(k.startswith("STACKD_") for k in own)


def test_an_unreadable_list_starts_again(worker: Worker) -> None:
    worker.init("network", "6")
    (worker.root / "cache" / "known-providers.json").write_text('{"packages": []')
    assert worker.init("network", "6") == "6.75.0"
    assert worker.known()["resolved"][AWS]["6"]["version"] == "6.75.0"


def test_a_damaged_package_is_installed_again(worker: Worker) -> None:
    damaged = worker.root / "cache" / "providers" / AWS / "6.75.0"
    other = worker.root / "cache" / "providers" / AWS / "5.9.0"
    for path in (damaged, other):
        (path / "linux_amd64").mkdir(parents=True)
    worker.tofu.output = [
        "╷",
        "│ Error: Failed to install provider",
        "│ ",
        "│ Error while installing hashicorp/aws",
        "│ v6.75.0: existing cached package at",
        "│ /cache/x does not match the content of the downloaded package",
    ]
    assert worker.init("network", "6") == "6.75.0"
    assert not damaged.exists() and other.exists()
    assert "damaged" in worker.logs.lines[0]


def test_a_failed_init_is_not_repeated_without_a_reason(worker: Worker) -> None:
    worker.tofu.output = ["Error: Failed to get existing workspaces"]
    assert worker.init("network", "6") is None
    assert len(worker.tofu.runs) == 1


def test_only_expected_values_are_read_from_a_lock_file() -> None:
    good = Locked("6.75.0", "~> 6.0, >= 5.1", ("h1:a+/=", "zh:b"))
    text = render_lock({AWS: good}).decode()
    assert parse_lock(text)[AWS] == good
    for bad in ('version = "1.0.0${x}"', 'version = "latest"'):
        assert AWS not in parse_lock(text.replace('version = "6.75.0"', bad))
    assert list(parse_lock(text.replace(AWS, "a/b/c\\d"))) == ["stackd.invalid/stackd/unused"]
