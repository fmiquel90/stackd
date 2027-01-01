"""GitHub connections (SPECS §18.2, §18.7): the App registered through the manifest flow, its
short-lived tokens in place of a stored one, its webhook secret, and the import of a repository.
GitHub is a fake that checks the App's signature and records what each token was asked for."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import shutil
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from sqlalchemy import delete, select

from app.config import get_settings
from app.crypto import decrypt
from app.db import SessionLocal
from app.enums import RepoAuthKind
from app.github_app import client as gh
from app.github_app import router as github_router
from app.models.audit import AuditEvent
from app.models.environment import Environment
from app.models.github_app import GithubApp
from app.models.run import Run
from app.models.stack import Stack
from tests.conftest_phase2 import login, make_env, register_worker

_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PEM = _KEY.private_bytes(
    serialization.Encoding.PEM,
    serialization.PrivateFormat.TraditionalOpenSSL,
    serialization.NoEncryption(),
).decode()
HOOK_SECRET = "app-hook-secret"
APPS = "/api/v1/github/apps"
JSON_HEADERS = {"Content-Type": "application/json"}


class FakeGithub:
    def __init__(self) -> None:
        self.owner = "Acme"
        self.app_id = 4242
        self.installations: list[dict[str, Any]] = [
            {"id": 1, "account": {"login": "someone-else"}, "suspended_at": None},
            {"id": 77, "account": {"login": "acme"}, "suspended_at": None},
        ]
        self.granted = ["infra", "tf-modules"]
        self.token_requests: list[dict[str, Any]] = []
        self.posted: list[tuple[str, str, str]] = []
        self.down = False

    def handle(self, request: httpx.Request) -> httpx.Response:
        if self.down:
            raise httpx.ConnectError("no route")
        path = request.url.path
        auth = request.headers.get("authorization", "").split(" ")[-1]
        if path.startswith("/app-manifests/"):
            if path != "/app-manifests/good-code/conversions":
                return httpx.Response(404)
            return httpx.Response(
                201,
                json={
                    "id": self.app_id,
                    "slug": "stackd-acme",
                    "owner": {"login": self.owner},
                    "html_url": "https://github.com/apps/stackd-acme",
                    "pem": PEM,
                    "webhook_secret": HOOK_SECRET,
                    "client_secret": "unused-client-secret",
                },
            )
        if path.startswith("/app/"):
            claims = jwt.decode(auth, _KEY.public_key(), algorithms=["RS256"])
            assert claims["iss"] == str(self.app_id) and claims["exp"] - claims["iat"] <= 600
            if path == "/app/installations":
                return httpx.Response(200, json=self.installations)
            assert path == "/app/installations/77/access_tokens"
            body = json.loads(request.content)
            self.token_requests.append(body)
            if set(body.get("repositories", [])) - set(self.granted):
                return httpx.Response(422, json={"message": "not accessible"})
            return httpx.Response(201, json={"token": f"ghs_{len(self.token_requests)}"})
        if path == "/installation/repositories":
            assert auth.startswith("ghs_")
            repos = [
                {
                    "name": n,
                    "full_name": f"Acme/{n}",
                    "html_url": f"https://github.com/Acme/{n}",
                    "default_branch": "main",
                    "private": True,
                    "archived": False,
                }
                for n in self.granted
            ]
            return httpx.Response(200, json={"total_count": len(repos), "repositories": repos})
        if path.endswith("/files"):
            return httpx.Response(200, json=[{"filename": "main.tf"}])
        self.posted.append((request.method, path, auth))
        return httpx.Response(201, json={"id": 9})


@pytest.fixture
def github(monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeGithub]:
    fake = FakeGithub()

    def http() -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url="https://api.github.com", transport=httpx.MockTransport(fake.handle)
        )

    monkeypatch.setattr(gh, "http_client", http)
    monkeypatch.setattr("app.vcs.github.client", http)
    monkeypatch.setattr(get_settings(), "stackd_public_url", "https://stackd.example.com")
    gh.forget_tokens()
    yield fake
    gh.forget_tokens()


@pytest.fixture(autouse=True)
async def _no_connection_left(client: httpx.AsyncClient) -> Any:
    yield
    async with SessionLocal() as s:
        await s.execute(delete(Stack).where(Stack.repo_auth_kind == RepoAuthKind.github_app))
        await s.execute(delete(GithubApp))
        await s.commit()


async def _connect(
    client: httpx.AsyncClient, admin: dict[str, str], space_id: str | None = None
) -> dict[str, Any]:
    start = await client.post(
        f"{APPS}/registration", headers=admin, json={"organization": "acme", "space_id": space_id}
    )
    assert start.status_code == 200, start.text
    state = parse_qs(urlsplit(start.json()["action_url"]).query)["state"][0]
    done = await client.post(APPS, headers=admin, json={"code": "good-code", "state": state})
    assert done.status_code == 201, done.text
    synced = await client.post(f"{APPS}/{done.json()['id']}/sync", headers=admin)
    assert synced.status_code == 200, synced.text
    return synced.json()


async def _default_space(client: httpx.AsyncClient, admin: dict[str, str]) -> str:
    spaces = (await client.get("/api/v1/spaces", headers=admin)).json()
    return next(s["id"] for s in spaces if s["name"] == "default")


async def _app_stack(
    client: httpx.AsyncClient, admin: dict[str, str], name: str, **extra: Any
) -> tuple[str, str]:
    r = await client.post(
        "/api/v1/stacks",
        headers=admin,
        json={
            "name": name,
            "repo_url": "https://github.com/Acme/infra",
            "repo_auth_kind": "github_app",
            "tool_version": "1.12.0",
            **extra,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()["id"], await make_env(client, admin, r.json()["id"], "main", "dev")


# --- connecting ----------------------------------------------------------------------------------


async def test_registration_is_admin_only_and_bound_to_who_started_it(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin, bob = await login(client, "admin"), await login(client, "bob")
    refused = await client.post(f"{APPS}/registration", headers=bob, json={})
    assert refused.status_code == 403

    start = await client.post(f"{APPS}/registration", headers=admin, json={"organization": "acme"})
    url = urlsplit(start.json()["action_url"])
    assert f"{url.scheme}://{url.netloc}{url.path}" == (
        "https://github.com/organizations/acme/settings/apps/new"
    )
    manifest = json.loads(start.json()["manifest"])
    assert manifest["public"] is False and len(manifest["name"]) <= 34
    assert manifest["default_permissions"] == {
        "metadata": "read",
        "contents": "read",
        "statuses": "write",
        "pull_requests": "write",
    }
    assert manifest["hook_attributes"]["url"] == "https://stackd.example.com/api/v1/webhooks/github"

    # Someone else's state (here a session token, signed by the same key) opens nothing.
    session_token = admin["Authorization"].removeprefix("Bearer ")
    for state in ("garbage", session_token):
        r = await client.post(APPS, headers=admin, json={"code": "good-code", "state": state})
        assert r.status_code == 400, r.text


async def test_an_unreachable_instance_registers_no_webhook(
    client: httpx.AsyncClient, github: FakeGithub, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(get_settings(), "stackd_public_url", "http://localhost:8000")
    admin = await login(client, "admin")
    manifest = json.loads(
        (await client.post(f"{APPS}/registration", headers=admin, json={})).json()["manifest"]
    )
    assert "hook_attributes" not in manifest and "default_events" not in manifest
    assert (await _connect(client, admin))["receives_webhooks"] is False


async def test_connect_stores_encrypted_keys_and_returns_none(
    client: httpx.AsyncClient, github: FakeGithub, caplog: pytest.LogCaptureFixture
) -> None:
    admin = await login(client, "admin")
    app = await _connect(client, admin)
    assert "good-code" not in caplog.text
    assert (app["owner"], app["installed"], app["receives_webhooks"]) == ("Acme", True, True)
    assert app["install_url"] == "https://github.com/apps/stackd-acme/installations/new"
    listed = (await client.get(APPS, headers=admin)).text
    for secret in (PEM[40:80], HOOK_SECRET, "unused-client-secret"):
        assert secret not in json.dumps(app) + listed

    async with SessionLocal() as s:
        row = (await s.execute(select(GithubApp))).scalar_one()
        assert row.installation_id == 77  # its own account's, not the first of the list
        assert b"PRIVATE KEY" not in row.private_key_encrypted
        assert decrypt(row.private_key_encrypted) == PEM
        events = await s.execute(
            select(AuditEvent).where(AuditEvent.target_id == row.id).order_by(AuditEvent.id)
        )
        audits = list(events.scalars())
    assert [a.action for a in audits] == ["github_app.connected", "github_app.installed"]
    assert HOOK_SECRET not in str([a.context for a in audits])

    again = await client.post(f"{APPS}/registration", headers=admin, json={"organization": "ACME"})
    assert again.status_code == 409


async def test_a_spent_code_is_a_clear_refusal(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin = await login(client, "admin")
    start = await client.post(f"{APPS}/registration", headers=admin, json={})
    state = parse_qs(urlsplit(start.json()["action_url"]).query)["state"][0]
    r = await client.post(APPS, headers=admin, json={"code": "spent", "state": state})
    assert r.status_code == 422 and r.json()["code"] == "manifest_refused"
    bad = await client.post(APPS, headers=admin, json={"code": "../app", "state": state})
    assert bad.status_code == 422 and "errors" in bad.json()  # never a path of the API


async def test_a_connection_serves_its_space_only(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin, bob = await login(client, "admin"), await login(client, "bob")
    other = await client.post(
        "/api/v1/spaces", headers=admin, json={"name": f"gh-{uuid.uuid4().hex[:8]}"}
    )
    default = await _default_space(client, admin)
    app = await _connect(client, admin, other.json()["id"])
    # bob writes in the default space, not in the connection's.
    assert (await client.get(APPS, headers=bob)).json() == []
    for space, status in ((default, 404), (other.json()["id"], 403)):
        r = await client.get(
            f"{APPS}/{app['id']}/repositories", headers=bob, params={"space_id": space}
        )
        assert r.status_code == status, r.text
    stack = {
        "name": "gh-other-space",
        "repo_url": "https://github.com/acme/infra",
        "repo_auth_kind": "github_app",
        "tool_version": "1.12",
    }
    refused = await client.post("/api/v1/stacks", headers=bob, json=stack)
    assert refused.status_code == 422 and "No GitHub connection" in refused.json()["detail"]

    opened = await client.patch(f"{APPS}/{app['id']}", headers=admin, json={"space_id": None})
    assert opened.status_code == 200 and opened.json()["space_id"] is None
    assert (await client.post("/api/v1/stacks", headers=bob, json=stack)).status_code == 201
    # …and it can't be taken back, nor removed, while that stack needs it.
    back = await client.patch(
        f"{APPS}/{app['id']}", headers=admin, json={"space_id": other.json()["id"]}
    )
    assert back.status_code == 409 and "gh-other-space" in back.json()["detail"]
    assert (await client.delete(f"{APPS}/{app['id']}", headers=admin)).status_code == 409
    assert (await client.delete(f"{APPS}/{app['id']}", headers=bob)).status_code == 403


# --- a stack using it ----------------------------------------------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        "https://evil.example/acme/infra",
        "https://github.com@evil.example/acme/infra",
        "https://github.com.evil.example/acme/infra",
        "http://github.com/acme/infra",
        "git@github.com:acme/infra.git",
        "https://github.com/acme/infra/../../x",
        "https://github.com/acme",
    ],
)
async def test_the_token_only_goes_to_github(
    client: httpx.AsyncClient, github: FakeGithub, url: str
) -> None:
    admin = await login(client, "admin")
    await _connect(client, admin)
    body = {
        "name": "gh-url",
        "repo_url": url,
        "repo_auth_kind": "github_app",
        "tool_version": "1.12",
    }
    r = await client.post("/api/v1/stacks", headers=admin, json=body)
    assert r.status_code == 422, r.text


async def test_moving_a_stack_to_the_app_drops_its_token(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin = await login(client, "admin")
    await _connect(client, admin)
    body = {
        "name": "gh-move",
        "repo_url": "https://github.com/acme/infra",
        "repo_auth_kind": "token",
        "repo_secret": "ghp_old",
        "tool_version": "1.12",
    }
    stack = (await client.post("/api/v1/stacks", headers=admin, json=body)).json()
    assert stack["has_repo_secret"] is True
    moved = await client.patch(
        f"/api/v1/stacks/{stack['id']}",
        headers=admin,
        json={"repo_auth_kind": "github_app", "module_repos": ["tf-modules", "tf-modules.git"]},
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["has_repo_secret"] is False
    assert moved.json()["module_repos"] == ["tf-modules"]
    for bad in ({"repo_secret": "ghp_x"}, {"module_repos": ["other-org/repo"]}):
        r = await client.patch(f"/api/v1/stacks/{stack['id']}", headers=admin, json=bad)
        assert r.status_code == 422, r.text


async def _queued(client: httpx.AsyncClient, admin: dict[str, str], env_id: str) -> str:
    r = await client.post(
        f"/api/v1/environments/{env_id}/runs", headers=admin, json={"type": "tracked"}
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_a_job_gets_a_new_read_only_token_for_its_repositories(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin = await login(client, "admin")
    await _connect(client, admin)
    wh = await register_worker(client, admin, "pool-gh-claim")
    _, env_id = await _app_stack(client, admin, "gh-claim", module_repos=["tf-modules"])
    github.token_requests.clear()
    run_id = await _queued(client, admin, env_id)
    job = (await client.post("/worker/v1/jobs/claim", headers=wh)).json()
    assert job["job_id"] == run_id
    assert github.token_requests == [
        {"permissions": {"contents": "read"}, "repositories": ["infra", "tf-modules"]}
    ]
    token = job["repo_credentials"]["token"]
    assert job["repo_credentials"] == {"kind": "token", "token": token}  # any agent knows it
    assert token.startswith("ghs_") and token in job["mask_values"]


async def test_a_claim_waits_for_github_and_fails_on_a_refusal(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin = await login(client, "admin")
    await _connect(client, admin)
    wh = await register_worker(client, admin, "pool-gh-down")
    _, env_id = await _app_stack(client, admin, "gh-down")
    run_id = await _queued(client, admin, env_id)
    github.down = True
    r = await client.post("/worker/v1/jobs/claim", headers=wh)
    assert r.status_code == 503 and r.json()["code"] == "github_unavailable"
    assert (await client.get(f"/api/v1/runs/{run_id}", headers=admin)).json()["state"] == "queued"

    github.down = False
    github.granted = ["tf-modules"]
    async with SessionLocal() as s:  # its backoff is over
        run = await s.get(Run, uuid.UUID(run_id))
        assert run is not None
        run.claimable_after = None
        await s.commit()
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 204
    run_out = (await client.get(f"/api/v1/runs/{run_id}", headers=admin)).json()
    assert run_out["state"] == "failed"
    assert run_out["error"].startswith("github_app:repository_not_granted: ")


async def test_the_apis_own_git_calls_use_a_token(
    client: httpx.AsyncClient, github: FakeGithub, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.scheduler import tasks

    admin = await login(client, "admin")
    await _connect(client, admin)
    stack_id, env_id = await _app_stack(client, admin, "gh-git", module_repos=["tf-modules"])
    seen: list[tuple[Any, ...]] = []

    async def fake_check(*args: Any) -> tuple[bool, list[str], None]:
        seen.append(args)
        return True, ["main"], None

    async def fake_sha(repo_url: str, kind: RepoAuthKind, secret: str | None, branch: str) -> str:
        if repo_url.startswith("https://github.com/Acme"):
            seen.append((repo_url, kind, secret))
        return "a" * 40

    monkeypatch.setattr("app.stacks.router.check_repo", fake_check)
    monkeypatch.setattr("app.environments.router.ls_remote_sha", fake_sha)
    monkeypatch.setattr(tasks, "ls_remote_sha", fake_sha)
    github.token_requests.clear()
    assert (await client.post(f"/api/v1/stacks/{stack_id}/check-repo", headers=admin)).json()["ok"]
    await client.post(f"/api/v1/environments/{env_id}/refresh-head", headers=admin)
    async with SessionLocal() as s:
        env = await s.get(Environment, uuid.UUID(env_id))
        assert env is not None
        env.head_updated_at = None
        await s.commit()
        await tasks.poll_branch_heads(s, datetime.now(UTC))
    assert (
        seen == [("https://github.com/Acme/infra", RepoAuthKind.token, "ghs_" + seen[0][2][4:])] * 3
    )
    # One token for the three: read-only, that repository alone, kept while it lasts.
    assert github.token_requests == [
        {"permissions": {"contents": "read"}, "repositories": ["infra"]}
    ]

    github.down = True
    gh.forget_tokens()
    down = (await client.post(f"/api/v1/stacks/{stack_id}/check-repo", headers=admin)).json()
    assert down["ok"] is False and "could not be reached" in down["detail"]


# --- webhooks and post-back ----------------------------------------------------------------------


async def _deliver(
    client: httpx.AsyncClient, event: str, payload: dict[str, Any], secret: str
) -> httpx.Response:
    body = json.dumps(payload).encode()
    return await client.post(
        "/api/v1/webhooks/github",
        content=body,
        headers={
            **JSON_HEADERS,
            "X-GitHub-Event": event,
            "X-GitHub-Delivery": str(uuid.uuid4()),
            "X-Hub-Signature-256": "sha256="
            + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest(),
        },
    )


async def test_the_apps_secret_signs_for_its_stacks(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    from app.vcs.dispatcher import dispatch_vcs

    admin = await login(client, "admin")
    await _connect(client, admin)
    stack_id, env_id = await _app_stack(client, admin, "gh-hook")
    # A repository webhook of before the App: its deliveries would trigger every run twice.
    await client.patch(
        f"/api/v1/stacks/{stack_id}", headers=admin, json={"webhook_secret": "repo-secret"}
    )
    repo = {"html_url": "https://github.com/Acme/infra", "owner": {"login": "Acme"}}
    push = {"ref": "refs/heads/main", "after": "b" * 40, "repository": repo}
    assert (await _deliver(client, "push", push, "repo-secret")).status_code == 401
    accepted = await _deliver(client, "push", push, HOOK_SECRET)
    assert accepted.json() == {"matched": 1, "triggered": 1}

    pr = {
        "action": "opened",
        "number": 5,
        "repository": repo,
        "pull_request": {"base": {"ref": "main"}, "head": {"sha": "c" * 40}},
    }
    assert (await _deliver(client, "pull_request", pr, HOOK_SECRET)).json()["triggered"] == 1
    runs = (await client.get(f"/api/v1/environments/{env_id}/runs", headers=admin)).json()
    proposed = next(r for r in runs if r["type"] == "proposed")
    assert proposed["commit_sha"] == "c" * 40
    async with SessionLocal() as s:
        assert await dispatch_vcs(s, datetime.now(UTC)) == 1
    # One token reads the PR's files and posts; it can't read the code, and what clones can't post.
    assert github.token_requests == [
        {
            "permissions": {"statuses": "write", "pull_requests": "write"},
            "repositories": ["infra"],
        }
    ]
    assert [p for _, p, _ in github.posted] == [
        f"/repos/Acme/infra/statuses/{'c' * 40}",
        "/repos/Acme/infra/issues/5/comments",
    ]


async def test_the_apps_secret_opens_no_other_stack(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin = await login(client, "admin")
    await _connect(client, admin)
    body = {
        "name": "gh-own-hook",
        "repo_url": "https://github.com/Acme/own",
        "tool_version": "1.12",
    }
    stack = (await client.post("/api/v1/stacks", headers=admin, json=body)).json()
    await client.patch(
        f"/api/v1/stacks/{stack['id']}", headers=admin, json={"webhook_secret": "repo-secret"}
    )
    push = {
        "ref": "refs/heads/main",
        "after": "b" * 40,
        "repository": {"html_url": "https://github.com/Acme/own"},
    }
    assert (await _deliver(client, "push", push, HOOK_SECRET)).status_code == 401
    assert (await _deliver(client, "push", push, "repo-secret")).status_code == 200


async def test_an_uninstall_is_recorded_from_githubs_own_answer(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin = await login(client, "admin")
    await _connect(client, admin)
    event = {"action": "deleted", "installation": {"id": 77, "app_id": github.app_id}}
    assert (await _deliver(client, "installation", event, "wrong")).status_code == 401
    # Still installed according to GitHub: a replayed event changes nothing.
    assert (await _deliver(client, "installation", event, HOOK_SECRET)).status_code == 200
    assert (await client.get(APPS, headers=admin)).json()[0]["installed"] is True
    github.installations = []
    assert (await _deliver(client, "installation", event, HOOK_SECRET)).status_code == 200
    assert (await client.get(APPS, headers=admin)).json()[0]["installed"] is False
    unknown = {"action": "created", "installation": {"id": 1, "app_id": 999}}
    assert (await _deliver(client, "installation", unknown, "x")).json() == {"matched": 0}


# --- importing a repository ----------------------------------------------------------------------


def _repository(root: Path) -> None:
    for folder in ("app", "db"):
        (root / "src" / folder).mkdir(parents=True)
        (root / "src" / folder / "main.tf").write_text(
            'terraform {\n  backend "s3" {}\n}\nmodule "m" {\n  source = "../../modules/m"\n}\n'
            'module "n" {\n  source = "git@github.com:acme/tf-modules.git"\n}\n'
            'module "p" {\n  source = "git@github.com:acme/not-granted.git"\n}\n'
        )
        for env in ("dev", "prod", "shared"):
            (root / "src" / folder / f"{env}.config").write_text("")
            (root / "src" / folder / f"{env}.tfvars").write_text("")
    (root / ".tool-versions").write_text("terraform 1.14.9\n")


async def test_detect_then_import(
    client: httpx.AsyncClient,
    github: FakeGithub,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clones: list[Path] = []

    async def fake_clone(url: str, kind: RepoAuthKind, secret: str | None, branch: str) -> Path:
        assert (url, kind, branch) == ("https://github.com/Acme/infra", RepoAuthKind.token, "main")
        assert secret and secret.startswith("ghs_")
        clones.append(tmp_path / f"clone{len(clones)}")
        _repository(clones[-1])
        return clones[-1]

    monkeypatch.setattr(github_router, "clone_shallow", fake_clone)
    admin, bob = await login(client, "admin"), await login(client, "bob")
    app = await _connect(client, admin)
    space_id = await _default_space(client, admin)
    url = f"{APPS}/{app['id']}"

    listed = await client.get(f"{url}/repositories", headers=bob, params={"space_id": space_id})
    assert [r["full_name"] for r in listed.json()["repositories"]] == [
        "Acme/infra",
        "Acme/tf-modules",
    ]

    request = {"space_id": space_id, "repository": "Acme/infra", "branch": "main"}
    found = await client.post(f"{url}/detect", headers=bob, json=request)
    assert found.status_code == 200, found.text
    assert not clones[0].exists()  # the clone is gone
    app_stack, db_stack = found.json()["stacks"]
    assert (app_stack["name"], app_stack["project_root"]) == ("app", "src/app")
    assert (app_stack["tool"], app_stack["tool_version"]) == ("terraform", "1.14.9")
    assert app_stack["trigger_paths"] == ["modules/m/**"]
    assert app_stack["module_repos"] == ["tf-modules"]
    assert "not-granted" in app_stack["warnings"][0]
    assert [(e["name"], e["tier"]) for e in app_stack["environments"]] == [
        ("dev", "dev"),
        ("prod", "prod"),
        ("shared", None),
    ]

    def reviewed(stack: dict[str, Any], **changes: Any) -> dict[str, Any]:
        keys = ("project_root", "tool", "tool_version", "trigger_paths", "module_repos")
        envs = [
            {**e, "branch": "main", "managed_state": False}
            for e in stack["environments"]
            if e["tier"]
        ]
        name = f"gh-import-{stack['name']}"
        return {**{k: stack[k] for k in keys}, "name": name, "environments": envs, **changes}

    async def do_import(*stacks: dict[str, Any]) -> httpx.Response:
        body = {"space_id": space_id, "repository": "Acme/infra", "stacks": list(stacks)}
        return await client.post(f"{url}/import", headers=bob, json=body)

    # All or nothing: the second stack's unknown tier leaves no trace of the first.
    bad = reviewed(db_stack)
    bad["environments"][0]["tier"] = "nope"
    assert (await do_import(reviewed(app_stack), bad)).status_code == 422
    names = [s["name"] for s in (await client.get("/api/v1/stacks", headers=admin)).json()]
    assert "gh-import-app" not in names

    # The repository and its credential are the request's: an item can't name another.
    done = await do_import(
        reviewed(app_stack, repo_url="https://evil.example/x/y", repo_auth_kind="none"),
        reviewed(db_stack),
    )
    assert done.status_code == 201, done.text
    assert done.json()["environments"] == 4
    stack = (
        await client.get(f"/api/v1/stacks/{done.json()['stack_ids'][0]}", headers=admin)
    ).json()
    assert (stack["repo_url"], stack["repo_auth_kind"]) == (
        "https://github.com/Acme/infra",
        "github_app",
    )
    envs = (await client.get(f"/api/v1/stacks/{stack['id']}/environments", headers=admin)).json()
    assert [(e["name"], e["backend_config_file"], e["var_files"]) for e in envs] == [
        ("dev", "dev.config", ["dev.tfvars"]),
        ("prod", "prod.config", ["prod.tfvars"]),
    ]
    assert not any(e["managed_state"] or e["autodeploy"] for e in envs)
    async with SessionLocal() as s:
        env_ids = [uuid.UUID(e["id"]) for e in envs]
        assert (await s.execute(select(Run).where(Run.environment_id.in_(env_ids)))).first() is None
        audits = await s.execute(
            select(AuditEvent).where(AuditEvent.target_id.in_([uuid.UUID(stack["id"]), *env_ids]))
        )
        assert {(a.action, a.context["via"]) for a in audits.scalars()} == {
            ("stack.created", "github_import"),
            ("environment.created", "github_import"),
        }

    again = (await client.post(f"{url}/detect", headers=bob, json=request)).json()["stacks"]
    assert [s["existing_stack"] for s in again] == ["gh-import-app", "gh-import-db"]
    other = {**request, "repository": "someone-else/infra"}
    assert (await client.post(f"{url}/detect", headers=bob, json=other)).status_code == 422
    assert re.match(
        r".*'Acme' only",
        (await client.post(f"{url}/detect", headers=bob, json=other)).json()["detail"],
    )
    for c in clones:
        shutil.rmtree(c, ignore_errors=True)


# --- replacing the App ---------------------------------------------------------------------------


async def _replace(client: httpx.AsyncClient, admin: dict[str, str], app_id: str) -> httpx.Response:
    start = await client.post(
        f"{APPS}/registration",
        headers=admin,
        json={"organization": "acme", "replace_app_id": app_id},
    )
    assert start.status_code == 200, start.text
    state = parse_qs(urlsplit(start.json()["action_url"]).query)["state"][0]
    return await client.post(APPS, headers=admin, json={"code": "good-code", "state": state})


async def test_a_deleted_app_is_replaced_while_its_stacks_stay(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin = await login(client, "admin")
    old = await _connect(client, admin)
    await _app_stack(client, admin, "gh-replaced")
    assert (await client.delete(f"{APPS}/{old['id']}", headers=admin)).status_code == 409

    previous = github.app_id
    github.app_id += 1
    done = await _replace(client, admin, old["id"])
    assert done.status_code == 201, done.text
    assert done.json()["id"] == old["id"] and done.json()["installed"] is False
    synced = await client.post(f"{APPS}/{old['id']}/sync", headers=admin)
    assert synced.json()["installed"] is True

    async with SessionLocal() as s:
        row = (await s.execute(select(GithubApp))).scalar_one()
        assert row.app_id == previous + 1
        audit = (
            await s.execute(
                select(AuditEvent).where(
                    AuditEvent.target_id == row.id, AuditEvent.action == "github_app.replaced"
                )
            )
        ).scalar_one()
    assert audit.context["previous_app_id"] == previous
    assert HOOK_SECRET not in str(audit.context)


async def test_the_replacing_app_must_be_on_the_same_account(
    client: httpx.AsyncClient, github: FakeGithub
) -> None:
    admin = await login(client, "admin")
    old = await _connect(client, admin)
    wrong = await client.post(
        f"{APPS}/registration",
        headers=admin,
        json={"organization": "other", "replace_app_id": old["id"]},
    )
    assert wrong.status_code == 422
    github.owner = "other"
    github.app_id += 1
    refused = await _replace(client, admin, old["id"])
    assert refused.status_code == 409 and "delete it on GitHub" in refused.json()["detail"]
    async with SessionLocal() as s:
        row = (await s.execute(select(GithubApp))).scalar_one()
    assert (row.owner_login, row.installation_id) == ("Acme", 77)
