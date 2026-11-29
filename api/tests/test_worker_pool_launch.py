"""On-demand launch configuration of a worker pool (SPECS §3.7, §7.6): the write-only wake-up key,
the on_demand completeness rule (422 from the API, CHECK in the DB), https in production, the audit
trail without the key, the wake-up probe, export/import without the key."""

from __future__ import annotations

import json
import os
import uuid
from collections.abc import Callable, Iterator

import httpx
import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError

from app import ratelimit
from app.config import get_settings
from app.crypto import decrypt
from app.db import SessionLocal
from app.models.audit import AuditEvent
from app.models.worker import WorkerPool
from app.security import hash_token
from tests.conftest_phase2 import login

KEY = "wk-SECRET-0123456789abcdef"
URL = "http://launcher.test/prod"
TOOLS = {"opentofu": ["1.12.2"]}
ON_DEMAND = {"launch_mode": "on_demand", "wakeup_url": URL, "wakeup_api_key": KEY, "tools": TOOLS}


def _name(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


async def _create(client: httpx.AsyncClient, h: dict, **body: object) -> httpx.Response:
    return await client.post("/api/v1/worker-pools", headers=h, json={"name": _name("p"), **body})


async def _audits(pool_id: str, action: str) -> list[AuditEvent]:
    async with SessionLocal() as s:
        rows = await s.execute(
            select(AuditEvent)
            .where(AuditEvent.target_id == uuid.UUID(pool_id), AuditEvent.action == action)
            .order_by(AuditEvent.created_at)
        )
        return list(rows.scalars())


@pytest.fixture(autouse=True)
def _fresh_rate_limits() -> Iterator[None]:
    ratelimit._reset()
    yield
    ratelimit._reset()


async def test_defaults_to_manual(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    r = await _create(client, admin)
    assert r.status_code == 201, r.text
    out = r.json()
    assert out["launch_mode"] == "manual"
    assert out["wakeup_url"] is None and out["tools"] is None
    assert out["wakeup_api_key_set"] is False and out["max_launches"] == 5
    assert "wakeup_api_key" not in out


async def test_on_demand_pool_key_is_write_only(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    r = await _create(client, admin, max_launches=7, **ON_DEMAND)
    assert r.status_code == 201, r.text
    out = r.json()
    assert KEY not in r.text
    assert out["launch_mode"] == "on_demand" and out["wakeup_api_key_set"] is True
    assert out["wakeup_url"] == URL and out["tools"] == TOOLS and out["max_launches"] == 7

    listing = await client.get("/api/v1/worker-pools", headers=admin)
    assert KEY not in listing.text
    mine = next(p for p in listing.json() if p["id"] == out["id"])
    assert mine["wakeup_api_key_set"] is True and "wakeup_api_key" not in mine

    async with SessionLocal() as s:
        pool = await s.get(WorkerPool, uuid.UUID(out["id"]))
        assert pool is not None and pool.wakeup_api_key_enc is not None
        assert KEY.encode() not in pool.wakeup_api_key_enc
        assert decrypt(pool.wakeup_api_key_enc) == KEY

    (created,) = await _audits(out["id"], "worker_pool.created")
    assert created.context["wakeup_api_key"] == "set"
    assert created.context["launch_mode"] == "on_demand"
    assert KEY not in json.dumps(created.context)


@pytest.mark.parametrize(
    "body",
    [
        {**ON_DEMAND, "wakeup_api_key": None},
        {**ON_DEMAND, "wakeup_url": None},
        {**ON_DEMAND, "tools": None},
        {**ON_DEMAND, "tools": {}},
        {**ON_DEMAND, "tools": {"opentofu": []}},
        {**ON_DEMAND, "tools": {"opentofu": ["1.12"]}},  # a series names no binary
        {**ON_DEMAND, "tools": {"pulumi": ["3.0.0"]}},
        {**ON_DEMAND, "wakeup_url": "ftp://launcher.test"},
        {**ON_DEMAND, "wakeup_url": "/relative/path"},
        {**ON_DEMAND, "wakeup_url": "https://user:pw@launcher.test"},
        {**ON_DEMAND, "wakeup_url": "https://launcher.test/prod#frag"},
        {**ON_DEMAND, "wakeup_url": "https://launcher.test/prod?stage=1"},
        {**ON_DEMAND, "wakeup_api_key": "two words"},
        {**ON_DEMAND, "wakeup_api_key": "line\r\nx-injected: 1"},
        {**ON_DEMAND, "launch_mode": "always"},
        {**ON_DEMAND, "max_launches": 0},
        {**ON_DEMAND, "max_launches": 101},
    ],
)
async def test_create_refuses_an_invalid_launch_config(
    client: httpx.AsyncClient, body: dict
) -> None:
    admin = await login(client, "admin")
    r = await _create(client, admin, **body)
    assert r.status_code == 422, r.text
    assert all(e["loc"][0] == "body" and len(e["loc"]) >= 2 for e in r.json()["errors"])


async def test_create_locates_each_missing_field(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    r = await _create(client, admin, launch_mode="on_demand", wakeup_url=URL)
    assert r.status_code == 422, r.text
    assert [e["loc"] for e in r.json()["errors"]] == [
        ["body", "wakeup_api_key"],
        ["body", "tools"],
    ]


async def test_update_rules_and_audit(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    pool = (await _create(client, admin)).json()
    url = f"/api/v1/worker-pools/{pool['id']}"

    # Switching to on_demand needs the whole config.
    r = await client.patch(url, headers=admin, json={"launch_mode": "on_demand"})
    assert r.status_code == 422
    assert r.headers["content-type"] == "application/problem+json"
    # One field error per missing field, located like a body validator's (§1, RFC 9457).
    assert [(e["loc"], e["type"]) for e in r.json()["errors"]] == [
        (["body", "wakeup_url"], "missing"),
        (["body", "wakeup_api_key"], "missing"),
        (["body", "tools"], "missing"),
    ]

    r = await client.patch(url, headers=admin, json=ON_DEMAND)
    assert r.status_code == 200, r.text
    assert r.json()["wakeup_api_key_set"] is True and KEY not in r.text

    # Updating without the key keeps it.
    r = await client.patch(url, headers=admin, json={"max_launches": 3})
    assert r.status_code == 200 and r.json()["max_launches"] == 3
    assert r.json()["wakeup_api_key_set"] is True

    # Clearing the key of an on_demand pool is refused; clearing it on the way to manual is not.
    r = await client.patch(url, headers=admin, json={"wakeup_api_key": None})
    assert r.status_code == 422
    assert [e["loc"] for e in r.json()["errors"]] == [["body", "wakeup_api_key"]]
    r = await client.patch(
        url, headers=admin, json={"launch_mode": "manual", "wakeup_api_key": None}
    )
    assert r.status_code == 200
    assert r.json()["launch_mode"] == "manual" and r.json()["wakeup_api_key_set"] is False
    assert r.json()["wakeup_url"] == URL  # the rest of the config stays for the next switch

    # Rotating the key while manual.
    r = await client.patch(url, headers=admin, json={"wakeup_api_key": "rotated-key"})
    assert r.status_code == 200 and r.json()["wakeup_api_key_set"] is True

    for bad in ({"name": "renamed"}, {"launch_mode": None}, {"max_launches": None}):
        assert (await client.patch(url, headers=admin, json=bad)).status_code == 422

    # A no-op writes no audit row.
    assert (await client.patch(url, headers=admin, json={"max_launches": 3})).status_code == 200

    updates = await _audits(pool["id"], "worker_pool.updated")
    assert [u.context["fields"] for u in updates] == [
        ["launch_mode", "tools", "wakeup_api_key", "wakeup_url"],
        ["max_launches"],
        ["launch_mode", "wakeup_api_key"],
        ["wakeup_api_key"],
    ]
    assert updates[0].context["wakeup_api_key"] == "changed"
    assert updates[0].context["wakeup_url"] == URL and updates[0].context["tools"] == TOOLS
    assert updates[2].context["wakeup_api_key"] == "cleared"
    assert updates[3].context["wakeup_api_key"] == "changed"
    for u in updates:
        assert KEY not in json.dumps(u.context) and "rotated-key" not in json.dumps(u.context)
        assert u.actor_email is not None


async def test_launch_config_is_admin_only(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    alice = await login(client, "alice")
    pool = (await _create(client, admin, **ON_DEMAND)).json()
    url = f"/api/v1/worker-pools/{pool['id']}"
    assert (await client.patch(url, headers=alice, json={"max_launches": 2})).status_code == 403
    assert (await client.post(f"{url}/wakeup-probe", headers=alice)).status_code == 403
    assert (await _create(client, alice, **ON_DEMAND)).status_code == 403
    missing = f"/api/v1/worker-pools/{uuid.uuid4()}"
    assert (await client.patch(missing, headers=admin, json={"max_launches": 2})).status_code == 404


async def test_db_check_refuses_an_incomplete_on_demand_pool() -> None:
    async with SessionLocal() as s:
        s.add(
            WorkerPool(
                space_id=(await s.execute(text("SELECT id FROM spaces LIMIT 1"))).scalar_one(),
                name=_name("raw"),
                token_hash=hash_token("x"),
                launch_mode="on_demand",
                wakeup_url=URL,
                tools=TOOLS,
            )
        )
        with pytest.raises(IntegrityError, match="ck_worker_pools_on_demand_config"):
            await s.commit()


@pytest.fixture
def production(monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable[[], None]]:
    """A switch to production for the rest of the test (called after the dev-login setup)."""

    def switch() -> None:
        monkeypatch.setenv("STACKD_ENV", "production")
        monkeypatch.setenv("STACKD_DEV_AUTH", "false")
        monkeypatch.setenv("STACKD_PUBLIC_URL", "https://stackd.example.com")
        monkeypatch.setenv("STACKD_ALLOW_LOCAL_SIGNER", "true")
        get_settings.cache_clear()

    yield switch
    monkeypatch.undo()
    get_settings.cache_clear()


async def test_production_requires_a_public_https_url(
    client: httpx.AsyncClient, production: Callable[[], None]
) -> None:
    admin = await login(client, "admin")
    pool = (await _create(client, admin)).json()
    url = f"/api/v1/worker-pools/{pool['id']}"
    production()

    for wakeup_url in ("http://203.0.113.10/prod", "https://10.0.0.7/prod"):
        assert (
            await _create(client, admin, **{**ON_DEMAND, "wakeup_url": wakeup_url})
        ).status_code == 422
        r = await client.patch(url, headers=admin, json={**ON_DEMAND, "wakeup_url": wakeup_url})
        assert r.status_code == 422, r.text

    public = "https://93.184.216.34/prod"  # a literal public address: no DNS needed
    r = await client.patch(url, headers=admin, json={**ON_DEMAND, "wakeup_url": public})
    assert r.status_code == 200, r.text


def _launcher(
    monkeypatch: pytest.MonkeyPatch, answer: Callable[[httpx.Request], httpx.Response]
) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return answer(request)

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", lambda: httpx.MockTransport(handler))
    return seen


async def test_wakeup_probe(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    admin = await login(client, "admin")
    pool = (await _create(client, admin, **ON_DEMAND)).json()
    probe = f"/api/v1/worker-pools/{pool['id']}/wakeup-probe"

    seen = _launcher(monkeypatch, lambda _: httpx.Response(200, text="SECRET-BODY"))
    r = await client.post(probe, headers=admin)
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "status": 200, "error": None}
    (req,) = seen
    assert req.method == "GET" and str(req.url) == f"{URL}/probe"
    assert req.headers["x-api-key"] == KEY

    _launcher(monkeypatch, lambda _: httpx.Response(403, text="SECRET-BODY"))
    r = await client.post(probe, headers=admin)
    assert r.json() == {"ok": False, "status": 403, "error": "HTTP 403"}
    assert "SECRET-BODY" not in r.text and KEY not in r.text

    seen = _launcher(
        monkeypatch, lambda _: httpx.Response(302, headers={"location": "http://169.254.169.254/"})
    )
    r = await client.post(probe, headers=admin)
    assert r.json() == {"ok": False, "status": 302, "error": "redirect not followed"}
    assert len(seen) == 1  # the redirect is not followed

    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("timed out", request=request)

    _launcher(monkeypatch, unreachable)
    r = await client.post(probe, headers=admin)
    assert r.json() == {"ok": False, "status": None, "error": "timed out"}

    # A pool without a wake-up config has nothing to probe.
    manual = (await _create(client, admin)).json()
    r = await client.post(f"/api/v1/worker-pools/{manual['id']}/wakeup-probe", headers=admin)
    assert r.status_code == 409


async def test_wakeup_probe_is_rate_limited(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    admin = await login(client, "admin")
    pool = (await _create(client, admin, **ON_DEMAND)).json()
    _launcher(monkeypatch, lambda _: httpx.Response(204))
    codes = [
        (
            await client.post(f"/api/v1/worker-pools/{pool['id']}/wakeup-probe", headers=admin)
        ).status_code
        for _ in range(7)
    ]
    assert codes[:5] == [200] * 5 and codes[-1] == 429


async def test_export_and_import_never_carry_the_key(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    source = (
        await client.post("/api/v1/spaces", headers=admin, json={"name": _name("src")})
    ).json()
    pool = (await _create(client, admin, space_id=source["id"], max_launches=9, **ON_DEMAND)).json()

    r = await client.get(f"/api/v1/spaces/{source['id']}/export", headers=admin)
    assert r.status_code == 200 and KEY not in r.text
    doc = r.json()
    (pdoc,) = doc["worker_pools"]
    assert pdoc == {
        "name": pool["name"],
        "labels": None,
        "launch_mode": "on_demand",
        "wakeup_url": URL,
        "max_launches": 9,
        "tools": TOOLS,
    }
    assert {"worker_pool": pool["name"], "item": "wakeup_api_key"} in doc["missing_secrets"]

    # Re-importing into the same space: the pool exists, unchanged; a differing launch config is
    # reported, never applied.
    pdoc["max_launches"] = 2
    r = await client.post(f"/api/v1/spaces/{source['id']}/import", headers=admin, json=doc)
    assert r.status_code == 200, r.text
    path = f"worker_pools/{pool['name']}"
    assert {"kind": "worker_pool_launch_config_differs", "path": path} in r.json()["warnings"]

    # Into a new space under a new name: created manual, the config kept, the key to re-enter.
    target = (
        await client.post("/api/v1/spaces", headers=admin, json={"name": _name("dst")})
    ).json()
    pdoc["name"] = _name("imported")
    r = await client.post(f"/api/v1/spaces/{target['id']}/import", headers=admin, json=doc)
    assert r.status_code == 200, r.text
    path = f"worker_pools/{pdoc['name']}"
    assert {"kind": "worker_pool_wakeup_key_required", "path": path} in r.json()["warnings"]
    created = next(
        p
        for p in (await client.get("/api/v1/worker-pools", headers=admin)).json()
        if p["name"] == pdoc["name"]
    )
    assert created["launch_mode"] == "manual" and created["wakeup_api_key_set"] is False
    assert created["wakeup_url"] == URL and created["tools"] == TOOLS
    assert created["max_launches"] == 2


def test_launch_config_migrates_down_and_up(_database: str) -> None:
    import asyncio

    from alembic import command
    from alembic.config import Config
    from sqlalchemy.ext.asyncio import create_async_engine

    ours = {"launch_mode", "wakeup_url", "wakeup_api_key_enc", "max_launches", "tools"}

    async def columns() -> set[str]:
        # A throwaway engine: the shared one's pool belongs to the session's event loop.
        engine = create_async_engine(os.environ["DATABASE_URL"])
        async with engine.connect() as conn:
            rows = await conn.execute(
                text(
                    "SELECT column_name FROM information_schema.columns"
                    " WHERE table_name = 'worker_pools'"
                )
            )
            found = set(rows.scalars())
        await engine.dispose()
        return found

    cfg = Config()
    cfg.set_main_option("script_location", "migrations")
    command.downgrade(cfg, "0049")
    assert not ours & asyncio.run(columns())
    command.upgrade(cfg, "head")
    assert ours <= asyncio.run(columns())
