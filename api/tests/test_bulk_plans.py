"""Bulk plans (SPECS §24): read-only plans of many environments, asked for at once."""

from __future__ import annotations

import uuid
from typing import Any

import httpx
from sqlalchemy import func, select

from tests.conftest_phase2 import event, login, make_env, make_stack, register_worker

URL = "/api/v1/bulk-plans"
EMPTY = {"add": 0, "change": 0, "destroy": 0}


async def _space(client: httpx.AsyncClient, admin: dict[str, str], name: str) -> str:
    r = await client.post("/api/v1/spaces", headers=admin, json={"name": name})
    assert r.status_code == 201, r.text
    return str(r.json()["id"])


async def _env(
    client: httpx.AsyncClient, h: dict[str, str], space: str, stack: str, **kw: Any
) -> str:
    r = await client.post(
        "/api/v1/stacks",
        headers=h,
        json={"name": stack, "repo_url": "file:///r", "tool_version": "1.12.0", "space_id": space},
    )
    assert r.status_code == 201, r.text
    return await make_env(client, h, r.json()["id"], "dev", "dev", **kw)


async def _claim(client: httpx.AsyncClient, wh: dict[str, str]) -> dict[str, Any]:
    r = await client.post("/worker/v1/jobs/claim", headers=wh)
    assert r.status_code == 200, r.text
    return dict(r.json())


async def _planned(client: httpx.AsyncClient, wh: dict[str, str], job: str, **result: Any) -> None:
    await event(client, wh, job, "phase_started", phase="planning")
    r = await event(client, wh, job, "phase_finished", phase="planning", result=result)
    assert r.status_code == 200, r.text


async def _set_run(run_id: str, **fields: Any) -> None:
    from app.db import SessionLocal
    from app.models.run import Run

    async with SessionLocal() as s:
        run = await s.get(Run, uuid.UUID(run_id))
        for k, v in fields.items():
            setattr(run, k, v)
        await s.commit()


async def test_a_bulk_plan_sorts_what_came_out_and_never_applies(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin, "bulk-outcomes")
    wh = await register_worker(client, admin, "bulk-outcomes", space_id=space)
    names = ["a-same", "b-change", "c-output", "d-mock", "e-warn", "f-fail", "g-run", "h-wait"]
    # Autodeploy: a tracked run would apply by itself.
    envs = [await _env(client, admin, space, n, autodeploy=True) for n in names]

    r = await client.post(
        URL, headers=admin, json={"space_id": space, "environment_ids": [*envs, envs[0]]}
    )
    assert r.status_code == 201, r.text
    bulk = r.json()
    assert bulk["created_by"]["email"] == "admin@dev.local"
    assert bulk["counts"] == {
        "waiting": 8, "running": 0, "review": 0, "failed": 0, "unchanged": 0, "canceled": 0
    }  # fmt: skip
    assert [x["stack_name"] for x in bulk["runs"]] == names
    jobs = {x["stack_name"]: x["run_id"] for x in bulk["runs"]}

    for _ in range(7):
        job = await _claim(client, wh)
        assert (job["phase"], job["cred_phase"], job["save_plan"]) == ("plan", "plan", False)
        assert job["environment"]["commit_sha"] is None  # the head of the env's own branch
    warn = {"name": "cost", "status": "warn", "output": "expensive"}
    await _set_run(jobs["d-mock"], used_mocks=True)
    await _planned(client, wh, jobs["a-same"], has_changes=False, summary=EMPTY, checks=[])
    await _planned(
        client, wh, jobs["b-change"], has_changes=True, summary={**EMPTY, "destroy": 2}, checks=[]
    )
    # Only outputs change: no resource counted, and still something to read.
    await _planned(client, wh, jobs["c-output"], has_changes=True, summary=EMPTY, checks=[])
    await _planned(client, wh, jobs["d-mock"], has_changes=False, summary=EMPTY, checks=[])
    await _planned(client, wh, jobs["e-warn"], has_changes=False, summary=EMPTY, checks=[warn])
    await event(
        client, wh, jobs["f-fail"], "job_failed", phase="planning", result={"error": "boom"}
    )

    got = (await client.get(f"{URL}/{bulk['id']}", headers=admin)).json()
    assert {x["stack_name"]: x["outcome"] for x in got["runs"]} == {
        "a-same": "unchanged",
        "b-change": "review",
        "c-output": "review",
        "d-mock": "review",
        "e-warn": "review",
        "f-fail": "failed",
        "g-run": "running",
        "h-wait": "waiting",
    }
    by = {x["stack_name"]: x for x in got["runs"]}
    assert (by["b-change"]["has_changes"], by["b-change"]["plan_summary"]["destroy"]) == (True, 2)
    assert by["c-output"]["has_changes"] is True and by["e-warn"]["warned_checks"] == ["cost"]
    assert by["d-mock"]["used_mocks"] and by["g-run"]["has_changes"] is None
    assert by["b-change"]["autodeploy"] is True
    [listed] = (await client.get(URL, headers=admin, params={"space_id": space})).json()
    assert listed["id"] == bulk["id"] and listed["counts"] == got["counts"]
    assert listed["counts"]["review"] == 4

    # Plan-only even with changes on an autodeploy env: over, and it cannot be confirmed.
    run = (await client.get(f"/api/v1/runs/{jobs['b-change']}", headers=admin)).json()
    assert (run["state"], run["type"], run["bulk_plan_id"]) == ("finished", "proposed", bulk["id"])
    r = await client.post(f"/api/v1/runs/{jobs['b-change']}/confirm", headers=admin)
    assert r.status_code == 409, r.text


async def test_bulk_runs_go_after_everyone_elses_and_before_drift_checks(
    client: httpx.AsyncClient,
) -> None:
    from app.db import SessionLocal
    from app.enums import RunType, TriggeredBy
    from app.models.environment import Environment
    from app.runs.service import trigger_run

    admin = await login(client, "admin")
    space = await _space(client, admin, "bulk-order")
    wh = await register_worker(client, admin, "bulk-order", space_id=space)
    bulk_env = await _env(client, admin, space, "order-bulk")
    other = await _env(client, admin, space, "order-other")
    drifting = await _env(client, admin, space, "order-drift")
    async with SessionLocal() as s:
        env = await s.get(Environment, uuid.UUID(drifting))
        assert env is not None
        drift = await trigger_run(
            s,
            env,
            run_type=RunType.proposed,
            triggered_by=TriggeredBy.schedule,
            commit_sha="a" * 40,
            is_drift=True,
        )
        drift_id = str(drift.id)
    bulk = (
        await client.post(
            URL, headers=admin, json={"space_id": space, "environment_ids": [bulk_env]}
        )
    ).json()
    later = (await client.post(f"/api/v1/environments/{other}/runs", headers=admin, json={})).json()
    queue = {e["run_id"]: e for e in (await client.get("/api/v1/queue", headers=admin)).json()}
    assert queue[bulk["runs"][0]["run_id"]]["bulk_plan_id"] == bulk["id"]
    assert queue[later["id"]]["bulk_plan_id"] is None
    claimed = [(await _claim(client, wh))["job_id"] for _ in range(3)]
    assert claimed == [later["id"], bulk["runs"][0]["run_id"], drift_id]  # the oldest goes last


async def test_a_bulk_run_gets_the_secrets_of_its_environment(client: httpx.AsyncClient) -> None:
    """It plans the env's own branch, as any plan a writer triggers — not a pull request's code
    (§13). Without them every plan would fail or lie."""
    admin = await login(client, "admin")
    space = await _space(client, admin, "bulk-secrets")
    wh = await register_worker(client, admin, "bulk-secrets", space_id=space)
    env = await _env(client, admin, space, "secrets-bulk")
    r = await client.post(
        f"/api/v1/environments/{env}/variables",
        headers=admin,
        json={
            "kind": "environment",
            "name": "API_TOKEN",
            "value": "s3cret-value",
            "sensitive": True,
        },
    )
    assert r.status_code == 201, r.text
    r = await client.patch(
        f"/api/v1/environments/{env}", headers=admin, json={"managed_state": False}
    )
    assert r.status_code == 200, r.text
    await client.post(URL, headers=admin, json={"space_id": space, "environment_ids": [env]})
    job = await _claim(client, wh)
    assert job["observe_state"] is True  # reviewed code: its look at the state counts (§19.7)
    assert job["sensitive_env"] == {"API_TOKEN": "s3cret-value"}
    assert "s3cret-value" in job["mask_values"]


async def test_cancel_stops_what_has_not_started(client: httpx.AsyncClient) -> None:
    from app.db import SessionLocal
    from app.models.audit import AuditEvent
    from app.models.notification import NotificationOutbox
    from app.models.user_notification import UserNotification

    admin = await login(client, "admin")
    space = await _space(client, admin, "bulk-cancel")
    wh = await register_worker(client, admin, "bulk-cancel", space_id=space)
    envs = [await _env(client, admin, space, f"cancel-{i}") for i in range(3)]
    bulk = (
        await client.post(URL, headers=admin, json={"space_id": space, "environment_ids": envs})
    ).json()
    started = (await _claim(client, wh))["job_id"]
    for _ in range(2):  # idempotent
        r = await client.post(f"{URL}/{bulk['id']}/cancel", headers=admin)
        assert r.status_code == 200, r.text
        assert (r.json()["counts"]["canceled"], r.json()["counts"]["running"]) == (2, 1)
    await _planned(client, wh, started, has_changes=False, summary=EMPTY, checks=[])
    got = (await client.get(f"{URL}/{bulk['id']}", headers=admin)).json()
    assert got["counts"]["unchanged"] == 1

    async with SessionLocal() as s:
        actions = await s.execute(
            select(AuditEvent.action, AuditEvent.context)
            .where(AuditEvent.target_id == uuid.UUID(bulk["id"]))
            .order_by(AuditEvent.id)
        )
        assert [(a, c.get("environments"), c.get("canceled_runs")) for a, c in actions] == [
            ("bulk_plan.created", 3, None),
            ("bulk_plan.canceled", None, 2),
        ]
        # One page to read, not one message per run.
        ids = [uuid.UUID(x["run_id"]) for x in bulk["runs"]]
        for model in (NotificationOutbox, UserNotification):
            n = await s.scalar(select(func.count()).where(model.run_id.in_(ids)))
            assert n == 0


async def test_who_may_ask_for_a_bulk_plan(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    space = await _space(client, admin, "bulk-rights")
    env = await _env(client, admin, space, "rights-1")
    elsewhere = await make_env(
        client, admin, await make_stack(client, admin, "bulk-elsewhere"), "dev", "dev"
    )
    body = {"space_id": space, "environment_ids": [env]}
    users = (await client.get("/api/v1/users", headers=admin)).json()
    bob_id = next(u["id"] for u in users if u["email"] == "bob@dev.local")

    async def grant(role: str) -> None:
        r = await client.put(
            f"/api/v1/spaces/{space}/members", headers=admin, json={"user_id": bob_id, "role": role}
        )
        assert r.status_code == 200, r.text

    bulk = (await client.post(URL, headers=admin, json=body)).json()
    one = f"{URL}/{bulk['id']}"
    outsider = [
        await client.post(URL, headers=bob, json=body),
        await client.get(URL, headers=bob, params={"space_id": space}),
        await client.get(one, headers=bob),
    ]
    assert {r.status_code for r in outsider} <= {403, 404}
    await grant("reader")
    assert (await client.get(one, headers=bob)).status_code == 200
    assert (await client.post(URL, headers=bob, json=body)).status_code == 403
    assert (await client.post(f"{one}/cancel", headers=bob)).status_code == 403
    await grant("writer")
    assert (await client.post(URL, headers=bob, json=body)).status_code == 201

    # All or nothing: an environment of another space, or none at all, creates nothing.
    before = len((await client.get(URL, headers=admin, params={"space_id": space})).json())
    for ids in ([env, elsewhere], [str(uuid.uuid4())], []):
        r = await client.post(URL, headers=admin, json={**body, "environment_ids": ids})
        assert r.status_code == 422, r.text
    after = (await client.get(URL, headers=admin, params={"space_id": space})).json()
    assert len(after) == before
    assert (await client.get(f"{URL}/{uuid.uuid4()}", headers=admin)).status_code == 404
