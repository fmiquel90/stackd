"""Worker pools (SPECS §3.7): rotating the pool token, and editing the pool's routing labels."""

from __future__ import annotations

import httpx
from sqlalchemy import select

from tests.conftest_phase2 import login


async def _actions(pool_id: str) -> list[str]:
    import uuid

    from app.db import SessionLocal
    from app.models.audit import AuditEvent

    async with SessionLocal() as s:
        rows = await s.execute(
            select(AuditEvent.action).where(AuditEvent.target_id == uuid.UUID(pool_id))
        )
        return list(rows.scalars())


async def test_rotating_the_pool_token_revokes_the_old_one(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    pool = (
        await client.post("/api/v1/worker-pools", headers=admin, json={"name": "rotate-pool"})
    ).json()
    old = pool["token"]
    reg = await client.post(
        "/worker/v1/register", headers={"Authorization": f"Bearer {old}"}, json={"name": "w-rot"}
    )
    assert reg.status_code == 200
    worker = {"Authorization": f"Bearer {reg.json()['worker_token']}"}

    assert (
        await client.post(f"/api/v1/worker-pools/{pool['id']}/token", headers=bob)
    ).status_code == 403
    rotated = await client.post(f"/api/v1/worker-pools/{pool['id']}/token", headers=admin)
    assert rotated.status_code == 200, rotated.text
    new = rotated.json()["token"]
    assert new and new != old and rotated.json()["id"] == pool["id"]
    assert "token" not in (await client.get("/api/v1/worker-pools", headers=admin)).json()[0]

    refused = await client.post(
        "/worker/v1/register", headers={"Authorization": f"Bearer {old}"}, json={"name": "w2"}
    )
    assert refused.status_code == 401
    ok = await client.post(
        "/worker/v1/register", headers={"Authorization": f"Bearer {new}"}, json={"name": "w2"}
    )
    assert ok.status_code == 200
    # A registered worker keeps its own token.
    beat = await client.post("/worker/v1/heartbeat", headers=worker, json={"in_flight": 0})
    assert beat.status_code == 200
    assert "worker_pool.token_rotated" in await _actions(pool["id"])


async def test_pool_labels_are_editable_and_reach_registered_workers(
    client: httpx.AsyncClient,
) -> None:
    admin = await login(client, "admin")
    pool = (
        await client.post(
            "/api/v1/worker-pools",
            headers=admin,
            json={"name": "label-pool", "labels": {"tier": "dev"}},
        )
    ).json()
    reg = await client.post(
        "/worker/v1/register",
        headers={"Authorization": f"Bearer {pool['token']}"},
        json={"name": "w-lab", "labels": {"zone": "a", "tier": "prod"}},
    )
    worker_id = reg.json()["worker_id"]

    def labels_of(workers: list[dict]) -> dict:
        return next(w for w in workers if w["id"] == worker_id)["labels"]

    assert labels_of((await client.get("/api/v1/workers", headers=admin)).json()) == {
        "zone": "a",
        "tier": "dev",
    }

    upd = await client.patch(
        f"/api/v1/worker-pools/{pool['id']}",
        headers=admin,
        json={"labels": {"tier": "prod", "pool": "edge"}},
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["labels"] == {"tier": "prod", "pool": "edge"}
    assert labels_of((await client.get("/api/v1/workers", headers=admin)).json()) == {
        "zone": "a",
        "tier": "prod",
        "pool": "edge",
    }
    assert "worker_pool.updated" in await _actions(pool["id"])

    cleared = await client.patch(
        f"/api/v1/worker-pools/{pool['id']}", headers=admin, json={"labels": None}
    )
    assert cleared.json()["labels"] is None
    assert labels_of((await client.get("/api/v1/workers", headers=admin)).json()) == {"zone": "a"}

    bad = await client.patch(
        f"/api/v1/worker-pools/{pool['id']}", headers=admin, json={"labels": {"": "x"}}
    )
    assert bad.status_code == 422
    assert bad.json()["errors"][0]["loc"] == ["body", "labels"]
