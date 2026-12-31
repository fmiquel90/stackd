# Workers & scaling

Workers are the agents that actually run Terraform/OpenTofu. They are **self-hosted, stateless and disposable**: they **pull** work from the API and run each job in an ephemeral workspace. The API is the single source of truth; workers hold no durable state and can be killed and replaced at any time.

This page is the reference: how the pull model works, every worker setting, and how to scale. To pick between a permanent host, Fargate and Lambda MicroVMs, start with the diagrams of [Choosing how workers run](choosing-workers.md).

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

### A job that cannot be built

When a run is claimed, the API builds its job: variables, [external secrets](external-secrets.md), dependency inputs, the [workload token](cloud-credentials.md). If that fails for a reason a retry can get past (KMS throttled or unreachable, a database hiccup), the claim is undone — the run stays `queued` (or `confirmed`, keeping its approval) — the worker gets a `503` and polls again, and the run is set aside for a backoff (10 s, doubling up to 5 min) so the runs queued behind it are claimed meanwhile. Any other failure — an unresolvable dependency or secret, a key that will never sign, a stored secret that no longer decrypts — fails the run at once (`run.apply_failed`). Either way, one bad run never blocks the queue.

### Apply affinity

After a plan is confirmed, the originating worker is **preferred** for the apply for ~60s (`STACKD_APPLY_AFFINITY_SECONDS`). Past that delay (a dead or saturated worker), any compatible worker takes it — at once if the plan's worker is already `offline`, e.g. it exited cleanly after a drain, which deregisters it. No workspace is reused either way: the apply worker clones the run's **pinned commit**, downloads the **saved plan** from the API and runs `tofu apply plan.tfplan`. It never re-plans: without a usable saved plan the run fails, and you trigger a new plan. See [Runs & approvals](runs-and-approvals.md#what-gets-applied-is-what-was-reviewed).

### Worker loss

A worker silent for > 60s (`STACKD_WORKER_OFFLINE_SECONDS` on the API) is marked `offline`. The scheduler (every 10 s) then fails the runs whose job is **executing** on an offline worker — `preparing`, `planning`, `checking`, `running` (a command) or `applying` — as `failed (worker_lost)`, once the job was claimed more than 120s ago (`STACKD_WORKER_LOST_SECONDS`). The state lock the run held is released with it, so the environment's next run is not blocked. No human action required.

The silence is only counted while the API could hear the worker: after an API restart or a database outage, every worker gets a full offline period to heartbeat again before it is marked offline, so an outage never fails runs on healthy workers.

A worker can also be alive and still not run a job it was assigned — a claim response lost to an API restart or a proxy error, say. Each heartbeat lists the jobs the worker is running; a run its worker leaves out of 2 heartbeats in a row is failed as `failed (job_not_running)`, with the same delays (and the same apply-window exception below). Stopping such a run ends it the same way: the worker answers that the job is not running there. Agents older than this listing are only covered by the offline rule.

Runs that are **not executing** are never reclaimed: an `unconfirmed` run waits for a human and a `confirmed` one for the apply claim, and neither depends on the plan worker. Losing the worker that planned a run doesn't fail it; another worker applies the saved plan.

A job holding **apply credentials** — an `applying` run, or a **mutating command** run (`import`, `state rm`/`mv`, `taint`, `untaint`, `refresh`) — is the exception: it is reclaimed only after the **apply window**, the apply budget plus a grace period (`stackd_apply_timeout_seconds` + `stackd_apply_lost_grace_seconds`, default 15 min + 5 min). The worker hard-kills its own apply or mutating command at the budget, and that job's state token and apply OIDC token expire at the end of the window. So a healthy long apply is never failed mid-flight, and by the time the environment is handed to another run, the lost worker can no longer write its state. As a second safeguard, the state backend refuses a write or a lock from any token whose run has already ended.

### Stopping a worker

A worker **drains** on its first SIGTERM or SIGINT (`docker stop`, a pod's termination, `Ctrl-C`):

1. it claims no new job — a claim already waiting on the API is let through, and a job it returns is run, never dropped;
2. it keeps heartbeating, so it stays online and a user's stop still reaches its jobs;
3. its running jobs finish and report as usual; then it exits `0`.

Past `STACKD_DRAIN_TIMEOUT_SECONDS` (default **1200 s**), or at once on a **second** signal, it stops the jobs still running the way a user's stop does — SIGINT to the tool, SIGKILL after `STACKD_CANCEL_GRACE_SECONDS` — waits for them to report, and exits `1`. Those runs fail with `worker_shutdown: …` (an interrupted apply may have changed part of the infrastructure, as with any stopped apply). The default is the API's apply window — the 15 min apply budget plus the 5 min grace: an apply that started just before the signal can still use its whole budget, and a run held longer than that would be reclaimed by the API (`worker_lost`) anyway. If you raise the API's `STACKD_APPLY_TIMEOUT_SECONDS`, raise it too.

A running **apply** (or mutating command) is never stopped before its own apply budget — as the API sent it in the claim — plus 300 s, even past the drain timeout; a second signal still stops it at once.

**The process manager must wait longer than the drain**, or it kills the worker mid-job — the very thing draining avoids. Allow at least max(drain timeout, apply budget + 300 s) + cancel grace + 30 s to report: 1350 s with the defaults, rounded up to **1380 s** (23 min) below. Raise it with `STACKD_APPLY_TIMEOUT_SECONDS`:

| Where | Setting |
|---|---|
| Docker Compose | `stop_grace_period` in `deploy/production/worker.compose.yml`: `STACKD_WORKER_STOP_GRACE` in `.env` (default `23m`) |
| plain Docker | `docker stop -t 1380 <container>` (default 10 s); the agent needs an init forwarding the signal (`--init`) |
| Kubernetes | `terminationGracePeriodSeconds: 1380` on the worker pod (default 30 s) |
| systemd | `TimeoutStopSec=1380` (default 90 s), `KillMode=mixed` |

Stop workers **before** the API: a draining worker reports its jobs to it. The dev stack's hot reload (watchfiles) still cuts a running job off after 5 s.

### Time budgets

Each job's subprocesses run in their own process group: whatever a hook or a tofu command leaves running there is killed once it exits, and a watchdog kills the whole group past its budget. A plan, an apply or a command killed this way fails the run with an "exceeded the …s time budget" error:

| What | Budget |
|---|---|
| `apply` of the saved plan | the apply budget, `apply_timeout_seconds` in the claim (`STACKD_APPLY_TIMEOUT_SECONDS` on the API, default 900 s) |
| a command run's subcommand | the apply budget when the claim's `cred_phase` is `apply` (a mutating command); the default cap when it is `plan` (a read-only command). A missing or unknown `cred_phase` (an older API) gets the apply budget: it fails closed |
| each hook | the hook timeout, `STACKD_HOOK_TIMEOUT_SECONDS` on the worker (default 600 s). A hook past it fails by its own `on_failure` ([Hooks](hooks.md#failures-warnings-and-timeouts)) |
| each git command of the clone | `STACKD_GIT_TIMEOUT_SECONDS` on the worker (default 600 s). Before that, a transfer slower than 1 KB/s for 60 s (https) or an SSH host silent for a minute (30 s to connect) fails it. A stop request interrupts it like any command |
| anything else (`init`, `plan`, `show`, `output`) | the agent's default cap, 2 h |

The worker never decides on its own whether a command is mutating: it reads `cred_phase` from the claim. A plan fails on any exit code but 0 (no changes) and 2 (changes) — a killed plan never passes for "no changes".

Every budget above is also cut to the job's **credentials**: the state token and the OIDC token handed over at the claim expire (the apply window for an apply, 30 min for a plan's OIDC token), and each step must end 60 s before the first of them does — so tofu's last state write and its unlock still go out with a valid token. One exception: a plan whose only AWS identity is the [profiles of its space](cloud-credentials.md#aws-profiles-of-a-space) is not cut to 30 min, but it can't assume a role after that. An apply (or a mutating command) is **not started** when less than 5 minutes (or its whole budget, if shorter) are left by then, because the clone, `init` and the `before_apply` hooks used the rest: the run fails with `apply not started: the job's credentials expire in …`, nothing applied — trigger a new plan. Otherwise a shortened apply budget is shown in the run's log. If your `before_apply` hooks are slow, raise the API's `STACKD_APPLY_LOST_GRACE_SECONDS`: it lengthens the apply window, hence the tokens.

If tofu still cannot write the state back (the backend unreachable, say), it leaves an `errored.tfstate`: the worker uploads it to the API, which keeps it encrypted (`artifacts/<run_id>/errored.tfstate`, audited `run.errored_state_saved`), or keeps it on the worker under `STACKD_WORKSPACE_ROOT/.errored-state/` when the upload fails. The run's log says where. Push it back to the state backend before any other run of that environment.

### Restarting after a crash

A worker killed without draining (OOM, `kill -9`) can leave job containers still running tofu, and workspaces holding the checkout and the run's variables. At its next start it removes them — the containers whose workspace no running job holds, and those workspaces — and logs `agent.orphans_reaped`. Agents sharing a host and a `STACKD_WORKSPACE_ROOT` never touch each other's running jobs: a job holds a lock on its workspace while it runs.

## Create a pool

Workers register to a **pool**, which belongs to a space (`space_id` in the request, the `default` space otherwise) and serves [that space only](#one-pool-per-space). The pool token is shown once at creation and stored **hashed**. If a token leaks, rotate it: **Workers** → the pool → *Rotate token…*, or
`POST /api/v1/worker-pools/{id}/token` (admin, audited `worker_pool.token_rotated`). It returns the
new token once, and the old one stops working at once. Workers already registered keep running on
their own worker tokens. A new registration, a worker re-registering after its token expired, and an
on-demand launcher all need the new token, so update `worker.env` (or the file
`STACKD_POOL_TOKEN_FILE` points to) everywhere.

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

### Worker settings

| Variable | Default | What it does |
|---|---|---|
| `STACKD_API_URL` | `http://api:8000` | where the worker reaches the API |
| `STACKD_RUNNER` | `local` | `local`, `docker` or `isolated`, see [Runners](#runners); any other value refuses to start |
| `STACKD_POOL_TOKEN` / `STACKD_POOL_TOKEN_FILE` | — | the pool token, or a file holding it |
| `STACKD_WORKER_NAME` | the host name | the worker's name in the UI |
| `STACKD_WORKER_LABELS` | — | the worker's labels, comma-separated `key=value` (`tier=prod,region=eu-west-3`); added to its pool's, see [labels](#dedicate-a-pool-with-labels). A malformed value refuses to start |
| `STACKD_MAX_CONCURRENT_JOBS` | `1` | jobs run at once, always on different environments (always `1` on a one-shot worker) |
| `STACKD_CANCEL_GRACE_SECONDS` | `120` | after a stop request interrupts the tool (SIGINT), how long it gets to stop by itself before it is killed |
| `STACKD_DRAIN_TIMEOUT_SECONDS` | `1200` | when the worker is stopped, how long its running jobs get to finish before they are stopped, see [Stopping a worker](#stopping-a-worker) |
| `STACKD_HOOK_TIMEOUT_SECONDS` | `600` | each hook's time budget |
| `STACKD_GIT_TIMEOUT_SECONDS` | `600` | each git command's time budget (the clone of the job's commit) |
| `STACKD_PLUGIN_CACHE_DIR` | unset | a provider plugin cache shared by the worker's jobs, see [Provider plugin cache](#provider-plugin-cache); unset, every job downloads its providers |
| `STACKD_LEAK_TRIPWIRE` | `warn` | `fail` fails a plan whose non-sensitive output shows a secret |
| `STACKD_WORKSPACE_ROOT` | `/tmp/stackd-ws` | where each job's workspace is created, then removed |
| `STACKD_HEARTBEAT_INTERVAL`, `STACKD_POLL_WAIT` | `20`, `25` (s) | heartbeat period, claim long-poll |
| `STACKD_LOG_FORMAT` | `json` | the agent's own log lines; any other value prints them for reading |
| `STACKD_ONE_SHOT` | `false` | `true`: run one job, then exit, see [One-shot workers](#one-shot-workers); a value other than `true`/`1`/`false`/`0` refuses to start |
| `STACKD_LAUNCH_TOKEN` | — | a one-shot worker's single-use `stkl_` registration token, used instead of the pool token; required with `STACKD_ONE_SHOT=true`, refused without it |
| `STACKD_ONE_SHOT_IDLE_SECONDS` | `120` | how long a one-shot worker waits for its job (and retries an unreachable API at registration) before it exits |

These `STACKD_*` settings are the agent's own: **they never reach tofu or a hook**, so repo code
can't read the pool token from its environment.

!!! warning "Keep platform secrets out of the worker's environment"
    The worker needs no database, S3 or signing credential: it reaches states and saved plans through the API. On the `local` runner, tofu and platform hooks inherit the worker's environment — minus the `STACKD_*` namespace — and repo code runs inside tofu (`data "external"`, provisioners). So never give the worker `DATABASE_URL`, `S3_*` keys or `GOOGLE_CLIENT_SECRET`, nor `STACKD_ENCRYPTION_KEY` or `STACKD_JWT_SECRET`. The dev compose file blanks them for the worker. Repo hooks get only an allowlist (`PATH`, `HOME`, locale, proxy and CA settings), see [Hooks](hooks.md#what-hooks-can-see).

### One-shot workers

An on-demand pool's launcher (in your cloud account) starts one disposable worker per job (an ECS Fargate task or a Lambda MicroVM) with `STACKD_ONE_SHOT=true` and a `STACKD_LAUNCH_TOKEN` it got for that launch — see [On-demand workers](on-demand-workers.md) for the AWS launcher and its image. Such a worker:

1. registers once with the launch token, which is then spent. A refused registration (the token was already used, has expired, or the runner is not allowed) ends it at once with a non-zero exit; an unreachable API is retried for up to `STACKD_ONE_SHOT_IDLE_SECONDS`;
2. waits for **one** job, up to `STACKD_ONE_SHOT_IDLE_SECONDS` — none came: it deregisters and exits `0`;
3. runs that job, lets it report, deregisters (its launch is then `done`) and exits `0`, whatever the job's outcome. It never takes a second job, and never registers again.

Stopping it during its job drains as any worker (see [Stopping a worker](#stopping-a-worker)). Its log events are `agent.one_shot_*`.

### Runners

[Inside a permanent host](choosing-workers.md#inside-a-permanent-host) shows the `docker` runner in a diagram, and why it is not Docker-in-Docker.

Every job runs in its own workspace, removed when the job ends. `STACKD_RUNNER` picks how its commands run:

- **`docker`** (required when the API runs with `STACKD_ENV=production`): every tofu command and every hook runs in **its own fresh container** of a runner image (see `deploy/images/`), removed as soon as the command exits — nothing a command starts survives it. Containers drop all capabilities, run unprivileged on a read-only root filesystem, and get none of the worker's environment but its proxy and locale settings. Repo hooks see the checkout only: not the OIDC token file, not the saved plan.
- **`isolated`** (a host without a Docker daemon, such as AWS Fargate): every tofu command and every hook runs as **a fresh unprivileged uid**, with its own `HOME` and `TMPDIR`; once it exits, every process of that uid is killed — nothing a command starts survives it — and what it left in `/tmp` is removed. The workspace is handed to that uid for the command only: the OIDC token file and the other secret files are readable by it alone, and repo hooks get the checkout only. The agent's environment and memory are out of the commands' reach, but they share its kernel and network. The agent must run as root (or with `CAP_CHOWN`, `CAP_DAC_OVERRIDE`, `CAP_FOWNER`, `CAP_KILL`, `CAP_SETGID`, `CAP_SETUID`) on Linux, under an init (`docker run --init`, ECS `initProcessEnabled`), else it refuses to start. tofu and terraform are the binaries on its `PATH`, as on `local`. A production API accepts it only from a [one-shot worker](#one-shot-workers), whose task runs one job and is thrown away.
- **`local`** (trusted dev only): each command is a subprocess of the agent, as its own OS user. A job is then isolated neither from the agent's own process nor from the other jobs of its worker: keep `STACKD_MAX_CONCURRENT_JOBS=1`. A production API refuses such a worker.

| Setting (`docker` runner) | Default | Purpose |
|---|---|---|
| `STACKD_RUNNER_IMAGES` | — (required) | JSON `{"opentofu:1.12.2": "<repo>@sha256:<digest>"}`: the image per tool version, **pinned by digest** (a tag is refused). The worker only takes runs whose stack's `tool_version` it has an image for |
| `STACKD_DOCKER_HOST` | `unix:///var/run/docker.sock` | the Docker Engine socket |
| `STACKD_DOCKER_NETWORK` | `bridge` | the containers' network: it must reach the API (state backend); the place for an egress allowlist |
| `STACKD_DOCKER_MEMORY`, `STACKD_DOCKER_CPUS` | unset | per-container limits (`2g`, `1.5`) |
| `STACKD_DOCKER_PIDS_LIMIT` | `1024` | per-container process limit |
| `STACKD_DOCKER_TMP_SIZE` | `1g` | size of the writable `/tmp` tmpfs (the container's `HOME`) |
| `STACKD_DOCKER_RUNTIME` | unset | an alternative OCI runtime, e.g. `runsc` (gVisor) |
| `STACKD_DOCKER_PULL_TIMEOUT_SECONDS` | `600` | a runner image pull past it fails the job |
| `STACKD_REGISTRY_AUTH_FILE` | unset | a Docker `config.json` whose `auths` entry for the image's registry authenticates the pull of a runner image from a private registry (credential helpers not supported), see [Installing](installing.md#6-runner-images) |

| Setting (`isolated` runner) | Default | Purpose |
|---|---|---|
| `STACKD_ISOLATED_UID_RANGE` | `20000-29999` | the uids the commands run as, one per command (the gid is the same number). Give each agent of a host its own range, outside the host's accounts and with at least `STACKD_MAX_CONCURRENT_JOBS` uids. No `/etc/passwd` entry is needed — except for ssh: a deploy key can't be used by `init`'s ssh module downloads unless the range is listed there |

!!! warning "The worker's host is privileged"
    Access to the Docker socket is root-equivalent on that host: give the worker a dedicated VM, ideally with rootless Docker. If the agent itself runs in a container, mount `STACKD_WORKSPACE_ROOT` at the **same path** on the host and in the agent's container: the job containers mount it by host path.

### Provider plugin cache

Without a cache, every job's `init` downloads every provider it uses (hundreds of MB for a big stack). Set `STACKD_PLUGIN_CACHE_DIR` to a directory of the worker's host to share them between its jobs (every runner):

- tofu's cache is its `providers/` subdirectory, created on first use. Keep the directory **outside** `STACKD_WORKSPACE_ROOT`, and, when the agent runs in a container, mount it at the **same path** on the host and in the agent's container (the job containers mount it by host path), e.g. `/var/lib/stackd/plugin-cache` (see `deploy/production/worker.compose.yml`).
- Only `init` writes it — the one command that installs providers and runs no repo code. Every other tofu command and platform hook gets it read-only; repo hooks don't see it (on the `isolated` runner, they can read it).
- A cached provider is used only when the job's dependency lock file (`.terraform.lock.hcl`) records its checksum; otherwise tofu downloads it from the registry, as without a cache. Commit your lock files to benefit from the cache. `TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE` is never passed to `init`.
- Terraform's cache is not safe for concurrent installs: the jobs' `init`s take turns (a lock file next to the cache), so with `STACKD_MAX_CONCURRENT_JOBS` > 1 an `init` may wait for another. Workers on one host may share the directory; workers on different hosts must not (no network filesystem).

!!! warning "Fargate"
    The `docker` runner launches containers; **AWS Fargate does not allow this**. A worker on Fargate uses the `isolated` runner, which a production API accepts only from a [one-shot worker](#one-shot-workers) — which is what an [on-demand pool](on-demand-workers.md) launches.

## Dedicate a pool with labels

Within a space, labels route work to workers (to separate teams, use [a pool per space](#one-pool-per-space)). A run is eligible for a worker of its space only when `env.labels <@ worker.labels` (the environment's labels are a subset of the worker's). A worker's labels are its pool's `labels` plus its own `STACKD_WORKER_LABELS` (the pool's value wins on a key both set: pool labels are set by an admin, a worker's are declared by its host), worked out each time it registers. To dedicate workers to production, label both the prod environments and a prod-only pool with `tier: prod`, and give the general pools a different `tier` label (e.g. `tier: general`) — their workers then never pick up prod runs, whatever they declare. Put such a boundary on the **pool**: a worker's own labels are self-declared by its host, and only fill keys its pool leaves unset.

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

A pool in `on_demand` launch mode gets workers started for it, one disposable worker per job: every 10 s, Stackd counts the runs a worker of the pool could take (a stack of the pool's space, the environment's labels covered by the pool's, the stack's `tool_version` in the pool's `tools`), subtracts the pool's idle workers and the launches already under way, and asks the pool's launcher for the rest — up to `max_launches` at once — with a `POST {wakeup_url}/launches/{id}` carrying the pool's wake-up key, re-sent every 30 s until the launcher reports the task started. A launch the launcher never acknowledges fails after 5 min (`wakeup_unanswered`), one whose worker never registers after 10 min (`worker_never_registered`). After failed launches the pool **backs off**: no new launch for 1 min after the first failure, doubling with each consecutive one up to 30 min, then one launch at a time until a worker registers — editing the pool's launch settings resets it ([troubleshooting](on-demand-workers.md#troubleshooting)). A run two on-demand pools of its space can both take gets one launch, from the first pool by name. Meanwhile the queue shows such a run as `launching` (with the last wake-up error, if any), or `launch_failed` with the error while the pool is backing off after failed launches, rather than `no_compatible_worker`; the pool's launches list (`GET /api/v1/worker-pools/{id}/launches`) has the detail. The timings are settings: `STACKD_LAUNCH_INTERVAL_SECONDS`, `STACKD_LAUNCH_WAKEUP_RETRY_SECONDS`, `STACKD_LAUNCH_WAKEUP_TIMEOUT_SECONDS`, `STACKD_LAUNCH_REGISTER_TIMEOUT_SECONDS`, `STACKD_LAUNCH_BACKOFF_BASE_SECONDS` (60), `STACKD_LAUNCH_BACKOFF_MAX_SECONDS` (1800); one-shot worker rows are deleted after `STACKD_LAUNCH_WORKER_RETENTION_SECONDS` (24 h) offline.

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
