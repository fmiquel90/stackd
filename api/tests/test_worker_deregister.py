"""Deregistration on a clean agent exit (SPECS §7.1), and the apply affinity hold (§7.2) that no
longer waits for an offline plan worker."""

from __future__ import annotations

import httpx

from tests.conftest_phase2 import event, login, make_env, make_stack, register_worker

CHANGES = {"has_changes": True, "summary": {"add": 1, "change": 0, "destroy": 0}}


async def _status(client: httpx.AsyncClient, admin: dict[str, str], name: str) -> str:
    workers = (await client.get("/api/v1/workers", headers=admin)).json()
    return next(w for w in workers if w["name"] == name)["status"]


async def _confirmed(client: httpx.AsyncClient, admin: dict, wh: dict, env_id: str) -> str:
    run = (await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})).json()
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 200
    await event(client, wh, run["id"], "phase_started", phase="planning")
    await event(client, wh, run["id"], "phase_finished", result=CHANGES)
    confirm = await client.post(f"/api/v1/runs/{run['id']}/confirm", headers=admin)
    assert confirm.status_code == 200, confirm.text
    return run["id"]


async def _reason(client: httpx.AsyncClient, h: dict, run_id: str) -> str | None:
    queue = (await client.get("/api/v1/queue", headers=h)).json()
    return next(q["blocking_reason"] for q in queue if q["run_id"] == run_id)


async def test_deregister_marks_the_worker_offline_idempotently(
    client: httpx.AsyncClient,
) -> None:
    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-dereg", "agent-dereg")
    assert await _status(client, admin, "agent-dereg") == "idle"

    assert (await client.post("/worker/v1/deregister", headers=wh)).status_code == 204
    assert await _status(client, admin, "agent-dereg") == "offline"
    assert (await client.post("/worker/v1/deregister", headers=wh)).status_code == 204
    assert await _status(client, admin, "agent-dereg") == "offline"


async def test_deregister_needs_a_worker_token(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    pool = await client.post("/api/v1/worker-pools", headers=admin, json={"name": "pool-dereg-pt"})
    pool_token = {"Authorization": f"Bearer {pool.json()['token']}"}
    assert (await client.post("/worker/v1/deregister")).status_code == 401
    assert (await client.post("/worker/v1/deregister", headers=pool_token)).status_code == 401
    assert (await client.post("/worker/v1/deregister", headers=admin)).status_code == 401


async def test_deregister_leaves_the_workers_runs_alone(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-dereg-runs")
    env_id = await make_env(
        client, admin, await make_stack(client, admin, "dereg-runs"), "d", "dev"
    )
    run = (await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})).json()
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 200
    await event(client, wh, run["id"], "phase_started", phase="planning")

    assert (await client.post("/worker/v1/deregister", headers=wh)).status_code == 204
    after = (await client.get(f"/api/v1/runs/{run['id']}", headers=admin)).json()
    assert after["state"] == "planning"


async def test_affinity_hold_waits_for_an_online_plan_worker(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    planner = await register_worker(client, admin, "pool-aff-online", "planner")
    other = await register_worker(client, admin, "pool-aff-online-2", "other")
    env_id = await make_env(client, admin, await make_stack(client, admin, "aff-on"), "d", "dev")
    run_id = await _confirmed(client, admin, planner, env_id)

    assert (await client.post("/worker/v1/jobs/claim", headers=other)).status_code == 204
    assert await _reason(client, admin, run_id) == "apply_affinity_hold"
    claim = await client.post("/worker/v1/jobs/claim", headers=planner)
    assert claim.status_code == 200, claim.text
    assert (claim.json()["job_id"], claim.json()["phase"]) == (run_id, "apply")


async def test_no_affinity_hold_for_a_deregistered_plan_worker(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    planner = await register_worker(client, admin, "pool-aff-gone", "planner-gone")
    other = await register_worker(client, admin, "pool-aff-gone-2", "other-gone")
    env_id = await make_env(client, admin, await make_stack(client, admin, "aff-off"), "d", "dev")
    run_id = await _confirmed(client, admin, planner, env_id)

    assert (await client.post("/worker/v1/deregister", headers=planner)).status_code == 204
    # Within the affinity window, but nobody to hold it for: not reported held, claimed at once.
    assert await _reason(client, admin, run_id) is None
    claim = await client.post("/worker/v1/jobs/claim", headers=other)
    assert claim.status_code == 200, claim.text
    assert (claim.json()["job_id"], claim.json()["phase"]) == (run_id, "apply")
