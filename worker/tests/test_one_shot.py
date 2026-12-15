"""One-shot mode (SPECS §7.6): register with a single-use launch token, claim exactly one job, run
it, deregister, exit 0 — or exit 0 with no job after STACKD_ONE_SHOT_IDLE_SECONDS. A refused
registration is final; a lost one is never renewed."""

from __future__ import annotations

import os
import signal
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

import agent.main as main
from agent import cancel
from agent.client import ApiClient
from agent.config import Settings

LAUNCH_TOKEN = "stkl_launch-token"
JOB = {
    "job_id": "run-1",
    "phase": "plan",
    "environment": {"tool": "opentofu", "tool_version": "1.12.2"},
}


def _status_error(status: int) -> httpx.HTTPStatusError:
    request = httpx.Request("POST", "http://api/worker/v1/register")
    return httpx.HTTPStatusError(
        str(status), request=request, response=httpx.Response(status, request=request)
    )


# --- settings ---------------------------------------------------------------------------------


@pytest.fixture
def one_shot_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STACKD_POOL_TOKEN", raising=False)
    monkeypatch.setenv("STACKD_ONE_SHOT", "true")
    monkeypatch.setenv("STACKD_LAUNCH_TOKEN", LAUNCH_TOKEN)


def test_one_shot_settings(one_shot_env: None, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STACKD_MAX_CONCURRENT_JOBS", "4")
    monkeypatch.delenv("STACKD_ONE_SHOT_IDLE_SECONDS", raising=False)
    s = Settings.from_env()
    assert s.one_shot and s.launch_token == LAUNCH_TOKEN
    assert s.max_concurrent_jobs == 1  # forced: one job, whatever the setting says
    assert s.one_shot_idle_seconds == 120
    monkeypatch.setenv("STACKD_ONE_SHOT_IDLE_SECONDS", "30")
    assert Settings.from_env().one_shot_idle_seconds == 30


def test_one_shot_needs_a_launch_token(one_shot_env: None, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STACKD_LAUNCH_TOKEN")
    with pytest.raises(ValueError, match="STACKD_LAUNCH_TOKEN"):
        Settings.from_env()
    # A pool token is not one: it would register a long-lived worker.
    monkeypatch.setenv("STACKD_LAUNCH_TOKEN", "stkp_pool-token")
    with pytest.raises(ValueError, match="stkl_"):
        Settings.from_env()


def test_a_launch_token_needs_one_shot(one_shot_env: None, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STACKD_ONE_SHOT")
    with pytest.raises(ValueError, match="STACKD_ONE_SHOT"):
        Settings.from_env()


def test_a_one_shot_typo_refuses_to_start(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STACKD_ONE_SHOT", "ture")
    with pytest.raises(ValueError, match="STACKD_ONE_SHOT"):
        Settings.from_env()
    monkeypatch.setenv("STACKD_ONE_SHOT", "false")
    assert not Settings.from_env().one_shot


# --- the client never renews a one-shot registration -------------------------------------------


def test_a_one_shot_registration_is_never_renewed() -> None:
    seen: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.url.path, request.headers["authorization"]))
        if request.url.path == "/worker/v1/register":
            return httpx.Response(200, json={"worker_id": "w", "worker_token": "t"})
        return httpx.Response(401, json={"title": "Not authenticated"})

    client = ApiClient("http://api")
    client._http = httpx.Client(base_url="http://api", transport=httpx.MockTransport(handler))
    client.register(LAUNCH_TOKEN, "one-shot", runner="isolated", renewable=False)
    with pytest.raises(httpx.HTTPStatusError) as exc:
        client.claim(wait=1)
    assert exc.value.response.status_code == 401
    # One registration, with the launch token; the 401 is not answered by another.
    assert [p for p, _ in seen].count("/worker/v1/register") == 1
    assert seen[0] == ("/worker/v1/register", f"Bearer {LAUNCH_TOKEN}")


# --- the whole agent ----------------------------------------------------------------------------


class FakeApi:
    """The worker API as `run()` uses it. Every claim hands a job out (unless `jobs` is False):
    a one-shot worker must take exactly one."""

    instance: FakeApi
    register_error: Exception | None = None
    claim_error: Exception | None = None
    jobs = True

    def __init__(self, base_url: str) -> None:
        FakeApi.instance = self
        self.lock = threading.Lock()
        self.registrations: list[tuple[tuple, dict]] = []
        self.claims: list[float] = []
        self.heartbeats: list[float] = []
        self.events: list[tuple[str, dict | None, float]] = []
        self.deregistered: list[float] = []

    def register(self, *a: object, **k: object) -> str:
        self.registrations.append((a, k))
        if FakeApi.register_error is not None:
            raise FakeApi.register_error
        return "wt"

    def heartbeat(
        self, in_flight: int = 0, capacity: int = 1, job_ids: list[str] | None = None
    ) -> list[dict]:
        with self.lock:
            self.heartbeats.append(time.monotonic())
        return []

    def deregister(self) -> None:
        with self.lock:
            self.deregistered.append(time.monotonic())

    def claim(self, wait: int) -> dict | None:
        with self.lock:
            self.claims.append(time.monotonic())
            n = len(self.claims)
        if FakeApi.claim_error is not None:
            raise FakeApi.claim_error
        if FakeApi.jobs:
            return {**JOB, "job_id": f"run-{n}"}
        time.sleep(0.05)
        return None

    def event(self, job_id: str, name: str, phase: str | None = None, result: dict | None = None):  # type: ignore[no-untyped-def]
        with self.lock:
            self.events.append((name, result, time.monotonic()))


@pytest.fixture
def agent_env(
    one_shot_env: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> Iterator[threading.Event]:
    """`run()` in one-shot mode against `FakeApi`, its plan job blocked until the returned event is
    set — or until its cancel token asks it to stop (as the runners do)."""
    saved = {s: signal.getsignal(s) for s in (signal.SIGTERM, signal.SIGINT)}
    release = threading.Event()

    def plan(client: Any, job: dict, settings: Settings, checks: list, **_kw: Any) -> None:
        token = cancel.current()
        assert token is not None
        while not release.is_set():
            if token.should_stop:
                raise cancel.JobCanceled
            time.sleep(0.02)
        client.event(job["job_id"], "phase_finished", phase="checking", result={})

    monkeypatch.setenv("STACKD_HEARTBEAT_INTERVAL", "1")
    monkeypatch.setenv("STACKD_CANCEL_GRACE_SECONDS", "5")
    monkeypatch.setenv("STACKD_ONE_SHOT_IDLE_SECONDS", "1")
    monkeypatch.setenv("STACKD_WORKSPACE_ROOT", str(tmp_path / "ws"))
    monkeypatch.setattr(main, "setup_logging", lambda: None)
    monkeypatch.setattr(main, "ApiClient", FakeApi)
    monkeypatch.setattr(main, "pick", lambda *a, **k: None)
    monkeypatch.setattr(main, "handle_plan", plan)
    monkeypatch.setattr(Settings, "available_tools", lambda self: {})
    monkeypatch.setattr(FakeApi, "register_error", None)
    monkeypatch.setattr(FakeApi, "claim_error", None)
    monkeypatch.setattr(FakeApi, "jobs", True)
    try:
        yield release
    finally:
        release.set()
        for s, h in saved.items():
            signal.signal(s, h)


def test_one_job_then_deregister_and_exit_0(agent_env: threading.Event) -> None:
    threading.Timer(1.5, agent_env.set).start()  # the job outlasts the idle budget: no matter
    assert main.run() == 0
    api = FakeApi.instance
    (args, kwargs), *more = api.registrations
    assert not more and args[0] == LAUNCH_TOKEN and kwargs["renewable"] is False
    assert len(api.claims) == 1  # every claim would hand a job out: only one was made
    assert [e[0] for e in api.events] == ["phase_finished"]  # reported before the exit
    assert len(api.deregistered) == 1
    assert all(t < api.deregistered[0] for t in api.heartbeats)  # no beat after it


def test_no_job_within_the_idle_budget_exits_0(agent_env: threading.Event) -> None:
    FakeApi.jobs = False
    started = time.monotonic()
    assert main.run() == 0
    api = FakeApi.instance
    assert time.monotonic() - started >= 1
    assert len(api.claims) >= 1 and api.events == []
    assert len(api.deregistered) == 1


@pytest.mark.parametrize("status", [401, 403])
def test_a_refused_registration_exits_non_zero_at_once(
    agent_env: threading.Event, monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    # The token is consumed, rotated out or expired (401), or the runner is refused (403): no other
    # try can succeed — no retry loop, even with a long idle budget.
    monkeypatch.setenv("STACKD_ONE_SHOT_IDLE_SECONDS", "300")
    FakeApi.register_error = _status_error(status)
    started = time.monotonic()
    assert main.run() == 1
    assert time.monotonic() - started < 2
    api = FakeApi.instance
    assert len(api.registrations) == 1
    assert api.claims == [] and api.deregistered == []


def test_an_unreachable_api_is_retried_within_the_idle_budget(
    agent_env: threading.Event,
) -> None:
    FakeApi.register_error = httpx.ConnectError("API unreachable")
    started = time.monotonic()
    assert main.run() == 1
    assert time.monotonic() - started < 3
    api = FakeApi.instance
    assert len(api.registrations) >= 1 and api.claims == []


def test_a_transient_registration_failure_then_success(
    agent_env: threading.Event, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("STACKD_ONE_SHOT_IDLE_SECONDS", "30")
    FakeApi.register_error = _status_error(503)
    threading.Timer(0.3, lambda: setattr(FakeApi, "register_error", None)).start()
    agent_env.set()
    assert main.run() == 0
    api = FakeApi.instance
    assert len(api.registrations) >= 2 and len(api.claims) == 1
    assert len(api.deregistered) == 1


def test_a_lost_registration_exits_without_registering_again(
    agent_env: threading.Event,
) -> None:
    FakeApi.claim_error = _status_error(401)
    assert main.run() == 1
    api = FakeApi.instance
    assert len(api.registrations) == 1 and len(api.claims) == 1
    assert api.deregistered == []


def test_sigterm_during_the_job_drains_it(agent_env: threading.Event) -> None:
    threading.Timer(0.5, os.kill, args=(os.getpid(), signal.SIGTERM)).start()
    threading.Timer(1.5, agent_env.set).start()  # the job ends 1 s into the drain
    assert main.run() == 0
    api = FakeApi.instance
    assert len(api.claims) == 1
    assert [e[0] for e in api.events] == ["phase_finished"]
    assert len(api.deregistered) == 1


def test_sigterm_past_the_drain_timeout_stops_the_job(
    agent_env: threading.Event, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("STACKD_DRAIN_TIMEOUT_SECONDS", "1")
    threading.Timer(0.3, os.kill, args=(os.getpid(), signal.SIGTERM)).start()
    assert main.run() == 1
    api = FakeApi.instance
    assert [e[0] for e in api.events] == ["job_failed"]
    assert api.deregistered == []  # not a clean exit
