"""From a `pull_request` delivery to its plans, and back to GitHub as one status and one comment
(SPECS §18.3, §18.4), on a repository that holds several stacks."""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from sqlalchemy import select, update

from app import ratelimit
from app.db import SessionLocal
from app.models.pull_request import PullRequest
from app.models.run import Run
from app.models.stack import Stack
from app.models.vcs import VcsOutbox
from app.vcs import pull_requests, report
from app.vcs.dispatcher import dispatch_vcs
from tests.conftest_phase2 import event, login, make_env, register_worker

SECRET = "whsecret-pr"


class FakeGithub:
    """The pull request side of GitHub's API: what a PR changes, and what was posted on it."""

    def __init__(self) -> None:
        self.files: list[dict[str, str]] = []
        self.down = False
        self.files_status = 200
        self.pages: list[str] = []
        self.statuses: list[dict[str, Any]] = []
        self.comments: dict[int, str] = {}

    def handle(self, request: httpx.Request) -> httpx.Response:
        if self.down:
            raise httpx.ConnectError("no route")
        path = request.url.path
        if path.endswith("/files"):
            page = int(request.url.params["page"])
            self.pages.append(request.headers.get("authorization", ""))
            if self.files_status != 200:
                return httpx.Response(self.files_status)
            return httpx.Response(200, json=self.files[(page - 1) * 100 : page * 100])
        body = json.loads(request.content)
        if "/statuses/" in path:
            self.statuses.append({"sha": path.rsplit("/", 1)[1], **body})
            return httpx.Response(201, json={})
        if request.method == "PATCH":
            comment_id = int(path.rsplit("/", 1)[1])
            if comment_id not in self.comments:
                return httpx.Response(404)
        else:
            comment_id = 100 + len(self.comments)
        self.comments[comment_id] = body["body"]
        return httpx.Response(201, json={"id": comment_id})


@pytest.fixture
def github(monkeypatch: pytest.MonkeyPatch) -> FakeGithub:
    fake = FakeGithub()
    monkeypatch.setattr(
        "app.vcs.github.client",
        lambda: httpx.AsyncClient(transport=httpx.MockTransport(fake.handle)),
    )
    return fake


@pytest.fixture(autouse=True)
def _fresh_rate_limit() -> None:
    """These tests deliver more events in a second than the webhook allows one client."""
    ratelimit._reset()


class Repo:
    """A repository with the stacks `net` (one env), `app` (two) and a shared module `app` uses."""

    def __init__(self, client: httpx.AsyncClient, admin: dict[str, str]) -> None:
        self.client, self.admin = client, admin
        self.name = f"mono-{uuid.uuid4().hex[:8]}"
        self.url = f"https://github.com/Acme/{self.name}"
        self.stacks: dict[str, str] = {}
        self.envs: dict[str, str] = {}

    async def stack(self, root: str, envs: list[str], **settings: Any) -> None:
        r = await self.client.post(
            "/api/v1/stacks",
            headers=self.admin,
            json={
                "name": f"{self.name}-{root}",
                "repo_url": self.url,
                "tool_version": "1.12.0",
                "project_root": root,
                "trigger_paths": settings.pop("trigger_paths", []),
            },
        )
        assert r.status_code == 201, r.text
        sid = self.stacks[root] = r.json()["id"]
        body = {"webhook_secret": SECRET, "repo_secret": "ghp_x", **settings}
        r = await self.client.patch(f"/api/v1/stacks/{sid}", headers=self.admin, json=body)
        assert r.status_code == 200, r.text
        for env in envs:
            self.envs[f"{root}/{env}"] = await make_env(self.client, self.admin, sid, env, "dev")
            # `make_env` may track another branch than the PR's base.
            await self.client.patch(
                f"/api/v1/environments/{self.envs[f'{root}/{env}']}",
                headers=self.admin,
                json={"branch": "main"},
            )

    async def deliver(
        self, sha: str, action: str = "opened", *, at: str | None = None, secret: str = SECRET
    ) -> dict[str, Any]:
        pr: dict[str, Any] = {"base": {"ref": "main"}, "head": {"sha": sha}}
        if at:
            pr["updated_at"] = at
        body = json.dumps(
            {
                "action": action,
                "number": 7,
                "repository": {"clone_url": self.url},
                "pull_request": pr,
            }
        ).encode()
        r = await self.client.post(
            "/api/v1/webhooks/github",
            content=body,
            headers={
                "X-GitHub-Event": "pull_request",
                "X-GitHub-Delivery": str(uuid.uuid4()),
                "X-Hub-Signature-256": "sha256="
                + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest(),
            },
        )
        assert r.status_code == 200, r.text
        result: dict[str, Any] = r.json()
        return result

    async def runs(self) -> dict[str, list[tuple[str, str]]]:
        """Per environment that has any: its runs as (commit, state), the oldest first."""
        out: dict[str, list[tuple[str, str]]] = {}
        async with SessionLocal() as s:
            for name, env_id in self.envs.items():
                rows = (
                    await s.execute(
                        select(Run)
                        .where(Run.environment_id == uuid.UUID(env_id))
                        .order_by(Run.created_at)
                    )
                ).scalars()
                if found := [(r.commit_sha or "", r.state.value) for r in rows]:
                    out[name] = found
        return out

    async def finish(self, **states: dict[str, Any]) -> None:
        """Set the outcome of an environment's last run, without playing a worker for each."""
        async with SessionLocal() as s:
            for name, values in states.items():
                env_id = uuid.UUID(self.envs[name.replace("__", "/")])
                last = (
                    select(Run.id)
                    .where(Run.environment_id == env_id)
                    .order_by(Run.created_at.desc())
                    .limit(1)
                    .scalar_subquery()
                )
                await s.execute(update(Run).where(Run.id == last).values(**values))
                run_id = (await s.execute(select(last))).scalar_one()
                s.add(VcsOutbox(run_id=run_id, to_state=values["state"]))
            await s.commit()

    async def pr(self) -> PullRequest:
        async with SessionLocal() as s:
            return (
                await s.execute(select(PullRequest).where(PullRequest.repo == self.name))
            ).scalar_one()


@pytest.fixture
async def repo(client: httpx.AsyncClient) -> Repo:
    made = Repo(client, await login(client, "admin"))
    await made.stack("net", ["prod"])
    await made.stack("app", ["dev", "prod"], trigger_paths=["modules/web"])
    return made


async def _drain(at: datetime | None = None) -> None:
    async with SessionLocal() as s:
        await dispatch_vcs(s, at or datetime.now(UTC))


PLANNED = {"state": "finished", "plan_summary": {"add": 1, "change": 0, "destroy": 0}}
EMPTY = {"state": "finished", "plan_summary": {"add": 0, "change": 0, "destroy": 0}}


@pytest.mark.parametrize(
    ("files", "planned"),
    [
        ([{"filename": "net/main.tf"}], {"net/prod"}),
        ([{"filename": "modules/web/main.tf"}], {"app/dev", "app/prod"}),  # a trigger path
        ([{"filename": "README.md"}], set()),
        # Moved out of `net`: both stacks change.
        (
            [{"filename": "app/dns.tf", "previous_filename": "net/dns.tf"}],
            {"net/prod", "app/dev", "app/prod"},
        ),
        # The concerned file is on the second page.
        (
            [{"filename": f"docs/{i}.md"} for i in range(100)] + [{"filename": "net/a.tf"}],
            {"net/prod"},
        ),
        # More files than GitHub lists: what the others are is unknown, so nothing is left out.
        ([{"filename": f"docs/{i}.md"} for i in range(3000)], {"net/prod", "app/dev", "app/prod"}),
    ],
    ids=["project-root", "trigger-path", "none", "rename", "second-page", "cut-list"],
)
async def test_a_pr_plans_only_the_stacks_it_concerns(
    repo: Repo, github: FakeGithub, files: list[dict[str, str]], planned: set[str]
) -> None:
    github.files = files
    assert await repo.deliver("a" * 40) == {"matched": 2, "triggered": len(planned)}
    assert set(await repo.runs()) == planned


async def test_a_pr_ignores_environments_of_another_branch(repo: Repo, github: FakeGithub) -> None:
    await repo.client.patch(
        f"/api/v1/environments/{repo.envs['app/dev']}", headers=repo.admin, json={"branch": "dev"}
    )
    github.files = [{"filename": "app/main.tf"}]
    await repo.deliver("a" * 40)
    assert set(await repo.runs()) == {"app/prod"}


async def test_a_new_commit_replaces_the_runs_of_the_previous_one(
    repo: Repo, github: FakeGithub
) -> None:
    github.files = [{"filename": "app/main.tf"}]
    wh = await register_worker(repo.client, repo.admin, f"pool-{repo.name}")
    await repo.deliver("a" * 40)
    running = (await repo.client.post("/worker/v1/jobs/claim", headers=wh)).json()["job_id"]
    await event(repo.client, wh, running, "phase_started", phase="planning")

    await repo.deliver("b" * 40, "synchronize")
    runs = await repo.runs()
    old = sorted(state for env in runs.values() for sha, state in env if sha == "a" * 40)
    new = [state for env in runs.values() for sha, state in env if sha == "b" * 40]
    assert old == ["canceled", "planning"]  # the one a worker executes is asked to stop
    assert new == ["queued", "queued"]
    async with SessionLocal() as s:
        run = await s.get(Run, uuid.UUID(running))
        assert run is not None and run.cancel_requested_at is not None

    # What is left of the old commit says so there, and leaves the new one's report alone.
    await _drain()
    by_sha = {s["sha"]: (s["state"], s["description"]) for s in github.statuses}
    assert by_sha == {
        "a" * 40: ("error", "Superseded by a newer commit"),
        "b" * 40: ("pending", "2 in progress"),
    }
    [comment] = github.comments.values()
    assert "`bbbbbbb`" in comment


async def test_a_late_event_does_not_replace_a_newer_one(repo: Repo, github: FakeGithub) -> None:
    github.files = [{"filename": "net/main.tf"}]
    await repo.deliver("b" * 40, "synchronize", at="2027-01-01T10:00:05Z")
    late = await repo.deliver("a" * 40, at="2027-01-01T10:00:00Z")
    assert late["triggered"] == 0
    await repo.deliver("a" * 40, "closed", at="2027-01-01T10:00:01Z")
    assert await repo.runs() == {"net/prod": [("b" * 40, "queued")]}


async def test_one_status_and_one_comment_for_every_environment(
    repo: Repo, github: FakeGithub
) -> None:
    github.files = [{"filename": "net/a.tf"}, {"filename": "app/a.tf"}]
    await repo.deliver("a" * 40)
    await _drain()
    assert [(s["state"], s["description"]) for s in github.statuses] == [
        ("pending", "3 in progress")
    ]

    # The last one to finish succeeds: it does not hide the one that failed.
    await repo.finish(
        net__prod={"state": "failed", "error": "No value | for\n`region`"},
        app__dev=EMPTY,
        app__prod=PLANNED,
    )
    await _drain()
    assert len(github.statuses) == 2  # three runs moved, one report
    last = github.statuses[-1]
    assert (last["state"], last["context"]) == ("failure", "stackd/plan")
    assert last["description"] == "1 failed, 1 with changes, 1 without resource changes"
    [comment] = github.comments.values()
    rows = [line for line in comment.splitlines() if line.startswith("| `")]
    assert [r.split("`")[1].removeprefix(f"{repo.name}-") for r in rows] == [
        "net/prod",
        "app/prod",
        "app/dev",
    ]
    assert "**Failed** `No value \\| for 'region'`" in rows[0]
    assert comment.index("<details>") < comment.index(rows[2])

    await repo.finish(net__prod=EMPTY)
    await _drain()
    assert github.statuses[-1]["state"] == "success"


async def test_a_pr_that_concerns_no_stack_succeeds_without_a_comment(
    repo: Repo, github: FakeGithub
) -> None:
    """The status is posted all the same: required on GitHub, it would block the merge."""
    github.files = [{"filename": "README.md"}]
    await repo.deliver("a" * 40)
    await _drain()
    [status] = github.statuses
    assert (status["state"], status["description"]) == ("success", "No stack concerned")
    assert github.comments == {}

    # A comment already there is brought up to date.
    github.files = [{"filename": "net/a.tf"}]
    await repo.deliver("b" * 40, "synchronize")
    await _drain()
    github.files = [{"filename": "README.md"}]
    await repo.deliver("c" * 40, "synchronize")
    await _drain()
    [comment] = github.comments.values()
    assert "`ccccccc`" in comment and "No stack is concerned" in comment


async def test_a_deleted_comment_is_posted_again(repo: Repo, github: FakeGithub) -> None:
    github.files = [{"filename": "net/a.tf"}]
    await repo.deliver("a" * 40)
    await _drain()
    first = (await repo.pr()).comment_id
    assert first is not None
    del github.comments[first]
    github.comments[1] = "someone else's"
    await repo.finish(net__prod=PLANNED)
    await _drain()
    second = (await repo.pr()).comment_id
    assert second not in (None, first) and "+1 ~0 -0" in github.comments[second]


async def test_a_github_outage_only_delays_the_plans(repo: Repo, github: FakeGithub) -> None:
    github.files = [{"filename": "net/a.tf"}]
    github.down = True
    assert (await repo.deliver("a" * 40))["triggered"] == 0
    assert await repo.runs() == {}
    async with SessionLocal() as s:  # not due yet
        assert await pull_requests.plan_due(s, datetime.now(UTC)) == 0

    github.down = False
    later = datetime.now(UTC) + timedelta(minutes=1)
    async with SessionLocal() as s:
        assert await pull_requests.plan_due(s, later) == 1
        assert await pull_requests.plan_due(s, later) == 0
    assert await repo.runs() == {"net/prod": [("a" * 40, "queued")]}


async def test_an_outage_that_lasts_ends_in_an_error_on_the_commit(
    repo: Repo, github: FakeGithub, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "stackd_outbox_max_attempts", 2)
    github.files_status = 502
    await repo.deliver("a" * 40)
    later = datetime.now(UTC) + timedelta(hours=2)
    async with SessionLocal() as s:
        assert await pull_requests.plan_due(s, later) == 1
        assert await pull_requests.plan_due(s, later + timedelta(days=1)) == 0
    await _drain()
    assert await repo.runs() == {}
    [status] = github.statuses
    assert status["state"] == "error" and "Push again" in status["description"]


async def test_a_pr_closed_during_an_outage_is_not_planned(repo: Repo, github: FakeGithub) -> None:
    github.down = True
    await repo.deliver("a" * 40)
    await repo.deliver("a" * 40, "closed")
    github.down = False
    async with SessionLocal() as s:
        assert await pull_requests.plan_due(s, datetime.now(UTC) + timedelta(hours=1)) == 0
    assert await repo.runs() == {}


async def test_files_no_credential_may_read_plan_every_stack(
    repo: Repo, github: FakeGithub
) -> None:
    github.files_status = 403
    assert (await repo.deliver("a" * 40))["triggered"] == 3
    assert github.pages == ["token ghp_x"]  # the same token is not tried once per stack


async def test_one_unusable_credential_does_not_silence_the_others(
    repo: Repo, github: FakeGithub
) -> None:
    net = uuid.UUID(repo.stacks["net"])

    async def store(secret: bytes) -> bytes:
        async with SessionLocal() as s:
            stack = await s.get(Stack, net)
            assert stack is not None and stack.repo_secret_encrypted is not None
            before, stack.repo_secret_encrypted = stack.repo_secret_encrypted, secret
            await s.commit()
            return before

    readable = await store(b"\x00" * 40)
    github.files = [{"filename": "net/a.tf"}]
    await repo.deliver("a" * 40)
    await _drain()
    await store(readable)  # the head poll of other tests reads every stack
    assert set(await repo.runs()) == {"net/prod"} and len(github.statuses) == 1


async def test_stacks_with_their_own_secrets_share_the_report(
    repo: Repo, github: FakeGithub
) -> None:
    """One webhook per secret: GitHub delivers the event to each, and each authenticates its own
    stacks only. The second delivery must neither stop nor forget the runs of the first."""
    await repo.stack("dns", ["prod"], webhook_secret="another-secret")
    github.files = [{"filename": "net/a.tf"}, {"filename": "dns/a.tf"}]
    assert await repo.deliver("a" * 40) == {"matched": 2, "triggered": 1}
    assert await repo.deliver("a" * 40, secret="another-secret") == {"matched": 1, "triggered": 1}
    assert await repo.runs() == {
        "net/prod": [("a" * 40, "queued")],
        "dns/prod": [("a" * 40, "queued")],
    }
    await _drain()
    assert github.statuses[-1]["description"] == "2 in progress" and len(github.comments) == 1


async def test_a_reopened_pr_is_reported_on_its_new_runs(repo: Repo, github: FakeGithub) -> None:
    github.files = [{"filename": "net/a.tf"}]
    await repo.deliver("a" * 40)
    await repo.deliver("a" * 40, "closed")
    await repo.deliver("a" * 40, "reopened")
    assert await repo.runs() == {"net/prod": [("a" * 40, "canceled"), ("a" * 40, "queued")]}
    await _drain()
    assert github.statuses[-1]["state"] == "pending"


async def test_the_comment_of_a_huge_pr_stays_under_githubs_limit(repo: Repo) -> None:
    await repo.deliver("a" * 40)
    async with SessionLocal() as s:
        run = Run(id=uuid.uuid4(), state="failed", error="x" * 5000, used_mocks=False)
        env = await s.get(report.Environment, uuid.UUID(repo.envs["net/prod"]))
        stack = await s.get(Stack, uuid.UUID(repo.stacks["net"]))
    assert env is not None and stack is not None
    text = report.comment(await repo.pr(), [report.Plan(run, env, stack)] * 1000)
    assert len(text) < 65_536 and "more, listed in StackD." in text
