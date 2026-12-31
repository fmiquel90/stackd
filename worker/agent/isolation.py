"""What the `isolated` runner (SPECS §7.4, agent.isolated_runner) is made of. For a host without a
Docker daemon (ECS Fargate, Lambda MicroVMs), every command of a job — each tofu subcommand and
every hook — runs as a **fresh unprivileged uid**.

Per command, the agent (root, or holding the capabilities below):

1. leases a uid from `STACKD_ISOLATED_UID_RANGE` (its gid is the same number) and makes sure
   nothing of it is left — no process, no file in the shared temporary directories;
2. hands it what the command may use: the checkout always; for tofu and platform hooks the whole
   job workspace (the secret files present at that moment included — the OIDC token and AWS
   config files, the deploy key during `init`, the tfvars), for `init` the provider plugin cache;
   repo hooks get the checkout only (the workspace is traverse-only for them);
3. runs it in its own session with a per-command HOME and TMPDIR (0700, that uid's), and no entry
   in /etc/passwd;
4. once it has exited, kills every process of that uid (a `setsid` daemon included), takes the
   workspace (and cache) back, removes the scratch dirs and whatever the uid left in /tmp,
   /var/tmp, /dev/shm, then frees the uid.

Workspace strategy: ownership, not a shared group. One `chown` walk hands the workspace to the
command's uid, another takes it back: a file a command leaves with whatever mode (tofu sets its
own) is the next command's to read and write, and between two commands everything belongs to the
agent — so a recycled uid finds nothing of its earlier lease. A group would need every program to
keep group bits (tofu writes 0644 and 0600 files) and would let any command of the job reach the
secret files of another.

The agent's environment and memory are another uid's: `/proc/<agent>/environ` and `mem` are out
of reach. What a command still shares with the agent: the kernel, the network namespace (the
task's metadata endpoint included), and the `/proc` listing (command lines, not environments).
"""

from __future__ import annotations

import ctypes
import os
import platform
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any

DEFAULT_UID_RANGE = (20000, 29999)
# The world-writable directories every uid shares: what a command leaves there is removed after it.
SHARED_TMP_DIRS = (Path("/tmp"), Path("/var/tmp"), Path("/dev/shm"))
# What the agent needs (capability bit numbers, linux/capability.h): hand files to another uid and
# take them back, run a command as it, and kill what it leaves.
REQUIRED_CAPABILITIES = {
    "CAP_CHOWN": 0,
    "CAP_DAC_OVERRIDE": 1,
    "CAP_FOWNER": 3,  # removing what a command left in a sticky /tmp
    "CAP_KILL": 5,
    "CAP_SETGID": 6,
    "CAP_SETUID": 7,
}
# Uids no lease may take: a system account's processes would be killed with the command's.
_RESERVED_UIDS = frozenset({65534, 65535})
_PR_SET_NO_NEW_PRIVS = 38
# Run as the command's uid: kill(-1) reaches every process of that uid and only those, in one sweep
# under the kernel's task-list lock — a process forking in a loop can't outrun it.
_KILLER = "import os, signal; os.kill(-1, signal.SIGKILL)"
_KILL_ROUNDS = 50


def parse_uid_range(value: str) -> tuple[int, int]:
    """`STACKD_ISOLATED_UID_RANGE`: `first-last`, inclusive. Unset or empty: 20000-29999."""
    if not value.strip():
        return DEFAULT_UID_RANGE
    first_s, sep, last_s = value.strip().partition("-")
    try:
        first, last = int(first_s), int(last_s)
    except ValueError:
        first = last = -1
    if not sep or first < 1000 or last < first or last >= 2**31 - 1:
        raise ValueError(
            "STACKD_ISOLATED_UID_RANGE must be `first-last` with 1000 <= first <= last < 2^31-1, "
            f"got {value!r}"
        )
    if any(first <= uid <= last for uid in _RESERVED_UIDS):
        raise ValueError(f"STACKD_ISOLATED_UID_RANGE must not include nobody (65534): {value!r}")
    return first, last


def missing_capabilities(proc_status: str) -> list[str]:
    """The required capabilities absent from the effective set in a `/proc/<pid>/status` text."""
    for line in proc_status.splitlines():
        if line.startswith("CapEff:"):
            effective = int(line.split()[1], 16)
            return [name for name, bit in REQUIRED_CAPABILITIES.items() if not effective >> bit & 1]
    return list(REQUIRED_CAPABILITIES)


def privilege_problem(
    uid_range: tuple[int, int],
    *,
    system: str | None = None,
    proc_status: Path = Path("/proc/self/status"),
    agent_uid: int | None = None,
) -> str | None:
    """Why this agent can't run the `isolated` runner, or None."""
    if (system or platform.system()) != "Linux":
        return "it needs Linux (per-uid process control through /proc)"
    missing = missing_capabilities(proc_status.read_text())
    if missing:
        return f"the agent lacks {', '.join(missing)}: run it as root (or grant those capabilities)"
    uid = os.getuid() if agent_uid is None else agent_uid
    if uid_range[0] <= uid <= uid_range[1]:
        return f"the agent's own uid {uid} is in STACKD_ISOLATED_UID_RANGE"
    return None


def set_no_new_privs() -> None:
    """No process of the agent's — a command included — gains privileges through exec (a setuid
    binary, file capabilities): a command can't change its uid, so killing its uid reaches all it
    started. Per thread, inherited: called before the agent starts any thread."""
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(_PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl(PR_SET_NO_NEW_PRIVS) failed")


class UidPool:
    """The agent's uids (one range per agent of a host: a lease's sweep kills whatever runs as it).
    Round-robin, so a uid is reused as late as possible; never two commands at once."""

    def __init__(self, first: int, last: int) -> None:
        self._first, self._last = first, last
        self._next = first
        self._leased: set[int] = set()
        self._lock = threading.Lock()

    def acquire(self) -> int:
        with self._lock:
            for _ in range(self._last - self._first + 1):
                uid = self._next
                self._next = self._first if uid == self._last else uid + 1
                if uid not in self._leased:
                    self._leased.add(uid)
                    return uid
        raise RuntimeError("no free uid left in STACKD_ISOLATED_UID_RANGE")

    def release(self, uid: int) -> None:
        with self._lock:
            self._leased.discard(uid)


_POOLS: dict[tuple[int, int], UidPool] = {}
_POOLS_LOCK = threading.Lock()


def uid_pool(uid_range: tuple[int, int]) -> UidPool:
    """The agent's pool for its range, shared by its concurrent jobs."""
    with _POOLS_LOCK:
        return _POOLS.setdefault(uid_range, UidPool(*uid_range))


def process_uids(proc_status: str) -> set[int]:
    """Real, effective, saved and filesystem uids of a live process (`/proc/<pid>/status`); empty
    for a zombie, which runs nothing and holds nothing but its pid."""
    uids: set[int] = set()
    for line in proc_status.splitlines():
        if line.startswith("State:") and line.split()[1:2] == ["Z"]:
            return set()
        if line.startswith("Uid:"):
            uids = {int(u) for u in line.split()[1:]}
    return uids


def pids_of(uid: int, proc: Path = Path("/proc")) -> list[int]:
    pids = []
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            status = (entry / "status").read_text()
        except OSError:
            continue  # gone meanwhile
        if uid in process_uids(status):
            pids.append(int(entry.name))
    return pids


def kill_uid(uid: int, proc: Path = Path("/proc")) -> None:
    """Kill every process of `uid`: one atomic sweep from a process running as it, then whatever
    `/proc` still lists (SIGKILL from the agent) until nothing is left. The sweep needs the
    agent's interpreter executable by that uid; without it, the `/proc` rounds do the work."""
    try:
        subprocess.run(
            [sys.executable, "-I", "-S", "-c", _KILLER],
            user=uid,
            group=uid,
            extra_groups=[],
            env={},
            cwd="/",
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        pass
    for _ in range(_KILL_ROUNDS):
        pids = pids_of(uid, proc)
        if not pids:
            return
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.02)
    raise RuntimeError(f"processes of uid {uid} survived SIGKILL")


def remove_owned(uid: int, roots: Iterable[Path] = SHARED_TMP_DIRS) -> int:
    """Remove what `uid` owns under the shared world-writable `roots`. It can only have created
    entries where it could write: its own directories (removed whole) and world-writable ones
    (searched); every other directory is skipped — the workspace root, say. Symlinks are never
    followed. Returns how many entries went."""
    removed = 0
    for root in roots:
        try:
            entries = list(os.scandir(root))
        except OSError:
            continue
        for entry in entries:
            try:
                st = entry.stat(follow_symlinks=False)
                if st.st_uid == uid:
                    if stat.S_ISDIR(st.st_mode):
                        shutil.rmtree(entry.path)
                    else:
                        os.unlink(entry.path)
                    removed += 1
                elif stat.S_ISDIR(st.st_mode) and st.st_mode & stat.S_IWOTH:
                    removed += remove_owned(uid, [Path(entry.path)])
            except FileNotFoundError:
                continue
    return removed


def chown_tree(top: Path, uid: int, gid: int) -> None:
    """Give `top` and everything under it to uid:gid. Never through a symlink — a top that is one
    is left alone, a link inside is changed itself, not its target — and never a file with other
    hard links: one a command made to a file outside would hand that file over. Only called while
    no process of a command's uid is alive: nothing changes the tree during the walk."""
    try:
        if not stat.S_ISDIR(os.lstat(top).st_mode):
            return
    except FileNotFoundError:
        return
    os.chown(top, uid, gid, follow_symlinks=False)
    for dirpath, dirnames, filenames in os.walk(top, followlinks=False):
        for name in (*dirnames, *filenames):
            path = os.path.join(dirpath, name)
            try:
                st = os.lstat(path)
            except FileNotFoundError:
                continue
            if stat.S_ISDIR(st.st_mode) or st.st_nlink == 1:
                os.chown(path, uid, gid, follow_symlinks=False)


def grant(workspace: Path, uid: int, gid: int, *, repo_only: bool, cache: Path | None) -> None:
    """Hand a command what it may use. tofu and platform hooks: the whole workspace — the checkout
    and the secret files present right now (written 0600 by the agent, so readable by this uid
    only). A repo hook: the checkout only, the workspace being traverse-only (0711, the agent's).
    `init`: the plugin cache too. The checkout itself is 0700: no other uid (another job's
    command) reaches into it. Modes are set while the agent owns the directory."""
    repo = workspace / "repo"
    os.chmod(workspace, 0o711 if repo_only else 0o700)
    if os.path.isdir(repo) and not os.path.islink(repo):
        os.chmod(repo, 0o700)
    chown_tree(repo if repo_only else workspace, uid, gid)
    if cache is not None:
        chown_tree(cache, uid, gid)


def reclaim(workspace: Path, cache: Path | None, owner: tuple[int, int]) -> None:
    """Take the workspace (and cache) back once every process of the command's uid is dead. A
    symlink the command left in the secret area is removed: the agent reads files there (the
    saved plan) and nothing of its own is a link."""
    chown_tree(workspace, *owner)
    for entry in os.scandir(workspace):
        if entry.is_symlink():
            os.unlink(entry.path)
    os.chmod(workspace, 0o700)
    if cache is not None:
        chown_tree(cache, *owner)


def command_env(env: dict[str, str], home: Path, tmp: Path) -> dict[str, str]:
    return {**env, "HOME": str(home), "TMPDIR": str(tmp)}


def popen_args(uid: int) -> dict[str, Any]:
    """What `subprocess.Popen` adds for a command: its uid and gid (the same number), no
    supplementary group (the agent's are root's), and a umask that keeps the plugin cache readable
    by the other commands."""
    return {"user": uid, "group": uid, "extra_groups": [], "umask": 0o022}


def open_workspace_root(root: Path) -> None:
    """The commands reach their job's workspace by name: the root must be traversable by others."""
    mode = os.stat(root).st_mode
    if not mode & stat.S_IXOTH:
        os.chmod(root, stat.S_IMODE(mode) | stat.S_IXOTH)
