"""`GET /environments/{id}/resolved-variables` tells what the next run injects (SPECS §3.4,
"Effective precedence"): layered variables, dependency inputs and mocks, the overridden entries
marked `shadowed` — checked against the claim payload the next run actually gets."""

from __future__ import annotations

import httpx

from tests.conftest_phase2 import login, make_env, make_stack, register_worker
from tests.test_dependencies import _set_output


async def _var(client, h, url: str, name: str, value: str, **kw) -> None:  # type: ignore[no-untyped-def]
    r = await client.post(
        url,
        headers=h,
        json={"kind": kw.pop("kind", "terraform"), "name": name, "value": value, **kw},
    )
    assert r.status_code == 201, r.text


async def test_the_view_matches_the_claim(client: httpx.AsyncClient) -> None:
    admin = await login(client, "admin")
    wh = await register_worker(client, admin, "pool-next-inputs")
    net = await make_stack(client, admin, "next-net")
    up = await make_env(client, admin, net, "prod", "dev")
    app = await make_stack(client, admin, "next-app")
    env = await make_env(client, admin, app, "prod", "dev")
    await _set_output(up, "network_name", "real-net")
    dep = await client.post(
        f"/api/v1/environments/{env}/dependencies",
        headers=admin,
        json={
            "upstream_env_id": up,
            "references": [
                {"output_name": "network_name", "input_name": "network_name"},
                {"output_name": "subnet", "input_name": "subnet_id", "mock_value": "mock-subnet"},
                {"output_name": "zone", "input_name": "zone", "mock_value": "mock-zone"},
            ],
        },
    )
    assert dep.status_code == 201, dep.text

    env_vars = f"/api/v1/environments/{env}/variables"
    await _var(client, admin, f"/api/v1/stacks/{app}/variables", "region", "stack-region")
    await _var(client, admin, env_vars, "region", "env-region")
    await _var(client, admin, env_vars, "network_name", "env-net")  # loses to the dependency
    await _var(client, admin, env_vars, "subnet_id", '"hcl-subnet"', hcl=True)  # beats the mock
    await _var(client, admin, env_vars, "TF_VAR_zone", "env-zone", kind="environment")

    r = await client.get(f"/api/v1/environments/{env}/resolved-variables", headers=admin)
    assert r.status_code == 200, r.text
    entries = r.json()

    def one(name: str, provenance: str) -> dict:
        [e] = [e for e in entries if e["name"] == name and e["provenance"] == provenance]
        return e

    assert one("region", "stack")["shadowed"] is True
    assert one("region", "stack")["shadowed_by"] == "env"
    assert one("region", "env")["shadowed"] is False

    net_dep = one("network_name", "dependency:next-net/prod")
    assert net_dep["kind"] == "dependency" and net_dep["value"] == "real-net"
    assert net_dep["upstream"] == "next-net/prod" and net_dep["upstream_environment_id"] == up
    assert net_dep["output_name"] == "network_name" and not net_dep["shadowed"]
    assert one("network_name", "env")["shadowed_by"] == "dependency:next-net/prod"

    subnet_mock = one("subnet_id", "mock")
    assert subnet_mock["mock"] is True and subnet_mock["value"] == "mock-subnet"
    assert subnet_mock["shadowed"] is True and subnet_mock["shadowed_by"] == "env"
    assert one("subnet_id", "env")["shadowed"] is False

    zone_mock = one("zone", "mock")
    assert zone_mock["mock"] is True and not zone_mock["shadowed"]
    assert one("TF_VAR_zone", "env")["shadowed_by"] == "mock"  # tfvars beat TF_VAR_ env vars

    # The claim of the next run: every entry the view injects is what the job gets.
    run = await client.post(f"/api/v1/environments/{env}/runs", headers=admin, json={})
    assert run.status_code == 201, run.text
    claim = await client.post("/worker/v1/jobs/claim", headers=wh)
    assert claim.status_code == 200, claim.text
    job = claim.json()
    assert job["tfvars_json"]["region"] == "env-region"
    assert job["tfvars_json"]["network_name"] == "real-net"
    assert job["tfvars_json"]["zone"] == "mock-zone"
    # The mock reaches the JSON file, but the hcl file is loaded after it: the hcl value wins.
    assert job["hcl_tfvars"]["subnet_id"] == '"hcl-subnet"'
    for e in entries:
        if e["shadowed"] or e["kind"] == "environment":
            continue
        if e["hcl"]:
            assert job["hcl_tfvars"][e["name"]] == e["value"]
        else:
            assert job["tfvars_json"][e["name"]] == e["value"], e


async def test_missing_and_sensitive_upstream_outputs_are_flagged(
    client: httpx.AsyncClient,
) -> None:
    from sqlalchemy.dialects.postgresql import insert as pg_insert

    from app.db import SessionLocal
    from app.models.dependency import EnvOutput

    admin = await login(client, "admin")
    net = await make_stack(client, admin, "next-net-missing")
    up = await make_env(client, admin, net, "dev", "dev")
    env = await make_env(
        client, admin, await make_stack(client, admin, "next-app-missing"), "dev", "dev"
    )
    async with SessionLocal() as s:
        await s.execute(
            pg_insert(EnvOutput).values(
                environment_id=up, name="db_password", value=None, sensitive=True
            )
        )
        await s.commit()
    dep = await client.post(
        f"/api/v1/environments/{env}/dependencies",
        headers=admin,
        json={
            "upstream_env_id": up,
            "references": [
                {"output_name": "vpc_id", "input_name": "vpc_id"},
                {"output_name": "db_password", "input_name": "db_password"},
            ],
        },
    )
    assert dep.status_code == 201, dep.text
    entries = {
        e["name"]: e
        for e in (
            await client.get(f"/api/v1/environments/{env}/resolved-variables", headers=admin)
        ).json()
    }
    assert entries["vpc_id"]["missing"] is True
    assert entries["vpc_id"]["error"] == "missing_upstream_output"
    assert entries["vpc_id"]["value"] is None
    assert entries["db_password"]["sensitive"] is True
    assert entries["db_password"]["error"] == "sensitive_output"
    assert entries["db_password"]["value"] is None
