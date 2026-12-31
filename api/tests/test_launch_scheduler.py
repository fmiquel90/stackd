"""The `launch_workers` scheduler task (SPECS §7.5, §7.6): the demand of an `on_demand` pool (the
claim's own filters, minus idle workers and launches under way, capped at `max_launches`), the
wake-up and its re-emission, the timeouts, a registered worker gone offline, the one-shot worker
cleanup, the backoff after consecutive failed launches, one launch per run across overlapping pools,
the queue's `launching`/`launch_failed` reasons (§12), the launch metrics, the isolation of a slow
launcher and the advisory lock."""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from prometheus_client import REGISTRY
from sqlalchemy import select, text, update

from app.db import SessionLocal
from app.enums import AuditActorKind, LaunchState, RunState, WorkerStatus
from app.models.audit import AuditEvent
from app.models.run import Run
from app.models.worker import Worker, WorkerLaunch, WorkerPool
from app.workers import launch_scheduler
from app.workers.launch_scheduler import Wakeup, launch_workers, send_wakeups
from app.workers.launches import create_launch, mark_failed
from tests.conftest_phase2 import login

KEY = "wk-SECRET-launch-0123456789"
TOOLS = {"opentofu": ["1.12.0"]}

Handler = Callable[[httpx.Request], Awaitable[httpx.Response]]


def _lane() -> str:
    return uuid.uuid4().hex[:10]


def _url(lane: str) -> str:
    return f"http://launcher-{lane}.test/prod"


async def _pool(
    client: httpx.AsyncClient,
    lane: str,
    *,
    tools: dict[str, list[str]] | None = None,
    max_launches: int = 5,
    name: str | None = None,
) -> tuple[WorkerPool, dict[str, str]]:
    admin = await login(client, "admin")
    r = await client.post(
        "/api/v1/worker-pools",
        headers=admin,
        json={
            "name": name or f"od-{lane}",
            "labels": {"lane": lane},
            "launch_mode": "on_demand",
            "wakeup_url": _url(lane),
            "wakeup_api_key": KEY,
            "tools": tools or TOOLS,
            "max_launches": max_launches,
        },
    )
    assert r.status_code == 201, r.text
    async with SessionLocal() as s:
        pool = await s.get(WorkerPool, uuid.UUID(r.json()["id"]))
        assert pool is not None
    return pool, {"Authorization": f"Bearer {r.json()['token']}"}


async def _env(
    client: httpx.AsyncClient, labels: dict[str, str], tool_version: str = "1.12.0"
) -> str:
    admin = await login(client, "admin")
    stack = await client.post(
        "/api/v1/stacks",
        headers=admin,
        json={"name": f"s-{_lane()}", "repo_url": "file:///repos/x", "tool_version": tool_version},
    )
    assert stack.status_code == 201, stack.text
    env = await client.post(
        f"/api/v1/stacks/{stack.json()['id']}/environments",
        headers=admin,
        json={"name": "dev", "tier": "dev", "branch": "main", "labels": labels},
    )
    assert env.status_code == 201, env.text
    return str(env.json()["id"])


async def _run(client: httpx.AsyncClient, env_id: str) -> uuid.UUID:
    admin = await login(client, "admin")
    r = await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    assert r.status_code == 201, r.text
    return uuid.UUID(r.json()["id"])


async def _pass(now: datetime | None = None) -> list[Wakeup]:
    async with SessionLocal() as s:
        return await launch_workers(s, now or datetime.now(UTC))


async def _launches(pool: WorkerPool) -> list[WorkerLaunch]:
    async with SessionLocal() as s:
        rows = await s.execute(
            select(WorkerLaunch)
            .where(WorkerLaunch.pool_id == pool.id)
            .order_by(WorkerLaunch.created_at, WorkerLaunch.id)
        )
        return list(rows.scalars())


def _mine(wakeups: list[Wakeup], pool: WorkerPool) -> list[Wakeup]:
    return [w for w in wakeups if w.pool_name == pool.name]


def _launcher(monkeypatch: pytest.MonkeyPatch, answer: Handler) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return await answer(request)

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", lambda: httpx.MockTransport(handler))
    return seen


async def _accepted(_: httpx.Request) -> httpx.Response:
    return httpx.Response(202, text="SECRET-BODY")


def _sample(name: str, **labels: str) -> float:
    return REGISTRY.get_sample_value(name, labels) or 0.0


async def _token(client: httpx.AsyncClient, pool: dict[str, str], launch_id: uuid.UUID) -> str:
    r = await client.post(f"/worker/v1/launches/{launch_id}/token", headers=pool)
    assert r.status_code == 200, r.text
    return str(r.json()["registration_token"])


async def _register(client: httpx.AsyncClient, token: str) -> tuple[uuid.UUID, dict[str, str]]:
    r = await client.post(
        "/worker/v1/register",
        headers={"Authorization": f"Bearer {token}"},
        json={"name": "one-shot", "runner": "local"},
    )
    assert r.status_code == 200, r.text
    return uuid.UUID(r.json()["worker_id"]), {"Authorization": f"Bearer {r.json()['worker_token']}"}


async def test_demand_follows_the_claim_filters_and_wakes_launches_up(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    lane = _lane()
    pool, _ = await _pool(client, lane, tools={"opentofu": ["1.12.0", "1.12.4", "1.13.0-rc1"]})
    first = await _run(client, await _env(client, {"lane": lane}))
    # A minor series matches the series' releases the pool's tools have.
    second = await _run(client, await _env(client, {"lane": lane}, tool_version="1.12"))
    # The claim takes one run of an environment at a time: a run queued behind is no extra demand.
    third_env = await _env(client, {"lane": lane})
    third = await _run(client, third_env)
    await _run(client, third_env)
    # Not for this pool: a label it lacks, a version (or a series) it does not have, another lane.
    await _run(client, await _env(client, {"lane": lane, "gpu": "yes"}))
    await _run(client, await _env(client, {"lane": lane}, tool_version="1.12.1"))
    await _run(client, await _env(client, {"lane": lane}, tool_version="1.13"))
    await _run(client, await _env(client, {"lane": _lane()}))

    seen = _launcher(monkeypatch, _accepted)
    wakeups = _mine(await _pass(), pool)

    launches = await _launches(pool)
    assert [launch.run_id for launch in launches] == [first, second, third]
    assert launches[0].run_id == first  # the oldest unserved run first
    assert {w.launch_id for w in wakeups} == {launch.id for launch in launches}
    assert all(launch.wakeups == 1 and launch.last_wakeup_at for launch in launches)
    assert KEY not in repr(wakeups)

    await send_wakeups(wakeups)
    assert sorted(str(r.url) for r in seen) == sorted(
        f"{_url(lane)}/launches/{launch.id}" for launch in launches
    )
    for req in seen:
        assert req.method == "POST" and req.headers["x-api-key"] == KEY and req.content == b""
    assert all(
        launch.error is None and launch.last_wakeup_error is None
        for launch in await _launches(pool)
    )

    # The launches under way serve the demand: the next pass creates and wakes up nothing.
    assert _mine(await _pass(), pool) == []
    assert len(await _launches(pool)) == 3


async def test_demand_subtracts_idle_workers_and_unclaimed_launches_and_caps(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _launcher(monkeypatch, _accepted)
    lane = _lane()
    pool, pool_token = await _pool(client, lane, max_launches=3)
    for _ in range(5):
        await _run(client, await _env(client, {"lane": lane}))

    # An idle worker of the pool takes one run without a launch.
    manual = await client.post(
        "/worker/v1/register", headers=pool_token, json={"name": "manual", "runner": "local"}
    )
    assert manual.status_code == 200, manual.text
    # 5 runs - 1 idle worker = 4, capped at max_launches = 3.
    await _pass()
    launches = await _launches(pool)
    assert len(launches) == 3

    # At the cap: nothing more, even once the idle worker is gone.
    async with SessionLocal() as s:
        await s.execute(
            update(Worker)
            .where(Worker.id == uuid.UUID(manual.json()["worker_id"]))
            .values(status=WorkerStatus.offline)
        )
        await s.commit()
    await _pass()
    assert len(await _launches(pool)) == 3

    # Room again (max 6): 5 runs - 3 launches under way (a registered one that has not claimed
    # yet included) = 2 more.
    _, worker = await _register(client, await _token(client, pool_token, launches[0].id))
    async with SessionLocal() as s:
        await s.execute(update(WorkerPool).where(WorkerPool.id == pool.id).values(max_launches=6))
        await s.commit()
    await _pass()
    assert len(await _launches(pool)) == 5

    # Once that worker claims its job, it serves no other run: a new run (4 waiting, 4 launches
    # starting) gets a launch of its own.
    claim = await client.post("/worker/v1/jobs/claim", headers=worker)
    assert claim.status_code == 200, claim.text
    await _pass()
    assert len(await _launches(pool)) == 5
    await _run(client, await _env(client, {"lane": lane}))
    await _pass()
    assert len(await _launches(pool)) == 6


async def test_wakeup_is_reemitted_while_pending(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    lane = _lane()
    pool, pool_token = await _pool(client, lane)
    await _run(client, await _env(client, {"lane": lane}))
    seen = _launcher(monkeypatch, _accepted)

    t0 = datetime.now(UTC)
    await send_wakeups(_mine(await _pass(t0), pool))
    (launch,) = await _launches(pool)
    assert len(seen) == 1 and launch.wakeups == 1

    # Not before the retry period (30 s)…
    assert _mine(await _pass(t0 + timedelta(seconds=10)), pool) == []
    assert _mine(await _pass(t0 + timedelta(seconds=20)), pool) == []
    # …then again, counted.
    await send_wakeups(_mine(await _pass(t0 + timedelta(seconds=30)), pool))
    (launch,) = await _launches(pool)
    assert len(seen) == 2 and launch.wakeups == 2
    assert launch.last_wakeup_at == t0 + timedelta(seconds=30)

    # Once the launcher reported its task, no more wake-ups.
    r = await client.post(
        f"/worker/v1/launches/{launch.id}/status", headers=pool_token, json={"state": "launched"}
    )
    assert r.status_code == 200, r.text
    assert _mine(await _pass(t0 + timedelta(seconds=90)), pool) == []


async def _audits(pool: WorkerPool) -> list[AuditEvent]:
    async with SessionLocal() as s:
        rows = await s.execute(
            select(AuditEvent)
            .where(AuditEvent.target_id == pool.id, AuditEvent.action == "worker.launch_failed")
            .order_by(AuditEvent.created_at)
        )
        return list(rows.scalars())


async def test_unanswered_wakeup_fails_with_the_last_error(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    lane = _lane()
    pool, _ = await _pool(client, lane)
    await _run(client, await _env(client, {"lane": lane}))

    async def refused(_: httpx.Request) -> httpx.Response:
        return httpx.Response(403, text="SECRET-BODY")

    _launcher(monkeypatch, refused)
    await send_wakeups(_mine(await _pass(), pool))
    (launch,) = await _launches(pool)
    assert launch.state == LaunchState.pending and launch.last_wakeup_error == "HTTP 403"
    assert launch.error is None  # the terminal reason only

    before = _sample(
        "stackd_worker_launches_total", pool=pool.name, outcome="failed_wakeup_unanswered"
    )
    await _pass(datetime.now(UTC) + timedelta(seconds=301))
    failed = next(x for x in await _launches(pool) if x.id == launch.id)
    assert failed.state == LaunchState.failed and failed.finished_at is not None
    assert failed.error == "wakeup_unanswered: HTTP 403"
    (audit,) = await _audits(pool)
    assert audit.actor_kind == AuditActorKind.system
    assert audit.context["launch_id"] == str(launch.id)
    assert audit.context["error"] == "wakeup_unanswered: HTTP 403"
    assert KEY not in str(audit.context)
    assert (
        _sample("stackd_worker_launches_total", pool=pool.name, outcome="failed_wakeup_unanswered")
        == before + 1
    )


async def test_launched_but_never_registered_fails(client: httpx.AsyncClient) -> None:
    lane = _lane()
    pool, pool_token = await _pool(client, lane)
    async with SessionLocal() as s:
        launch = await create_launch(s, pool, None)
        await s.commit()
    r = await client.post(
        f"/worker/v1/launches/{launch.id}/status", headers=pool_token, json={"state": "launched"}
    )
    assert r.status_code == 200, r.text

    await _pass(datetime.now(UTC) + timedelta(seconds=300))
    assert (await _launches(pool))[0].state == LaunchState.launched
    await _pass(datetime.now(UTC) + timedelta(seconds=601))
    (failed,) = await _launches(pool)
    assert failed.state == LaunchState.failed and failed.error == "worker_never_registered"
    (audit,) = await _audits(pool)
    assert audit.actor_kind == AuditActorKind.system
    assert audit.context["error"] == "worker_never_registered"


async def test_registered_launch_is_done_once_its_worker_is_offline(
    client: httpx.AsyncClient,
) -> None:
    lane = _lane()
    pool, pool_token = await _pool(client, lane)
    async with SessionLocal() as s:
        launch = await create_launch(s, pool, None)
        await s.commit()
    worker_id, _ = await _register(client, await _token(client, pool_token, launch.id))

    await _pass()
    assert (await _launches(pool))[0].state == LaunchState.registered

    async with SessionLocal() as s:
        await s.execute(
            update(Worker).where(Worker.id == worker_id).values(status=WorkerStatus.offline)
        )
        await s.commit()
    before = _sample("stackd_worker_launches_total", pool=pool.name, outcome="done")
    await _pass()
    (done,) = await _launches(pool)
    assert done.state == LaunchState.done and done.finished_at is not None
    assert done.worker_id == worker_id and done.error is None
    assert _sample("stackd_worker_launches_total", pool=pool.name, outcome="done") == before + 1
    assert await _audits(pool) == []


async def test_launch_metrics_from_the_launcher_and_the_registration(
    client: httpx.AsyncClient,
) -> None:
    lane = _lane()
    pool, pool_token = await _pool(client, lane)
    run_id = await _run(client, await _env(client, {"lane": lane}))
    async with SessionLocal() as s:
        await s.execute(
            update(Run)
            .where(Run.id == run_id)
            .values(created_at=datetime.now(UTC) - timedelta(seconds=40))
        )
        launch = await create_launch(s, pool, run_id)
        failing = await create_launch(s, pool, None)
        await s.commit()

    def outcome(name: str) -> float:
        return _sample("stackd_worker_launches_total", pool=pool.name, outcome=name)

    launched, registered, failed = (
        outcome("launched"),
        outcome("registered"),
        outcome("failed_launcher"),
    )
    waits = _sample("stackd_worker_launch_seconds_count")
    waited = _sample("stackd_worker_launch_seconds_sum")

    r = await client.post(
        f"/worker/v1/launches/{launch.id}/status", headers=pool_token, json={"state": "launched"}
    )
    assert r.status_code == 200
    r = await client.post(
        f"/worker/v1/launches/{failing.id}/status",
        headers=pool_token,
        json={"state": "failed", "error": "RunTask: capacity"},
    )
    assert r.status_code == 200
    await _register(client, await _token(client, pool_token, launch.id))

    assert outcome("launched") == launched + 1
    assert outcome("failed_launcher") == failed + 1
    assert outcome("registered") == registered + 1
    assert _sample("stackd_worker_launch_seconds_count") == waits + 1
    # Measured from the run's creation (40 s ago), not the launch's.
    assert 40 <= _sample("stackd_worker_launch_seconds_sum") - waited < 100


async def test_offline_one_shot_workers_are_deleted_when_no_run_needs_them(
    client: httpx.AsyncClient,
) -> None:
    lane = _lane()
    pool, pool_token = await _pool(client, lane)
    env_id = await _env(client, {"lane": lane})
    workers: dict[str, uuid.UUID] = {}
    for name in ("old", "busy_run", "recent"):
        async with SessionLocal() as s:
            launch = await create_launch(s, pool, None)
            await s.commit()
        workers[name], _ = await _register(client, await _token(client, pool_token, launch.id))
    manual = await client.post(
        "/worker/v1/register", headers=pool_token, json={"name": "manual", "runner": "local"}
    )
    workers["manual"] = uuid.UUID(manual.json()["worker_id"])

    day_ago = datetime.now(UTC) - timedelta(hours=25)
    async with SessionLocal() as s:
        for name, worker_id in workers.items():
            beat = datetime.now(UTC) - timedelta(hours=1) if name == "recent" else day_ago
            await s.execute(
                update(Worker)
                .where(Worker.id == worker_id)
                .values(status=WorkerStatus.offline, last_heartbeat_at=beat)
            )
        await s.commit()
    # A run awaiting its apply still names its plan worker.
    run_id = await _run(client, env_id)
    finished = await _run(client, await _env(client, {"lane": lane}))
    async with SessionLocal() as s:
        await s.execute(
            update(Run)
            .where(Run.id == run_id)
            .values(state=RunState.unconfirmed, worker_id=workers["busy_run"])
        )
        await s.execute(
            update(Run)
            .where(Run.id == finished)
            .values(state=RunState.finished, worker_id=workers["old"])
        )
        await s.commit()

    await _pass()
    async with SessionLocal() as s:
        left = set(
            (await s.execute(select(Worker.id).where(Worker.id.in_(workers.values())))).scalars()
        )
        history = await s.get(Run, finished)
        assert history is not None and history.worker_id == workers["old"]
    assert left == {workers["busy_run"], workers["recent"], workers["manual"]}
    # The launch stays, its worker link dropped.
    assert len(await _launches(pool)) == 3
    assert sum(1 for launch in await _launches(pool) if launch.worker_id is None) == 1


async def test_pool_switched_to_manual_launches_nothing_more(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    lane = _lane()
    pool, _ = await _pool(client, lane)
    await _run(client, await _env(client, {"lane": lane}))
    await _run(client, await _env(client, {"lane": lane}))
    seen = _launcher(monkeypatch, _accepted)
    async with SessionLocal() as s:
        await create_launch(s, pool, None)
        await s.commit()

    admin = await login(client, "admin")
    r = await client.patch(
        f"/api/v1/worker-pools/{pool.id}", headers=admin, json={"launch_mode": "manual"}
    )
    assert r.status_code == 200, r.text

    assert _mine(await _pass(), pool) == []
    assert seen == []
    (launch,) = await _launches(pool)
    # It ages out as any other.
    await _pass(datetime.now(UTC) + timedelta(seconds=301))
    (launch,) = await _launches(pool)
    assert launch.state == LaunchState.failed
    assert launch.error == "wakeup_unanswered: no launch reported after 0 wake-up(s)"


async def _queue(client: httpx.AsyncClient, run_id: uuid.UUID) -> dict[str, object]:
    admin = await login(client, "admin")
    queue = (await client.get("/api/v1/queue", headers=admin)).json()
    entry: dict[str, object] = next(q for q in queue if q["run_id"] == str(run_id))
    return entry


async def test_queue_reports_launching_and_launch_failed(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    lane = _lane()
    pool, _ = await _pool(client, lane)
    run_id = await _run(client, await _env(client, {"lane": lane}))
    nobody = await _run(client, await _env(client, {"lane": _lane()}))

    # No online worker can take it, but the on-demand pool can: a launch is due.
    entry = await _queue(client, run_id)
    assert entry["blocking_reason"] == "launching" and entry["launch_error"] is None
    other = await _queue(client, nobody)
    assert other["blocking_reason"] == "no_compatible_worker" and other["launch_error"] is None

    # A launch whose wake-ups fail: still launching, with the wake-up's error.
    async def refused(_: httpx.Request) -> httpx.Response:
        return httpx.Response(403)

    _launcher(monkeypatch, refused)
    await send_wakeups(_mine(await _pass(), pool))
    entry = await _queue(client, run_id)
    assert entry["blocking_reason"] == "launching" and entry["launch_error"] == "HTTP 403"

    # The pool's latest launch failed, none active: launch_failed, with its error.
    (launch,) = await _launches(pool)
    async with SessionLocal() as s:
        await mark_failed(s, launch.id, "RunTask: no capacity", actor_kind=AuditActorKind.worker)
        await s.commit()
    entry = await _queue(client, run_id)
    assert entry["blocking_reason"] == "launch_failed"
    assert entry["launch_error"] == "RunTask: no capacity"

    # Once the pool's backoff is over (60 s after a first failure), a new launch is due.
    async with SessionLocal() as s:
        await s.execute(
            update(WorkerLaunch)
            .where(WorkerLaunch.id == launch.id)
            .values(finished_at=datetime.now(UTC) - timedelta(minutes=16))
        )
        await s.commit()
    entry = await _queue(client, run_id)
    assert entry["blocking_reason"] == "launching" and entry["launch_error"] is None

    # An online worker that can take it: no on-demand reason at all.
    admin = await login(client, "admin")
    manual = await client.post(
        "/api/v1/worker-pools", headers=admin, json={"name": f"m-{lane}", "labels": {"lane": lane}}
    )
    reg = await client.post(
        "/worker/v1/register",
        headers={"Authorization": f"Bearer {manual.json()['token']}"},
        json={"name": "w", "runner": "local"},
    )
    assert reg.status_code == 200, reg.text
    assert (await _queue(client, run_id))["blocking_reason"] is None


async def test_slow_launcher_does_not_hold_up_another_pool(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    slow_lane, fast_lane = _lane(), _lane()
    slow, _ = await _pool(client, slow_lane)
    fast, _ = await _pool(client, fast_lane)
    for lane in (slow_lane, slow_lane, fast_lane):
        await _run(client, await _env(client, {"lane": lane}))

    async def answer(request: httpx.Request) -> httpx.Response:
        if slow_lane in str(request.url):
            await asyncio.sleep(30)
        return httpx.Response(500)

    _launcher(monkeypatch, answer)
    monkeypatch.setattr(launch_scheduler, "WAKEUP_CALL_SECONDS", 1.0)
    recorded: list[tuple[str, str | None, float]] = []
    original = launch_scheduler.record_wakeup_error
    start = time.monotonic()

    async def record(session, launch_id, error):  # type: ignore[no-untyped-def]
        pool = slow.name if launch_id in {x.id for x in slow_launches} else fast.name
        recorded.append((pool, error, time.monotonic() - start))
        await original(session, launch_id, error)

    monkeypatch.setattr(launch_scheduler, "record_wakeup_error", record)
    wakeups = await _pass()
    slow_launches = await _launches(slow)
    mine = _mine(wakeups, slow) + _mine(wakeups, fast)
    assert len(mine) == 3

    start = time.monotonic()
    async with asyncio.timeout(5):
        await send_wakeups(mine)
    elapsed = time.monotonic() - start
    fast_rec = [r for r in recorded if r[0] == fast.name]
    slow_rec = [r for r in recorded if r[0] == slow.name]
    assert [(e, t < 0.5) for _, e, t in fast_rec] == [("HTTP 500", True)]
    assert [e for _, e, _ in slow_rec] == ["timeout", "timeout"]
    assert all(t >= 1.0 for _, _, t in slow_rec) and elapsed < 3


async def test_launch_loop_never_waits_on_wakeups(
    _database: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.config import get_settings
    from app.scheduler import tasks

    passes: list[float] = []
    three = asyncio.Event()
    cancelled: list[uuid.UUID] = []

    async def fake_pass(session, now):  # type: ignore[no-untyped-def]
        passes.append(time.monotonic())
        if len(passes) == 3:
            three.set()
        return [Wakeup(uuid.uuid4(), "p", "http://x.test", b"")]

    async def hung(wakeups):  # type: ignore[no-untyped-def]
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            cancelled.extend(w.launch_id for w in wakeups)
            raise

    monkeypatch.setattr(tasks, "launch_workers", fake_pass)
    monkeypatch.setattr(tasks, "send_wakeups", hung)
    monkeypatch.setattr(get_settings(), "stackd_launch_interval_seconds", 0.05)

    loop = asyncio.create_task(tasks._launch_loop())
    async with asyncio.timeout(10):
        await three.wait()
    loop.cancel()
    await asyncio.gather(loop, return_exceptions=True)
    # Three passes ran while every wake-up hung; stopping the loop cancelled those in flight.
    assert len(cancelled) >= 2


async def test_launch_workers_runs_once_across_replicas(client: httpx.AsyncClient) -> None:
    from app.scheduler import tasks

    lane = _lane()
    pool, _ = await _pool(client, lane)
    await _run(client, await _env(client, {"lane": lane}))

    async with SessionLocal() as other:
        await other.execute(text("SELECT pg_advisory_lock(:k)").bindparams(k=tasks._LOCK_LAUNCH))
        assert (
            await tasks._run_task("launch_workers", tasks._LOCK_LAUNCH, launch_workers, 30.0)
            is None
        )
        assert await _launches(pool) == []
        await other.execute(text("SELECT pg_advisory_unlock(:k)").bindparams(k=tasks._LOCK_LAUNCH))
    wakeups = await tasks._run_task("launch_workers", tasks._LOCK_LAUNCH, launch_workers, 30.0)
    assert len(_mine(wakeups, pool)) == 1 and len(await _launches(pool)) == 1


async def test_a_failing_pool_does_not_hold_back_the_others(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    broken_lane, ok_lane = _lane(), _lane()
    broken, _ = await _pool(client, broken_lane)
    ok, _ = await _pool(client, ok_lane)
    for lane in (broken_lane, ok_lane):
        await _run(client, await _env(client, {"lane": lane}))
    original = launch_scheduler._launch_for_pool

    async def flaky(session, pool, now):  # type: ignore[no-untyped-def]
        created = await original(session, pool, now)
        if pool.id == broken.id:
            raise RuntimeError("boom")
        return created

    monkeypatch.setattr(launch_scheduler, "_launch_for_pool", flaky)
    await _pass()
    assert await _launches(broken) == []  # rolled back
    assert len(await _launches(ok)) == 1


async def _fail(
    launch_id: uuid.UUID, at: datetime, error: str = "wakeup_unanswered: HTTP 403"
) -> None:
    async with SessionLocal() as s:
        failed = await mark_failed(s, launch_id, error, actor_kind=AuditActorKind.system)
        assert failed is not None
        await s.execute(
            update(WorkerLaunch).where(WorkerLaunch.id == launch_id).values(finished_at=at)
        )
        await s.commit()


async def test_consecutive_failures_back_the_pool_off(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    _launcher(monkeypatch, _accepted)
    lane = _lane()
    pool, pool_token = await _pool(client, lane)
    for _ in range(3):
        await _run(client, await _env(client, {"lane": lane}))
    await _pass()
    first = await _launches(pool)
    assert len(first) == 3

    # In the past, so that the registration below (stamped with the real time) comes after.
    t1 = datetime.now(UTC) - timedelta(hours=1)
    for launch in first:
        await _fail(launch.id, t1)
    # 3 consecutive failures: 60 s * 2^2 = 240 s without a new launch, logged once.
    with caplog.at_level(logging.WARNING, logger="stackd.scheduler"):
        for seconds in (0, 10, 120, 239):
            assert _mine(await _pass(t1 + timedelta(seconds=seconds)), pool) == []
    logged = [r for r in caplog.records if getattr(r, "event", None) == "scheduler.launch_backoff"]
    assert [(r.pool, r.failures, r.error) for r in logged] == [
        (pool.name, 3, "wakeup_unanswered: HTTP 403")
    ]
    assert len(await _launches(pool)) == 3

    # Past it, one launch at a time until one registers, whatever the demand.
    await _pass(t1 + timedelta(seconds=241))
    await _pass(t1 + timedelta(seconds=251))
    probe = [x for x in await _launches(pool) if x.state == LaunchState.pending]
    assert len(probe) == 1

    # That one fails too: 4 failures, 480 s.
    t2 = t1 + timedelta(seconds=300)
    await _fail(probe[0].id, t2)
    await _pass(t2 + timedelta(seconds=479))
    assert len(await _launches(pool)) == 4
    await _pass(t2 + timedelta(seconds=481))
    (pending,) = [x for x in await _launches(pool) if x.state == LaunchState.pending]

    # Its worker registers: the pool is healthy again and launches for the whole demand.
    await _register(client, await _token(client, pool_token, pending.id))
    await _pass()
    assert len([x for x in await _launches(pool) if x.state == LaunchState.pending]) == 2


def test_backoff_delay_doubles_up_to_the_cap() -> None:
    delays = [launch_scheduler.backoff_delay(n).total_seconds() for n in (1, 2, 3, 5, 6, 100)]
    assert delays == [60, 120, 240, 960, 1800, 1800]


async def test_a_launch_config_change_resets_the_backoff(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _launcher(monkeypatch, _accepted)
    lane = _lane()
    pool, _ = await _pool(client, lane)
    for _ in range(2):
        await _run(client, await _env(client, {"lane": lane}))
    await _pass()
    now = datetime.now(UTC)
    for launch in await _launches(pool):
        await _fail(launch.id, now)
    await _pass()
    assert len(await _launches(pool)) == 2

    admin = await login(client, "admin")
    r = await client.patch(
        f"/api/v1/worker-pools/{pool.id}", headers=admin, json={"wakeup_api_key": "wk-fixed-0123"}
    )
    assert r.status_code == 200, r.text
    # The failures under the previous key no longer count: launches for the whole demand at once.
    await _pass()
    assert len([x for x in await _launches(pool) if x.state == LaunchState.pending]) == 2


async def test_queue_reports_launch_failed_while_backing_off(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.config import get_settings

    lane = _lane()
    pool, _ = await _pool(client, lane)
    run_id = await _run(client, await _env(client, {"lane": lane}))
    _launcher(monkeypatch, _accepted)
    await _pass()
    (launch,) = await _launches(pool)
    # A long backoff: the failure still stands 20 minutes on.
    monkeypatch.setattr(get_settings(), "stackd_launch_backoff_base_seconds", 3600)
    monkeypatch.setattr(get_settings(), "stackd_launch_backoff_max_seconds", 7200)
    await _fail(launch.id, datetime.now(UTC) - timedelta(minutes=20), "RunTask: AccessDenied")
    entry = await _queue(client, run_id)
    assert entry["blocking_reason"] == "launch_failed"
    assert entry["launch_error"] == "RunTask: AccessDenied"

    # Once the backoff is over, a launch is due.
    async with SessionLocal() as s:
        await s.execute(
            update(WorkerLaunch)
            .where(WorkerLaunch.id == launch.id)
            .values(finished_at=datetime.now(UTC) - timedelta(minutes=61))
        )
        await s.commit()
    entry = await _queue(client, run_id)
    assert entry["blocking_reason"] == "launching" and entry["launch_error"] is None


async def test_overlapping_pools_launch_one_worker_per_run(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _launcher(monkeypatch, _accepted)
    lane = _lane()
    second, _ = await _pool(client, lane, name=f"od-b-{lane}")
    first, _ = await _pool(client, lane, name=f"od-a-{lane}")
    run_id = await _run(client, await _env(client, {"lane": lane}))

    # Both pools can take it: the first by name launches, the other leaves it out.
    await _pass()
    await _pass()
    (launch,) = await _launches(first)
    assert launch.run_id == run_id
    assert await _launches(second) == []

    # The first pool backs off after its launch failed: the run is left to the other one.
    await _fail(launch.id, datetime.now(UTC))
    await _pass()
    (other,) = await _launches(second)
    assert other.run_id == run_id and other.state == LaunchState.pending
    assert len(await _launches(first)) == 1


async def test_deregistration_counts_the_launch_done_once(client: httpx.AsyncClient) -> None:
    lane = _lane()
    pool, pool_token = await _pool(client, lane)
    async with SessionLocal() as s:
        launch = await create_launch(s, pool, None)
        await s.commit()
    _, worker = await _register(client, await _token(client, pool_token, launch.id))

    before = _sample("stackd_worker_launches_total", pool=pool.name, outcome="done")
    assert (await client.post("/worker/v1/deregister", headers=worker)).status_code == 204
    assert _sample("stackd_worker_launches_total", pool=pool.name, outcome="done") == before + 1
    # A repeat, and the scheduler seeing the worker offline, count nothing more.
    assert (await client.post("/worker/v1/deregister", headers=worker)).status_code == 204
    await _pass()
    (done,) = await _launches(pool)
    assert done.state == LaunchState.done
    assert _sample("stackd_worker_launches_total", pool=pool.name, outcome="done") == before + 1


async def test_demand_ignores_the_runs_of_other_spaces(client: httpx.AsyncClient) -> None:
    lane = _lane()
    pool, _ = await _pool(client, lane)  # the default space's
    admin = await login(client, "admin")
    space = await client.post("/api/v1/spaces", headers=admin, json={"name": f"sp-{lane}"})
    stack = await client.post(
        "/api/v1/stacks",
        headers=admin,
        json={
            "name": f"s-{lane}",
            "repo_url": "file:///repos/x",
            "tool_version": "1.12.0",
            "space_id": space.json()["id"],
        },
    )
    env = await client.post(
        f"/api/v1/stacks/{stack.json()['id']}/environments",
        headers=admin,
        json={"name": "dev", "tier": "dev", "branch": "main", "labels": {"lane": lane}},
    )
    run_id = await _run(client, env.json()["id"])
    await _pass()
    assert await _launches(pool) == []
    assert (await _queue(client, run_id))["blocking_reason"] == "no_compatible_worker"
