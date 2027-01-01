from __future__ import annotations

import base64
import os
from collections.abc import AsyncIterator, Iterator

import pytest
import pytest_asyncio


@pytest.fixture(scope="session")
def _database() -> Iterator[str]:
    """Real PostgreSQL 18 via testcontainers + Alembic migrations (CLAUDE §5 — no DB mocks)."""
    from testcontainers.postgres import PostgresContainer

    with PostgresContainer("postgres:18", driver="asyncpg") as pg:
        os.environ["DATABASE_URL"] = pg.get_connection_url()
        os.environ.setdefault("STACKD_JWT_SECRET", "test-secret-of-sufficient-length-000000000")
        os.environ.setdefault("STACKD_ENCRYPTION_KEY", base64.b64encode(b"0" * 32).decode())
        os.environ["STACKD_DEV_AUTH"] = "true"
        os.environ["STACKD_ALLOWED_DOMAINS"] = "dev.local"
        os.environ.setdefault("AWS_REGION", "us-east-1")  # moto-friendly for state-backend tests
        os.environ["STACKD_RUN_SCHEDULER"] = "false"  # don't let the loop fail runs mid-test

        from alembic import command
        from alembic.config import Config

        command.upgrade(Config("alembic.ini"), "head")
        yield os.environ["DATABASE_URL"]


@pytest_asyncio.fixture(scope="session", autouse=True)
async def _seed(_database: str) -> None:
    # Default space must exist before stacks/variable sets can be created (SPECS §3.0).
    import app.seed as seed_module

    # The seed writes the pool token to the dev mount when that directory exists; on a machine that
    # runs the dev stack, the test DB's fresh token would replace the live worker's (it then 401s).
    seed_module.TOKEN_PATH = "/nonexistent/stackd-tests/pool.token"
    await seed_module.seed()


@pytest.fixture(autouse=True)
def _no_real_github(_database: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """A `pull_request` delivery makes the API read the PR's files: never from the real GitHub.
    Every PR changes `main.tf`, which concerns the stacks at their repository's root."""
    import httpx

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/files"):
            return httpx.Response(200, json=[{"filename": "main.tf"}])
        return httpx.Response(404)

    monkeypatch.setattr(
        "app.vcs.github.client",
        lambda: httpx.AsyncClient(transport=httpx.MockTransport(handle)),
    )


@pytest_asyncio.fixture
async def client(_database: str) -> AsyncIterator[object]:
    import httpx
    from httpx import ASGITransport
    from sqlalchemy import text

    from app.db import SessionLocal
    from app.main import app

    # The claim queue is global by design, and so is the VCS outbox (rows of a run or of a PR);
    # clear them so each test starts isolated.
    async with SessionLocal() as session:
        await session.execute(text("DELETE FROM runs"))
        await session.execute(text("DELETE FROM pull_requests"))
        await session.commit()

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
            yield c


@pytest.fixture(autouse=True)
def _steady_api(monkeypatch: pytest.MonkeyPatch) -> None:
    """The scheduler has been running all along: no API outage to discount (SPECS §7.5). Tests
    that call `detect_worker_lost` directly would otherwise see their first call as the API's
    first tick and discount the workers' silence."""
    from app.scheduler import tasks

    clock = tasks._ApiClock()
    monkeypatch.setattr(clock, "observe", lambda now: None)
    monkeypatch.setattr(tasks, "_api_clock", clock)
