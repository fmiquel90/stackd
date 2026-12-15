"""What the next run injects (SPECS §3.4, "Effective precedence"): the layered resolution, the
dependency inputs and mocks the claim adds (§9.3), and who wins on a name clash — exactly as
`app.workers.claim.build_job_payload` builds the job, so the view never shows a value the run
will not use. Read-only: nothing here is used by the claim itself."""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.dependencies.service import DependencyInput, dependency_inputs
from app.enums import VariableKind
from app.models.environment import Environment
from app.models.oidc import CloudIntegration
from app.oidc.precedence import is_shadowed
from app.variables.resolution import ResolvedVariable, resolve_variables
from app.variables.schemas import ResolvedVariableOut

_TF_VAR = "TF_VAR_"


def _dependency_entry(item: DependencyInput) -> ResolvedVariableOut:
    ref, output = item.ref, item.output
    entry = ResolvedVariableOut(
        name=ref.input_name,
        injected_name=f"{_TF_VAR}{ref.input_name}",
        kind="dependency",
        sensitive=False,
        hcl=False,
        provenance=f"dependency:{item.label}",
        upstream=item.label,
        upstream_environment_id=item.upstream_env_id,
        output_name=ref.output_name,
    )
    if output is not None and output.sensitive:
        # Never propagated (invariant 7): the claim refuses the reference.
        entry.sensitive = True
        entry.error = "sensitive_output"
    elif output is not None:
        entry.value = output.value
    elif ref.mock_value is not None:
        entry.mock = True
        entry.provenance = "mock"
        entry.value = ref.mock_value
    else:
        entry.missing = True
        entry.error = "missing_upstream_output"
    return entry


async def next_run_inputs(session: AsyncSession, env: Environment) -> list[ResolvedVariableOut]:
    """Every candidate value of the env's next tracked run, in layer order then dependency order,
    the overridden ones marked `shadowed` (with the provenance of the value injected instead)."""
    layers: list[ResolvedVariable] = []
    await resolve_variables(session, env, layers=layers)
    entries = [ResolvedVariableOut.of(rv) for rv in layers]

    # 1. Layered resolution (§3.4 steps 1-6): at equal (kind, name), the last layer applied wins.
    winner: dict[tuple[str, str], int] = {}
    for i, rv in enumerate(layers):
        winner[(rv.kind.value, rv.name)] = i

    # 2. Dependency inputs (§9.3), added to the terraform variables at claim. Across references
    # to the same input, the payload lays mocks over real values ({**resolved, **mocks}), each
    # in the walk's order. A missing or sensitive reference injects nothing: the claim fails.
    deps = await dependency_inputs(session, env)
    dep_entries = [_dependency_entry(item) for item in deps]
    dep_winner: dict[str, int] = {}
    for j, e in enumerate(dep_entries):
        if e.error is not None:
            continue
        current = dep_winner.get(e.name)
        if current is None or e.mock or not dep_entries[current].mock:
            dep_winner[e.name] = j

    def shadow(entry: ResolvedVariableOut, by: str) -> None:
        entry.shadowed = True
        entry.shadowed_by = by

    # 3. Dependency vs layered terraform variable of the same name: the dependency's value
    # overwrites it in `stackd.auto.tfvars.json` — unless the layered one is `hcl`, written to
    # `zzz_stackd.auto.tfvars`, which tofu loads after the JSON file (and passes after it when the
    # env has var_files), so the hcl value is the one the run gets.
    final: dict[str, ResolvedVariableOut] = {}  # terraform var name → the injected entry
    for (kind, name), i in winner.items():
        if kind == VariableKind.terraform.value:
            final[name] = entries[i]
    for name, j in dep_winner.items():
        layered = final.get(name)
        if layered is not None and layered.hcl:
            shadow(dep_entries[j], layered.provenance)
        else:
            if layered is not None:
                shadow(layered, dep_entries[j].provenance)
            final[name] = dep_entries[j]
    for name, j in dep_winner.items():
        for k, e in enumerate(dep_entries):
            if e.name == name and k != j and e.error is None:
                shadow(e, final[name].provenance)

    # Layered losers: overridden by their own (kind, name)'s winner — or by what replaced it.
    for i, entry in enumerate(entries):
        key = (layers[i].kind.value, layers[i].name)
        if winner[key] != i:
            top = entries[winner[key]]
            injected = final.get(top.name, top) if top.kind == VariableKind.terraform else top
            shadow(entry, injected.provenance)

    # 4. An environment-kind `TF_VAR_<x>` is tofu's weakest input: any tfvars value for `x`
    # (a terraform variable, a dependency input, a mock) beats it.
    for i, entry in enumerate(entries):
        if (
            winner[(layers[i].kind.value, layers[i].name)] == i
            and layers[i].kind == VariableKind.environment
            and entry.name.startswith(_TF_VAR)
            and entry.name[len(_TF_VAR) :] in final
        ):
            shadow(entry, final[entry.name[len(_TF_VAR) :]].provenance)

    # 5. With a cloud integration, a static AWS credential is dropped at claim (§10.5).
    has_integration = (
        await session.execute(
            select(CloudIntegration.id).where(CloudIntegration.environment_id == env.id)
        )
    ).first() is not None
    if has_integration:
        for i, entry in enumerate(entries):
            if is_shadowed(layers[i]) and not entry.shadowed:
                shadow(entry, "oidc")

    return entries + dep_entries
