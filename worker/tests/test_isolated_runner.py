"""The `isolated` runner (SPECS §7.4): every command as a fresh unprivileged uid, for a host without
a Docker daemon.

The decision tests need no privilege: the uid range and lease, the capability check, what each
command is handed and what is taken back (chown calls recorded), its env, the sweep's order. The
integration tests run real commands as other uids and are skipped unless the tests run as root on
Linux (e.g. `docker run --rm -v "$PWD":/src -w /src python:3.13-slim …`)."""

from __future__ import annotations

import os
import platform
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

from agent import isolation, main
from agent.config import Settings
from agent.isolated_runner import IsolatedRunner
from agent.isolation import (
    UidPool,
    chown_tree,
    command_env,
    grant,
    missing_capabilities,
    parse_uid_range,
    pids_of,
    popen_args,
    privilege_problem,
    process_uids,
    reclaim,
    remove_owned,
)
from agent.runner import _stream_proc
from agent.workspace import Workspace

ROOT_ON_LINUX = platform.system() == "Linux" and os.geteuid() == 0
needs_root = pytest.mark.skipif(not ROOT_ON_LINUX, reason="needs root on Linux")

# CapEff of root in a default container, and the same without CAP_SETUID (bit 7).
_ALL_CAPS = "00000000a80425fb"
_NO_SETUID = f"{int(_ALL_CAPS, 16) & ~(1 << 7):016x}"


# --- the uid range and the agent's privileges ---


def test_uid_range_defaults_and_parses() -> None:
    assert parse_uid_range("") == (20000, 29999)
    assert parse_uid_range(" 40000-40009 ") == (40000, 40009)


@pytest.mark.parametrize("value", ["20000", "a-b", "500-600", "30000-20000", "60000-70000"])
def test_bad_uid_ranges_are_refused(value: str) -> None:
    with pytest.raises(ValueError, match="STACKD_ISOLATED_UID_RANGE"):
        parse_uid_range(value)


def test_settings_load_the_isolated_runner(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STACKD_RUNNER", "isolated")
    monkeypatch.setenv("STACKD_ISOLATED_UID_RANGE", "30000-30099")
    settings = Settings.from_env()
    assert settings.runner == "isolated" and settings.isolated_uid_range == (30000, 30099)


def test_a_range_smaller_than_the_concurrency_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STACKD_RUNNER", "isolated")
    monkeypatch.setenv("STACKD_ISOLATED_UID_RANGE", "30000-30001")
    monkeypatch.setenv("STACKD_MAX_CONCURRENT_JOBS", "3")
    with pytest.raises(ValueError, match="fewer uids"):
        Settings.from_env()


def test_the_isolated_runner_declares_the_binaries_on_path(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("agent.config.probe_local", lambda: {"opentofu": ["1.12.2"]})
    monkeypatch.setenv("STACKD_RUNNER", "isolated")
    assert Settings.from_env().available_tools() == {"opentofu": ["1.12.2"]}


def test_missing_capabilities_reads_the_effective_set() -> None:
    assert missing_capabilities(f"Name:\tpython\nCapEff:\t{_ALL_CAPS}\n") == []
    assert missing_capabilities(f"CapEff:\t{_NO_SETUID}\n") == ["CAP_SETUID"]
    assert missing_capabilities("Name:\tpython\n") == list(isolation.REQUIRED_CAPABILITIES)


def test_privilege_problem(tmp_path: Path) -> None:
    status = tmp_path / "status"
    status.write_text(f"CapEff:\t{_ALL_CAPS}\n")
    assert (
        privilege_problem((20000, 29999), system="Linux", proc_status=status, agent_uid=0) is None
    )
    assert "Linux" in (privilege_problem((20000, 29999), system="Darwin") or "")
    in_range = privilege_problem((0, 10), system="Linux", proc_status=status, agent_uid=5)
    assert in_range and "own uid" in in_range
    status.write_text(f"CapEff:\t{_NO_SETUID}\n")
    lacking = privilege_problem((20000, 29999), system="Linux", proc_status=status, agent_uid=0)
    assert lacking and "CAP_SETUID" in lacking and "root" in lacking


def test_an_agent_without_the_privileges_refuses_to_start(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("STACKD_RUNNER", "isolated")
    monkeypatch.setenv("STACKD_POOL_TOKEN", "pool")
    monkeypatch.setattr(isolation, "privilege_problem", lambda _range: "the agent lacks CAP_KILL")
    monkeypatch.setattr(main, "_reap_orphans", lambda _s: pytest.fail("must not get that far"))
    with pytest.raises(SystemExit, match="STACKD_RUNNER=isolated: the agent lacks CAP_KILL"):
        main.run()


# --- uid leases ---


def test_uids_are_leased_round_robin_never_twice_at_once() -> None:
    pool = UidPool(100, 102)
    a, b = pool.acquire(), pool.acquire()
    assert (a, b) == (100, 101)
    pool.release(a)
    assert pool.acquire() == 102  # the freed uid comes back as late as possible
    assert pool.acquire() == 100
    with pytest.raises(RuntimeError, match="no free uid"):
        pool.acquire()


def test_one_pool_per_range_shared_by_the_jobs() -> None:
    assert isolation.uid_pool((40100, 40199)) is isolation.uid_pool((40100, 40199))


# --- finding and removing what a uid left ---


def test_process_uids_skips_zombies() -> None:
    live = "Name:\tsleep\nState:\tS (sleeping)\nUid:\t20001\t20001\t20001\t20001\n"
    assert process_uids(live) == {20001}
    assert process_uids("Name:\tx\nState:\tZ (zombie)\nUid:\t20001\t20001\t20001\t20001\n") == set()
    setuid = "State:\tR (running)\nUid:\t20001\t0\t0\t0\n"
    assert process_uids(setuid) == {20001, 0}


def test_pids_of_scans_proc(tmp_path: Path) -> None:
    for pid, uid, state in ((10, 20001, "S"), (11, 20002, "S"), (12, 20001, "Z")):
        (tmp_path / str(pid)).mkdir()
        (tmp_path / str(pid) / "status").write_text(
            f"State:\t{state}\nUid:\t{uid}\t{uid}\t{uid}\t0\n"
        )
    (tmp_path / "self").mkdir()
    (tmp_path / "13").mkdir()  # gone meanwhile: no status
    assert pids_of(20001, tmp_path) == [10]


def test_kill_uid_kills_what_proc_still_lists(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "10").mkdir()
    (tmp_path / "10" / "status").write_text("State:\tS\nUid:\t20001\t20001\t20001\t20001\n")
    killed: list[int] = []

    def no_sweep(*_a: object, **_k: object) -> None:
        raise PermissionError("the interpreter is not executable by that uid")

    def kill(pid: int, sig: int) -> None:
        killed.append(pid)
        shutil.rmtree(tmp_path / str(pid))

    monkeypatch.setattr(isolation.subprocess, "run", no_sweep)
    monkeypatch.setattr(isolation.os, "kill", kill)
    monkeypatch.setattr(isolation.time, "sleep", lambda _s: None)
    isolation.kill_uid(20001, tmp_path)
    assert killed == [10]

    (tmp_path / "11").mkdir()
    (tmp_path / "11" / "status").write_text("State:\tS\nUid:\t20001\t20001\t20001\t20001\n")
    monkeypatch.setattr(isolation.os, "kill", lambda pid, sig: None)  # never dies
    with pytest.raises(RuntimeError, match="survived SIGKILL"):
        isolation.kill_uid(20001, tmp_path)


def test_remove_owned_takes_the_uids_entries_only(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.write_text("keep")
    shared = tmp_path / "shared"
    shared.mkdir()
    (shared / "file").write_text("x")
    (shared / "dir").mkdir()
    (shared / "dir" / "nested").write_text("x")
    (shared / "link").symlink_to(outside)
    assert remove_owned(os.getuid() + 1, [shared]) == 0  # someone else's: untouched
    assert remove_owned(os.getuid(), [shared, tmp_path / "missing"]) == 3
    assert list(shared.iterdir()) == [] and outside.read_text() == "keep"  # link, not its target


# --- what a command is handed, and what is taken back ---


@pytest.fixture
def chowns(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, int]]:
    """Every chown (path, uid), recorded instead of made."""
    calls: list[tuple[str, int]] = []
    monkeypatch.setattr(os, "chown", lambda path, uid, gid, **_: calls.append((str(path), uid)))
    return calls


def _workspace(tmp_path: Path) -> Path:
    ws = tmp_path.resolve() / "job"
    (ws / "repo" / "infra").mkdir(parents=True)
    (ws / "repo" / "infra" / "main.tf").write_text("")
    (ws / "oidc_token").write_text("tok")
    return ws.resolve()


def _rel(calls: list[tuple[str, int]], base: Path) -> set[tuple[str, int]]:
    return {(os.path.relpath(p, base), uid) for p, uid in calls}


def test_tofu_and_platform_hooks_get_the_workspace(
    tmp_path: Path, chowns: list[tuple[str, int]]
) -> None:
    ws = _workspace(tmp_path)
    grant(ws, 20001, 20001, repo_only=False, cache=None)
    assert stat.S_IMODE(ws.stat().st_mode) == 0o700
    assert stat.S_IMODE((ws / "repo").stat().st_mode) == 0o700
    assert _rel(chowns, ws) == {
        (".", 20001),
        ("repo", 20001),
        ("repo/infra", 20001),
        ("repo/infra/main.tf", 20001),
        ("oidc_token", 20001),  # the secret files there right now: this uid's alone (0600)
    }


def test_a_repo_hook_gets_the_checkout_only(tmp_path: Path, chowns: list[tuple[str, int]]) -> None:
    ws = _workspace(tmp_path)
    grant(ws, 20002, 20002, repo_only=True, cache=None)
    assert stat.S_IMODE(ws.stat().st_mode) == 0o711  # traverse only: no listing, no secret file
    assert _rel(chowns, ws) == {
        ("repo", 20002),
        ("repo/infra", 20002),
        ("repo/infra/main.tf", 20002),
    }


def test_init_gets_the_plugin_cache(tmp_path: Path, chowns: list[tuple[str, int]]) -> None:
    ws = _workspace(tmp_path)
    cache = (tmp_path / "cache" / "providers").resolve()
    (cache / "registry.opentofu.org").mkdir(parents=True)
    grant(ws, 20003, 20003, repo_only=False, cache=cache)
    assert {(str(cache), 20003), (str(cache / "registry.opentofu.org"), 20003)} <= set(chowns)


def test_the_chown_walk_follows_no_link_and_skips_hard_links(
    tmp_path: Path, chowns: list[tuple[str, int]]
) -> None:
    tmp_path = tmp_path.resolve()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret").write_text("x")
    top = tmp_path / "top"
    top.mkdir()
    (top / "to-outside").symlink_to(outside)
    os.link(outside / "secret", top / "hardlink")
    link_top = tmp_path / "link-top"
    link_top.symlink_to(outside)

    chown_tree(link_top, 20004, 20004)
    assert chowns == []  # a top that is a link is left alone
    chown_tree(top, 20004, 20004)
    # The link itself, never its target; the hard link to a file outside is skipped.
    assert _rel(chowns, tmp_path) == {("top", 20004), ("top/to-outside", 20004)}


def test_reclaim_takes_everything_back_and_drops_links_from_the_secret_area(
    tmp_path: Path, chowns: list[tuple[str, int]]
) -> None:
    ws = _workspace(tmp_path)
    (ws / "plan.tfplan").symlink_to("/etc/passwd")  # what a command could plant for the agent
    ws.chmod(0o711)
    reclaim(ws, None, (0, 0))
    assert not (ws / "plan.tfplan").is_symlink()
    assert stat.S_IMODE(ws.stat().st_mode) == 0o700
    assert {uid for _, uid in chowns} == {0}
    assert (".", 0) in _rel(chowns, ws) and ("repo/infra/main.tf", 0) in _rel(chowns, ws)


def test_a_command_runs_as_its_uid_with_its_own_home_and_tmp() -> None:
    env = command_env({"PATH": "/usr/bin", "HOME": "/root"}, Path("/w/h"), Path("/w/t"))
    assert env == {"PATH": "/usr/bin", "HOME": "/w/h", "TMPDIR": "/w/t"}
    assert popen_args(20005) == {"user": 20005, "group": 20005, "extra_groups": [], "umask": 0o022}


def test_repo_and_init_runners() -> None:
    pool = UidPool(20000, 20009)
    runner = IsolatedRunner(pool, Path("/ws"), plugin_cache=Path("/cache"))
    repo, init = runner.for_repo(), runner.for_init()
    assert runner.name == repo.name == init.name == "isolated"
    assert repo._repo_only and repo._plugin_cache is None
    assert init._cache_writable and init._plugin_cache == Path("/cache")
    assert not runner._cache_writable


# --- one command's lifecycle (primitives recorded: no privilege needed) ---


@pytest.fixture
def lifecycle(
    monkeypatch: pytest.MonkeyPatch, chowns: list[tuple[str, int]]
) -> Iterator[list[str]]:
    steps: list[str] = []
    mod = "agent.isolated_runner"
    monkeypatch.setattr(f"{mod}.kill_uid", lambda uid: steps.append(f"kill {uid}"))
    monkeypatch.setattr(
        f"{mod}.remove_owned", lambda uid, roots: steps.append(f"remove {uid}") or 0
    )
    monkeypatch.setattr(
        f"{mod}.grant",
        lambda ws, uid, gid, *, repo_only, cache: steps.append(f"grant {uid} {repo_only} {cache}"),
    )
    monkeypatch.setattr(f"{mod}.reclaim", lambda ws, cache, owner: steps.append(f"reclaim {cache}"))
    yield steps


def test_a_command_is_swept_before_and_after(tmp_path: Path, lifecycle: list[str]) -> None:
    ws = _workspace(tmp_path)
    pool = UidPool(20010, 20019)
    runner = IsolatedRunner(pool, ws, plugin_cache=tmp_path / "cache")
    with runner.for_init()._command(ws / "repo" / "infra", {"PATH": "/bin"}) as command:
        lifecycle.append("run")
        home, tmp = Path(command.env["HOME"]), Path(command.env["TMPDIR"])
        assert home.parent == tmp.parent == ws / ".cmd-20010"
        assert stat.S_IMODE(home.stat().st_mode) == stat.S_IMODE(tmp.stat().st_mode) == 0o700
        assert command.popen["user"] == command.popen["group"] == 20010
        command.reap()
    assert lifecycle == [
        "kill 20010",
        "remove 20010",  # nothing an earlier lease left
        f"grant 20010 False {tmp_path / 'cache'}",
        "run",
        "kill 20010",  # `reap`: once the command itself exited
        "kill 20010",
        f"reclaim {tmp_path / 'cache'}",
        "remove 20010",
    ]
    assert not (ws / ".cmd-20010").exists()
    assert pool.acquire() == 20011 and pool.acquire() == 20012  # 20010 freed, reused last


def test_a_uid_whose_sweep_failed_is_never_leased_again(
    tmp_path: Path, lifecycle: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    ws = _workspace(tmp_path)
    pool = UidPool(20020, 20021)
    runner = IsolatedRunner(pool, ws)

    def stubborn(uid: int) -> None:
        if lifecycle.count("run"):
            raise RuntimeError(f"processes of uid {uid} survived SIGKILL")

    monkeypatch.setattr("agent.isolated_runner.kill_uid", stubborn)
    with pytest.raises(RuntimeError, match="survived"):
        with runner._command(ws / "repo", {}):
            lifecycle.append("run")
    assert pool.acquire() == 20021
    with pytest.raises(RuntimeError, match="no free uid"):
        pool.acquire()


def test_a_command_that_swaps_its_working_dir_for_a_link_fails_the_job(
    tmp_path: Path, lifecycle: list[str]
) -> None:
    ws = _workspace(tmp_path)
    runner = IsolatedRunner(UidPool(20030, 20031), ws)
    cwd = ws / "repo" / "infra"
    with pytest.raises(RuntimeError, match="working path"):
        with runner._command(cwd, {}):
            shutil.rmtree(cwd)
            cwd.symlink_to(tmp_path)


def test_make_runner_builds_an_isolated_runner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("STACKD_RUNNER", "isolated")
    monkeypatch.setenv("STACKD_PLUGIN_CACHE_DIR", str(tmp_path / "cache"))
    settings = Settings.from_env()
    root = tmp_path / "ws"
    root.mkdir(mode=0o700)
    root.chmod(0o700)
    runner = main._make_runner(settings, {"job_id": "job"}, Workspace(str(root), "job"))
    assert isinstance(runner, IsolatedRunner)
    assert runner._plugin_cache == (tmp_path / "cache").resolve() / "providers"
    assert root.stat().st_mode & stat.S_IXOTH  # the commands reach their workspace by name


# --- real commands as other uids (root on Linux) ---


class _Streamer:
    def __init__(self) -> None:
        self.lines: list[str] = []

    def mask(self, line: str) -> str:
        return line

    def emit(self, phase: str, lines: list[str], section: str | None = None) -> None:
        self.lines.extend(lines)

    def flush(self, timeout: float | None = None) -> bool:
        return True


@pytest.fixture
def ws_root() -> Iterator[Path]:
    """A workspace root every uid can traverse to (pytest's tmp dirs are root's, 0700)."""
    root = Path(tempfile.mkdtemp(prefix="stackd-iso-", dir="/var/tmp"))
    root.chmod(0o755)
    yield root
    shutil.rmtree(root, ignore_errors=True)


def _real_runner(ws_root: Path, first: int = 41000) -> tuple[IsolatedRunner, Path]:
    ws = Workspace(str(ws_root), "job").path.resolve()
    (ws / "repo" / "infra").mkdir(parents=True)
    return IsolatedRunner(UidPool(first, first + 9), ws), ws / "repo" / "infra"


def _run(
    runner: IsolatedRunner, cwd: Path, script: str, timeout: int = 60
) -> tuple[int, list[str]]:
    streamer = _Streamer()
    rc = _stream_proc(
        ["sh", "-c", script],
        cwd,
        {"PATH": os.environ["PATH"]},
        phase="planning",
        section=None,
        streamer=streamer,  # type: ignore[arg-type]
        timeout=timeout,
        transform=lambda line: line,
        runner=runner,
    )
    return rc, streamer.lines


@needs_root
def test_each_command_runs_as_a_fresh_uid_with_private_home_and_tmp(ws_root: Path) -> None:
    runner, cwd = _real_runner(ws_root)
    script = 'id -u; id -g; id -G; echo "$HOME $TMPDIR"; stat -c %a:%u "$HOME" "$TMPDIR"; pwd'
    rc, lines = _run(runner, cwd, script)
    assert rc == 0, lines
    assert lines[0] == lines[1] == lines[2] == "41000"  # no supplementary group of the agent
    home, tmp = lines[3].split()
    assert lines[4:6] == ["700:41000", "700:41000"] and lines[6] == str(cwd)
    assert not Path(home).exists() and not Path(tmp).exists()
    rc, lines = _run(runner, cwd, "id -u")
    assert lines == ["41001"]


@needs_root
def test_the_next_command_reads_and_writes_what_the_last_left(ws_root: Path) -> None:
    runner, cwd = _real_runner(ws_root)
    assert _run(runner, cwd, "umask 077; mkdir .terraform; echo one > .terraform/state")[0] == 0
    assert (cwd / ".terraform" / "state").stat().st_uid == 0  # taken back between two commands
    rc, lines = _run(runner, cwd, "cat .terraform/state; echo two >> .terraform/state")
    assert rc == 0 and lines == ["one"], lines


@needs_root
def test_nothing_a_command_starts_outlives_it(ws_root: Path) -> None:
    runner, cwd = _real_runner(ws_root)
    rc, lines = _run(
        runner, cwd, "setsid sleep 300 & sleep 300 > /dev/null 2>&1 & echo started; id -u"
    )
    assert rc == 0 and lines[0] == "started"
    uid = int(lines[1])
    assert pids_of(uid) == []


@needs_root
def test_a_setsid_daemon_holding_the_output_does_not_stall_the_command(ws_root: Path) -> None:
    runner, cwd = _real_runner(ws_root)
    start = time.monotonic()
    rc, _ = _run(runner, cwd, "setsid sh -c 'sleep 300' & echo done")
    assert rc == 0 and time.monotonic() - start < 30
    out = runner.capture(["sh", "-c", "setsid sleep 300 & echo out; echo err >&2"], cwd, {})
    assert (out.returncode, out.stdout, out.stderr) == (0, "out\n", "err\n")


@needs_root
def test_the_agents_environment_and_memory_are_out_of_reach(
    ws_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("STACKD_POOL_TOKEN", "pool-secret")
    runner, cwd = _real_runner(ws_root)
    agent = os.getpid()
    rc, lines = _run(
        runner,
        cwd,
        f"cat /proc/{agent}/environ || echo no-env; head -c1 /proc/{agent}/mem || echo no-mem",
    )
    assert "pool-secret" not in "\n".join(lines)
    assert "no-env" in lines and "no-mem" in lines


@needs_root
def test_a_secret_file_is_the_commands_alone(ws_root: Path) -> None:
    runner, cwd = _real_runner(ws_root)
    ws = cwd.parent.parent
    token = ws / "oidc_token"
    token.write_text("the-token")
    token.chmod(0o600)
    rc, lines = _run(runner, cwd, f"cat {token}")
    assert rc == 0 and lines == ["the-token"]
    rc, lines = _run(runner.for_repo(), cwd, f"cat {token} || echo refused; ls {ws} || echo no-ls")
    assert "the-token" not in lines and "refused" in lines and "no-ls" in lines
    assert token.stat().st_uid == 0


@needs_root
def test_what_a_command_leaves_in_tmp_is_removed(ws_root: Path) -> None:
    runner, cwd = _real_runner(ws_root)
    rc, lines = _run(runner, cwd, "echo leaked > /tmp/stackd-leak-$$; echo /tmp/stackd-leak-$$")
    assert rc == 0 and not Path(lines[0]).exists()


@needs_root
def test_a_command_past_its_timeout_is_killed(ws_root: Path) -> None:
    runner, cwd = _real_runner(ws_root)
    rc, lines = _run(runner, cwd, "setsid sleep 300 & sleep 300", timeout=1)
    assert rc == 124 and any("timed out" in line for line in lines)


@needs_root
def test_another_uid_cannot_reach_the_checkout_while_a_command_runs(ws_root: Path) -> None:
    runner, cwd = _real_runner(ws_root)
    (cwd / "main.tf").write_text("x")
    for hook in (runner, runner.for_repo()):  # the workspace 0700, or traverse-only 0711
        job = threading.Thread(target=_run, args=(hook, cwd, "sleep 2"))
        job.start()
        time.sleep(1)
        other = subprocess.run(
            ["cat", str(cwd / "main.tf")],
            user=42000,
            group=42000,
            extra_groups=[],
            capture_output=True,
        )
        job.join()
        assert other.returncode != 0 and b"Permission denied" in other.stderr


@pytest.mark.skipif(platform.system() != "Linux", reason="Linux only")
def test_no_new_privs_is_set_for_the_agent_and_its_commands() -> None:
    code = (
        "import subprocess; from agent.isolation import set_no_new_privs; set_no_new_privs(); "
        "print(subprocess.run(['grep', 'NoNewPrivs', '/proc/self/status'], "
        "capture_output=True, text=True).stdout)"
    )
    out = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, cwd=Path(__file__).parents[1]
    )
    assert out.stdout.split() == ["NoNewPrivs:", "1"], out.stderr
