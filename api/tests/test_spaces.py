from __future__ import annotations

import uuid

import httpx

from tests.conftest_phase2 import login


async def _user_id(client: httpx.AsyncClient, admin: dict[str, str], email: str) -> str:
    users = (await client.get("/api/v1/users", headers=admin)).json()
    return next(u["id"] for u in users if u["email"] == email)


async def _create_space(client: httpx.AsyncClient, admin: dict[str, str], name: str) -> str:
    r = await client.post("/api/v1/spaces", headers=admin, json={"name": name})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _stack_in(client: httpx.AsyncClient, h: dict[str, str], space_id: str, name: str) -> str:
    r = await client.post(
        "/api/v1/stacks",
        headers=h,
        json={
            "space_id": space_id,
            "name": name,
            "repo_url": "file:///repos/x",
            "tool_version": "1.12.0",
        },
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _env_in(client: httpx.AsyncClient, h: dict[str, str], stack_id: str, name: str) -> str:
    r = await client.post(
        f"/api/v1/stacks/{stack_id}/environments",
        headers=h,
        json={"name": name, "tier": "dev", "branch": "main"},
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_non_member_blocked_on_env_scoped_reads(client: httpx.AsyncClient) -> None:
    # Closes the Phase F gaps: outputs / dependencies / cloud-integration / state-versions /
    # notifications must all honour space membership, not just the stack/env routers.
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    space_id = await _create_space(client, admin, "teamq")
    stack_id = await _stack_in(client, admin, space_id, "teamq-stack")
    env_id = await _env_in(client, admin, stack_id, "dev")

    for path in (
        f"/api/v1/environments/{env_id}/outputs",
        f"/api/v1/environments/{env_id}/dependencies",
        f"/api/v1/environments/{env_id}/cloud-integration",
        f"/api/v1/environments/{env_id}/state/versions",
        f"/api/v1/environments/{env_id}/state/lock",
        f"/api/v1/stacks/{stack_id}/notifications",
    ):
        resp = await client.get(path, headers=bob)
        assert resp.status_code == 403, f"{path} leaked to a non-member: {resp.status_code}"


async def test_graph_is_space_scoped(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    space_id = await _create_space(client, admin, "teamg")
    stack_id = await _stack_in(client, admin, space_id, "teamg-stack")
    env_id = await _env_in(client, admin, stack_id, "dev")

    bob_nodes = {n["id"] for n in (await client.get("/api/v1/graph", headers=bob)).json()["nodes"]}
    assert env_id not in bob_nodes  # bob isn't a member of teamg
    admin_nodes = {
        n["id"] for n in (await client.get("/api/v1/graph", headers=admin)).json()["nodes"]
    }
    assert env_id in admin_nodes  # instance admin sees all


async def test_non_member_cannot_see_or_get_other_space(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")  # provisioned into the seed spaces, NOT into teamx
    space_id = await _create_space(client, admin, "teamx")
    stack_id = await _stack_in(client, admin, space_id, "teamx-stack")

    # bob is not a member of teamx → the stack is invisible and a direct GET is forbidden.
    listed = (await client.get("/api/v1/stacks", headers=bob)).json()
    assert all(s["id"] != stack_id for s in listed)
    assert (await client.get(f"/api/v1/stacks/{stack_id}", headers=bob)).status_code == 403

    # admin (instance admin) sees every space's resources.
    admin_list = (await client.get("/api/v1/stacks", headers=admin)).json()
    assert any(s["id"] == stack_id for s in admin_list)


async def test_membership_grants_then_revokes_access(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    space_id = await _create_space(client, admin, "teamy")
    stack_id = await _stack_in(client, admin, space_id, "teamy-stack")
    bob_id = await _user_id(client, admin, "bob@dev.local")

    # Grant bob reader in teamy → he can now read the stack.
    grant = await client.put(
        f"/api/v1/spaces/{space_id}/members",
        headers=admin,
        json={"user_id": bob_id, "role": "reader", "allowed_tiers": []},
    )
    assert grant.status_code == 200, grant.text
    assert (await client.get(f"/api/v1/stacks/{stack_id}", headers=bob)).status_code == 200
    # But a reader cannot mutate.
    assert (
        await client.patch(f"/api/v1/stacks/{stack_id}", headers=bob, json={"description": "nope"})
    ).status_code == 403

    # Revoke → access gone again.
    rm = await client.delete(f"/api/v1/spaces/{space_id}/members/{bob_id}", headers=admin)
    assert rm.status_code == 204
    assert (await client.get(f"/api/v1/stacks/{stack_id}", headers=bob)).status_code == 403


async def test_list_spaces_is_membership_scoped(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    secret_space = await _create_space(client, admin, "secret")

    bob_spaces = {s["id"] for s in (await client.get("/api/v1/spaces", headers=bob)).json()}
    assert secret_space not in bob_spaces  # bob was never added
    admin_spaces = {s["id"] for s in (await client.get("/api/v1/spaces", headers=admin)).json()}
    assert secret_space in admin_spaces  # instance admin sees all


async def test_create_space_requires_instance_admin(client: httpx.AsyncClient) -> None:
    bob = await login(client, "bob")
    assert (await client.post("/api/v1/spaces", headers=bob, json={"name": "z"})).status_code == 403


async def test_members_listing_requires_space_admin(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    space_id = await _create_space(client, admin, "teamz")
    # bob is not a member at all → forbidden.
    assert (await client.get(f"/api/v1/spaces/{space_id}/members", headers=bob)).status_code == 403
    # admin can list — the creator is auto-enrolled as a space admin.
    members = (await client.get(f"/api/v1/spaces/{space_id}/members", headers=admin)).json()
    assert any(m["email"] == "admin@dev.local" and m["role"] == "admin" for m in members)


async def test_create_in_unknown_space_is_404(client: httpx.AsyncClient) -> None:
    # resolve_target_space must reject an explicit space_id that names no space: an instance admin
    # passes the membership gate for any id, so without the check the INSERT hit the FK (a
    # misleading 409 on /stacks, a raw 500 on /worker-pools).
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    bogus = str(uuid.uuid4())
    stack_body = {"name": "ghost", "repo_url": "file:///x", "tool_version": "1.12.0"}

    for path, body in (
        ("/api/v1/stacks", stack_body),
        ("/api/v1/worker-pools", {"name": "ghost-pool"}),
        ("/api/v1/variable-sets", {"name": "ghost-set"}),
    ):
        r = await client.post(path, headers=admin, json={**body, "space_id": bogus})
        assert r.status_code == 404, f"{path}: {r.status_code} {r.text}"
        assert r.json()["title"] == "Space not found"

    # A non-member still gets the membership 403 (no existence probe).
    r = await client.post("/api/v1/stacks", headers=bob, json={**stack_body, "space_id": bogus})
    assert r.status_code == 403


async def test_member_tiers_validated_and_audited(client: httpx.AsyncClient) -> None:
    """§2.4: a membership's tier set names catalog tiers only; the audit carries the grant."""
    from sqlalchemy import select

    from app.db import SessionLocal
    from app.models.audit import AuditEvent

    admin = await login(client, "admin")
    space_id = await _create_space(client, admin, "team-tiers")
    bob_id = await _user_id(client, admin, "bob@dev.local")
    url = f"/api/v1/spaces/{space_id}/members"

    bad = await client.put(
        url, headers=admin, json={"user_id": bob_id, "role": "approver", "allowed_tiers": ["prdo"]}
    )
    assert bad.status_code == 422 and bad.json()["title"] == "Unknown tier", bad.text

    ok = await client.put(
        url,
        headers=admin,
        json={
            "user_id": bob_id,
            "role": "approver",
            "allowed_tiers": ["prod", "dev", "dev"],
            "can_destroy": True,
        },
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["allowed_tiers"] == ["dev", "prod"]

    async with SessionLocal() as session:
        context = (
            await session.execute(
                select(AuditEvent.context).where(
                    AuditEvent.action == "space.member_set",
                    AuditEvent.target_id == uuid.UUID(space_id),
                )
            )
        ).scalar_one()
    assert context == {
        "user_id": bob_id,
        "role": "approver",
        "allowed_tiers": ["dev", "prod"],
        "can_destroy": True,
    }


async def test_a_space_writer_writes_there_whatever_their_instance_role(
    client: httpx.AsyncClient,
) -> None:
    # The effective role is the space membership's (§2.4, #28): an instance *reader* made writer in
    # a space triggers, cancels and discards runs and edits configuration there — and nowhere else.
    from app.db import SessionLocal
    from app.enums import Role
    from app.models.user import User
    from app.security import create_access_token
    from tests.conftest_phase2 import event, register_worker

    admin = await login(client, "admin")
    async with SessionLocal() as s:
        user = User(google_sub=f"reader-{uuid.uuid4()}", email="carol@dev.local", role=Role.reader)
        s.add(user)
        await s.commit()
        carol = {"Authorization": f"Bearer {create_access_token(user)}"}
        carol_id = str(user.id)
    space_id = await _create_space(client, admin, "carol-space")
    grant = await client.put(
        f"/api/v1/spaces/{space_id}/members",
        headers=admin,
        json={"user_id": carol_id, "role": "writer", "allowed_tiers": []},
    )
    assert grant.status_code == 200, grant.text
    stack_id = await _stack_in(client, admin, space_id, "carol-stack")
    env_id = await _env_in(client, admin, stack_id, "dev")
    wh = await register_worker(client, admin, "pool-carol", space_id=space_id)

    var = await client.post(
        f"/api/v1/environments/{env_id}/variables",
        headers=carol,
        json={"kind": "terraform", "name": "size", "value": "small"},
    )
    assert var.status_code == 201, var.text
    queued = await client.post(f"/api/v1/environments/{env_id}/runs", headers=carol, json={})
    assert queued.status_code == 201, queued.text
    cancel = await client.post(f"/api/v1/runs/{queued.json()['id']}/cancel", headers=carol)
    assert cancel.status_code == 200, cancel.text

    run = (await client.post(f"/api/v1/environments/{env_id}/runs", headers=carol, json={})).json()
    assert (await client.post("/worker/v1/jobs/claim", headers=wh)).status_code == 200
    await event(client, wh, run["id"], "phase_started", phase="planning")
    changes = {"has_changes": True, "summary": {"add": 1, "change": 0, "destroy": 0}}
    await event(client, wh, run["id"], "phase_finished", result=changes)
    discard = await client.post(f"/api/v1/runs/{run['id']}/discard", headers=carol)
    assert discard.status_code == 200, discard.text

    # Elsewhere (the default space) she is no member: refused.
    stray = await client.post(
        "/api/v1/stacks",
        headers=carol,
        json={"name": "carol-stray", "repo_url": "file:///x", "tool_version": "1.12.0"},
    )
    assert stray.status_code == 403


async def test_a_space_lists_the_callers_effective_role(client: httpx.AsyncClient) -> None:
    """`my_role` is the membership's role, whatever the instance one; an instance admin is admin
    everywhere. A space admin manages the members without any instance right."""
    admin = await login(client, "admin")
    bob = await login(client, "bob")  # instance writer
    await login(client, "alice")
    created = (await client.post("/api/v1/spaces", headers=admin, json={"name": "roles"})).json()
    space_id = created["id"]
    assert created["my_role"] == "admin"

    async def role(h: dict[str, str]) -> str | None:
        rows = (await client.get("/api/v1/spaces", headers=h)).json()
        return next((s["my_role"] for s in rows if s["id"] == space_id), None)

    assert (await role(admin), await role(bob)) == ("admin", None)
    members = f"/api/v1/spaces/{space_id}/members"
    bob_id = await _user_id(client, admin, "bob@dev.local")
    for granted in ("reader", "admin"):
        r = await client.put(members, headers=admin, json={"user_id": bob_id, "role": granted})
        assert r.status_code == 200, r.text
        assert await role(bob) == granted

    # Space admin, instance writer: the directory to pick from is /users/mentionable.
    assert (await client.get("/api/v1/users", headers=bob)).status_code == 403
    people = (await client.get("/api/v1/users/mentionable", headers=bob)).json()
    alice_id = next(u["id"] for u in people if u["email"] == "alice@dev.local")
    r = await client.put(members, headers=bob, json={"user_id": alice_id, "role": "reader"})
    assert (r.status_code, r.json()["kind"]) == (200, "human")
    listed = (await client.get(members, headers=bob)).json()
    assert {m["email"]: m["kind"] for m in listed}["alice@dev.local"] == "human"
