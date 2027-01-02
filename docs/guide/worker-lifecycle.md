# When a worker stops, or is lost

What happens to the runs when a worker drains, crashes, goes silent or takes too long, and the settings
that decide it.

## Worker loss

The scheduler looks for lost jobs every 10 s. No human action is required: the run fails, its state lock is released, and the environment's next run can start.

| What happened | The run | After |
|---|---|---|
| the worker is silent | its executing jobs (`preparing`, `planning`, `checking`, `running`, `applying`) fail with `worker_lost` | 60 s of silence (`STACKD_WORKER_OFFLINE_SECONDS`: the worker is then `offline`), and 120 s since the claim (`STACKD_WORKER_LOST_SECONDS`) |
| the worker is alive but does not run the job (a claim response lost to a proxy error, say) | `job_not_running` | 2 heartbeats in a row that do not list the job, and the same 120 s |
| the job holds **apply credentials** | fails in the same way | the **apply window**, see below |
| the run is waiting: `unconfirmed` or `confirmed` | nothing: another worker applies the saved plan | — |

An API restart or a database outage never fails runs on healthy workers: the silence only counts while the API could hear the worker, and every worker gets a full offline period to come back. Stopping a run its worker does not know ends it at once. Agents too old to list their jobs are only covered by the first line.

### The apply window

An `applying` run, or a **mutating command** (`import`, `state rm`/`mv`, `taint`, `untaint`, `refresh`), may still be writing. It is reclaimed only after the apply budget plus a grace period: 15 min + 5 min by default (`STACKD_APPLY_TIMEOUT_SECONDS`, `STACKD_APPLY_LOST_GRACE_SECONDS`).

- The worker kills its own apply at the budget, so a healthy long apply is never failed mid-flight.
- The job's state token and OIDC token expire at the end of the window: when the environment goes to another run, the lost worker can no longer write its state.
- As a second safeguard, the state backend refuses a write or a lock from any token whose run has ended.

## Stopping a worker

A worker **drains** on its first SIGTERM or SIGINT (`docker stop`, a pod's termination, `Ctrl-C`):

1. it claims no new job — a claim already waiting on the API is let through, and a job it returns is run, never dropped;
2. it keeps heartbeating, so it stays online and a user's stop still reaches its jobs;
3. its running jobs finish and report as usual; then it exits `0`.

Past `STACKD_DRAIN_TIMEOUT_SECONDS` (default **1200 s**), or at once on a **second** signal, it stops the jobs still running the way a user's stop does: SIGINT to the tool, then SIGKILL after `STACKD_CANCEL_GRACE_SECONDS`. It waits for them to report, and exits `1`. Those runs fail with `worker_shutdown: …`; an interrupted apply may have changed part of the infrastructure.

- A running **apply** (or mutating command) gets at least its own apply budget plus 300 s, even past the drain timeout. A second signal still stops it at once.
- The default equals the API's [apply window](#the-apply-window): an apply that started just before the signal can use its whole budget, and the API would reclaim a run held any longer. If you raise the API's `STACKD_APPLY_TIMEOUT_SECONDS`, raise the drain timeout too.

**The process manager must wait longer than the drain**, or it kills the worker mid-job — the very thing draining avoids. Allow at least max(drain timeout, apply budget + 300 s) + cancel grace + 30 s to report: 1350 s with the defaults, rounded up to **1380 s** (23 min) below. Raise it with `STACKD_APPLY_TIMEOUT_SECONDS`:

| Where | Setting |
|---|---|
| Docker Compose | `stop_grace_period` in `deploy/production/worker.compose.yml`: `STACKD_WORKER_STOP_GRACE` in `.env` (default `23m`) |
| plain Docker | `docker stop -t 1380 <container>` (default 10 s); the agent needs an init forwarding the signal (`--init`) |
| Kubernetes | `terminationGracePeriodSeconds: 1380` on the worker pod (default 30 s) |
| systemd | `TimeoutStopSec=1380` (default 90 s), `KillMode=mixed` |

Stop workers **before** the API: a draining worker reports its jobs to it. The dev stack's hot reload (watchfiles) still cuts a running job off after 5 s.

## Time budgets

Each job's subprocesses run in their own process group: whatever a hook or a tofu command leaves running there is killed once it exits, and a watchdog kills the whole group past its budget. A plan, an apply or a command killed this way fails the run with an "exceeded the …s time budget" error:

| What | Budget |
|---|---|
| `apply` of the saved plan | the apply budget, `apply_timeout_seconds` in the claim (`STACKD_APPLY_TIMEOUT_SECONDS` on the API, default 900 s) |
| a command run's subcommand | the apply budget when the claim's `cred_phase` is `apply` (a mutating command); the default cap when it is `plan` (a read-only command). A missing or unknown `cred_phase` (an older API) gets the apply budget: it fails closed |
| each hook | the hook timeout, `STACKD_HOOK_TIMEOUT_SECONDS` on the worker (default 600 s). A hook past it fails by its own `on_failure` ([Hooks](hooks.md#failures-warnings-and-timeouts)) |
| each git command of the clone | `STACKD_GIT_TIMEOUT_SECONDS` on the worker (default 600 s). Before that, a transfer slower than 1 KB/s for 60 s (https) or an SSH host silent for a minute (30 s to connect) fails it. A stop request interrupts it like any command |
| anything else (`init`, `plan`, `show`, `output`) | the agent's default cap, 2 h |

The worker never decides on its own whether a command is mutating: it reads `cred_phase` from the claim. A plan fails on any exit code but 0 (no changes) and 2 (changes) — a killed plan never passes for "no changes".

### The job's credentials

The state token and the OIDC token handed over at the claim expire: at the end of the apply window for an apply, after 30 min for a plan's OIDC token. Each step must end 60 s before the first of them does, so that tofu's last state write and its unlock still go out with a valid token. Every budget above is shortened to fit, and the run's log says so for an apply.

- **Too little time left to apply.** With less than 5 minutes left (or the whole budget, if shorter), because the clone, `init` and the `before_apply` hooks used the rest, the apply is **not started**: `apply not started: the job's credentials expire in …`. Nothing is applied; trigger a new plan. If your `before_apply` hooks are slow, raise the API's `STACKD_APPLY_LOST_GRACE_SECONDS`: it lengthens the apply window, hence the tokens.
- **Exception.** A plan whose only AWS identity is the [profiles of its space](cloud-credentials.md#aws-profiles-of-a-space) is not cut to 30 min, but it can't assume a role after that.

### A state that could not be written

If tofu cannot write the state back (the backend is unreachable, say), it leaves an `errored.tfstate`. The worker uploads it to the API, which keeps it encrypted (`artifacts/<run_id>/errored.tfstate`, audited `run.errored_state_saved`). When the upload fails, it stays on the worker under `STACKD_WORKSPACE_ROOT/.errored-state/`. The run's log says where. Push it back to the state backend before any other run of that environment.

## Restarting after a crash

A worker killed without draining (OOM, `kill -9`) can leave job containers still running tofu, and workspaces holding the checkout and the run's variables. At its next start it removes them — the containers whose workspace no running job holds, and those workspaces — and logs `agent.orphans_reaped`. Agents sharing a host and a `STACKD_WORKSPACE_ROOT` never touch each other's running jobs: a job holds a lock on its workspace while it runs.

## A job that cannot be built

When a run is claimed, the API builds its job: variables, [external secrets](external-secrets.md), dependency inputs, the [workload token](cloud-credentials.md). One bad run never blocks the queue:

- **The failure can pass** (KMS throttled or unreachable, a database hiccup): the claim is undone. The run stays `queued`, or `confirmed` with its approval, and is set aside for 10 s, doubling up to 5 min. The worker gets a `503` and takes the runs behind it meanwhile.
- **It cannot** (an unresolvable dependency or secret, a key that will never sign, a stored secret that no longer decrypts): the run fails at once (`run.apply_failed`).

## Apply affinity

After a plan is confirmed, the worker that made it is **preferred** for the apply for 60 s (`STACKD_APPLY_AFFINITY_SECONDS`). Then any compatible worker takes it — at once if the first one is already `offline`, e.g. after a drain.

No workspace is reused either way. The apply worker clones the run's **pinned commit**, downloads the **saved plan** and applies it. It never re-plans: without a usable saved plan the run fails, and you trigger a new plan. See [Runs & approvals](runs-and-approvals.md#what-gets-applied-is-what-was-reviewed).

## See also

- [Workers & scaling](workers-and-scaling.md) · [Worker settings & runners](worker-settings.md)
- [Observability](observability.md) · [Runs & approvals](runs-and-approvals.md)
