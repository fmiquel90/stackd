# Dependencies, outputs & mocks

Environments can depend on each other and pass **outputs** as inputs. An upstream
environment (e.g. `network/dev`) produces outputs; a downstream environment (e.g.
`app/dev`) consumes them as variables. This is what lets Stackd wire a whole stack
together and run it as a **cascade** — and what mocks let you bootstrap before the
first apply ever happens.

![The dependency graph of a space](../showcase/screens/55-graph.png)

## Declare a dependency

On the **downstream** environment, the one that receives, open the **Dependencies** tab and fill in
**Add a dependency**:

1. the **upstream environment**, the one that publishes;
2. the **output** to read, and the **input** it feeds: a variable, without the `TF_VAR_` prefix;
3. optionally a [mock](#mocks-the-apply-block), used while the output does not exist;
4. the **trigger**: [when an upstream apply plans this environment](#cascade).

Over the API, one call can carry several references. A `mock_value` is any JSON value: string, number, list, map.

```bash
curl -s -X POST localhost:8000/api/v1/environments/$APP_DEV/dependencies \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{
    "upstream_env_id": "'"$NETWORK_DEV"'",
    "trigger_policy": "on_output_change",
    "references": [
      { "output_name": "network_name", "input_name": "network_name", "mock_value": "mock-network" }
    ]
  }'
```

- Two environments have at most one dependency in each direction (`409` otherwise), and a cycle is refused (`422`).
- Two environments **of the same stack** may depend on each other (a primary and a secondary region).
- A dependency cannot be edited: delete it, then create it again.

### Link two stacks at once

On the **Graph** page, **Link stacks…** links each environment of one stack to the environment of the same name in
another. Pairs already linked, and links that would close a cycle, are skipped: running it twice is harmless.

```bash
curl -s -X POST localhost:8000/api/v1/stacks/$APP_STACK_ID/dependencies/link-by-name \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"upstream_stack_id": "'"$NETWORK_STACK_ID"'", "trigger_policy": "always"}'
```

These links pass **no output**: they only order and trigger plans. Pick the `always` trigger: with
`on_output_change` there is nothing to compare, and only a downstream that was never applied is triggered. To
pass an output, delete the link and create it again with its references.

### Across spaces

The two environments may belong to **different spaces**, if whoever creates the edge is at least
`writer` in both ([Roles, tiers & spaces](access.md#spaces)).

## How inputs resolve

Inputs are resolved fresh **at claim time** — at the plan claim and again at the apply
claim — and snapshotted into `resolved_inputs`. The rule is **real upstream output > mock >
explicit error**.

```mermaid
flowchart TD
  A[Resolve reference] --> B{Upstream output exists?}
  B -->|yes| C[Use real value]
  B -->|no| D{mock_value defined?}
  D -->|yes| E[Inject mock · used_mocks=true]
  D -->|no| F[Run fails · missing_upstream_output]
```

A `sensitive` upstream output is **never stored nor propagated**: a reference pointing
at one is a visible config error, never a silent null.

An output you remove from the upstream's code, or whose environment is destroyed, is no longer served
once that apply finishes: the downstream's next run falls back to the mock if there is one, or fails with
`missing_upstream_output`.

## Mocks & the apply block

Mocks solve the chicken-and-egg of bootstrapping a cascade: you can plan `app/dev`
with `network_name = "mock-network"` *before* `network/dev` has ever applied, just to
validate config. A run that injected a mock is flagged `used_mocks=true`, audited as
`dependency.mock_consumed`, and wears a violet `MOCKED` badge in the UI.

!!! warning "A mocked run cannot be applied"
    `unconfirmed → confirmed` is **refused** when `used_mocks=true` and the environment
    keeps the default `allow_mock_apply=false`. A mocked plan is for validation, not for
    real changes. Set `allow_mock_apply=true` on the environment to override. The gate is
    checked again at the apply claim: an input that falls back to a mock between confirmation
    and apply fails the run (`dependency_mock:mock_apply_disabled`). Mocked runs are never
    autodeployed; PR (`proposed`) runs use mocks freely since they are plan-only.

**A mocked plan holds its environment.** While it stays `unconfirmed`, it is the environment's
active run, so when the upstream applies, the downstream run with the real values queues behind
it. Stackd never discards the mocked run for you. The run page and the Overview say that a plan with
real inputs is waiting, and offer **Discard this run** to let it go ahead.

## Cascade

On a tracked apply finishing (`applying → finished`), Stackd upserts the run's outputs into
`env_outputs` (a `sensitive` one with no value, never propagated). It then walks the
outgoing edges and triggers downstream runs (`type=tracked`, `triggered_by=dependency`,
sharing a `run_group_id` — the triggering run's group, or the triggering run's own id):

| `trigger_policy` | behavior |
|---|---|
| `never` | downstream is never auto-triggered |
| `always` | downstream triggered on every finished upstream apply |
| `on_output_change` | triggered only if a referenced upstream output differs from the value the downstream's last **apply** consumed (its `resolved_inputs`) — a plan-only run in between (proposed, drift, empty diff) doesn't count; a downstream never applied is always triggered |

The run group is decided as a whole (SPECS §9.2):

- **All parents first.** A downstream waits until every upstream of the group that may still run
  has settled, then gets **at most one** run in that group, released by the last of them.
- **Only an applied upstream feeds a run.** The downstream runs if at least one upstream that was
  *applied* in the group passes its edge's policy; otherwise it is skipped. An upstream whose plan
  came back empty settles without triggering anything.
- **Stop on failure.** A run of the group ending `failed`, `discarded` or `canceled` — including
  one whose `after_apply` hook failed — triggers nothing, and no environment reachable from it
  gets a run in that group.

The group's status is computed on `GET /api/v1/runs/{id}` as `run_group: {id, status}`:
`running` while a run of the group is queued or active, then `partial_failure` if one failed,
was discarded or canceled, else `succeeded` (counting only the runs you can read).

!!! warning "Protections are never bypassed"
    A cascade run is routed like any other plan. It auto-confirms only on an `autodeploy`,
    unprotected environment, with no mock and no `warn` check; a **protected** downstream always
    stops at `unconfirmed` and waits for a human — see [Runs & approvals](runs-and-approvals.md).

!!! note "Cascades and environment rollouts"
    A run that belongs to an environment rollout never cascades: the rollout drives its members,
    and their downstreams outside the rollout are not triggered (they show as stale). A downstream
    that is a member of an **active** rollout gets no cascade run either — it is skipped in the
    group and the rollout plans it in its turn. If that member had already planned, the rollout's
    creator and approver get a `rollout_upstream_changed` in-app notification instead (SPECS §9.2,
    §21).

Launch a whole subgraph at once with **More → Plan with downstream** on the environment page, or
`with_downstream: true` in the trigger body; the root starts and subsequent levels follow via cascade:

```bash
curl -s -X POST localhost:8000/api/v1/environments/$NETWORK_DEV/runs \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"with_downstream": true}'
```

## Inspect

```bash
curl -s localhost:8000/api/v1/environments/$APP_DEV/outputs      -H "Authorization: Bearer $TOKEN"
curl -s localhost:8000/api/v1/environments/$APP_DEV/dependencies -H "Authorization: Bearer $TOKEN"
curl -s localhost:8000/api/v1/graph                               -H "Authorization: Bearer $TOKEN"
```

`/outputs` lists a sensitive output with a `null` value. `/dependencies` lists the
environment's incoming edges; a reference shows `has_mock`, never the mock value itself.
`/graph` only shows the environments and edges of the spaces you can see. There is no
endpoint listing a run group's runs: follow a cascade on the graph page, through a run's
`run_group` and `parent_run_id` (`GET /api/v1/runs/{id}`), or through the downstream
environments' runs (`triggered_by: "dependency"`).

To remove an edge: `DELETE /api/v1/dependencies/{id}`.

## See also

- [Runs & approvals](runs-and-approvals.md)
- [Roles, tiers & spaces](access.md)
- [Concepts](../CONCEPTS.md)
- [SPECS §9](../SPECS.md)
