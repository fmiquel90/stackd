"""The AWS side of a cloud integration (SPECS §10.3, §10.6): the test of every plan role, and the
generated IAM documents — trust policies with the tier and the phase pinned, the OIDC provider of
each account, the state roles' permission templates."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from typing import Any

import httpx
import pytest
from moto import mock_aws
from moto.sts.exceptions import STSClientError
from moto.sts.models import STSBackend

from app.config import get_settings
from tests.conftest_phase2 import login, make_env, make_stack

PLAN = "arn:aws:iam::123456789012:role/stackd-plan"
APPLY = "arn:aws:iam::123456789012:role/stackd-apply"
STATE_PLAN = "arn:aws:iam::210987654321:role/tfstates-plan"
STATE_APPLY = "arn:aws:iam::210987654321:role/tfstates-apply"
BROKEN = "arn:aws:iam::333333333333:role/no-trust"
GOV_PLAN = "arn:aws-us-gov:iam::444444444444:role/gov-plan"
GOV_APPLY = "arn:aws-us-gov:iam::444444444444:role/gov-apply"
ISSUER = "https://stackd.example.com/tenant"
KEY = "stackd.example.com/tenant"


async def _env(client: httpx.AsyncClient, admin: dict[str, str], tier: str = "prod") -> str:
    stack = await make_stack(client, admin, f"aws-setup-{uuid.uuid4().hex[:6]}")
    return await make_env(client, admin, stack, tier, tier)


async def _put(client: httpx.AsyncClient, admin: dict[str, str], env_id: str, **body: Any) -> None:
    r = await client.put(
        f"/api/v1/environments/{env_id}/cloud-integration",
        headers=admin,
        json={"plan_role_arn": PLAN, "apply_role_arn": APPLY, **body},
    )
    assert r.status_code == 200, r.text


@pytest.fixture
def sts_calls(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[dict[str, Any]]]:
    """moto STS that records each AssumeRoleWithWebIdentity (role, region) and refuses BROKEN as
    a role without a trust relationship for the token would."""
    calls: list[dict[str, Any]] = []
    original = STSBackend.assume_role_with_web_identity

    def assume(self: STSBackend, **kwargs: Any) -> Any:
        calls.append({"role": kwargs["role_arn"], "region": kwargs["region_name"]})
        if kwargs["role_arn"] == BROKEN:
            raise STSClientError(
                "AccessDenied", "Not authorized to perform sts:AssumeRoleWithWebIdentity"
            )
        return original(self, **kwargs)

    monkeypatch.setattr(STSBackend, "assume_role_with_web_identity", assume)
    with mock_aws():
        yield calls


@pytest.fixture
def https_issuer(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("STACKD_PUBLIC_URL", ISSUER)
    get_settings.cache_clear()
    yield
    monkeypatch.undo()
    get_settings.cache_clear()


# moto knows no `AccessDenied` shape for STS, though STS answers with it.
@pytest.mark.filterwarnings("ignore:Exception\\(STSClientError\\):UserWarning")
async def test_every_plan_role_is_tested(
    client: httpx.AsyncClient, sts_calls: list[dict[str, Any]]
) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin)
    await _put(
        client,
        admin,
        env_id,
        region="eu-west-1",
        profiles={
            "tfstates": {
                "plan_role_arn": STATE_PLAN,
                "apply_role_arn": STATE_APPLY,
                "region": "eu-central-1",
            },
            "broken": {"plan_role_arn": BROKEN, "apply_role_arn": APPLY},
            "gov": {"plan_role_arn": GOV_PLAN, "apply_role_arn": GOV_APPLY},
        },
        state_profile="tfstates",
    )

    r = await client.post(f"/api/v1/environments/{env_id}/cloud-integration/test", headers=admin)

    assert r.status_code == 200, r.text  # one refusal does not fail the request
    body = r.json()
    assert body["ok"] is False
    by_target = {res["target"]: res for res in body["results"]}
    assert [res["target"] for res in body["results"]] == ["default", "broken", "gov", "tfstates"]
    assert by_target["default"]["ok"] and by_target["default"]["role_arn"] == PLAN
    assert by_target["default"]["region"] == "eu-west-1"
    assert "stackd-plan" in by_target["default"]["assumed_role"]
    # The state profile is flagged, assumed with its own region.
    assert by_target["tfstates"] == {
        **by_target["tfstates"],
        "ok": True,
        "state_backend": True,
        "role_arn": STATE_PLAN,
        "region": "eu-central-1",
    }
    assert not by_target["default"]["state_backend"]
    # The STS error verbatim; the others still ran.
    assert by_target["broken"]["ok"] is False
    assert "AccessDenied" in by_target["broken"]["error"]
    assert "Not authorized to perform sts:AssumeRoleWithWebIdentity" in by_target["broken"]["error"]
    assert "assumed_role" not in by_target["broken"]
    # No region of its own: the integration's.
    assert by_target["broken"]["region"] == "eu-west-1"
    # Only plan roles: an apply role is never assumed.
    assert {c["role"] for c in sts_calls} == {PLAN, STATE_PLAN, BROKEN, GOV_PLAN}
    assert {c["region"] for c in sts_calls if c["role"] == STATE_PLAN} == {"eu-central-1"}


async def test_all_ok_and_partition_default_region(
    client: httpx.AsyncClient, sts_calls: list[dict[str, Any]]
) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin, "dev")
    await _put(client, admin, env_id)

    body = (
        await client.post(f"/api/v1/environments/{env_id}/cloud-integration/test", headers=admin)
    ).json()

    assert body["ok"] is True
    assert [res["target"] for res in body["results"]] == ["default"]
    assert body["results"][0]["region"] == "us-east-1"  # no region set: the partition's


async def test_test_is_admin_only_and_needs_an_integration(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")
    env_id = await _env(client, admin, "dev")
    url = f"/api/v1/environments/{env_id}/cloud-integration/test"
    assert (await client.post(url, headers=admin)).status_code == 404
    await _put(client, admin, env_id)
    assert (await client.post(url, headers=bob)).status_code == 403


async def test_aws_setup_pins_tier_and_phase(client: httpx.AsyncClient, https_issuer: None) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin, "prod")
    await _put(
        client,
        admin,
        env_id,
        profiles={
            "tfstates": {"plan_role_arn": STATE_PLAN, "apply_role_arn": STATE_APPLY},
            "gov": {"plan_role_arn": GOV_PLAN, "apply_role_arn": GOV_APPLY},
            # The default roles again under another name: no new trust policy.
            "prod-admin": {"plan_role_arn": PLAN, "apply_role_arn": APPLY},
        },
        state_profile="tfstates",
    )

    r = await client.get(
        f"/api/v1/environments/{env_id}/cloud-integration/aws-setup", headers=admin
    )

    assert r.status_code == 200, r.text
    doc = r.json()
    assert doc["issuer"] == ISSUER
    assert doc["audience"] == "sts.amazonaws.com"
    assert doc["subjects"] == {"plan": "run:prod:*:plan", "apply": "run:prod:*:apply"}
    assert [w["code"] for w in doc["warnings"]] == ["state_profile_unused"]  # managed state
    # One provider per (partition, account), host + path of the issuer.
    assert doc["providers"] == [
        {
            "partition": "aws",
            "account_id": "123456789012",
            "arn": f"arn:aws:iam::123456789012:oidc-provider/{KEY}",
        },
        {
            "partition": "aws",
            "account_id": "210987654321",
            "arn": f"arn:aws:iam::210987654321:oidc-provider/{KEY}",
        },
        {
            "partition": "aws-us-gov",
            "account_id": "444444444444",
            "arn": f"arn:aws-us-gov:iam::444444444444:oidc-provider/{KEY}",
        },
    ]
    roles = {r["role_arn"]: r for r in doc["roles"]}
    assert set(roles) == {PLAN, APPLY, STATE_PLAN, STATE_APPLY, GOV_PLAN, GOV_APPLY}
    assert [u["target"] for u in roles[PLAN]["used_by"]] == ["default", "prod-admin"]
    assert roles[STATE_APPLY]["state_backend"] and not roles[PLAN]["state_backend"]

    stmt = roles[APPLY]["trust_policy"]["Statement"][0]
    assert stmt["Principal"] == {"Federated": f"arn:aws:iam::123456789012:oidc-provider/{KEY}"}
    assert stmt["Action"] == "sts:AssumeRoleWithWebIdentity"
    assert stmt["Condition"] == {
        "StringEquals": {f"{KEY}:aud": "sts.amazonaws.com"},
        "StringLike": {f"{KEY}:sub": "run:prod:*:apply"},
    }
    gov = roles[GOV_PLAN]["trust_policy"]["Statement"][0]
    assert gov["Principal"]["Federated"].startswith("arn:aws-us-gov:iam::444444444444:")
    assert gov["Condition"]["StringLike"] == {f"{KEY}:sub": "run:prod:*:plan"}
    # Tier and phase are never a wildcard, whatever the role.
    for role in doc["roles"]:
        sub = role["trust_policy"]["Statement"][0]["Condition"]["StringLike"][f"{KEY}:sub"]
        for value in [sub] if isinstance(sub, str) else sub:
            _, tier, _, phase = value.split(":")
            assert tier == "prod" and phase in ("plan", "apply")


async def test_aws_setup_state_templates(client: httpx.AsyncClient, https_issuer: None) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin, "dev")
    r = await client.patch(
        f"/api/v1/environments/{env_id}", headers=admin, json={"managed_state": False}
    )
    assert r.status_code == 200, r.text
    await _put(
        client,
        admin,
        env_id,
        profiles={"tfstates": {"plan_role_arn": STATE_PLAN, "apply_role_arn": STATE_APPLY}},
        state_profile="tfstates",
    )

    doc = (
        await client.get(
            f"/api/v1/environments/{env_id}/cloud-integration/aws-setup", headers=admin
        )
    ).json()

    state = doc["state_backend"]
    assert state["profile"] == "tfstates"
    assert state["placeholders"] == [
        "<STATE_BUCKET>",
        "<KEY_PREFIX>",
        "<KMS_KEY_ARN>",
        "<LOCK_TABLE_ARN>",
    ]
    plan, apply = state["roles"]
    assert (plan["phase"], plan["role_arn"]) == ("plan", STATE_PLAN)
    assert (apply["phase"], apply["role_arn"]) == ("apply", STATE_APPLY)

    def actions(policy: dict[str, Any]) -> dict[str, set[str]]:
        out: dict[str, set[str]] = {}
        for s in policy["Statement"]:
            acts = s["Action"] if isinstance(s["Action"], list) else [s["Action"]]
            out.setdefault(s["Resource"], set()).update(acts)
        return out

    bucket = "arn:aws:s3:::<STATE_BUCKET>"
    # The plan role reads the state and takes the lock; nothing writable on the state itself.
    assert actions(plan["policy"]) == {
        bucket: {"s3:ListBucket"},
        f"{bucket}/<KEY_PREFIX>*": {"s3:GetObject"},
        f"{bucket}/<KEY_PREFIX>*.tflock": {"s3:PutObject", "s3:DeleteObject"},
    }
    assert plan["policy"]["Statement"][0]["Condition"] == {
        "StringLike": {"s3:prefix": ["<KEY_PREFIX>*"]}
    }
    assert actions(apply["policy"]) == {
        bucket: {"s3:ListBucket"},
        f"{bucket}/<KEY_PREFIX>*": {"s3:GetObject", "s3:PutObject"},
        f"{bucket}/<KEY_PREFIX>*.tflock": {"s3:DeleteObject"},
    }
    for role in (plan, apply):
        assert [o["id"] for o in role["optional"]] == ["dynamodb_lock_table", "sse_kms"]
        assert role["optional"][0]["statement"]["Resource"] == "<LOCK_TABLE_ARN>"
        assert role["optional"][1]["statement"]["Resource"] == "<KMS_KEY_ARN>"
    assert "kms:Encrypt" not in plan["optional"][1]["statement"]["Action"]
    assert "kms:Encrypt" in apply["optional"][1]["statement"]["Action"]


async def test_aws_setup_warnings(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin, "dev")  # managed state, the dev issuer over http
    await _put(
        client,
        admin,
        env_id,
        # The default apply role is also a profile's plan role: plan tokens reach a write role.
        profiles={"tfstates": {"plan_role_arn": APPLY, "apply_role_arn": STATE_APPLY}},
        state_profile="tfstates",
    )

    doc = (
        await client.get(
            f"/api/v1/environments/{env_id}/cloud-integration/aws-setup", headers=admin
        )
    ).json()

    codes = {w["code"]: w for w in doc["warnings"]}
    assert set(codes) == {
        "issuer_not_https",
        "role_shared_by_plan_and_apply",
        "state_profile_unused",
    }
    assert codes["role_shared_by_plan_and_apply"]["role_arn"] == APPLY
    shared = next(r for r in doc["roles"] if r["role_arn"] == APPLY)
    assert shared["phases"] == ["plan", "apply"]
    key = doc["issuer"].removeprefix("http://")
    assert shared["trust_policy"]["Statement"][0]["Condition"]["StringLike"] == {
        f"{key}:sub": ["run:dev:*:plan", "run:dev:*:apply"]
    }


async def test_aws_setup_reads_like_the_integration(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    bob = await login(client, "bob")  # a writer: reads the integration, cannot change it
    env_id = await _env(client, admin, "dev")
    url = f"/api/v1/environments/{env_id}/cloud-integration/aws-setup"
    assert (await client.get(url, headers=admin)).status_code == 404
    await _put(client, admin, env_id)
    r = await client.get(url, headers=bob)
    assert r.status_code == 200, r.text
    assert r.json()["state_backend"] is None
