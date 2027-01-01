"""`GET /spaces/{id}/overview` and `GET /environments` (SPECS §12): one read for a whole space, the
runs that decide an environment's state and no others, membership, and a fixed number of queries."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from tests.conftest_phase2 import login, make_env

T0 = datetime(2026, 10, 10, 12, tzinfo=UTC)


async def _space(client: httpx.AsyncClient, admin: dict[str, str]) -> str:
    r = await client.post(
        "/api/v1/spaces", headers=admin, json={"name": f"ov-{uuid.uuid4().hex[:8]}"}
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _stack(client: httpx.AsyncClient, h: dict[str, str], space_id: str, name: str) -> str:
    r = await client.post(
        "/api/v1/stacks",
        headers=h,
        json={
            "name": f"{name}-{uuid.uuid4().hex[:8]}",
            "repo_url": "file:///repos/x",
            "tool_version": "1.12.0",
            "space_id": space_id,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _runs(env_id: str, *rows: dict[str, Any]) -> list[str]:
    """History rows straight into `runs`, one minute apart, oldest first."""
    from app.db import SessionLocal
    from app.enums import RunState, RunType, TriggeredBy
    from app.models.run import Run

    async with SessionLocal() as session:
        runs = []
        for i, row in enumerate(rows):
            at = T0 + timedelta(minutes=i)
            state = RunState(row["state"])
            over = row["state"] in ("finished", "failed", "discarded", "canceled")
            runs.append(
                Run(
                    environment_id=uuid.UUID(env_id),
                    type=RunType(row.get("type", "tracked")),
                    state=state,
                    triggered_by=TriggeredBy(row.get("by", "manual")),
                    commit_sha=row.get("sha"),
                    check_results={"results": [{"name": "c", "status": "ok"}]},
                    variable_provenance={"x": {"source": "env"}},
                    created_at=at,
                    finished_at=at if over else None,
                )
            )
        session.add_all(runs)
        await session.commit()
        return [str(r.id) for r in runs]


@contextmanager
def _counted() -> Iterator[list[str]]:
    from sqlalchemy import event as sa_event

    from app.db import get_engine

    seen: list[str] = []

    def count(
        conn: Any, cursor: Any, statement: str, parameters: Any, context: Any, many: bool
    ) -> None:
        seen.append(statement)

    engine = get_engine().sync_engine
    sa_event.listen(engine, "before_cursor_execute", count)
    try:
        yield seen
    finally:
        sa_event.remove(engine, "before_cursor_execute", count)


async def _overview(
    client: httpx.AsyncClient, h: dict[str, str], space_id: str
) -> dict[str, dict[str, Any]]:
    r = await client.get(f"/api/v1/spaces/{space_id}/overview", headers=h)
    assert r.status_code == 200, r.text
    return {e["id"]: e for e in r.json()["environments"]}


async def test_an_environment_carries_only_the_runs_that_decide_its_state(
    client: httpx.AsyncClient,
) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)
    stack = await _stack(client, admin, space, "a")
    failed = await make_env(client, admin, stack, "dev", "dev")
    idle = await make_env(client, admin, stack, "staging", "staging")
    never = await make_env(client, admin, stack, "prod", "prod")

    drift = {"type": "proposed", "by": "schedule"}
    rows = await _runs(
        failed,
        {"state": "finished", "sha": "old"},
        {"state": "finished", "sha": "deployed"},  # the deployed commit
        {"state": "failed", "sha": "broken"},  # the last real outcome
        {"state": "discarded"},
        {"state": "canceled"},
        {"state": "finished", "type": "command"},
        {"state": "finished", "type": "proposed", "by": "webhook"},
        {"state": "finished", **drift},
        {"state": "unconfirmed"},  # holds the env
        {"state": "queued"},
        {"state": "queued", **drift},
    )
    destroyed = await _runs(
        idle, {"state": "finished"}, {"state": "finished", "type": "destroy"}, {"state": "canceled"}
    )

    envs = await _overview(client, admin, space)
    # Newest first: what is not over, then the last outcome, then the last finished tracked run.
    assert [r["id"] for r in envs[failed]["runs"]] == [rows[i] for i in (10, 9, 8, 2, 1)]
    assert [r["id"] for r in envs[idle]["runs"]] == [destroyed[1], destroyed[0]]
    assert envs[never]["runs"] == []

    # The run relations (§3.5) as the run list gives them, and none of the heavy JSONB.
    holder = envs[failed]["runs"][2]
    assert holder["waiting_run_ids"] == [rows[9], rows[10]]
    assert envs[failed]["runs"][1]["blocked_by_run_id"] == rows[8]
    assert "check_results" not in holder and "variable_provenance" not in holder

    # The environment itself is the one its own route returns, staleness included.
    for env_id, env in envs.items():
        alone = (await client.get(f"/api/v1/environments/{env_id}", headers=admin)).json()
        assert {k: v for k, v in env.items() if k != "runs"} == alone
    assert envs[failed]["last_applied_sha"] == "deployed"


async def test_the_overview_is_the_space_and_nothing_else(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    # The dev login enrolls a new user in the spaces that exist: before these two are created.
    bob = await login(client, "bob")
    mine, other = await _space(client, admin), await _space(client, admin)
    b = await _stack(client, admin, mine, "b")
    a = await _stack(client, admin, mine, "a")
    empty = await _stack(client, admin, mine, "c")
    elsewhere = await make_env(client, admin, await _stack(client, admin, other, "x"), "dev", "dev")
    env = await make_env(client, admin, b, "dev", "dev")
    await _runs(elsewhere, {"state": "unconfirmed"})

    body = (await client.get(f"/api/v1/spaces/{mine}/overview", headers=admin)).json()
    assert [s["id"] for s in body["stacks"]] == [a, b, empty]  # by name; no environment: listed
    assert [e["id"] for e in body["environments"]] == [env]

    # bob is a member of neither: refused, whether the space exists or not.
    for space_id in (mine, str(uuid.uuid4())):
        r = await client.get(f"/api/v1/spaces/{space_id}/overview", headers=bob)
        assert r.status_code == 403
    missing = await client.get(f"/api/v1/spaces/{uuid.uuid4()}/overview", headers=admin)
    assert missing.status_code == 404
    assert (await client.get(f"/api/v1/spaces/{mine}/overview")).status_code == 401

    # A reader of the space reads it, and /environments then lists its environments, not the
    # other space's.
    users = (await client.get("/api/v1/users", headers=admin)).json()
    bob_id = next(u["id"] for u in users if u["email"] == "bob@dev.local")
    listed = {e["id"] for e in (await client.get("/api/v1/environments", headers=bob)).json()}
    assert env not in listed and elsewhere not in listed
    granted = await client.put(
        f"/api/v1/spaces/{mine}/members",
        headers=admin,
        json={"user_id": bob_id, "role": "reader", "allowed_tiers": []},
    )
    assert granted.status_code == 200
    assert set(await _overview(client, bob, mine)) == {env}
    listed = {e["id"] for e in (await client.get("/api/v1/environments", headers=bob)).json()}
    assert env in listed and elsewhere not in listed
    everything = (await client.get("/api/v1/environments", headers=admin)).json()
    assert {env, elsewhere} <= {e["id"] for e in everything}


async def test_the_number_of_queries_does_not_grow_with_the_space(
    client: httpx.AsyncClient,
) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)

    async def add() -> None:
        stack = await _stack(client, admin, space, "s")
        for name in ("dev", "staging"):
            env = await make_env(client, admin, stack, name, name)
            await _runs(env, {"state": "finished"}, {"state": "canceled"}, {"state": "queued"})

    async def queries(path: str) -> int:
        with _counted() as seen:
            assert (await client.get(path, headers=admin)).status_code == 200
        return len(seen)

    paths = (f"/api/v1/spaces/{space}/overview", "/api/v1/environments")
    await add()
    small = [await queries(p) for p in paths]
    for _ in range(4):
        await add()
    assert [await queries(p) for p in paths] == small
