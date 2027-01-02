# Workers & scaling

Workers are the agents that actually run Terraform/OpenTofu. They are **self-hosted, stateless and disposable**: they **pull** work from the API and run each job in an ephemeral workspace. The API is the single source of truth; workers hold no durable state and can be killed and replaced at any time.

This page explains the pull model, pools, and how to scale. Two pages hold the details: [Worker settings & runners](worker-settings.md), and [When a worker stops, or is lost](worker-lifecycle.md). To pick between a permanent host, Fargate and Lambda MicroVMs, start with the diagrams of [Choosing how workers run](choosing-workers.md).

## The pull model

A worker has **no inbound ports**. The API never connects out to it. Instead the worker drives everything:

1. **Register** to a pool with the pool token → it gets a `worker_id` and a per-worker token. The token expires (default 24h); the worker re-registers automatically on a `401` to refresh it.
2. **Heartbeat** every ~20s. The heartbeat response is the only *downward* channel (diagnostics, and `cancel_job` to stop a running job).
3. **Claim** a job via long-poll (`POST /worker/v1/jobs/claim?wait=25`), returning `204` when there is nothing to do.
4. **Run** the job: clone the repo, run hooks + `init`/`plan`/`apply` (or the command), stream logs, report results and upload artifacts — including the saved plan the apply will use.
5. Clean up the workspace and repeat.

```mermaid
sequenceDiagram
    participant W as Worker
    participant A as API
    W->>A: POST /worker/v1/register (pool token)
    A-->>W: worker_id + worker_token
    loop every ~20s
        W->>A: POST /worker/v1/heartbeat
        A-->>W: { commands: [...] }
    end
    W->>A: POST /worker/v1/jobs/claim?wait=25
    A-->>W: 200 { job } | 204 nothing
    Note over W: clone → hooks → init → plan/apply → report
```

The **queue is Postgres**, not a broker. A claim is an atomic `SELECT … FOR UPDATE … SKIP LOCKED` that picks the next eligible run. There is no Redis, no RabbitMQ, nothing to operate beyond the database.

### One active run per environment

`SKIP LOCKED` alone does not serialise two workers claiming two *distinct* queued runs of the **same** environment. The hard guarantee is the partial unique index `one_active_run_per_env`: the second claim violates it (SQLSTATE `23505`), is caught, and is treated as "nothing to claim" — that worker simply re-polls. The claim also locks the environment row (`FOR NO KEY UPDATE OF environment`) so losers skip it and pick other work instead of wasting effort.

The practical consequence: **the unit of parallelism is the environment.** Two environments of the same stack run in parallel; two runs on the same environment never do.

## Create a pool

Workers register to a **pool**, which belongs to a space (`space_id` in the request, the `default` space otherwise) and serves [that space only](#one-pool-per-space). The pool token is shown once at creation and stored **hashed**. If a token leaks, rotate it: **Workers** → the pool → *Rotate token…*, or
`POST /api/v1/worker-pools/{id}/token` (admin, audited `worker_pool.token_rotated`). It returns the
new token once, and the old one stops working at once. Workers already registered keep running on
their own worker tokens. A new registration, a worker re-registering after its token expired, and an
on-demand launcher all need the new token, so update `worker.env` (or the file
`STACKD_POOL_TOKEN_FILE` points to) everywhere.

On the **Workers** page, an admin fills in **New pool**. Or use the API:

```bash
AUTH="Authorization: Bearer $TOKEN"
POOL_TOKEN=$(curl -s -X POST localhost:8000/api/v1/worker-pools \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name": "default"}' | jq -r .token)
```

### One pool per space

A pool's workers only take runs of stacks **in the pool's space**, whatever their labels. So each space that runs something needs its own pool, with at least one worker (or an [on-demand](#on-demand-pools) launcher). A worker holds the token of one pool: to serve two spaces from one host, run a worker for each. In a space without any worker, runs stay queued with the reason `no_compatible_worker`.

!!! warning "Upgrading from a version where a pool served every space"
    If all your workers are in one space, the runs of the other spaces stay queued after the upgrade. Create a pool in each of those spaces and start workers with its token.

## Run a worker

A worker needs only the API URL and the pool token (or `STACKD_POOL_TOKEN_FILE`, a file it re-reads until the token appears, and again whenever the API answers `401` — a rotated token applies without a restart):

```bash
cd worker
STACKD_API_URL=http://localhost:8000 \
STACKD_POOL_TOKEN=$POOL_TOKEN \
  uv run python -m agent.main
```

Every other setting is in [Worker settings & runners](worker-settings.md).

## Dedicate a pool with labels

Within a space, labels route work to workers (to separate teams, use [a pool per space](#one-pool-per-space)). A worker takes a run only if it carries **every label of the environment**; it may carry more.

A worker's labels are its pool's, plus its own `STACKD_WORKER_LABELS`, worked out each time it registers. On a key both set, the pool wins: an admin sets the pool's labels, while a worker's are declared by its host. So put a security boundary on the **pool**.

To dedicate workers to production:

1. label the prod environments `tier: prod`;
2. label a prod-only pool `tier: prod`;
3. give the general pools another value, e.g. `tier: general`. Their workers then never pick up prod runs, whatever they declare.

Labels are exact string matches: an environment label `{"replicas": 2}` (a number) never matches a worker's `replicas=2`. An environment's labels also select variable sets ([Variables](variables.md)).

```yaml
# environment
labels: { tier: prod }
# prod worker pool (POST /api/v1/worker-pools)
labels: { tier: prod }
```

or on each prod worker: `STACKD_WORKER_LABELS=tier=prod`.

This is the recommended isolation for sensitive environments: combine it with prod-scoped [cloud credentials](cloud-credentials.md) for a hardened apply path.

## Scale

**Scaling = run more workers.** They are stateless, so just increase the replica count — e.g. an ECS service `desiredCount`, a Deployment `replicas`, or more agent processes. Nothing to coordinate; they all long-poll the same queue.

Because the environment is the unit of parallelism, **throughput ≈ min(workers, environments with queued work)**, counted per space. Adding workers beyond the number of environments that currently have queued runs buys nothing; they will idle on `204`.

There is **no built-in autoscaler**, but the signals you need are exposed:

- `GET /api/v1/health` — DB, workers (online/total + last heartbeat), runs active/queued, recent errors.
- `GET /api/v1/queue` — waiting runs and *why* they wait (`active_run` | `env_locked` | `claim_backoff` | `no_compatible_worker` | `apply_affinity_hold` | `launching` | `launch_failed`). `claim_backoff` is a run whose job could not be prepared for a transient reason (database, KMS); it is retried at `claimable_after` (up to 5 min apart, after `claim_attempts` failures) while the runs behind it keep moving.

A `no_compatible_worker` backlog means no online worker **of the stack's space** both carries the environment's labels and can run the stack's `tool_version` — or the space has no online worker at all. It is not a capacity problem: you need a worker in the right space, with the right labels and tool versions. See [Observability](observability.md) for the Workers & health page.

The Workers page shows each worker's agent version. An admin can also ask a worker for its diagnostics, read-only: tool versions, disk, job containers (listed through the Docker Engine API), environment variable names and recent agent logs.

### On-demand pools

A pool in `on_demand` launch mode gets workers started for it, one disposable worker per job. Every 10 s, Stackd:

1. counts the runs a worker of the pool could take: a stack of the pool's space, the environment's labels covered by the pool's, the stack's `tool_version` in the pool's `tools`;
2. subtracts the pool's idle workers and the launches already under way;
3. asks the pool's launcher for the rest, up to `max_launches` at once: a `POST {wakeup_url}/launches/{id}` carrying the pool's wake-up key, sent again every 30 s until the launcher reports the task started.

A run two on-demand pools of its space can both take gets one launch, from the first pool by name.

| When | Then |
|---|---|
| the launcher never acknowledges a launch | the launch fails after 5 min (`wakeup_unanswered`) |
| the worker never registers | the launch fails after 10 min (`worker_never_registered`) |
| launches fail | the pool **backs off**: no new launch for 1 min, doubling with each failure up to 30 min, then one at a time until a worker registers. Editing the pool's launch settings resets it ([troubleshooting](on-demand-workers.md#troubleshooting)) |

Meanwhile the queue shows such a run as `launching`, with the last wake-up error if any, or `launch_failed` while the pool backs off. The pool's launches list (`GET /api/v1/worker-pools/{id}/launches`) has the detail.

| API setting | What it does |
|---|---|
| `STACKD_LAUNCH_INTERVAL_SECONDS` | how often the demand is counted |
| `STACKD_LAUNCH_WAKEUP_RETRY_SECONDS`, `STACKD_LAUNCH_WAKEUP_TIMEOUT_SECONDS` | how often a wake-up is sent again, and when it is given up |
| `STACKD_LAUNCH_REGISTER_TIMEOUT_SECONDS` | how long a launched worker has to register |
| `STACKD_LAUNCH_BACKOFF_BASE_SECONDS`, `STACKD_LAUNCH_BACKOFF_MAX_SECONDS` | the first and the longest backoff (60, 1800) |
| `STACKD_LAUNCH_WORKER_RETENTION_SECONDS` | how long the row of an offline one-shot worker is kept (24 h) |

In the UI (admin, **Workers → Worker pools**):

1. **Create** the pool with the launch mode **On demand**, or open an existing pool's **Launch settings…** and switch it. Fill in the wake-up URL (the launcher's base URL: https in production, no query string), the wake-up API key, max launches and the OpenTofu/Terraform versions a launched worker has (exact releases, comma-separated). The key is write-only: once saved it shows as **set**, and **Replace key** takes a new one — it is never displayed. Copy the pool token shown once at creation into the launcher's side.
2. **Test wake-up** (in Launch settings, once the URL and key are saved) calls the launcher's `/probe` with the key and shows the HTTP status or the error; it starts nothing.
3. **Launches** on the pool's row lists its recent launches: state, when each step happened, wake-ups sent, the task id (copyable), the worker and the run that motivated it, and the error of a failed one. A worker started this way carries a **one-shot** badge in the workers list; it opens its pool's launches.

Permanent workers can register in an on-demand pool too, with its pool token: launches then only cover what they can't take. Give them every version in the pool's `tools` and keep `STACKD_MAX_CONCURRENT_JOBS=1`: the count above is of idle **workers**, not of free slots nor of versions ([diagram](choosing-workers.md#permanent-workers-plus-on-demand-ones)).

Switching a pool back to **Manual** stops new launches and keeps its launch settings for later; the key can be removed then.

### Database connections

A worker waiting on its claim long-poll holds **no** database connection: the API ends the claim's transaction before each 2 s wait (and caps `?wait=` at `STACKD_CLAIM_MAX_WAIT_SECONDS`, default 30). Idle workers therefore cost a few milliseconds of a connection every 2 s each, not a connection each. Size each API process's pool for the requests it serves **at once**:

- the jobs being built at the same moment — a claim holds its connection while it fetches external secrets and signs the workload token (plus a second, briefly, the first time a KMS key is provisioned);
- workers' events, logs and state-backend calls, and UI/API traffic;
- up to 4 for the scheduler (two tasks, each with its session and its advisory-lock connection).

| API setting | Default | What it does |
|---|---|---|
| `STACKD_DB_POOL_SIZE` | `10` | connections kept open per API process |
| `STACKD_DB_MAX_OVERFLOW` | `10` | extra connections opened under load, closed when returned |
| `STACKD_DB_POOL_TIMEOUT_SECONDS` | `30` | how long a request waits for a free connection before failing |
| `STACKD_DB_IDLE_IN_TRANSACTION_TIMEOUT_SECONDS` | `300` | the server ends a session left idle inside a transaction this long (a leak, a stuck request), releasing its locks |
| `STACKD_DB_LOCK_TIMEOUT_SECONDS` | `30` | a statement waiting this long for a row or advisory lock fails instead of queueing forever |
| `STACKD_DB_STATEMENT_TIMEOUT_SECONDS` | `0` (the server's) | cap on any single statement; off by default, as a large retention purge can legitimately run long |

The three timeouts apply to the API's own connections only — `0` leaves the server's (role or database) setting. Migrations (`alembic upgrade`, the `migrate` service) and the audit purge open their own connections and never inherit them.

Postgres must accept every replica's pool at full overflow, plus one `LISTEN` connection per replica (live updates), the migrations and the audit purge: `max_connections` ≥ replicas × (`STACKD_DB_POOL_SIZE` + `STACKD_DB_MAX_OVERFLOW` + 1) + a few. With the defaults that is 21 per replica — Postgres' default of 100 fits four replicas.

Drift detection adds background load: every environment with `drift_check_enabled` gets a read-only plan every 6 h (`STACKD_DRIFT_INTERVAL_SECONDS` on the API) — never a second one while the previous drift plan is still queued. A claim always takes user runs before these drift plans, then the oldest first.

## See also

- [Installing in production](installing.md#7-workers) — the production worker image and its compose file
- [Choosing how workers run](choosing-workers.md) — the models compared, with diagrams
- [Permanent workers on EC2](ec2-workers.md) — an example Terraform module
- [On-demand workers](on-demand-workers.md) — one disposable worker per job (Fargate or Lambda MicroVM), started in your AWS account
- [Cloud credentials](cloud-credentials.md)
- [Observability](observability.md)
- [SPECS — worker protocol (§7)](../SPECS.md)
