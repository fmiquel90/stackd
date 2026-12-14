"""Name rules (SPECS §1, §3.1-§3.3): stack and environment names are slugs (the tier rule),
variable names Terraform identifiers — a 422 problem with one `errors[]` entry located at the
field, its `detail` a string. A row that predates the rule keeps its name."""

from __future__ import annotations

import uuid

import httpx
from sqlalchemy import update

from tests.conftest_phase2 import login, make_env, make_stack


def _field_error(r: httpx.Response, field: str) -> None:
    assert r.status_code == 422, r.text
    body = r.json()
    assert isinstance(body["detail"], str)
    assert [e["loc"] for e in body["errors"]] == [["body", field]]


async def test_stack_and_environment_names_are_slugs(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    for bad in ("My Stack", "demo/app", "a:b", "-lead", "Upper", "x" * 64):
        r = await client.post(
            "/api/v1/stacks",
            headers=admin,
            json={"name": bad, "repo_url": "file:///repos/x", "tool_version": "1.12.0"},
        )
        _field_error(r, "name")
    stack = await make_stack(client, admin, "demo-network-names")  # the seed's shape still works
    r = await client.post(
        f"/api/v1/stacks/{stack}/environments",
        headers=admin,
        json={"name": "prod eu", "tier": "dev", "branch": "main"},
    )
    _field_error(r, "name")
    env = await make_env(client, admin, stack, "prod-eu", "dev")

    # Renames are checked; resending the current name is not.
    _field_error(
        await client.patch(f"/api/v1/stacks/{stack}", headers=admin, json={"name": "Bad Name"}),
        "name",
    )
    _field_error(
        await client.patch(f"/api/v1/environments/{env}", headers=admin, json={"name": "a b"}),
        "name",
    )
    ok = await client.patch(f"/api/v1/stacks/{stack}", headers=admin, json={"name": "renamed-ok"})
    assert ok.status_code == 200, ok.text


async def test_a_legacy_name_survives_a_whole_form_save(client: httpx.AsyncClient) -> None:
    from app.db import SessionLocal
    from app.models.environment import Environment
    from app.models.stack import Stack

    admin = await login(client, "admin")
    stack = await make_stack(client, admin, "legacy-name")
    env = await make_env(client, admin, stack, "dev", "dev")
    async with SessionLocal() as s:  # rows created before the rule
        await s.execute(update(Stack).where(Stack.id == uuid.UUID(stack)).values(name="Legacy App"))
        await s.execute(
            update(Environment).where(Environment.id == uuid.UUID(env)).values(name="Prod EU")
        )
        await s.commit()
    r = await client.patch(
        f"/api/v1/stacks/{stack}", headers=admin, json={"name": "Legacy App", "description": "x"}
    )
    assert r.status_code == 200, r.text
    r = await client.patch(
        f"/api/v1/environments/{env}", headers=admin, json={"name": "Prod EU", "branch": "dev"}
    )
    assert r.status_code == 200, r.text


async def test_variable_names_are_terraform_identifiers(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    stack = await make_stack(client, admin, "var-names")
    env = await make_env(client, admin, stack, "dev", "dev")
    for bad in ("bad name!", "1region", "a.b", ""):
        r = await client.post(
            f"/api/v1/environments/{env}/variables",
            headers=admin,
            json={"kind": "terraform", "name": bad, "value": "x"},
        )
        _field_error(r, "name")
    for good in ("region", "_private", "vpc-cidr", "AWS_REGION"):
        r = await client.post(
            f"/api/v1/environments/{env}/variables",
            headers=admin,
            json={
                "kind": "environment" if good.isupper() else "terraform",
                "name": good,
                "value": "x",
            },
        )
        assert r.status_code == 201, r.text
