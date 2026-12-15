"""On-demand worker launches and the launcher protocol (SPECS §7.6): single-use `stkl_` registration
tokens (issue, rotation, consumption, expiry), the launcher's status reports and their 409s, the
pool-token scoping of a launch, the audit of a reported failure, the admin launches list."""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta

import asyncpg
import httpx
import pytest
from sqlalchemy import select, text, update

from app.config import get_settings
from app.db import SessionLocal
from app.enums import AuditActorKind, LaunchState
from app.models.audit import AuditEvent
from app.models.user import User
from app.models.worker import Worker, WorkerLaunch, WorkerPool
from app.security import decode_access_token
from app.workers.launches import ERROR_MAX, create_launch, mark_done, record_wakeup_error
from app.ws.hub import channel_for
from tests.conftest_phase2 import login

ON_DEMAND = {
    "launch_mode": "on_demand",
    "wakeup_url": "http://launcher.test/prod",
    "wakeup_api_key": "wk-0123456789",
    "tools": {"opentofu": ["1.12.2"]},
}


def _name(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


async def _pool(client: httpx.AsyncClient, **labels: str) -> tuple[str, dict[str, str]]:
    admin = await login(client, "admin")
    r = await client.post(
        "/api/v1/worker-pools",
        headers=admin,
        json={"name": _name("od"), "labels": labels or None, **ON_DEMAND},
    )
    assert r.status_code == 201, r.text
    return r.json()["id"], {"Authorization": f"Bearer {r.json()['token']}"}


async def _launch(pool_id: str) -> str:
    async with SessionLocal() as s:
        pool = await s.get(WorkerPool, uuid.UUID(pool_id))
        assert pool is not None
        launch = await create_launch(s, pool, None)
        await s.commit()
        return str(launch.id)


async def _row(launch_id: str) -> WorkerLaunch:
    async with SessionLocal() as s:
        launch = await s.get(WorkerLaunch, uuid.UUID(launch_id))
        assert launch is not None
        return launch


async def _token(client: httpx.AsyncClient, pool: dict, launch_id: str) -> str:
    r = await client.post(f"/worker/v1/launches/{launch_id}/token", headers=pool)
    assert r.status_code == 200, r.text
    return str(r.json()["registration_token"])


async def _register(
    client: httpx.AsyncClient, token: str, name: str = "one-shot"
) -> httpx.Response:
    return await client.post(
        "/worker/v1/register",
        headers={"Authorization": f"Bearer {token}"},
        json={"name": name, "runner": "local", "labels": {"tier": "self-declared"}},
    )


async def _status(
    client: httpx.AsyncClient, pool: dict, launch_id: str, **body: object
) -> httpx.Response:
    return await client.post(f"/worker/v1/launches/{launch_id}/status", headers=pool, json=body)


async def test_token_is_single_use_and_rotates(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client, tier="prod")
    launch_id = await _launch(pool_id)

    r = await client.post(f"/worker/v1/launches/{launch_id}/token", headers=pool)
    assert r.status_code == 200, r.text
    first = r.json()["registration_token"]
    assert first.startswith("stkl_")
    expires_at = datetime.fromisoformat(r.json()["expires_at"])
    register_timeout = get_settings().stackd_launch_register_timeout_seconds
    assert abs(expires_at - (datetime.now(UTC) + timedelta(seconds=register_timeout))) < timedelta(
        seconds=30
    )
    row = await _row(launch_id)
    assert row.token_hash is not None and first not in row.token_hash

    second = await _token(client, pool, launch_id)
    assert second != first
    assert (await _register(client, first)).status_code == 401  # rotated out

    r = await _register(client, second)
    assert r.status_code == 200, r.text
    worker_id = r.json()["worker_id"]

    row = await _row(launch_id)
    assert row.state == LaunchState.registered and row.registered_at is not None
    assert row.token_hash is None and str(row.worker_id) == worker_id

    # Consumed: the same token never registers a second worker.
    again = await _register(client, second)
    assert again.status_code == 401
    assert again.headers["content-type"].startswith("application/problem+json")

    admin = await login(client, "admin")
    worker = next(
        w
        for w in (await client.get("/api/v1/workers", headers=admin)).json()
        if w["id"] == worker_id
    )
    assert worker["launch_id"] == launch_id and worker["pool_id"] == pool_id
    # Effective labels as for any registration: the pool's win.
    assert worker["labels"] == {"tier": "prod"}

    # A registered launch issues no more tokens.
    r = await client.post(f"/worker/v1/launches/{launch_id}/token", headers=pool)
    assert r.status_code == 409 and r.json()["code"] == "launch_not_registrable"


async def test_one_shot_worker_gets_a_row_of_its_own(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client)
    manual = await client.post(
        "/worker/v1/register", headers=pool, json={"name": "same-name", "runner": "local"}
    )
    assert manual.status_code == 200, manual.text
    launch_id = await _launch(pool_id)
    r = await _register(client, await _token(client, pool, launch_id), name="same-name")
    assert r.status_code == 200, r.text
    assert r.json()["worker_id"] != manual.json()["worker_id"]
    async with SessionLocal() as s:
        launch_ids = {
            w.launch_id
            for w in (
                await s.execute(select(Worker).where(Worker.pool_id == uuid.UUID(pool_id)))
            ).scalars()
        }
    assert launch_ids == {None, uuid.UUID(launch_id)}


async def test_expired_token_does_not_register(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    token = await _token(client, pool, launch_id)
    async with SessionLocal() as s:
        await s.execute(
            update(WorkerLaunch)
            .where(WorkerLaunch.id == uuid.UUID(launch_id))
            .values(token_expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await s.commit()
    assert (await _register(client, token)).status_code == 401
    assert (await _row(launch_id)).state == LaunchState.pending


async def test_unknown_launch_token_is_refused(client: httpx.AsyncClient) -> None:
    r = await _register(client, "stkl_" + "x" * 43)
    assert r.status_code == 401


async def test_launch_token_of_a_finished_launch_does_not_register(
    client: httpx.AsyncClient,
) -> None:
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    token = await _token(client, pool, launch_id)
    r = await _status(client, pool, launch_id, state="failed", error="RunTask: capacity")
    assert r.status_code == 200, r.text
    assert (await _register(client, token)).status_code == 401
    assert (await _row(launch_id)).token_hash is None


async def test_status_transitions(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    arn = "arn:aws:ecs:eu-west-3:123456789012:task/stackd/abc"

    r = await _status(client, pool, launch_id, state="launched", external_id=arn)
    assert r.status_code == 200, r.text
    assert r.json() == {"id": launch_id, "state": "launched"}
    row = await _row(launch_id)
    assert row.launched_at is not None and row.external_id == arn

    # Replaying the current state is a no-op — the first report's values stay.
    r = await _status(client, pool, launch_id, state="launched", external_id="other")
    assert r.status_code == 200 and r.json()["state"] == "launched"
    assert (await _row(launch_id)).external_id == arn

    # A launched launch's token still works: the task registers with it.
    r = await _register(client, await _token(client, pool, launch_id))
    assert r.status_code == 200, r.text

    for state in ("launched", "failed"):
        r = await _status(client, pool, launch_id, state=state)
        assert r.status_code == 409, r.text
        assert r.json()["code"] == "launch_state_conflict"
    assert (await _row(launch_id)).state == LaunchState.registered

    async with SessionLocal() as s:
        assert await mark_done(s, uuid.UUID(launch_id)) is not None
        await s.commit()
    row = await _row(launch_id)
    assert row.state == LaunchState.done and row.finished_at is not None
    assert (await _status(client, pool, launch_id, state="failed")).status_code == 409


async def test_status_refuses_an_unknown_state(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    for state in ("registered", "done", "pending"):
        assert (await _status(client, pool, launch_id, state=state)).status_code == 422


async def test_reported_failure_is_audited(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    assert (await _status(client, pool, launch_id, state="launched")).status_code == 200
    long_error = "ECS RunTask failed: " + "x" * 5000

    r = await _status(
        client, pool, launch_id, state="failed", error=long_error, external_id="arn:task/1"
    )
    assert r.status_code == 200 and r.json()["state"] == "failed"
    row = await _row(launch_id)
    assert row.finished_at is not None and row.external_id == "arn:task/1"
    assert row.error == long_error[:ERROR_MAX]

    # Replayed: 200, nothing new audited; the launch can no longer be launched.
    assert (
        await _status(client, pool, launch_id, state="failed", error="again")
    ).status_code == 200
    assert (await _status(client, pool, launch_id, state="launched")).status_code == 409
    r = await client.post(f"/worker/v1/launches/{launch_id}/token", headers=pool)
    assert r.status_code == 409

    async with SessionLocal() as s:
        events = list(
            (
                await s.execute(
                    select(AuditEvent).where(
                        AuditEvent.action == "worker.launch_failed",
                        AuditEvent.target_id == uuid.UUID(pool_id),
                    )
                )
            ).scalars()
        )
    (event,) = events
    assert event.actor_kind == AuditActorKind.worker and event.target_kind == "worker_pool"
    assert event.context == {
        "launch_id": launch_id,
        "error": long_error[:ERROR_MAX],
        "external_id": "arn:task/1",
    }


async def test_pending_launch_can_fail_directly(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    r = await _status(client, pool, launch_id, state="failed")
    assert r.status_code == 200, r.text
    row = await _row(launch_id)
    assert row.state == LaunchState.failed and row.error  # a default reason, never empty


async def test_launch_of_another_pool_is_not_found(client: httpx.AsyncClient) -> None:
    pool_id, _ = await _pool(client)
    _, other = await _pool(client)
    launch_id = await _launch(pool_id)
    for path in ("token", "status"):
        r = await client.post(
            f"/worker/v1/launches/{launch_id}/{path}", headers=other, json={"state": "launched"}
        )
        assert r.status_code == 404, r.text
        r = await client.post(
            f"/worker/v1/launches/{uuid.uuid4()}/{path}", headers=other, json={"state": "launched"}
        )
        assert r.status_code == 404, r.text
    r = await client.post(f"/worker/v1/launches/{launch_id}/token")
    assert r.status_code == 401
    r = await client.post(
        f"/worker/v1/launches/{launch_id}/token", headers={"Authorization": "Bearer nope"}
    )
    assert r.status_code == 401
    assert (await _row(launch_id)).state == LaunchState.pending


async def test_launches_list(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client)
    first = await _launch(pool_id)
    second = await _launch(pool_id)
    third = await _launch(pool_id)
    token = await _token(client, pool, second)
    assert (await _status(client, pool, third, state="failed", error="boom")).status_code == 200

    admin = await login(client, "admin")
    r = await client.get(f"/api/v1/worker-pools/{pool_id}/launches", headers=admin)
    assert r.status_code == 200, r.text
    assert [launch["id"] for launch in r.json()] == [third, second, first]
    assert token not in r.text and "token" not in r.text
    assert set(r.json()[0]) == {
        "id",
        "state",
        "run_id",
        "wakeups",
        "created_at",
        "launched_at",
        "registered_at",
        "finished_at",
        "external_id",
        "worker_id",
        "error",
        "last_wakeup_error",
    }
    assert r.json()[0]["state"] == "failed" and r.json()[0]["error"] == "boom"

    r = await client.get(f"/api/v1/worker-pools/{pool_id}/launches?limit=1", headers=admin)
    assert [launch["id"] for launch in r.json()] == [third]
    r = await client.get(f"/api/v1/worker-pools/{pool_id}/launches?limit=0", headers=admin)
    assert r.status_code == 422
    r = await client.get(f"/api/v1/worker-pools/{uuid.uuid4()}/launches", headers=admin)
    assert r.status_code == 404

    for persona in ("alice", "bob"):
        r = await client.get(
            f"/api/v1/worker-pools/{pool_id}/launches", headers=await login(client, persona)
        )
        assert r.status_code == 403, r.text


async def test_deleting_the_pool_deletes_its_launches(client: httpx.AsyncClient) -> None:
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    assert (await _register(client, await _token(client, pool, launch_id))).status_code == 200
    admin = await login(client, "admin")
    r = await client.delete(f"/api/v1/worker-pools/{pool_id}", headers=admin)
    assert r.status_code == 204, r.text
    async with SessionLocal() as s:
        assert await s.get(WorkerLaunch, uuid.UUID(launch_id)) is None


@pytest.fixture
def production(monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable[[], None]]:
    """A switch to production for the rest of the test (called after the dev-login setup)."""

    def switch() -> None:
        for k, v in {
            "STACKD_ENV": "production",
            "STACKD_DEV_AUTH": "false",
            "STACKD_PUBLIC_URL": "https://stackd.example.com",
            "STACKD_ALLOW_LOCAL_SIGNER": "true",
        }.items():
            monkeypatch.setenv(k, v)
        get_settings.cache_clear()

    yield switch
    monkeypatch.undo()
    get_settings.cache_clear()


async def test_refused_registration_keeps_the_token(
    client: httpx.AsyncClient, production: Callable[[], None]
) -> None:
    # The production runner gate is unchanged here: a refused worker does not burn the launch.
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    token = await _token(client, pool, launch_id)
    production()
    r = await _register(client, token)
    assert r.status_code == 403 and r.json()["code"] == "runner_not_allowed"
    row = await _row(launch_id)
    assert row.state == LaunchState.pending and row.token_hash is not None
    r = await client.post(
        "/worker/v1/register",
        headers={"Authorization": f"Bearer {token}"},
        json={"name": "one-shot", "runner": "docker"},
    )
    assert r.status_code == 200, r.text


async def test_deregister_marks_the_launch_done(client: httpx.AsyncClient) -> None:
    """A one-shot worker's clean exit (§7.6) ends its launch in the same transaction."""
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    r = await _register(client, await _token(client, pool, launch_id))
    assert r.status_code == 200, r.text
    wh = {"Authorization": f"Bearer {r.json()['worker_token']}"}

    assert (await client.post("/worker/v1/deregister", headers=wh)).status_code == 204
    row = await _row(launch_id)
    assert row.state == LaunchState.done and row.finished_at is not None
    async with SessionLocal() as s:
        worker = await s.get(Worker, uuid.UUID(r.json()["worker_id"]))
        assert worker is not None and worker.status == "offline"

    # Idempotent: a repeat changes nothing.
    assert (await client.post("/worker/v1/deregister", headers=wh)).status_code == 204
    again = await _row(launch_id)
    assert again.state == LaunchState.done and again.finished_at == row.finished_at


async def test_deregister_ends_the_launch_of_a_worker_already_offline(
    client: httpx.AsyncClient,
) -> None:
    """A one-shot worker marked offline by its silence before its deregistration arrives still
    ends its launch."""
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    r = await _register(client, await _token(client, pool, launch_id))
    wh = {"Authorization": f"Bearer {r.json()['worker_token']}"}
    async with SessionLocal() as s:
        await s.execute(
            update(Worker)
            .where(Worker.id == uuid.UUID(r.json()["worker_id"]))
            .values(status="offline")
        )
        await s.commit()
    assert (await client.post("/worker/v1/deregister", headers=wh)).status_code == 204
    assert (await _row(launch_id)).state == LaunchState.done


# Production runner gate (§7.4): `docker` from any worker; `isolated` only from a one-shot worker
# (registered with a launch token — its task is disposable per job); `local` never.
_GATE = [
    ("pool", "docker", True),
    ("pool", "isolated", False),
    ("pool", "local", False),
    ("launch", "docker", True),
    ("launch", "isolated", True),
    ("launch", "local", False),
]
_NO_RUN = {"opentofu": ["0.0.1"]}  # a version no run of the suite uses: the claim takes nothing


@pytest.mark.parametrize(("kind", "runner", "allowed"), _GATE)
async def test_production_runner_gate(
    client: httpx.AsyncClient,
    production: Callable[[], None],
    kind: str,
    runner: str,
    allowed: bool,
) -> None:
    pool_id, pool = await _pool(client)
    token = pool
    if kind == "launch":
        token = {"Authorization": f"Bearer {await _token(client, pool, await _launch(pool_id))}"}
    production()

    r = await client.post(
        "/worker/v1/register",
        headers=token,
        json={"name": _name(f"gate-{kind}"), "runner": runner, "tools": _NO_RUN},
    )
    if not allowed:
        assert r.status_code == 403, r.text
        assert r.json()["code"] == "runner_not_allowed"
        async with SessionLocal() as s:
            rejected = (
                (
                    await s.execute(
                        select(AuditEvent).where(
                            AuditEvent.action == "worker.rejected",
                            AuditEvent.target_id == uuid.UUID(pool_id),
                        )
                    )
                )
                .scalars()
                .all()
            )
        assert [(e.context or {}).get("runner") for e in rejected] == [runner]
        return
    assert r.status_code == 200, r.text
    wh = {"Authorization": f"Bearer {r.json()['worker_token']}"}
    claim = await client.post("/worker/v1/jobs/claim", headers=wh)
    assert claim.status_code == 204, claim.text


async def test_claim_rechecks_the_runner_against_the_token_kind(
    client: httpx.AsyncClient, production: Callable[[], None]
) -> None:
    """Workers registered before the API switched to production keep valid tokens: the claim
    applies the same gate — an `isolated` worker may claim only if it is a one-shot one."""
    pool_id, pool = await _pool(client)
    pooled = await client.post(
        "/worker/v1/register",
        headers=pool,
        json={"name": _name("pooled-isolated"), "runner": "isolated", "tools": _NO_RUN},
    )
    one_shot = await client.post(
        "/worker/v1/register",
        headers={"Authorization": f"Bearer {await _token(client, pool, await _launch(pool_id))}"},
        json={"name": _name("one-shot-isolated"), "runner": "isolated", "tools": _NO_RUN},
    )
    assert pooled.status_code == 200 and one_shot.status_code == 200
    production()

    r = await client.post(
        "/worker/v1/jobs/claim",
        headers={"Authorization": f"Bearer {pooled.json()['worker_token']}"},
    )
    assert r.status_code == 403 and r.json()["code"] == "runner_not_allowed"
    r = await client.post(
        "/worker/v1/jobs/claim",
        headers={"Authorization": f"Bearer {one_shot.json()['worker_token']}"},
    )
    assert r.status_code == 204, r.text


async def test_health_carries_the_pool_and_launch_ids(client: httpx.AsyncClient) -> None:
    """`/health` places the one-shot badge on its own: each worker's pool id and launch id."""
    pool_id, pool = await _pool(client)
    manual = await client.post(
        "/worker/v1/register", headers=pool, json={"name": "manual", "runner": "local"}
    )
    assert manual.status_code == 200, manual.text
    launch_id = await _launch(pool_id)
    one_shot = await _register(client, await _token(client, pool, launch_id))
    assert one_shot.status_code == 200, one_shot.text

    admin = await login(client, "admin")
    items = {
        w["id"]: w
        for w in (await client.get("/api/v1/health", headers=admin)).json()["workers"]["items"]
    }
    m, o = items[manual.json()["worker_id"]], items[one_shot.json()["worker_id"]]
    assert m["pool_id"] == pool_id and m["launch_id"] is None
    assert o["pool_id"] == pool_id and o["launch_id"] == launch_id


async def _listen(channel: str) -> tuple[asyncpg.Connection, list[dict]]:
    received: list[dict] = []
    conn = await asyncpg.connect(os.environ["DATABASE_URL"].replace("+asyncpg", ""))
    await conn.add_listener(
        channel, lambda _c, _pid, _ch, payload: received.append(json.loads(payload))
    )
    return conn, received


async def test_launch_changes_signal_the_pool_channel(client: httpx.AsyncClient) -> None:
    """Every change a pool's admins see sends a `launch_event` on `pool_<id>` (§5.3, §7.6): a new
    launch, each move, a wake-up's outcome — nothing for another pool's launches."""
    pool_id, pool = await _pool(client)
    other_id, _ = await _pool(client)
    conn, received = await _listen(f"pool_{pool_id}")
    try:
        launch_id = await _launch(pool_id)
        await _launch(other_id)
        async with SessionLocal() as s:
            await record_wakeup_error(s, uuid.UUID(launch_id), "HTTP 403")
            await s.commit()
        launched = await _status(client, pool, launch_id, state="launched", external_id="arn:t")
        assert launched.status_code == 200, launched.text
        r = await _register(client, await _token(client, pool, launch_id))
        assert r.status_code == 200, r.text
        wh = {"Authorization": f"Bearer {r.json()['worker_token']}"}
        assert (await client.post("/worker/v1/deregister", headers=wh)).status_code == 204
        failed = await _launch(pool_id)
        assert (await _status(client, pool, failed, state="failed")).status_code == 200
        await asyncio.sleep(0.5)  # let the notifications land
    finally:
        await conn.close()

    assert all(
        m["kind"] == "launch_event" and m["pool_id"] == pool_id and set(m) == _SIGNAL
        for m in received
    )
    assert [(m["launch_id"], m["state"]) for m in received] == [
        (launch_id, "pending"),
        (launch_id, "pending"),  # the wake-up's outcome
        (launch_id, "launched"),
        (launch_id, "registered"),
        (launch_id, "done"),
        (failed, "pending"),
        (failed, "failed"),
    ]


_SIGNAL = {"kind", "launch_id", "pool_id", "state"}


async def test_wakeup_error_is_kept_apart_from_the_terminal_error(
    client: httpx.AsyncClient,
) -> None:
    pool_id, pool = await _pool(client)
    launch_id = await _launch(pool_id)
    async with SessionLocal() as s:
        await record_wakeup_error(s, uuid.UUID(launch_id), "timeout")
        await s.commit()
    row = await _row(launch_id)
    assert row.last_wakeup_error == "timeout" and row.error is None

    admin = await login(client, "admin")
    (listed,) = (await client.get(f"/api/v1/worker-pools/{pool_id}/launches", headers=admin)).json()
    assert listed["last_wakeup_error"] == "timeout" and listed["error"] is None

    # The launcher's own failure is the terminal error; the wake-up's outcome stays as it was.
    assert (await _status(client, pool, launch_id, state="failed", error="boom")).status_code == 200
    row = await _row(launch_id)
    assert row.error == "boom" and row.last_wakeup_error == "timeout"
    # Recorded only while pending.
    async with SessionLocal() as s:
        await record_wakeup_error(s, uuid.UUID(launch_id), None)
        await s.commit()
    assert (await _row(launch_id)).last_wakeup_error == "timeout"


async def test_pool_channel_is_for_admins_only(client: httpx.AsyncClient) -> None:
    pool_id, _ = await _pool(client)
    async with SessionLocal() as s:
        users: dict[str, User] = {}
        for persona in ("admin", "alice", "bob"):
            headers = await login(client, persona)
            claims = decode_access_token(headers["Authorization"].removeprefix("Bearer "))
            user = await s.get(User, uuid.UUID(str(claims["sub"])))
            assert user is not None
            users[persona] = user
        assert await channel_for(f"pool:{pool_id}", users["admin"], s) == f"pool_{pool_id}"
        for persona in ("alice", "bob"):
            assert await channel_for(f"pool:{pool_id}", users[persona], s) is None, persona
        admin = users["admin"]
        assert await channel_for(f"pool:{uuid.uuid4()}", admin, s) is None
        assert await channel_for("pool:not-a-uuid", admin, s) is None


def test_launches_migrate_down_and_up(_database: str) -> None:
    from alembic import command
    from alembic.config import Config
    from sqlalchemy.ext.asyncio import create_async_engine

    async def schema() -> tuple[bool, bool]:
        engine = create_async_engine(os.environ["DATABASE_URL"])
        async with engine.connect() as conn:
            table = await conn.scalar(text("SELECT to_regclass('worker_launches') IS NOT NULL"))
            column = await conn.scalar(
                text(
                    "SELECT count(*) > 0 FROM information_schema.columns"
                    " WHERE table_name = 'workers' AND column_name = 'launch_id'"
                )
            )
        await engine.dispose()
        return bool(table), bool(column)

    cfg = Config()
    cfg.set_main_option("script_location", "migrations")
    command.downgrade(cfg, "0050")
    assert asyncio.run(schema()) == (False, False)
    command.upgrade(cfg, "head")
    assert asyncio.run(schema()) == (True, True)


def test_last_wakeup_error_migrates_down_and_up(_database: str) -> None:
    from alembic import command
    from alembic.config import Config
    from sqlalchemy.ext.asyncio import create_async_engine

    async def has_column() -> bool:
        engine = create_async_engine(os.environ["DATABASE_URL"])
        async with engine.connect() as conn:
            found = await conn.scalar(
                text(
                    "SELECT count(*) > 0 FROM information_schema.columns"
                    " WHERE table_name = 'worker_launches' AND column_name = 'last_wakeup_error'"
                )
            )
        await engine.dispose()
        return bool(found)

    cfg = Config()
    cfg.set_main_option("script_location", "migrations")
    command.downgrade(cfg, "0051")
    assert not asyncio.run(has_column())
    command.upgrade(cfg, "head")
    assert asyncio.run(has_column())
