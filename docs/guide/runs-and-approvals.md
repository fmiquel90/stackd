# Runs & approvals

A **run** is one execution against one environment. By default it pauses for a human between `plan` and
`apply` — that approval gate, and who's allowed through it, is the heart of Stackd. Three cases do
not pause: a clean plan on an [autodeploy](#autodeploy-checks) environment, a create-only plan covered
by an approved [rollout](many-environments.md#rollouts), and a plan with no change, which has nothing to apply.

## The lifecycle

```
queued → preparing → planning → [checking] → unconfirmed
       → confirmed → applying → finished
```

| State | What happens | Who moves it on |
|---|---|---|
| `queued` | the run waits for a worker, and for its environment to be free | a worker |
| `preparing`, `planning`, `checking` | the **plan job**: clone the repository, run the [hooks](hooks.md) and `plan` | the worker |
| `unconfirmed` | the plan has changes: read it | a human, **Confirm** or **Discard** |
| `confirmed` | the apply waits for a worker, not necessarily the same one | a worker |
| `applying` | the **apply job**: run the plan that was approved | the worker |
| `finished` | applied, or nothing to change | — |

A failure at any step ends the run as `failed`.

![A plan waiting for a decision](../showcase/screens/41-run-plan-review.png)

The run page shows the commit the run is on, with its message and author. To discuss a plan before
confirming it, use its **Discussion** tab ([Comments](collaborating.md#run-comments)).

!!! note
    State only ever changes through one function (`transition()`), which records a `run_event` and
    — for human/terminal actions — an `audit_event` in the **same transaction**. Nothing changes a
    run's state out of band.

## Discard, cancel or stop a run

| The run is | Use | It ends |
|---|---|---|
| `unconfirmed` | **Discard** (`writer`+) | at once, `discarded` |
| `queued`, `confirmed` or `unconfirmed` | **Cancel run** (`writer`+) | at once, `canceled` |
| executing a plan or a read-only [command](commands.md) | **Stop run** (`writer`+) | `canceled`, once the worker has stopped it |
| executing an apply or a mutating command | **Stop apply** (the right to apply) | `failed` with `canceled_during_apply`, once the worker has stopped it |

Discarding and canceling apply nothing. They take one click, except on a `protected` environment, a
four-eyes tier or a run someone else triggered, where a confirmation asks first (keyboard:
<kbd>Shift</kbd>+<kbd>D</kbd> / <kbd>Shift</kbd>+<kbd>X</kbd>).

Stopping is a request to the worker (over the API, the same `POST /runs/{id}/cancel`), recorded and audited
(`run.cancel_requested`):

1. The worker learns of it on its next heartbeat, and interrupts the tool as a Ctrl-C would: tofu
   finishes the operation in flight and releases the state lock.
2. A tool still running after the grace period (`STACKD_CANCEL_GRACE_SECONDS` on the worker, 120 s by
   default) is killed.
3. The run ends once the worker reports it stopped. A worker that went offline never reports: the run
   then ends through [worker loss](worker-lifecycle.md#worker-loss).

Good to know:

- **A stopped apply is never `canceled`**, because infrastructure may be partly changed. Nothing cascades
  from it, and the UI asks for a second click.
- A plan that finishes before the stop reaches it still ends `canceled`: it is not held for approval nor
  auto-confirmed.
- Once tofu's apply has succeeded, a late stop is ignored: the outputs still get recorded.
- Asking again is harmless: it sends the request again.

## What gets applied is what was reviewed

Two guarantees tie the apply to the plan a human approved:

- **The run is pinned to a commit.** A run triggered without a commit (a click, a cascade) plans
  the head of the environment's branch, and the plan job reports the exact commit it checked out:
  the run is pinned to it. A run triggered on a branch or tag name is pinned to the commit that name
  resolved to; a run triggered on a full SHA must check out exactly that commit, or it fails
  (`commit_mismatch`). The apply clones exactly the pinned commit, so its hooks and `output -json`
  run on the reviewed code too, and [staleness](stacks-and-environments.md#refreshing-the-tracked-head)
  knows what was applied.
- **The apply runs the saved plan.** For a tracked or destroy run with changes, the plan job uploads
  its `plan.tfplan` before any `after_plan` hook runs. The API encrypts it and keeps it in S3 while
  the run can still be applied. The apply job downloads it and runs `tofu apply plan.tfplan` — it
  never re-plans. If the saved plan is missing or unreadable, the run fails before the
  `before_apply` hooks (`saved plan unavailable, not applied`). If the state or an input changed
  since the plan, tofu refuses the stale plan and the run fails with tofu's reason. In both cases,
  **trigger a new plan**. The saved plan is deleted as soon as the run ends, whatever the outcome.
- **The files the plan creates follow it.** The zip of a `data "archive_file"`, for example, is saved
  with the plan and put back for the apply. Write such files inside the repository (`path.module`), not
  in `/tmp`. If they cannot be saved (more than 64 MiB with the plan), the run shows a
  `plan_files_not_saved` warning: the apply may then fail on a missing file. Files that a **hook**
  creates are not saved: create them again in a [`before_apply`](hooks.md) hook.

A plan file holds the run's variable values, sensitive ones included: it is encrypted with the
API's key on top of the bucket's encryption, written `0600` on the apply worker, and removed right
after the apply (the `after_apply` hooks never see it).

## Who can approve — `can_apply`

Confirming an apply requires **both**:

1. **Role** ∈ `{approver, admin}` — a `writer` may trigger a plan but never approve.
2. **The environment's `tier` is in your `allowed_tiers`** set. Tiers are a configurable catalog
   (not an ordered `dev<staging<prod`), so a grant can be non-contiguous — e.g. `{dev, prod}`
   confirms in dev and prod but not staging.

A `destroy` run additionally requires the `can_destroy` permission — to trigger it, too. A tier
flagged `requires_four_eyes` (e.g. `prod`) also forces the triggerer ≠ the confirmer.

These are your **effective** permissions in the environment's space: a space membership can set a
different role, tier set or destroy right than your instance defaults. See
[Roles, tiers & spaces](access.md) for how to grant them. A
[service account](access.md#service-accounts) can trigger plans but never confirm, whatever its role.

| Persona | Can trigger a plan | Can approve dev/staging | Can approve prod |
|---|---|---|---|
| writer (`bob`) | ✅ | ❌ (needs approver) | ❌ |
| approver with `{dev, staging}` | ✅ | ✅ | ❌ (tier) |
| approver/admin with `prod` in their set (`alice`, `admin`) | ✅ | ✅ | ✅ |

## Four-eyes

On an environment whose tier is flagged `requires_four_eyes` (the seeded `prod`), a `protected`
environment, or any env with `require_second_pair_of_eyes`, the person who **triggered** the run
cannot be the one who **confirms** it — another authorized approver must. An environment whose tier
is missing from the catalog requires four-eyes too (fail closed). It only applies to runs a human
triggered: a webhook or cascade run has no triggerer to oppose, so any authorized approver can
confirm it. A [rollout](many-environments.md#rollouts)'s runs count its creator as their triggerer.

## Friction proportional to risk

An authorized apply on an ordinary environment is one click (**Confirm apply**). Confirming where
four-eyes applies (a tier flagged `requires_four_eyes`, a `protected` environment, or
`require_second_pair_of_eyes`) or any **`destroy`** run (**Confirm destroy**) opens a confirmation
popover: type **`stack/env`** (e.g. `demo-network/prod`) + review a `+a ~c −d` plan summary, the
stale-plan caveat and the downstream runs the apply can trigger. This
is a misclick safeguard only — it never bypasses `can_apply` (still evaluated server-side).

## Autodeploy & checks

An environment with `autodeploy` confirms a clean plan by itself. It still stops at `unconfirmed`, for a
human to confirm, when:

- a check ended in `warn`;
- the run consumed a [mock](dependencies-and-mocks.md), or resolved a secret through its fallback — even
  where `allow_fallback_apply` is on, which only lets an approver confirm it;
- the plan is [targeted, or replaces a resource](#targeted-and-replace-plans);
- it is a `destroy` run: an approver with the destroy right confirms it.

Two kinds of runs never autodeploy: those of a `protected` environment, which requires [four-eyes](#four-eyes),
and those of a rollout, which follow the [rollout gate](many-environments.md#rollouts).

The run page shows the result of every [hook](hooks.md) with the stage it ran at, from the plan job and
then the apply job. A `fail` check fails the run at its stage; a failing `before_apply` check means
nothing is applied. Over the API, `check_results.results` lists them all and `check_results.checks` only
the ones that warned or failed. See [Hooks — check results](hooks.md#check-results).

## Targeted and replace plans

Sometimes a full plan is not what you need: one resource must be re-created (`-replace`), or a
broken dependency forces you to plan a subset (`-target`). A tracked run can carry **plan
options** — on the environment page, **More → Plan with options…** (the destroy dialog has the
same *Advanced options* for targets), one address per line — or over the API:

```bash
curl -s -X POST localhost:8000/api/v1/environments/$ENV_ID/runs -H "$AUTH" \
  -H 'content-type: application/json' -d '{
  "targets": ["module.net[\"eu-west-1\"].aws_subnet.a"],
  "replace": ["aws_instance.web"]
}'
```

- `targets` (`-target=`) works on `tracked` and `destroy` runs; `replace` (`-replace=`) on
  `tracked` runs only. Each address must look like a resource address — no whitespace, `=` or
  leading `-` — at most 50 per list; duplicates are dropped. Otherwise: `422`.
- The options go to the **plan** only. The apply applies the saved plan, which already carries
  them — it never re-plans.
- Permissions are those of any plan: `writer` to trigger (`can_destroy` for a destroy), and the
  usual `can_apply` + four-eyes to confirm.
- The run page shows a **Targeted** / **Replace** chip with the addresses, and a re-plan keeps
  them. The run's `plan_options` field holds them, and the `run.triggered` audit event records them.

!!! warning "Safety rules"
    - A run with plan options **never auto-confirms**, even on an autodeploy environment or in a
      rollout: a human always confirms it.
    - A **targeted** apply is **partial**: it does **not** clear the environment's
      drift status (`drift_status`, see [Drift detection](drift.md)), and it is **not** used as the commit to
      [promote](many-environments.md#promotion-trunk-based) — the promotion takes the last full apply. A replace-only
      apply plans the whole configuration and counts as a full apply.

## Mock block

A run that consumed a mock upstream output (`used_mocks=true`) **cannot be applied** unless the env
sets `allow_mock_apply=true` — see [Dependencies & mocks](dependencies-and-mocks.md).

## Run logs

The run page streams the log live, by phase. Once a run has ended, its logs are archived to the
object store (`logs/{run_id}/{phase}.log.gz`) and the database copy is purged
`LOG_HOT_RETENTION_DAYS` (7 by default) later; reads switch to the archive transparently. The log
viewer's **Save** button saves the lines it shows as `run.log`; the API serves the whole log as
plain text, ANSI colours kept:

```bash
curl -s "localhost:8000/api/v1/runs/$RUN_ID/logs/download?phase=all" -H "$AUTH" -o run.log
```

`phase=all` (the default) or one phase name; `404` when the run has no logs for it.

## Triggering over the API

```bash
curl -s -X POST localhost:8000/api/v1/environments/$ENV_ID/runs -H "$AUTH" \
  -H 'content-type: application/json' -d '{}'                                         # trigger plan
curl -s -X POST localhost:8000/api/v1/runs/$RUN_ID/confirm -H "$AUTH"                 # approve → apply
curl -s -X POST localhost:8000/api/v1/runs/$RUN_ID/discard -H "$AUTH"                 # discard
curl -s -X POST localhost:8000/api/v1/runs/$RUN_ID/cancel -H "$AUTH"                  # cancel / stop
```

A `destroy` run is triggered with `-d '{"type":"destroy"}'` (`tracked`, the default, and `destroy` are
the only types this endpoint takes — 422 otherwise: a command runs through
[`…/commands`](commands.md), a pull request's plan comes from its webhook); `commit_sha` (a full SHA, a branch or
a tag) pins the plan to that commit, `with_downstream: true` starts a
[cascade](dependencies-and-mocks.md) group, and `targets` / `replace` make a
[targeted or replace plan](#targeted-and-replace-plans).

## See also

- [Planning several environments](many-environments.md) · [Pull requests](pull-requests.md)
- [Roles, tiers & spaces](access.md) · [Comments, audit & shortcuts](collaborating.md) · [Drift detection](drift.md)
- [Variables & secrets](variables.md) · [Hooks & `.stackd.yml`](hooks.md) · [Notifications](notifications.md)
- [Concepts](../CONCEPTS.md) · [SPECS](../SPECS.md)
