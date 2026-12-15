"""Run relations on every run response (SPECS §3.5): who ended a run, the runs it triggered, and
how runs sit on their environment's single active slot."""

from __future__ import annotations

import uuid

import httpx
from sqlalchemy import update

from tests.conftest_phase2 import event, login, make_env, make_stack, register_worker

CHANGES = {"has_changes": True, "summary": {"add": 1, "change": 0, "destroy": 0}}


async def _me(client: httpx.AsyncClient, h: dict[str, str]) -> str:
    return (await client.get("/api/v1/auth/me", headers=h)).json()["id"]


async def _run(client: httpx.AsyncClient, h: dict[str, str], run_id: str) -> dict:
    r = await client.get(f"/api/v1/runs/{run_id}", headers=h)
    assert r.status_code == 200, r.text
    return r.json()


async def test_slot_holder_and_queued_run_point_at_each_other(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    alice = await login(client, "alice")
    wh = await register_worker(client, admin, "pool-relations-slot")
    stack = await make_stack(client, admin, "relations-slot")
    env_id = await make_env(client, admin, stack, "dev", "dev")

    first = (
        await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    ).json()
    # Nothing holds the slot yet: a fresh queued run is blocked by nobody.
    assert first["blocked_by_run_id"] is None and first["waiting_run_ids"] == []
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 200
    await event(client, wh, first["id"], "phase_started", phase="planning")
    await event(client, wh, first["id"], "phase_finished", result=CHANGES)
    second = (
        await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    ).json()
    third = (
        await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    ).json()

    holder = await _run(client, admin, first["id"])
    assert holder["state"] == "unconfirmed"
    assert holder["waiting_run_ids"] == [second["id"], third["id"]]
    assert holder["blocked_by_run_id"] is None
    assert (await _run(client, admin, second["id"]))["blocked_by_run_id"] == first["id"]
    # The trigger's own response already says it.
    assert third["blocked_by_run_id"] == first["id"]

    # Lists carry them too, in both views.
    for view in ("full", "summary"):
        rows = (
            await client.get(f"/api/v1/environments/{env_id}/runs?view={view}", headers=admin)
        ).json()
        by_id = {r["id"]: r for r in rows}
        assert by_id[first["id"]]["waiting_run_ids"] == [second["id"], third["id"]]
        assert by_id[second["id"]]["blocked_by_run_id"] == first["id"]
        assert by_id[first["id"]]["ended_by_user_id"] is None

    # alice discards the holder: she ended it; the queued runs are no longer blocked by it.
    discarded = await client.post(f"/api/v1/runs/{first['id']}/discard", headers=alice)
    assert discarded.status_code == 200, discarded.text
    assert discarded.json()["ended_by_user_id"] == await _me(client, alice)
    assert discarded.json()["waiting_run_ids"] == []
    assert (await _run(client, admin, second["id"]))["blocked_by_run_id"] is None

    # admin cancels a queued run.
    canceled = await client.post(f"/api/v1/runs/{third['id']}/cancel", headers=admin)
    assert canceled.json()["state"] == "canceled"
    assert canceled.json()["ended_by_user_id"] == await _me(client, admin)
    # A run nobody ended keeps None.
    assert (await _run(client, admin, second["id"]))["ended_by_user_id"] is None


async def test_a_stop_carried_out_by_the_worker_names_who_asked(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-relations-stop")
    stack = await make_stack(client, admin, "relations-stop")
    env_id = await make_env(client, admin, stack, "dev", "dev")
    run = (await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})).json()
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 200
    await event(client, wh, run["id"], "phase_started", phase="planning")

    asked = await client.post(f"/api/v1/runs/{run['id']}/cancel", headers=admin)
    assert asked.json()["state"] == "planning"
    assert asked.json()["ended_by_user_id"] is None  # not ended yet
    assert (await event(client, wh, run["id"], "job_canceled", phase="planning")).status_code == 200
    ended = await _run(client, admin, run["id"])
    assert ended["state"] == "canceled"
    assert ended["ended_by_user_id"] == await _me(client, admin)


async def test_triggered_runs_are_listed_on_their_parent(client: httpx.AsyncClient) -> None:
    from app.db import SessionLocal
    from app.models.run import Run

    admin = await login(client, "admin")
    stack = await make_stack(client, admin, "relations-cascade")
    up = await make_env(client, admin, stack, "dev", "dev")
    down_a = await make_env(client, admin, stack, "staging", "staging")
    down_b = await make_env(client, admin, stack, "prod", "prod")
    parent = (await client.post(f"/api/v1/environments/{up}/runs", headers=admin, json={})).json()
    children = [
        (await client.post(f"/api/v1/environments/{e}/runs", headers=admin, json={})).json()["id"]
        for e in (down_a, down_b)
    ]
    # A cascade sets parent_run_id at creation (§9.2); not a state change.
    async with SessionLocal() as s:
        await s.execute(
            update(Run)
            .where(Run.id.in_([uuid.UUID(c) for c in children]))
            .values(parent_run_id=uuid.UUID(parent["id"]))
        )
        await s.commit()

    assert (await _run(client, admin, parent["id"]))["triggered_run_ids"] == children
    rows = (await client.get(f"/api/v1/environments/{up}/runs", headers=admin)).json()
    assert rows[0]["triggered_run_ids"] == children
    assert (await _run(client, admin, children[0]))["triggered_run_ids"] == []
