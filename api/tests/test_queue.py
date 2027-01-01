"""The queue's blocking reasons (SPECS §12) and the claim latency metric (§20.1)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from sqlalchemy import update

from app.config import get_settings
from app.db import SessionLocal
from app.models.environment import Environment
from app.models.run import Run
from tests.conftest_phase2 import event, login, make_env, make_stack, register_worker

CHANGES = {"has_changes": True, "summary": {"add": 1, "change": 0, "destroy": 0}}


async def _reasons(client: httpx.AsyncClient, h: dict, env_id: str) -> dict[str, str | None]:
    queue = (await client.get("/api/v1/queue", headers=h)).json()
    return {q["run_id"]: q["blocking_reason"] for q in queue if q["environment_id"] == env_id}


async def _confirmed(client: httpx.AsyncClient, admin: dict, wh: dict, env_id: str) -> str:
    run = (await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})).json()
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 200
    await event(client, wh, run["id"], "phase_started", phase="planning")
    await event(client, wh, run["id"], "phase_finished", result=CHANGES)
    confirm = await client.post(f"/api/v1/runs/{run['id']}/confirm", headers=admin)
    assert confirm.status_code == 200, confirm.text
    return run["id"]


async def _set_confirmed_at(run_id: str, at: datetime) -> None:
    async with SessionLocal() as session:
        await session.execute(
            update(Run).where(Run.id == uuid.UUID(run_id)).values(confirmed_at=at)
        )
        await session.commit()


async def test_queue_affinity_hold_only_within_the_window(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-queue-affinity")
    env_id = await make_env(client, admin, await make_stack(client, admin, "q-aff"), "dev", "dev")

    run_id = await _confirmed(client, admin, wh, env_id)
    # Held for its plan worker — not reported as blocked by itself (`active_run`).
    assert (await _reasons(client, admin, env_id))[run_id] == "apply_affinity_hold"

    # A run queued behind it waits on the active (confirmed) run.
    queued = (
        await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    ).json()["id"]
    assert (await _reasons(client, admin, env_id))[queued] == "active_run"

    # Past the window any compatible worker takes it: no longer held.
    affinity = get_settings().stackd_apply_affinity_seconds
    await _set_confirmed_at(run_id, datetime.now(UTC) - timedelta(seconds=affinity + 5))
    assert (await _reasons(client, admin, env_id))[run_id] is None


async def test_queue_entries_carry_what_a_row_shows(client: httpx.AsyncClient) -> None:
    """Type and times come with the entry (§12): a client never reads the queued runs one by one."""
    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-queue-fields")
    env_id = await make_env(client, admin, await make_stack(client, admin, "q-row"), "dev", "dev")
    run = (
        await client.post(
            f"/api/v1/environments/{env_id}/runs", headers=admin, json={"type": "destroy"}
        )
    ).json()

    async def entry() -> dict:
        rows = (await client.get("/api/v1/queue", headers=admin)).json()
        return next(e for e in rows if e["run_id"] == run["id"])

    waiting = await entry()
    assert (waiting["type"], waiting["claimed_at"]) == ("destroy", None)
    assert waiting["created_at"] == run["created_at"]
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 200
    claimed = (await client.get(f"/api/v1/runs/{run['id']}", headers=admin)).json()["claimed_at"]
    assert claimed is not None and (await entry())["claimed_at"] == claimed


async def test_queue_reports_env_locked(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    await register_worker(client, admin, "pool-queue-locked")
    env_id = await make_env(client, admin, await make_stack(client, admin, "q-lock"), "dev", "dev")
    run_id = (
        await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    ).json()["id"]
    assert (await _reasons(client, admin, env_id))[run_id] is None

    async with SessionLocal() as session:
        await session.execute(
            update(Environment).where(Environment.id == uuid.UUID(env_id)).values(locked=True)
        )
        await session.commit()
    assert (await _reasons(client, admin, env_id))[run_id] == "env_locked"


async def test_apply_claim_latency_counts_from_confirmation(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.observability import metrics

    observed: list[float] = []
    monkeypatch.setattr(metrics.claim_latency, "observe", observed.append)

    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-queue-latency")
    env_id = await make_env(client, admin, await make_stack(client, admin, "q-lat"), "dev", "dev")
    run_id = await _confirmed(client, admin, wh, env_id)
    # The run was created an hour ago, confirmed 10 s ago: the apply waited ~10 s, not an hour.
    async with SessionLocal() as session:
        await session.execute(
            update(Run)
            .where(Run.id == uuid.UUID(run_id))
            .values(created_at=datetime.now(UTC) - timedelta(hours=1))
        )
        await session.commit()
    await _set_confirmed_at(run_id, datetime.now(UTC) - timedelta(seconds=10))

    observed.clear()
    claim = await client.post("/worker/v1/jobs/claim", headers=wh)
    assert claim.status_code == 200 and claim.json()["phase"] == "apply", claim.text
    assert len(observed) == 1 and 10 <= observed[0] < 60


async def test_queue_reports_claim_backoff(client: httpx.AsyncClient) -> None:
    """A run set aside by a transient job-build failure (§7.2) says so, with its retry time and
    attempt count, instead of reading as claimable."""
    from app.workers.claim import defer_claim

    admin = await login(client, "admin")
    await register_worker(client, admin, "pool-queue-backoff")
    env_id = await make_env(client, admin, await make_stack(client, admin, "q-back"), "dev", "dev")
    run_id = (
        await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    ).json()["id"]

    async def _entry() -> dict:
        queue = (await client.get("/api/v1/queue", headers=admin)).json()
        return next(q for q in queue if q["run_id"] == run_id)

    before = await _entry()
    assert (before["blocking_reason"], before["claimable_after"], before["claim_attempts"]) == (
        None,
        None,
        0,
    )

    async with SessionLocal() as session:
        await defer_claim(session, uuid.UUID(run_id))
        await defer_claim(session, uuid.UUID(run_id))
    backed_off = await _entry()
    assert backed_off["blocking_reason"] == "claim_backoff"
    assert backed_off["claim_attempts"] == 2
    until = datetime.fromisoformat(backed_off["claimable_after"])
    assert timedelta(seconds=5) < until - datetime.now(UTC) <= timedelta(seconds=20)

    # Once the backoff has passed the run is claimable again: no reason, the attempts kept.
    async with SessionLocal() as session:
        await session.execute(
            update(Run)
            .where(Run.id == uuid.UUID(run_id))
            .values(claimable_after=datetime.now(UTC) - timedelta(seconds=1))
        )
        await session.commit()
    after = await _entry()
    assert (after["blocking_reason"], after["claim_attempts"]) == (None, 2)


async def _space_run(client: httpx.AsyncClient, admin: dict, name: str) -> tuple[str, str, str]:
    """A queued run of a stack in a space of its own: (space, env, run)."""
    space = await client.post("/api/v1/spaces", headers=admin, json={"name": name})
    assert space.status_code == 201, space.text
    stack = await client.post(
        "/api/v1/stacks",
        headers=admin,
        json={
            "name": f"{name}-stack",
            "repo_url": "file:///repos/x",
            "tool_version": "1.12.0",
            "space_id": space.json()["id"],
        },
    )
    env_id = await make_env(client, admin, stack.json()["id"], "dev", "dev")
    run = await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    return space.json()["id"], env_id, run.json()["id"]


async def test_a_pool_serves_its_space_only(client: httpx.AsyncClient) -> None:
    """§3.7, §13: a worker never receives the secrets of another space's stacks."""
    admin = await login(client, "admin")
    outsider = await register_worker(client, admin, "pool-space-default")  # the default space
    space_id, env_id, run_id = await _space_run(client, admin, "isolated-a")

    assert (await client.post("/worker/v1/jobs/claim", headers=outsider)).status_code == 204
    assert (await _reasons(client, admin, env_id))[run_id] == "no_compatible_worker"

    insider = await register_worker(client, admin, "pool-space-own", space_id=space_id)
    assert (await _reasons(client, admin, env_id))[run_id] is None
    claim = await client.post("/worker/v1/jobs/claim", headers=insider)
    assert claim.status_code == 200 and claim.json()["job_id"] == run_id

    pools = (await client.get("/api/v1/worker-pools", headers=admin)).json()
    own = next(p for p in pools if p["name"] == "pool-space-own")
    workers = (await client.get("/api/v1/workers", headers=admin)).json()
    assert own["space_id"] == space_id
    assert [w["space_id"] for w in workers if w["pool_id"] == own["id"]] == [space_id]


async def test_locking_an_environment_holds_its_runs(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-env-lock")
    env_id = await make_env(client, admin, await make_stack(client, admin, "e-lock"), "dev", "dev")
    await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})

    url = f"/api/v1/environments/{env_id}"
    locked = await client.patch(url, headers=admin, json={"locked": True})
    assert locked.status_code == 200 and locked.json()["locked"] is True
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 204
    audit = (await client.get("/api/v1/audit", headers=admin)).json()
    update_event = next(a for a in audit if a["action"] == "environment.updated")
    assert update_event["context"]["changes"]["locked"] == {"before": False, "after": True}

    await client.patch(url, headers=admin, json={"locked": False})
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 200
