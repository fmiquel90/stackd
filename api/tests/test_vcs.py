from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from tests.conftest_phase2 import event, login, make_env, register_worker

SECRET = "whsecret-vcs"
PAT = "ghp_testtoken"


def _sig(body: bytes) -> str:
    return "sha256=" + hmac.new(SECRET.encode(), body, hashlib.sha256).hexdigest()


async def _stack(
    client: httpx.AsyncClient, admin: dict[str, str], name: str
) -> tuple[str, str, str]:
    # Unique repo per stack: the webhook matches by repo_url, and stacks persist across tests.
    repo = f"https://github.com/acme/{name}"
    r = await client.post(
        "/api/v1/stacks",
        headers=admin,
        json={"name": name, "repo_url": repo, "tool_version": "1.12.0"},
    )
    sid = r.json()["id"]
    await client.patch(
        f"/api/v1/stacks/{sid}", headers=admin, json={"webhook_secret": SECRET, "repo_secret": PAT}
    )
    env_id = await make_env(client, admin, sid, "main", "dev")
    return sid, env_id, repo


async def _pr(
    client: httpx.AsyncClient, repo: str, *, sha: str, number: int, action: str = "opened"
) -> httpx.Response:
    payload = {
        "action": action,
        "number": number,
        "repository": {"clone_url": repo},
        "pull_request": {"number": number, "base": {"ref": "main"}, "head": {"sha": sha}},
    }
    body = json.dumps(payload).encode()
    return await client.post(
        "/api/v1/webhooks/github",
        content=body,
        headers={
            "X-GitHub-Event": "pull_request",
            "X-Hub-Signature-256": _sig(body),
            "X-GitHub-Delivery": str(uuid.uuid4()),
        },
    )


def test_parse_owner_repo() -> None:
    from app.vcs.github import parse_owner_repo

    assert parse_owner_repo("https://github.com/acme/infra") == ("acme", "infra")
    assert parse_owner_repo("https://github.com/acme/infra.git") == ("acme", "infra")
    assert parse_owner_repo("git@github.com:acme/infra.git") == ("acme", "infra")
    assert parse_owner_repo("https://github.com/acme/infra/") == ("acme", "infra")
    assert parse_owner_repo("") is None


async def test_pull_request_persists_vcs_metadata(client: httpx.AsyncClient) -> None:
    from sqlalchemy import select

    from app.db import SessionLocal
    from app.models.run import Run

    admin = await login(client, "admin")
    _sid, env_id, repo = await _stack(client, admin, "vcs-meta")
    resp = await _pr(client, repo, sha="prsha-meta", number=42)
    assert resp.status_code == 200

    async with SessionLocal() as s:
        run = (
            await s.execute(select(Run).where(Run.environment_id == uuid.UUID(env_id)))
        ).scalar_one()
    assert run.pr_number == 42
    assert run.vcs_provider == "github"
    assert run.vcs_head_sha == "prsha-meta"
    assert run.pull_request_id is not None


async def test_pr_closed_cancels_proposed_run(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    _sid, env_id, repo = await _stack(client, admin, "vcs-close")
    assert (await _pr(client, repo, sha="prsha-close", number=8)).status_code == 200
    assert (
        await _pr(client, repo, sha="prsha-close", number=8, action="closed")
    ).status_code == 200

    runs = (await client.get(f"/api/v1/environments/{env_id}/runs", headers=admin)).json()
    assert runs[0]["state"] == "canceled"


async def test_pr_closed_leaves_the_same_pr_number_in_another_repo(
    client: httpx.AsyncClient,
) -> None:
    """PR numbers are per repository: closing #12 in one repo must not cancel #12's run in
    another."""
    admin = await login(client, "admin")
    _sa, env_a, repo_a = await _stack(client, admin, "vcs-close-scope-a")
    _sb, env_b, repo_b = await _stack(client, admin, "vcs-close-scope-b")
    assert (await _pr(client, repo_a, sha="prsha-scope-a", number=12)).status_code == 200
    assert (await _pr(client, repo_b, sha="prsha-scope-b", number=12)).status_code == 200

    closed = await _pr(client, repo_a, sha="prsha-scope-a", number=12, action="closed")
    assert closed.status_code == 200

    runs_a = (await client.get(f"/api/v1/environments/{env_a}/runs", headers=admin)).json()
    runs_b = (await client.get(f"/api/v1/environments/{env_b}/runs", headers=admin)).json()
    assert runs_a[0]["state"] == "canceled"
    assert runs_b[0]["state"] == "queued"


async def test_dispatch_posts_status_and_comment(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.db import SessionLocal
    from app.models.pull_request import PullRequest
    from app.models.run import Run
    from app.vcs import dispatcher, github

    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "vcs-pool")
    _sid, env_id, repo = await _stack(client, admin, "vcs-dispatch")
    assert (await _pr(client, repo, sha="prsha-disp", number=9)).status_code == 200

    runs = (await client.get(f"/api/v1/environments/{env_id}/runs", headers=admin)).json()
    run_id = runs[0]["id"]
    claim = await client.post("/worker/v1/jobs/claim", headers=wh)
    assert claim.status_code == 200, claim.text
    await event(client, wh, run_id, "phase_started", phase="planning")
    await event(
        client,
        wh,
        run_id,
        "phase_finished",
        result={"has_changes": True, "summary": {"add": 2, "change": 1, "destroy": 0}},
    )

    statuses: list[tuple] = []
    comments: list[tuple] = []
    txn_open: list[bool] = []  # session.in_transaction() seen during each GitHub call

    async def fake_set_status(
        token, owner, repo, sha, *, state, target_url, context, description, http
    ):  # type: ignore[no-untyped-def]
        txn_open.append(s.in_transaction())
        statuses.append((owner, repo, sha, state, context, description))

    async def fake_upsert(token, owner, repo, pr_number, body, comment_id, *, http):  # type: ignore[no-untyped-def]
        txn_open.append(s.in_transaction())
        comments.append((pr_number, body, comment_id))
        return comment_id or 555

    monkeypatch.setattr(github, "set_status", fake_set_status)
    monkeypatch.setattr(github, "upsert_comment", fake_upsert)

    async with SessionLocal() as s:
        processed = await dispatcher.dispatch_vcs(s, datetime.now(UTC))
    assert processed == 3  # the PR planned, its run planning, then finished…
    # …posted once, with the state the run is in now.
    assert statuses == [
        ("acme", "vcs-dispatch", "prsha-disp", "success", "stackd/plan", "+2 ~1 -0")
    ]
    [(number, text, comment_id)] = comments
    assert (number, comment_id) == (9, None)
    assert "`vcs-dispatch/main`" in text and "+2 ~1 -0" in text
    # No DB transaction held across the HTTP calls.
    assert txn_open and not any(txn_open)

    async with SessionLocal() as s:
        run = await s.get(Run, uuid.UUID(run_id))
        assert (await s.get(PullRequest, run.pull_request_id)).comment_id == 555
        assert await dispatcher.dispatch_vcs(s, datetime.now(UTC)) == 0


def test_a_plan_without_its_secrets_says_so() -> None:
    from app.enums import RunState
    from app.models.environment import Environment
    from app.models.pull_request import PullRequest
    from app.models.run import Run
    from app.models.stack import Stack
    from app.vcs import report

    def plan(name: str, state: RunState, add: int, provenance: dict[str, str]) -> report.Plan:
        summary = {"add": add, "change": 0, "destroy": 0} if state == RunState.finished else None
        run = Run(
            id=uuid.uuid4(), state=state, plan_summary=summary, variable_provenance=provenance
        )
        return report.Plan(run, Environment(name=name, tier="dev"), Stack(name="repo"))

    pr = PullRequest(head_sha="a" * 40, pending_stack_ids=[], stack_ids=[])
    lacking = {"GITHUB_TOKEN": "withheld:env", "TF_VAR_db": "withheld:stack", "REGION": "env"}
    partial = plan("github", RunState.finished, 1, lacking)
    full = plan("network", RunState.finished, 0, {"REGION": "env"})

    assert report.status(pr, pr.head_sha, [partial])[:2] == (
        "success",
        "+1 ~0 -0 (planned without secrets)",
    )
    assert report.status(pr, pr.head_sha, [partial, full])[:2] == (
        "success",
        "1 with changes, 1 without resource changes (1 planned without secrets)",
    )
    failed = plan("github", RunState.failed, 0, {"GITHUB_TOKEN": "withheld:env"})
    assert report.status(pr, pr.head_sha, [failed])[:2] == (
        "failure",
        "1 failed (planned without secrets)",
    )

    text = report.comment(pr, [partial, full])
    assert "`+1 ~0 -0` ⚠ without 2 secrets |" in text
    assert text.count("⚠ without") == 1 and "gets no secret" in text
    assert "GITHUB_TOKEN" not in text  # the pull request may be public: no name there
    assert "secret" not in report.comment(pr, [full])


async def test_dispatch_bad_secret_fails_only_its_row(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from prometheus_client import REGISTRY
    from sqlalchemy import select, update

    from app.config import get_settings
    from app.db import SessionLocal
    from app.models.pull_request import PullRequest
    from app.models.run import Run
    from app.models.stack import Stack
    from app.models.vcs import VcsOutbox
    from app.vcs import dispatcher, github

    admin = await login(client, "admin")
    bad_sid, bad_env, bad_repo = await _stack(client, admin, "vcs-badsecret")
    _sid, good_env, good_repo = await _stack(client, admin, "vcs-goodsecret")
    assert (await _pr(client, bad_repo, sha="prsha-bad", number=11)).status_code == 200
    assert (await _pr(client, good_repo, sha="prsha-good", number=12)).status_code == 200
    bad_run = (await client.get(f"/api/v1/environments/{bad_env}/runs", headers=admin)).json()[0]
    good_run = (await client.get(f"/api/v1/environments/{good_env}/runs", headers=admin)).json()[0]

    async with SessionLocal() as s:  # e.g. key rotated / corrupt blob → AES-GCM InvalidTag
        await s.execute(
            update(Stack)
            .where(Stack.id == uuid.UUID(bad_sid))
            .values(repo_secret_encrypted=b"\x00" * 40)
        )
        await s.commit()

    statuses: list[str] = []
    comments: list[int | None] = []

    async def fake_set_status(
        token, owner, repo, sha, *, state, target_url, context, description, http
    ):  # type: ignore[no-untyped-def]
        statuses.append(sha)

    async def fake_upsert(token, owner, repo, pr_number, body, comment_id, *, http):  # type: ignore[no-untyped-def]
        comments.append(comment_id)
        return comment_id or 777

    monkeypatch.setattr(github, "set_status", fake_set_status)
    monkeypatch.setattr(github, "upsert_comment", fake_upsert)

    async with SessionLocal() as s:
        assert await dispatcher.dispatch_vcs(s, datetime.now(UTC)) == 2
    assert statuses == ["prsha-good"]
    assert comments == [None]

    async def outbox(run_id: str) -> list[VcsOutbox]:
        async with SessionLocal() as s:
            run = await s.get(Run, uuid.UUID(run_id))
            q = select(VcsOutbox).where(VcsOutbox.pull_request_id == run.pull_request_id)
            return list((await s.execute(q)).scalars().all())

    assert all(r.sent_at is not None for r in await outbox(good_run["id"]))
    [bad_row] = await outbox(bad_run["id"])
    assert bad_row.sent_at is None and bad_row.attempts == 1
    async with SessionLocal() as s:
        good = await s.get(Run, uuid.UUID(good_run["id"]))
        assert (await s.get(PullRequest, good.pull_request_id)).comment_id == 777

    # Backing off: the failed row is not due again right away.
    async with SessionLocal() as s:
        assert await dispatcher.dispatch_vcs(s, datetime.now(UTC)) == 0

    # The bad row alone is retried, each time it is due, until its attempts are spent; the good
    # rows are never re-posted. The last failure is reported at error level and counted.
    max_attempts = get_settings().stackd_outbox_max_attempts
    dead_before = (
        REGISTRY.get_sample_value("stackd_outbox_dead_letters_total", {"outbox": "vcs"}) or 0.0
    )
    later = datetime.now(UTC)
    caplog.clear()
    for _ in range(max_attempts - 1):
        later += timedelta(hours=2)
        async with SessionLocal() as s:
            assert await dispatcher.dispatch_vcs(s, later) == 1
    [bad_row] = await outbox(bad_run["id"])
    assert bad_row.sent_at is None and bad_row.attempts == max_attempts
    async with SessionLocal() as s:
        assert await dispatcher.dispatch_vcs(s, later + timedelta(days=1)) == 0
    assert statuses == ["prsha-good"]
    dead = [r for r in caplog.records if getattr(r, "event", None) == "vcs.dead_lettered"]
    assert [(r.levelname, r.pull_request_id, r.attempts) for r in dead] == [
        ("ERROR", str(bad_row.pull_request_id), max_attempts)
    ]
    assert (
        REGISTRY.get_sample_value("stackd_outbox_dead_letters_total", {"outbox": "vcs"})
        == dead_before + 1
    )


async def test_dispatch_honours_rate_limit_then_posts_the_current_state(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A GitHub rate limit defers the report until the limit resets. A later row of the same PR
    answers for the deferred one: the old state is never posted over the new one."""
    from sqlalchemy import select

    from app.db import SessionLocal
    from app.models.run import Run
    from app.models.vcs import VcsOutbox
    from app.vcs import dispatcher, github

    admin = await login(client, "admin")
    _sid, env_id, repo = await _stack(client, admin, "vcs-ratelimit")
    assert (await _pr(client, repo, sha="prsha-rl", number=21)).status_code == 200
    run_id = (await client.get(f"/api/v1/environments/{env_id}/runs", headers=admin)).json()[0][
        "id"
    ]

    now = datetime.now(UTC)
    reset = int(now.timestamp()) + 600
    states: list[str] = []

    async def limited(token, owner, repo, sha, *, state, target_url, context, description, http):  # type: ignore[no-untyped-def]
        request = httpx.Request("POST", "https://api.github.com/x")
        headers = {"x-ratelimit-remaining": "0", "x-ratelimit-reset": str(reset)}
        response = httpx.Response(403, headers=headers, request=request)
        raise httpx.HTTPStatusError("403 rate limited", request=request, response=response)

    async def fake_upsert(token, owner, repo, pr_number, body, comment_id, *, http):  # type: ignore[no-untyped-def]
        return comment_id or 901

    monkeypatch.setattr(github, "set_status", limited)
    monkeypatch.setattr(github, "upsert_comment", fake_upsert)
    async with SessionLocal() as s:
        assert await dispatcher.dispatch_vcs(s, now) == 1

    async def rows() -> list[VcsOutbox]:
        async with SessionLocal() as s:
            run = await s.get(Run, uuid.UUID(run_id))
            q = (
                select(VcsOutbox)
                .where(
                    (VcsOutbox.run_id == run.id)
                    | (VcsOutbox.pull_request_id == run.pull_request_id)
                )
                .order_by(VcsOutbox.created_at)
            )
            return list((await s.execute(q)).scalars().all())

    [deferred] = await rows()
    assert deferred.sent_at is None
    assert deferred.next_attempt_at >= datetime.fromtimestamp(reset, UTC) - timedelta(seconds=1)

    async def fake_set_status(
        token, owner, repo, sha, *, state, target_url, context, description, http
    ):  # type: ignore[no-untyped-def]
        states.append(state)

    monkeypatch.setattr(github, "set_status", fake_set_status)
    assert (await client.post(f"/api/v1/runs/{run_id}/cancel", headers=admin)).status_code == 200
    async with SessionLocal() as s:  # only the new row is due; it answers for both
        assert await dispatcher.dispatch_vcs(s, now + timedelta(seconds=60)) == 1
    assert states == ["error"]
    assert all(r.sent_at is not None for r in await rows())
    async with SessionLocal() as s:
        assert await dispatcher.dispatch_vcs(s, now + timedelta(seconds=700)) == 0
    assert states == ["error"]


async def test_resync_requeues(client: httpx.AsyncClient) -> None:
    from sqlalchemy import func, select

    from app.db import SessionLocal
    from app.models.vcs import VcsOutbox

    admin = await login(client, "admin")
    _sid, env_id, repo = await _stack(client, admin, "vcs-resync")
    assert (await _pr(client, repo, sha="prsha-rs", number=3)).status_code == 200
    run_id = (await client.get(f"/api/v1/environments/{env_id}/runs", headers=admin)).json()[0][
        "id"
    ]

    r = await client.post(f"/api/v1/runs/{run_id}/vcs/resync", headers=admin)
    assert r.status_code == 202

    async with SessionLocal() as s:
        n = (
            await s.execute(
                select(func.count())
                .select_from(VcsOutbox)
                .where(VcsOutbox.run_id == uuid.UUID(run_id))
            )
        ).scalar_one()
    assert n == 1
