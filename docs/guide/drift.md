# Drift detection

**Drift** is a difference between your infrastructure and its state: someone changed a security group in
the console, or a script deleted a bucket. Stackd looks for it on a schedule and tells you. It never
fixes it by itself.

## How a check works

Every 6 hours, for each environment with drift detection on, Stackd queues a **drift check**: a run that
plans the last applied commit with `-refresh-only`. It reads the real resources and compares them with the
state. It is plan-only and can never be applied.

An environment is skipped while:

- nothing has been applied on it yet;
- one of its runs is active, or its previous check is still waiting for a worker;
- it is [locked](stacks-and-environments.md#fields-that-matter).

A check runs on your workers like any other run, after the runs people started. It uses the **plan role**
of the [cloud integration](cloud-credentials.md) and the environment's secrets. You find the checks in
the environment's run history, under **Drift checks**.

## Read the result

The environment page shows it under **Drift**:

| You see | `drift_status` | Meaning |
|---|---|---|
| **Drift not checked yet** | `unknown` | no check has finished, or nothing is applied |
| **No drift detected** | `in_sync` | the infrastructure matches the state |
| **Drift** with **see the drift** | `drifted` | something changed; the link opens the check's plan |
| **Drift check failed** | `error` | the check itself failed: open its run to see why |
| **Drift detection off** | any | the setting is off |

When an environment starts to drift, everyone who may apply there gets one notification in the bell, and
the Overview lists it. The next checks stay quiet until the drift is gone. The audit records
`environment.drift_detected`.

A Slack or webhook [notification target](notifications.md) has no drift event. One that listens to
`finished` hears of every check, drifted or not.

## Drift, outside change or stale?

| Signal | What differs | Typical cause | Applies to |
|---|---|---|---|
| **Drift** | the real infrastructure and the state | a change in the cloud console | every environment with the setting on |
| [**Changed outside**](importing-existing-state.md#changes-made-outside-stackd) | the state and the last one Stackd saw | someone ran `tofu apply` by hand | environments that keep their own backend |
| [**Stale**](stacks-and-environments.md#refreshing-the-tracked-head) | the branch and the last applied commit | a merge nobody applied yet | every environment |

## What to do

Open **see the drift** and decide whether the change was wanted.

| The change was | Do |
|---|---|
| a mistake | click **Plan**, review, confirm: the apply puts back what the code says |
| wanted | write it in the code and merge, then plan. The plan must no longer undo it; apply it if it has other changes |
| made by another system, on purpose (an autoscaler, for example) | add `lifecycle { ignore_changes = [...] }` for that attribute, so that plans leave it alone |

In the last two cases the plan may show **no change**. Nothing is applied then, so the state keeps the old
value and the next check reports the drift again. Save the real value in the state with the
[`refresh` command](commands.md): **More → Run a command…**, which needs the same right as an apply. The
next check then finds no difference.

## What clears it

- a successful apply of the whole environment;
- a later check that finds no difference.

A [targeted apply](runs-and-approvals.md#targeted-and-replace-plans) does not clear it: it only covers part
of the environment.

## Settings

| Setting | Where | Default |
|---|---|---|
| **Drift detection**, per environment | the environment's **Settings → Protections**, or `drift_check_enabled` with `PATCH /environments/{id}` | on |
| Time between two checks | `STACKD_DRIFT_INTERVAL_SECONDS` on the API | `21600` (6 hours) |

```bash
curl -s -X PATCH localhost:8000/api/v1/environments/$ENV_ID -H "$AUTH" \
  -H 'content-type: application/json' -d '{"drift_check_enabled": false}'
```

There is no button to start a check now. To compare at once, click **Plan**: an ordinary plan refreshes
the state too, and shows what an apply would change.

## See also

- [Runs & approvals](runs-and-approvals.md) · [Notifications](notifications.md)
- [Workers & scaling](workers-and-scaling.md) — the load the checks add
- [SPECS §19](../SPECS.md)
