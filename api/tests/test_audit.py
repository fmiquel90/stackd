from __future__ import annotations

import httpx

from tests.conftest_phase2 import login, make_env, make_stack


async def test_audit_filter_and_export(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    stack = await make_stack(client, admin, "audit-stack")
    env_id = await make_env(client, admin, stack, "dev", "dev")
    await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})

    triggered = (
        await client.get("/api/v1/audit", headers=admin, params={"action": "run.triggered"})
    ).json()
    assert any(e["action"] == "run.triggered" for e in triggered)

    export = await client.get("/api/v1/audit/export", headers=admin)
    assert export.status_code == 200
    assert export.headers["content-type"].startswith("text/csv")
    assert "action" in export.text


async def test_audit_export_admin_only(client: httpx.AsyncClient) -> None:
    bob = await login(client, "bob")  # writer
    resp = await client.get("/api/v1/audit/export", headers=bob)
    assert resp.status_code == 403


async def test_a_changed_webhook_secret_is_named_never_shown(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    stack = await make_stack(client, admin, "audit-hook-secret")
    body = {"description": "d", "webhook_secret": "s3cret-value"}
    r = await client.patch(f"/api/v1/stacks/{stack}", headers=admin, json=body)
    assert r.status_code == 200, r.text
    audit = await client.get("/api/v1/audit", headers=admin)
    updated = next(a for a in audit.json() if a["action"] == "stack.updated")
    assert updated["context"] == {"fields": ["description", "webhook_secret"]}
    assert "s3cret-value" not in audit.text


async def test_audit_labels_env_filter_and_changed_fields(client: httpx.AsyncClient) -> None:
    """§6.4: readable targets and actors; an environment's trail includes its runs' events;
    `environment.updated` lists only what changed, with before/after; the CSV labels system
    actors instead of an empty email."""
    import csv
    import io

    from app.audit import record_audit
    from app.db import SessionLocal
    from app.enums import AuditActorKind

    admin = await login(client, "admin")
    stack = await make_stack(client, admin, "audit-labels")
    env_id = await make_env(client, admin, stack, "prod", "dev")
    env = (await client.get(f"/api/v1/environments/{env_id}", headers=admin)).json()

    # The front sends the whole form: only `branch` changed.
    form = {
        k: env[k]
        for k in (
            "name",
            "tier",
            "branch",
            "autodeploy",
            "protected",
            "require_second_pair_of_eyes",
            "managed_state",
            "allow_mock_apply",
            "drift_check_enabled",
            "labels",
            "var_files",
        )
    }
    upd = await client.patch(
        f"/api/v1/environments/{env_id}", headers=admin, json={**form, "branch": "release"}
    )
    assert upd.status_code == 200, upd.text
    # A no-op save audits nothing.
    await client.patch(
        f"/api/v1/environments/{env_id}", headers=admin, json={**form, "branch": "release"}
    )
    run = (await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})).json()
    async with SessionLocal() as s:
        await record_audit(
            s,
            action="test.system_touch",
            actor_kind=AuditActorKind.system,
            target_kind="environment",
            target_id=env["id"],
        )
        await s.commit()

    trail = (
        await client.get(
            "/api/v1/audit",
            headers=admin,
            params={"target_kind": "environment", "target_id": env_id},
        )
    ).json()
    actions = [e["action"] for e in trail]
    assert "run.triggered" in actions  # targets the run, found through its environment
    updated = [e for e in trail if e["action"] == "environment.updated"]
    assert len(updated) == 1
    assert updated[0]["context"]["fields"] == ["branch"]
    assert updated[0]["context"]["changes"] == {"branch": {"before": "main", "after": "release"}}
    by_action = {e["action"]: e for e in trail}
    assert by_action["environment.updated"]["target_label"] == "audit-labels/prod"
    assert by_action["run.triggered"]["target_label"] == f"run {run['id'][-8:]} · audit-labels/prod"
    assert by_action["test.system_touch"]["actor_label"] == "system"
    assert by_action["environment.updated"]["actor_label"] == "admin@dev.local"

    stack_events = (
        await client.get(
            "/api/v1/audit", headers=admin, params={"target_kind": "stack", "target_id": stack}
        )
    ).json()
    assert stack_events[0]["target_label"] == "stack audit-labels"

    export = await client.get("/api/v1/audit/export", headers=admin, params={"target_id": env_id})
    rows = list(csv.DictReader(io.StringIO(export.text)))
    assert "target_label" in rows[0]
    system = next(r for r in rows if r["action"] == "test.system_touch")
    assert system["actor_email"] == "system"
    assert system["target_label"] == "audit-labels/prod"
