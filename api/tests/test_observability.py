from __future__ import annotations

import httpx

from tests.conftest_phase2 import login


async def test_request_id_header(client: httpx.AsyncClient) -> None:
    resp = await client.get("/healthz")
    assert "x-request-id" in resp.headers


async def test_health(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    h = (await client.get("/api/v1/health", headers=admin)).json()
    assert h["status"] == "ok"
    assert h["checks"]["database"] == "ok"
    assert "workers" in h and "items" in h["workers"]
    assert "active" in h["runs"] and "queued" in h["runs"]


async def test_logs_admin_only_and_structured(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    # generate some activity
    await client.get("/api/v1/health", headers=admin)

    bob = await login(client, "bob")
    assert (await client.get("/api/v1/logs", headers=bob)).status_code == 403

    out = (await client.get("/api/v1/logs", headers=admin, params={"event": "http.request"})).json()
    assert out["total"] >= 1
    entry = out["items"][0]
    assert entry["event"] == "http.request"
    assert {"ts", "level", "logger", "msg", "request_id"} <= set(entry)


def test_access_level_keeps_expected_noise_out_of_warnings() -> None:
    """Health's "recent warnings" counts real problems (UX review §2.4): the worker's empty
    long-poll claim (204 after the wait) and the SPA's page-load 401 on /auth/refresh are no
    warnings; a real 4xx, a 5xx and a slow ordinary request still are."""
    import logging

    from app.main import _access_level

    assert _access_level("POST", 204, 25_000, "/worker/v1/jobs/claim") == logging.DEBUG
    assert _access_level("POST", 200, 3_000, "/worker/v1/jobs/claim") == logging.DEBUG
    assert _access_level("POST", 401, 3, "/api/v1/auth/refresh") == logging.INFO
    # Still surfaced.
    assert _access_level("POST", 401, 3, "/worker/v1/jobs/claim") == logging.WARNING
    assert _access_level("GET", 401, 3, "/api/v1/stacks") == logging.WARNING
    assert _access_level("POST", 500, 3, "/api/v1/auth/refresh") == logging.ERROR
    assert _access_level("GET", 200, 2_000, "/api/v1/stacks") == logging.WARNING
