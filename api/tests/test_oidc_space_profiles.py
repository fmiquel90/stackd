"""Named AWS profiles of a space (SPECS §10.6): declared once, inherited by every environment of
the space, an environment's own profile winning by name; the job keeps its static AWS credentials
for code that names no profile when there is no default role."""

from __future__ import annotations

import uuid

import httpx
import pytest
from moto import mock_aws
from sqlalchemy import select

from app.db import SessionLocal
from app.models.audit import AuditEvent
from tests.conftest_phase2 import login, make_env, register_worker


def _arn(account: str, name: str) -> str:
    return f"arn:aws:iam::{account}:role/{name}"


def _profile(account: str, name: str, region: str | None = None) -> dict[str, str | None]:
    return {
        "plan_role_arn": _arn(account, f"{name}-plan"),
        "apply_role_arn": _arn(account, f"{name}-apply"),
        "region": region,
    }


TFSTATES = _profile("210987654321", "tfstates")
PROD = _profile("333333333333", "prod-admin", "eu-west-1")
OWN_PROD = _profile("333333333333", "staging-only")
DEFAULT = {"plan_role_arn": _arn("1" * 12, "plan"), "apply_role_arn": _arn("1" * 12, "apply")}


async def _space(client: httpx.AsyncClient, admin: dict) -> str:
    r = await client.post(
        "/api/v1/spaces", headers=admin, json={"name": f"aws-{uuid.uuid4().hex[:8]}"}
    )
    assert r.status_code == 201, r.text
    return str(r.json()["id"])


async def _put(client: httpx.AsyncClient, headers: dict, space: str, profiles: dict):
    return await client.put(
        f"/api/v1/spaces/{space}/aws-profiles", headers=headers, json={"profiles": profiles}
    )


async def _env(client: httpx.AsyncClient, admin: dict, space: str, tier: str = "dev") -> str:
    r = await client.post(
        "/api/v1/stacks",
        headers=admin,
        json={
            "name": f"st-{uuid.uuid4().hex[:8]}",
            "repo_url": "file:///srv/repos/demo",
            "tool_version": "1.12",
            "space_id": space,
        },
    )
    assert r.status_code == 201, r.text
    return await make_env(client, admin, r.json()["id"], tier, tier)


async def _claim(client: httpx.AsyncClient, admin: dict, wh: dict, env_id: str) -> dict:
    r = await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
    assert r.status_code == 201, r.text
    claimed = await client.post("/worker/v1/jobs/claim", headers=wh)
    assert claimed.status_code == 200, claimed.text
    return claimed.json()


async def _pool(client: httpx.AsyncClient, admin: dict, space: str) -> dict:
    return await register_worker(client, admin, f"pool-{uuid.uuid4().hex[:8]}", space_id=space)


async def test_profiles_are_replaced_whole_and_audited_by_name(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)
    url = f"/api/v1/spaces/{space}/aws-profiles"
    assert (await client.get(url, headers=admin)).json() == {"profiles": {}}

    r = await _put(client, admin, space, {"tfstates": TFSTATES, "prod": PROD})
    assert r.status_code == 200, r.text
    assert list(r.json()["profiles"]) == ["prod", "tfstates"]
    assert (await client.get(url, headers=admin)).json() == r.json()
    # The same set again changes nothing: no event.
    assert (await _put(client, admin, space, {"tfstates": TFSTATES, "prod": PROD})).is_success
    assert (await _put(client, admin, space, {"prod": {**PROD, "region": None}})).is_success

    async with SessionLocal() as s:
        contexts = (
            await s.execute(
                select(AuditEvent.context)
                .where(AuditEvent.target_id == uuid.UUID(space))
                .where(AuditEvent.action == "space.aws_profiles_updated")
                .order_by(AuditEvent.created_at)
            )
        ).scalars()
        assert list(contexts) == [
            {"added": ["prod", "tfstates"], "removed": [], "changed": []},
            {"added": [], "removed": ["tfstates"], "changed": ["prod"]},
        ]


@pytest.mark.parametrize(
    "profiles",
    [
        {"default": TFSTATES},
        {"x]\n[default": TFSTATES},
        {"x": {**TFSTATES, "plan_role_arn": "plan"}},
        {"x": {"plan_role_arn": TFSTATES["plan_role_arn"]}},
        {f"p{i}": TFSTATES for i in range(51)},
    ],
)
async def test_invalid_profiles_are_refused(client: httpx.AsyncClient, profiles: dict) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)
    assert (await _put(client, admin, space, profiles)).status_code == 422


async def test_members_read_and_only_an_instance_admin_writes(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    space = await _space(client, admin)
    url = f"/api/v1/spaces/{space}/aws-profiles"
    setup = f"{url}/aws-setup?tier=dev"
    assert (await _put(client, admin, space, {"tfstates": TFSTATES})).is_success
    for path in (url, setup):
        assert (await client.get(path, headers=bob)).status_code == 403  # not a member

    me = (await client.get("/api/v1/auth/me", headers=bob)).json()
    r = await client.put(
        f"/api/v1/spaces/{space}/members",
        headers=admin,
        json={"user_id": me["id"], "role": "admin", "allowed_tiers": []},
    )
    assert r.status_code == 200, r.text
    for path in (url, setup):
        assert (await client.get(path, headers=bob)).status_code == 200
    # A space admin does not attach roles: the token's `sub` names no space.
    assert (await _put(client, bob, space, {})).status_code == 403
    missing = f"/api/v1/spaces/{uuid.uuid4()}/aws-profiles"
    assert (await client.get(missing, headers=admin)).status_code == 404


async def test_an_env_without_integration_inherits_the_profiles(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)
    wh = await _pool(client, admin, space)
    env_id = await _env(client, admin, space)
    assert (await _claim(client, admin, wh, env_id))["cloud_credentials"] is None

    env_id = await _env(client, admin, space)
    assert (await _put(client, admin, space, {"tfstates": TFSTATES, "prod": PROD})).is_success
    creds = (await _claim(client, admin, wh, env_id))["cloud_credentials"]
    assert creds.pop("oidc_token")
    assert creds == {
        "provider": "aws",
        "role_arn": None,
        "region": None,
        "profiles": {
            "prod": {"role_arn": PROD["plan_role_arn"], "region": "eu-west-1"},
            "tfstates": {"role_arn": TFSTATES["plan_role_arn"], "region": None},
        },
        "state_profile": None,
    }


async def test_another_space_does_not_inherit_them(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    space, other = await _space(client, admin), await _space(client, admin)
    wh = await _pool(client, admin, other)
    env_id = await _env(client, admin, other)
    assert (await _put(client, admin, space, {"tfstates": TFSTATES})).is_success
    assert (await _claim(client, admin, wh, env_id))["cloud_credentials"] is None


async def test_the_env_profile_wins_by_name_and_needs_no_default_role(
    client: httpx.AsyncClient,
) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)
    wh = await _pool(client, admin, space)
    env_id = await _env(client, admin, space)
    assert (await _put(client, admin, space, {"tfstates": TFSTATES, "prod": PROD})).is_success
    url = f"/api/v1/environments/{env_id}/cloud-integration"
    r = await client.put(url, headers=admin, json={"profiles": {"prod": OWN_PROD}})
    assert r.status_code == 200, r.text
    assert r.json()["plan_role_arn"] is None and r.json()["profiles"] == {"prod": OWN_PROD}

    creds = (await _claim(client, admin, wh, env_id))["cloud_credentials"]
    assert creds["role_arn"] is None
    assert creds["profiles"] == {
        "prod": {"role_arn": OWN_PROD["plan_role_arn"], "region": None},
        "tfstates": {"role_arn": TFSTATES["plan_role_arn"], "region": None},
    }
    # Its own documents cover its own roles only: nothing says an inherited role trusts this tier.
    setup = (await client.get(f"{url}/aws-setup", headers=admin)).json()
    assert [r["role_arn"] for r in setup["roles"]] == [
        OWN_PROD["plan_role_arn"],
        OWN_PROD["apply_role_arn"],
    ]


@pytest.mark.parametrize(
    "body",
    [
        {},  # no default role and no profile: nothing to configure
        {"plan_role_arn": DEFAULT["plan_role_arn"]},
        {"apply_role_arn": DEFAULT["apply_role_arn"], "profiles": {"prod": PROD}},
    ],
)
async def test_default_roles_go_together(client: httpx.AsyncClient, body: dict) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin, await _space(client, admin))
    r = await client.put(
        f"/api/v1/environments/{env_id}/cloud-integration", headers=admin, json=body
    )
    assert r.status_code == 422, r.text


async def test_static_credentials_stay_until_there_is_a_default_role(
    client: httpx.AsyncClient,
) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)
    wh = await _pool(client, admin, space)
    assert (await _put(client, admin, space, {"tfstates": TFSTATES})).is_success
    static = {"AWS_ACCESS_KEY_ID": "AKIAX", "AWS_PROFILE": "tfstates", "AWS_CONFIG_FILE": "/x"}

    async def run(with_default_role: bool) -> tuple[dict, dict]:
        env_id = await _env(client, admin, space)
        for name, value in static.items():
            r = await client.post(
                f"/api/v1/environments/{env_id}/variables",
                headers=admin,
                json={"kind": "environment", "name": name, "value": value},
            )
            assert r.status_code == 201, r.text
        if with_default_role:
            r = await client.put(
                f"/api/v1/environments/{env_id}/cloud-integration", headers=admin, json=DEFAULT
            )
            assert r.status_code == 200, r.text
        inputs = (
            await client.get(f"/api/v1/environments/{env_id}/resolved-variables", headers=admin)
        ).json()
        job = await _claim(client, admin, wh, env_id)
        dropped = {i["name"] for i in inputs if i["shadowed_by"] == "oidc"}
        return {k: v for k, v in job["env"].items() if k in static}, dropped

    # Only the file the job's own config replaces goes.
    kept, dropped = await run(with_default_role=False)
    assert kept == {"AWS_ACCESS_KEY_ID": "AKIAX", "AWS_PROFILE": "tfstates"}
    assert dropped == {"AWS_CONFIG_FILE"}
    kept, dropped = await run(with_default_role=True)
    assert kept == {} and dropped == set(static)


async def test_the_documents_pin_the_tiers_asked_for(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)
    assert (await _put(client, admin, space, {"tfstates": TFSTATES, "prod": PROD})).is_success
    url = f"/api/v1/spaces/{space}/aws-profiles/aws-setup"

    setup = (await client.get(url, headers=admin, params={"tier": "prod"})).json()
    assert setup["tiers"] == ["prod"]
    assert {p["account_id"] for p in setup["providers"]} == {"210987654321", "333333333333"}
    subs = {
        r["role_arn"]: next(
            iter(r["trust_policy"]["Statement"][0]["Condition"]["StringLike"].values())
        )
        for r in setup["roles"]
    }
    assert subs[PROD["plan_role_arn"]] == "run:prod:*:plan"
    assert subs[PROD["apply_role_arn"]] == "run:prod:*:apply"
    codes = {w["code"] for w in setup["warnings"]}
    assert "apply_role_shared_across_tiers" not in codes

    both = (await client.get(url, headers=admin, params={"tier": ["prod", "dev"]})).json()
    assert both["subjects"]["apply"] == ["run:dev:*:apply", "run:prod:*:apply"]
    assert "apply_role_shared_across_tiers" in {w["code"] for w in both["warnings"]}

    assert (await client.get(url, headers=admin)).status_code == 422
    r = await client.get(url, headers=admin, params={"tier": "nope"})
    assert r.status_code == 422 and "nope" in r.json()["detail"]


async def test_the_plan_role_test_covers_inherited_profiles(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    space = await _space(client, admin)
    env_id = await _env(client, admin, space)
    url = f"/api/v1/environments/{env_id}/cloud-integration"
    assert (await client.post(f"{url}/test", headers=admin)).status_code == 404
    assert (await _put(client, admin, space, {"tfstates": TFSTATES, "prod": PROD})).is_success
    await client.put(url, headers=admin, json={"profiles": {"prod": OWN_PROD}})
    with mock_aws():
        report = (await client.post(f"{url}/test", headers=admin)).json()
    assert [(r["target"], r["inherited"], r["role_arn"]) for r in report["results"]] == [
        ("prod", False, OWN_PROD["plan_role_arn"]),
        ("tfstates", True, TFSTATES["plan_role_arn"]),
    ]
    assert report["ok"] is True


async def test_export_and_import_merge_them_by_name(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    source, target = await _space(client, admin), await _space(client, admin)
    assert (await _put(client, admin, source, {"tfstates": TFSTATES, "prod": PROD})).is_success
    doc = (await client.get(f"/api/v1/spaces/{source}/export", headers=admin)).json()
    assert doc["aws_profiles"] == {"prod": PROD, "tfstates": TFSTATES}

    # The target has its own `prod`, and one the document does not know.
    assert (await _put(client, admin, target, {"prod": OWN_PROD, "other": OWN_PROD})).is_success
    r = await client.post(f"/api/v1/spaces/{target}/import", headers=admin, json=doc)
    assert r.status_code == 200, r.text
    changes = {c["path"]: c for c in r.json()["changes"] if c["kind"] == "aws_profile"}
    assert changes["aws_profiles/tfstates"]["op"] == "created"
    assert changes["aws_profiles/prod"]["op"] == "updated"
    assert changes["aws_profiles/prod"]["fields"] == ["apply_role_arn", "plan_role_arn", "region"]
    got = (await client.get(f"/api/v1/spaces/{target}/aws-profiles", headers=admin)).json()
    assert got["profiles"] == {"other": OWN_PROD, "prod": PROD, "tfstates": TFSTATES}


async def test_a_space_admin_import_skips_them(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    space = await _space(client, admin)
    me = (await client.get("/api/v1/auth/me", headers=bob)).json()
    await client.put(
        f"/api/v1/spaces/{space}/members",
        headers=admin,
        json={"user_id": me["id"], "role": "admin", "allowed_tiers": []},
    )
    assert (await _put(client, admin, space, {"prod": PROD})).is_success
    doc = {
        "format": "stackd.config",
        "format_version": 1,
        "aws_profiles": {"prod": PROD, "tfstates": TFSTATES},
    }
    r = await client.post(f"/api/v1/spaces/{space}/import", headers=bob, json=doc)
    assert r.status_code == 200, r.text
    assert [(s["path"], s["reason"]) for s in r.json()["skipped"]] == [
        ("aws_profiles/tfstates", "instance_admin_required")
    ]
    got = (await client.get(f"/api/v1/spaces/{space}/aws-profiles", headers=admin)).json()
    assert got["profiles"] == {"prod": PROD}
