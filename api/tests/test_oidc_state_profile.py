"""The state backend identity of a cloud integration (SPECS §10.6): one of its named profiles,
the only `profile` an unmanaged backend gets, handed to the job only when the env's state is not
managed by Stackd."""

from __future__ import annotations

import uuid

import httpx
from sqlalchemy import select

from app.db import SessionLocal
from app.models.audit import AuditEvent
from tests.conftest_phase2 import login, make_env, make_stack, register_worker

PLAN_ROLE = "arn:aws:iam::123456789012:role/stackd-plan"
APPLY_ROLE = "arn:aws:iam::123456789012:role/stackd-apply"
STATE_PLAN = "arn:aws:iam::210987654321:role/tfstates-plan"
STATE_APPLY = "arn:aws:iam::210987654321:role/tfstates-apply"
PROFILES = {"tfstates": {"plan_role_arn": STATE_PLAN, "apply_role_arn": STATE_APPLY}}


async def _put(client: httpx.AsyncClient, admin: dict, env_id: str, **extra: object):
    return await client.put(
        f"/api/v1/environments/{env_id}/cloud-integration",
        headers=admin,
        json={"plan_role_arn": PLAN_ROLE, "apply_role_arn": APPLY_ROLE, **extra},
    )


async def _patch(client: httpx.AsyncClient, admin: dict, env_id: str, **body: object):
    return await client.patch(f"/api/v1/environments/{env_id}", headers=admin, json=body)


async def _env(client: httpx.AsyncClient, admin: dict, prefix: str) -> str:
    stack = await make_stack(client, admin, f"{prefix.lower()}-{uuid.uuid4().hex[:6]}")
    return await make_env(client, admin, stack, "dev", "dev")


async def test_state_profile_is_stored_returned_and_audited(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin, "state-profile")

    r = await _put(client, admin, env_id, profiles=PROFILES, state_profile="tfstates")
    assert r.status_code == 200, r.text
    assert r.json()["state_profile"] == "tfstates"
    got = await client.get(f"/api/v1/environments/{env_id}/cloud-integration", headers=admin)
    assert got.json()["state_profile"] == "tfstates"

    r = await _put(client, admin, env_id, profiles=PROFILES)  # omitted → cleared
    assert r.status_code == 200 and r.json()["state_profile"] is None

    async with SessionLocal() as s:
        events = (
            (
                await s.execute(
                    select(AuditEvent)
                    .where(AuditEvent.target_id == uuid.UUID(env_id))
                    .where(AuditEvent.action.like("cloud_integration.%"))
                    .order_by(AuditEvent.created_at)
                )
            )
            .scalars()
            .all()
        )
    assert [(e.action, e.context["state_profile"]) for e in events] == [
        ("cloud_integration.created", "tfstates"),
        ("cloud_integration.updated", None),
    ]


async def test_state_profile_must_be_one_of_the_profiles(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin, "state-profile-unknown")
    for body in (
        {"state_profile": "tfstates"},  # no profiles at all
        {"profiles": PROFILES, "state_profile": "other"},
        {"profiles": PROFILES, "state_profile": "default"},
    ):
        r = await _put(client, admin, env_id, **body)
        assert r.status_code == 422, body
    missing = await client.get(f"/api/v1/environments/{env_id}/cloud-integration", headers=admin)
    assert missing.status_code == 404  # nothing written


async def test_a_backend_config_profile_conflicts_with_the_state_profile(
    client: httpx.AsyncClient,
) -> None:
    admin = await login(client, "admin")
    env_id = await _env(client, admin, "state-profile-conflict")
    backend = {"bucket": "tf-state", "key": "dev/app.tfstate"}
    r = await _patch(
        client, admin, env_id, managed_state=False, backend_config={**backend, "profile": "x"}
    )
    assert r.status_code == 200, r.text

    # The env's backend config already names a profile: the integration may not add another.
    r = await _put(client, admin, env_id, profiles=PROFILES, state_profile="tfstates")
    assert r.status_code == 422 and "backend config" in r.json()["detail"]
    r = await _put(client, admin, env_id, profiles=PROFILES)  # no state profile: fine
    assert r.status_code == 200, r.text

    r = await _patch(client, admin, env_id, backend_config=backend)
    assert r.status_code == 200, r.text
    r = await _put(client, admin, env_id, profiles=PROFILES, state_profile="tfstates")
    assert r.status_code == 200, r.text

    # …and the env may not name one while the integration has a state profile.
    r = await _patch(client, admin, env_id, backend_config={**backend, "profile": "x"})
    assert r.status_code == 422 and "state_profile" in r.json()["detail"]
    r = await _patch(client, admin, env_id, backend_config={**backend, "region": "eu-west-1"})
    assert r.status_code == 200, r.text
    r = await _patch(client, admin, env_id, branch="main")  # backend config untouched
    assert r.status_code == 200, r.text


async def test_claim_hands_the_state_profile_only_for_an_unmanaged_backend(
    client: httpx.AsyncClient,
) -> None:
    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-state-profile")
    payloads = {}
    for managed in (True, False):
        env_id = await _env(client, admin, f"state-profile-claim-{managed}")
        r = await _put(client, admin, env_id, profiles=PROFILES, state_profile="tfstates")
        assert r.status_code == 200, r.text
        assert (await _patch(client, admin, env_id, managed_state=managed)).status_code == 200
        await client.post(f"/api/v1/environments/{env_id}/runs", headers=admin, json={})
        payloads[managed] = (await client.post("/worker/v1/jobs/claim", headers=wh)).json()

    # Managed state: Stackd's HTTP backend, no AWS identity for the state.
    assert payloads[True]["backend"] is not None
    assert payloads[True]["cloud_credentials"]["state_profile"] is None
    plan = payloads[False]
    assert plan["backend"] is None and plan["cred_phase"] == "plan"
    assert plan["cloud_credentials"]["state_profile"] == "tfstates"
    # The profile carries the role of the job's credential phase, like every profile.
    assert plan["cloud_credentials"]["profiles"]["tfstates"]["role_arn"] == STATE_PLAN
