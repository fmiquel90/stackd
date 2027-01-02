# Planning several environments

One run concerns one environment. This page is about the changes that concern more than one.

| You want to | Use |
|---|---|
| know what would change across many environments, and apply nothing | [a bulk plan](#bulk-plans) |
| apply one environment, then the ones that depend on it | [plan with downstream](#plan-with-downstream) |
| deploy to `prod` the commit that `staging` runs | [a promotion](#promotion-trunk-based) |
| create the same new environment in many stacks, under one approval | [a rollout](#rollouts) |

## Bulk plans

After a change that touches many stacks — a shared module, a provider version — a **bulk plan** tells you
what would change, without opening each environment.

1. On the overview, filter: by text, state or tier. **Plan these N environments…** plans what the
   filters show.
2. Untick the ones you do not want, then **Plan N environments**. You need the `writer` role.
3. Read the report. It fills in as plans end, and its address can be shared with the space's members.

![The report of a bulk plan](../showcase/screens/15-bulk-plan.png)

| Section | What it holds | What to do |
|---|---|---|
| **To review** | plans with changes, destructions first; also empty plans made with a [mock](dependencies-and-mocks.md), a secret's fallback, or a check that warned | open the plan, then **Plan to apply** |
| **Failed** | plans that stopped on an error | fix it, then **Plan the failed again** |
| **In progress** | plans running, or waiting and why | wait, or **Cancel the rest** |
| **Unchanged** | nothing to do | — |

- **Nothing is ever applied** by a bulk plan, even with autodeploy. **Plan to apply** starts a normal
  run, which plans again and follows the usual confirmation. Where autodeploy is on, that run applies by
  itself: the button says so first.
- Bulk plans **run after everyone else's runs**, so a large one does not hold up your colleagues. Each
  environment still runs one thing at a time: a pending plan or a lock makes its bulk plan wait.
- They send no notification.

Over the API: `POST /api/v1/bulk-plans` with `space_id` and `environment_ids` (500 at most), then
`GET /api/v1/bulk-plans/{id}`.

## Plan with downstream

On the environment page, **More → Plan with downstream** plans this environment and, once its apply
finishes, the environments that depend on it, level by level. Over the API, add
`with_downstream: true`:

```bash
curl -s -X POST localhost:8000/api/v1/environments/$ENV_ID/runs -H "$AUTH" \
  -H 'content-type: application/json' -d '{"with_downstream": true}'
```

The downstream runs form one group, and each one stops for its own confirmation as usual. An edge's
trigger policy still decides whether its downstream runs: see
[Cascade](dependencies-and-mocks.md#cascade).

## Promotion (trunk-based)

To roll out the **exact commit** running on one environment to another of the same stack
(dev → staging → prod), use **promote** — on the target env, **More → Promote from a sibling…**, or:

```bash
curl -s -X POST localhost:8000/api/v1/environments/$STAGING_ID/promote -H "$AUTH" \
  -H 'content-type: application/json' -d '{"from_environment_id": "'$DEV_ID'"}'
```

It pins a new tracked run on the target to the commit of the source's last **apply** — a pull
request's plan, a drift check, a command, an empty plan or a
[targeted](runs-and-approvals.md#targeted-and-replace-plans) apply does not count — so you deploy *what
was tested* — not whatever HEAD happens to be. The apply is gated as usual (tier + four-eyes) at
confirm. This is the same-stack counterpart to the cross-stack [cascade](dependencies-and-mocks.md).

## Rollouts

A **rollout** plans and applies a set of environments of one space — typically the ones a
[clone](stacks-and-environments.md#cloning-an-environment-across-stacks) just created — in
dependency order, under **one approval**. Start one from an environment's **More → Roll out every
“name” environment** (every environment of that name in the space; it creates the rollout at once and
opens its page), from the clone dialog once it is done, or:

```bash
curl -s -X POST localhost:8000/api/v1/rollouts -H "$AUTH" -H 'content-type: application/json' \
  -d '{"space_id": "'$SPACE_ID'", "env_name": "prod-euw3"}'    # or "environment_ids": [...]
```

- A rollout is created `awaiting_approval` (`writer` in the space): nothing runs until an approver
  approves it — the **Rollouts** page → **Approve…**, typing its name, or
  `POST /api/v1/rollouts/{id}/approve`. Approving requires `can_apply` on **every** member and, when
  any member requires four-eyes, someone other than the rollout's creator.
- Each member is then planned — an ordinary tracked run — once its upstream members are done. The
  member runs of one stack that track the same branch plan the same commit: the one the first of them
  fixed.
- **The rollout gate.** While the approval lasts (`STACKD_ROLLOUT_APPROVAL_TTL_SECONDS`, 24 h by
  default), a member's plan is confirmed without asking again — the approver recorded as the
  confirmer — only if it **only creates** resources, in an environment never applied before (managed
  state, nothing stored yet), on the pinned commit, with no mock, no secret fallback and no `warn`
  or `fail` check. Any other plan stops at `unconfirmed` for an ordinary confirmation (`can_apply` +
  four-eyes), and the rollout shows `paused` meanwhile.
- The gate closes — the rollout pauses — when the approval expires, the approver loses the right to
  apply on a member, or a member's tier, `protected` or four-eyes requirement changes: **Approve
  again…** reopens it.
- A member run that fails, is discarded or canceled skips the members downstream of it; the rollout
  ends `failed` once nothing else runs. **Retry the failed environments** (`POST …/retry`) starts the
  failed and skipped members again. **Cancel rollout** (`POST …/cancel`) cancels the member runs not
  executing yet; one in progress finishes on its own.
- An environment belongs to one active rollout at a time (`409 Already rolling out`).

See [SPECS §21](../SPECS.md).

## See also

- [Runs & approvals](runs-and-approvals.md) · [Dependencies & mocks](dependencies-and-mocks.md)
- [Migrating a large repository](migrating-a-large-repository.md)
