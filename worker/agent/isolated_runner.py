"""The `isolated` runner (SPECS §7.4): the `local` runner's code path, each command as a fresh
unprivileged uid of the agent's range — see agent.isolation for the contract."""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from agent.isolation import (
    SHARED_TMP_DIRS,
    UidPool,
    command_env,
    grant,
    kill_uid,
    popen_args,
    reclaim,
    remove_owned,
)
from agent.runner import _DEFAULT_TIMEOUT_SECONDS, LocalRunner, _Command


class IsolatedRunner(LocalRunner):
    """The `isolated` runner: the `local` runner's code path (process group, watchdog, cancel,
    streaming, masking), each command as a fresh uid of the agent's range (agent.isolation)."""

    name = "isolated"

    def __init__(
        self,
        uids: UidPool,
        workspace: Path,
        *,
        repo_only: bool = False,
        plugin_cache: Path | None = None,
        cache_writable: bool = False,
        tmp_dirs: tuple[Path, ...] = SHARED_TMP_DIRS,
    ) -> None:
        self._uids = uids
        self._workspace = workspace
        self._repo_only = repo_only
        self._plugin_cache = plugin_cache
        self._cache_writable = cache_writable
        self._tmp_dirs = tmp_dirs

    def for_repo(self) -> IsolatedRunner:
        """An untrusted repo hook: the checkout only, never the secret area nor the cache."""
        return IsolatedRunner(self._uids, self._workspace, repo_only=True, tmp_dirs=self._tmp_dirs)

    def for_init(self) -> IsolatedRunner:
        """`init`, the one command that installs providers: the plugin cache is its to write."""
        return IsolatedRunner(
            self._uids,
            self._workspace,
            plugin_cache=self._plugin_cache,
            cache_writable=True,
            tmp_dirs=self._tmp_dirs,
        )

    def _sweep(self, uid: int) -> None:
        kill_uid(uid)
        remove_owned(uid, self._tmp_dirs)

    @contextmanager
    def _command(self, cwd: Path, env: dict[str, str]) -> Iterator[_Command]:
        uid = self._uids.acquire()
        cache = self._plugin_cache if self._cache_writable else None
        scratch = self._workspace / f".cmd-{uid}"
        cwd_before = cwd.resolve()
        try:
            self._sweep(uid)  # a fresh uid: nothing an earlier lease (or agent) left
            grant(self._workspace, uid, uid, repo_only=self._repo_only, cache=cache)
            shutil.rmtree(scratch, ignore_errors=True)
            scratch.mkdir(mode=0o711)
            home, tmp = scratch / "home", scratch / "tmp"
            for d in (home, tmp):
                d.mkdir(mode=0o700)
                os.chown(d, uid, uid)
            yield _Command(command_env(env, home, tmp), popen_args(uid), reap=lambda: kill_uid(uid))
        finally:
            # Should any of this fail, the uid stays leased for the agent's lifetime: what it ran or
            # owns may still be there, and no later command may inherit it.
            kill_uid(uid)
            reclaim(self._workspace, cache, (os.getuid(), os.getgid()))
            shutil.rmtree(scratch, ignore_errors=True)
            remove_owned(uid, self._tmp_dirs)
            self._uids.release(uid)
        if cwd.resolve() != cwd_before:
            # The agent writes into the working directory (tfvars, plan.json): never through a
            # link a command swapped in for one of its directories.
            raise RuntimeError("a command replaced a directory of its working path with a link")

    def capture(
        self,
        cmd: list[str],
        cwd: Path,
        env: dict[str, str],
        *,
        timeout: int = _DEFAULT_TIMEOUT_SECONDS,
    ) -> subprocess.CompletedProcess[str]:
        """`LocalRunner.capture` as the command's uid: stdout and stderr apart. Once the command
        exits, its uid's processes are killed, so one holding the pipes can't stall the read."""
        with self._command(cwd, env) as command:
            proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                env=command.env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                start_new_session=True,
                **command.popen,
            )
            ender = threading.Thread(target=_reap_after_exit, args=(proc, command.reap))
            ender.start()
            try:
                out, err = proc.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                command.reap()
                proc.communicate()
                raise
            finally:
                ender.join()
                proc.wait()
            return subprocess.CompletedProcess(cmd, proc.returncode, out, err)


def _reap_after_exit(proc: subprocess.Popen[str], reap: Callable[[], None]) -> None:
    try:
        os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT)
    except ChildProcessError:
        return  # already reaped by `communicate`: the pipes were closed, `_command` sweeps the rest
    reap()
