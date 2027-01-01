# Architecture

> The 10-minute tour of how Stackd works inside. [`SPECS.md`](SPECS.md) is the exhaustive technical
> truth; [`CONCEPTS.md`](CONCEPTS.md) explains each concept with worked examples.

## 🧭 System

**The API is the single source of truth. Workers have no inbound ports — they only pull.** The
queue is Postgres (`SELECT … FOR UPDATE SKIP LOCKED`), there's no broker, and Terraform talks to the
API's HTTP state backend rather than to S3 directly.

```mermaid
flowchart LR
    Browser["SPA (React)"]
    subgraph api_box["API (FastAPI) — source of truth"]
      API["REST /api/v1 · Worker API /worker/v1<br/>state backend · OIDC issuer · WS hub · scheduler"]
    end
    PG[("PostgreSQL 18<br/>queue · audit · LISTEN/NOTIFY")]
    S3[("S3 / Garage<br/>tfstate · logs · artifacts")]
    Worker["Worker (pull agent)<br/>+ ephemeral runner"]
    Git[("Git repo")]
    STS["Cloud STS<br/>(AssumeRoleWithWebIdentity)"]

    Hooks["Slack · webhooks · GitHub"]
    Secrets[("External secret source<br/>(Proton Pass)")]

    Browser <-->|"REST + WebSocket"| API
    API <--> PG
    API <-->|"states · encrypted saved plans"| S3
    API -->|"ls-remote head poll · check-repo · input discovery"| Git
    API -->|"notifications · PR status/comment"| Hooks
    API -->|"secret references, at claim"| Secrets
    Worker -->|"register · heartbeat · claim · events · logs<br/>saved plan up/down (outbound only)"| API
    Worker -->|"shallow clone @ pinned commit"| Git
    Worker -->|"tofu http backend (TF_HTTP_*)"| API
    Worker -->|"OIDC token"| STS
```

Only the API holds the S3 and database credentials: workers reach states and saved plans through
it. It does S3 I/O with no DB connection or row lock held (a state or plan upload goes to a fresh
key first, then a short transaction re-checks and records it), and an S3 error is never read as a
missing object: a state version whose object S3 cannot serve is a 503 (or a 500 if the object is
gone), never the 404 tofu would read as "no state yet".

**Run logs have two tiers.** The worker streams masked chunks to the API, which keeps them in
Postgres (`run_logs`) and signals them over `LISTEN/NOTIFY` for the live viewer. Once a run has been
terminal for a minute, a scheduler task archives its logs to S3 (`logs/{run_id}/{phase}.log.gz`);
the hot rows are purged 7 days after archiving (`log_hot_retention_days`, a daily task). Reads fall back to the archive
transparently.

## 🔄 Run state machine

Every state change goes through one function, `transition()`: it checks legality, does an atomic
guarded update, writes a `run_event` + (for human/terminal actions) an `audit_event` in the **same
transaction**, emits `LISTEN/NOTIFY`, enqueues any notification (outbound targets, the PR
post-back, the in-app inbox) and advances the run's rollout, if any. `checking` is skipped when
there are no `after_plan` hooks.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> preparing: worker claims
    queued --> canceled
    preparing --> planning
    preparing --> running: command run (import, state rm…)
    running --> finished
    running --> failed
    preparing --> failed
    planning --> checking: has after_plan hooks
    planning --> unconfirmed: diff, no autodeploy
    planning --> confirmed: autodeploy or rollout gate
    planning --> finished: empty diff, or a proposed (PR/drift) plan
    checking --> unconfirmed
    checking --> confirmed
    checking --> finished
    unconfirmed --> confirmed: human confirm (can_apply + 4-eyes + mock/fallback block)
    unconfirmed --> discarded
    unconfirmed --> canceled
    confirmed --> applying: worker claims apply (saved plan)
    confirmed --> canceled
    applying --> finished
    planning --> failed
    checking --> failed
    applying --> failed: incl. stopped mid-apply
    preparing --> canceled: worker stopped (user or closed PR)
    planning --> canceled
    checking --> canceled
    running --> canceled
    finished --> [*]
    failed --> [*]
    discarded --> [*]
    canceled --> [*]
```

**Cancel and stop.** A user (or a rollout's cancel) cancels a `queued`, `unconfirmed` or
`confirmed` run at once, and discards only an `unconfirmed` one; a pull request that closes or
gets a new commit cancels its proposed runs not claimed yet. Stopping a run a worker is *executing* — a user's stop, or such a
pull request's on its proposed runs — is a request, not a transition: the API
records it, audits `run.cancel_requested` and queues a `cancel_job` command for the worker's next
heartbeat; the worker interrupts the tool (SIGINT, SIGKILL after `STACKD_CANCEL_GRACE_SECONDS`) and
reports `job_canceled`. The run then ends `canceled` — or `failed` with `canceled_during_apply` if
the job held apply credentials (an apply, a mutating command), since the infrastructure may be partly
changed: `applying` is never `canceled`. Stopping such a job needs `can_apply`. `unconfirmed` and
`confirmed` have no `→ failed` edge: no worker executes them, so a failure report on them (a late or
duplicate `job_failed`) is refused with 409.

**Worker loss** fails only runs whose job is *executing* on the lost worker (`preparing`,
`planning`, `checking`, `running`, `applying`) — after 120 s, or, for a job holding apply
credentials (`applying`, a mutating command), after the apply budget + grace. A live worker's
heartbeat lists the jobs it runs: an executing run of it left out of 2 heartbeats in a row (a lost
claim response, terminal reports that never got through) is failed `job_not_running` under the
same delays, and so is one whose stop request it answers `running_here: false`. Worker silence is
only counted while the API could hear it (an API restart or a DB outage is discounted), and each
lost run is failed in its own transaction. `unconfirmed` and
`confirmed` runs are never reclaimed: they wait on a human or on the apply claim. Every terminal
transition drops the run's saved plan.

## 🤝 Worker pull protocol

One active run per environment (a partial unique index — the real concurrency guard); different
environments run in parallel. What a human confirms is the plan file the plan job made: the run is
pinned to the commit that plan checked out, and the apply job applies exactly that file.

```mermaid
sequenceDiagram
    participant W as Worker
    participant A as API
    participant S as S3
    participant H as Human
    W->>A: POST /worker/v1/register (pool token)
    loop every 20s
        W->>A: heartbeat (in-flight, job ids) → commands (diagnostics, cancel_job), redelivered until answered
    end
    W->>A: POST /jobs/claim?wait=25 (long-poll)
    A-->>W: plan job: vars + secrets, hooks, state token (plan scope), plan OIDC token
    Note over W: clone the env branch head (or the pinned commit)
    W->>A: phase_started(planning, commit_sha)
    A->>A: pin the run to that commit
    Note over W: hooks · init · plan -out=plan.tfplan (tofu → /state/v1 via TF_HTTP_*)
    W->>A: PUT /jobs/{id}/artifacts/plan.tfplan (before after_plan hooks)
    A->>S: encrypt (AES-256-GCM) → artifacts/{run_id}/plan-<id>.tfplan (before the run's row lock)
    Note over W: after_plan hooks (checking)
    W->>A: phase_finished (summary, checks) + streamed logs
    A->>A: transition() → unconfirmed
    H->>A: POST /runs/{id}/confirm
    A->>A: can_apply + 4-eyes + mock-block → confirmed
    W->>A: claim (the plan's worker first for 60 s, then any compatible worker)
    A-->>W: apply job: pinned commit, state token (rw scope), apply OIDC token, apply budget
    Note over W: clone the pinned commit · init
    W->>A: GET /jobs/{id}/artifacts/plan.tfplan
    A->>S: fetch + decrypt
    A-->>W: plan.tfplan (missing or unreadable → the job fails closed, no re-plan)
    Note over W: before_apply · apply plan.tfplan · output -json · after_apply
    W->>A: phase_finished (outputs, apply-stage checks)
    A->>A: transition() → finished (saved plan deleted), then cascade downstream
```

**Per-job state tokens.** Each claim mints a state token for that job only, with a scope fixed at
mint time: `ro` (a PR or drift plan, a read-only command: read only, no lock), `plan` (a plan job:
read and lock while planning, never write), `rw` (an apply or a mutating command: write; TTL = the
apply budget + grace). A token whose run has ended can no longer write or lock. The worker hands it
to tofu only, as `TF_HTTP_*` environment variables — hooks never see it. A lock records the run whose
token took it, and `transition()` releases it when that run ends (audited `state.lock_released`): a
worker lost mid-plan or mid-apply never strands the environment's lock. The worker reads the
lifetime of this token and of the OIDC token at the claim: every step of the job ends 60 s before
the first expires — except a plan whose OIDC token is there only for the profiles of its space,
which that token does not cut —, and an apply that would start with too little left is not started at all
(SPECS §7.4). A state that tofu could not write back (`errored.tfstate`) is uploaded and kept
encrypted (SPECS §7.3).

**Repo credential.** The stack's token or SSH deploy key rides in the claim (`repo_credentials`).
The worker uses it for the clone and for `init`, which downloads the modules — private ones hosted
next to the repo included: the deploy key as a `0600` file outside the checkout named by
`GIT_SSH_COMMAND`, present only while git or `init` runs; the token as `url.<authed>.insteadOf` git
config in `init`'s environment, scoped to the repo's host and written nowhere. No hook, platform or
repo, gets either (SPECS §8.3). A stack that uses the **GitHub App** of its account stores nothing: the
API mints a read-only token for the job, limited to the stack's repositories and dead within the hour,
and hands it as a token (SPECS §18.2).

**State observed on unmanaged backends.** On a `managed_state: false` environment, a job of
reviewed code (tracked/destroy/drift plan, apply, mutating command) is handed `observe_state`: after
`init` the worker runs `state pull` into memory and reports the state's `serial` and `lineage` only
(`state_observed`), and again after the apply / command as the new baseline. The API flags the
environment when a check differs from the last pair it saw — a write made outside Stackd (SPECS
§19.7). Best effort: never fails nor moves the run.

**Hooks and checks.** Platform hooks run first, then the repo's `.stackd.yml` hooks; a repo hook gets
no secret (an allowlisted env, a masked `plan.json`, no tfvars, token file or AWS config file on disk). Every check
result, with the stage it ran at and its origin (`source` repo/platform, the platform hook's id and scope), is kept on the run (`check_results`); a `warn`/`fail` also keeps the masked tail of what the hook printed (`output`, ≤ 20 lines / 2 KiB). A failing `fail` check stops
the job at its stage; a failing `after_apply` check fails the run after the infrastructure changed:
its outputs are recorded, nothing cascades. At the apply stages, repo hooks run only on a tier with
`repo_hooks_at_apply` (off by default); otherwise each is skipped with a `warn` check.

**Apply affinity.** A confirmed run is reserved for the worker that planned it for 60 s, then any
compatible worker takes it — at once if that worker is offline (a clean exit deregisters it). Nothing is carried over in the workspace: the apply always starts from a
fresh clone of the pinned commit and the saved plan from the API.

**Clone and provider downloads.** A pinned commit is fetched alone (`git init` + one shallow fetch
of that SHA, no clone of the default branch first); each git command has a time budget and is
interrupted by a stop request. Providers are downloaded by every `init`, unless the worker has a
plugin cache (`STACKD_PLUGIN_CACHE_DIR`): then `init` — alone, one at a time on the host — fills
it, and the other commands read it (SPECS §7.4).

## 🧬 Dependencies, mocks & cascade

At claim the API resolves each referenced input as **real upstream output › mock › explicit
error**. A run that consumed a mock is flagged `used_mocks` and can't be applied unless the env opts
in. When a tracked apply finishes, downstream environments cascade (as each edge's `trigger_policy`
allows) — protections are never bypassed. An apply replaces the captured outputs: an output removed
from the code, or every output of a destroyed environment, is no longer passed on.

A dependency may link two spaces, when its creator is a writer in both.

```mermaid
flowchart TD
    subgraph net["network/prod (upstream)"]
      NO["output: network_name"]
    end
    subgraph app["app/prod (downstream)"]
      direction TB
      R{"resolve input<br/>network_name"}
      R -->|"real output exists"| Real["use real value"]
      R -->|"no output, mock set"| Mock["use mock → used_mocks=true<br/>apply blocked (allow_mock_apply=false)"]
      R -->|"no output, no mock"| Err["run fails: missing_upstream_output"]
    end
    NO -.->|"captured on apply"| R
    NetApply["network/prod apply finishes"] -->|"cascade (tracked)"| AppRun["new app/prod run"]
    AppRun --> R
```

## 🔔 Notifications — transactional outbox

`transition()` enqueues a row in `notification_outbox` in the same transaction (no I/O in the
request path). A dispatcher loop of its own (never part of the scheduler tick, so slow receivers
can't delay worker-lost detection) drains the due rows under an advisory lock with `FOR UPDATE SKIP
LOCKED`, so a rolled-back transition never notifies and two API replicas never double-send. No DB
transaction is held during the HTTP calls, which run a few at a time, each time-bounded. A failed
target is retried alone (the row records the targets already delivered) with exponential backoff
and jitter, honouring `Retry-After`, for about an hour before the row is dead-lettered and logged
at error level.

```mermaid
flowchart LR
    T["transition() → unconfirmed / finished / failed"] -->|"same txn"| OB[("notification_outbox")]
    SCH["dispatcher loop<br/>(advisory lock + SKIP LOCKED)"] -->|"drain due, unsent"| OB
    SCH -->|"match stack/env targets on_states,<br/>minus those already delivered"| DNS["resolve host once<br/>every IP must be public"]
    DNS -->|"https POST to the vetted IP<br/>(no env proxy, no redirect)"| POST["Slack / webhook"]
    POST -->|"all ok → sent_at"| OB
    POST -->|"fail → record delivered targets,<br/>retry after backoff / Retry-After"| OB
```

The POST dials the address the SSRF check vetted, with Host, SNI and certificate checks on the
original hostname, so DNS rebinding can't redirect it to an internal host. It deliberately ignores
`HTTPS_PROXY` and other env proxies (a proxy would resolve the name again): an API whose only egress
is a proxy cannot deliver notifications. The PR status/comment post-back (`vcs_outbox`) follows the
same outbox pattern: a row names a commit to report on, and one post answers for all of its runs.

## 🗂️ Variable resolution

**Variables resolve in layers, with provenance** — the most specific layer wins, and the UI shows
*where* each value came from. Only variable sets of the environment's own space apply:

```mermaid
flowchart LR
    S1["sets by rule<br/>(auto_attach · label selector)"] --> R
    S0["tier-attached sets"] --> R
    S2["stack-attached sets"] --> R
    S3["env-attached sets"] --> R
    ST["stack variables"] --> R
    EN["env variables"] --> R
    R{{"resolve<br/>(most specific wins)"}} --> OUT["value + provenance badge"]
```

Upstream outputs and mocks (`dependency:`, `mock`) and external secret references are merged in at
claim time.

## 📈 Scaling

Workers are stateless pull agents, so **scaling out = running more of them** (e.g. bumping an ECS
service `desiredCount`). Postgres serializes claims with two guards (`FOR NO KEY UPDATE … SKIP LOCKED` +
the `one_active_run_per_env` unique index). What's worth knowing:

- 🔌 **Idle workers cost no database connection** — the claim long-poll ends its transaction before
  each 2 s wait, so the API's pool is sized for requests in flight, not for workers
  ([sizing](guide/workers-and-scaling.md#database-connections)).
- 🧯 **One bad run never blocks the queue** — a job that cannot be built for a transient reason
  (KMS, the database) is set aside for a backoff (`claimable_after`); any other build failure fails
  the run closed.

- 🧩 **The unit of parallelism is the environment, not the worker** — one active run per env, but
  different envs run concurrently. Throughput ≈ `min(workers, envs with queued work)`.
- 🗂️ **A pool serves its space** — its workers only claim runs of stacks in the pool's space, so each
  space needs its own workers ([one pool per space](guide/workers-and-scaling.md#one-pool-per-space)).
- 🏷️ **Labels segment the pools of a space** — a worker only claims runs whose env labels are a
  subset of its own (and whose stack's tool version it can run), so you can dedicate (and scale) a
  prod pool independently.
- ♻️ **Workers are interchangeable & disposable** — apply affinity prefers the worker that planned
  for 60 s, but the apply never depends on it (pinned commit + saved plan from the API). Losing a
  worker only fails the runs *executing* on it (`worker_lost`); runs waiting for a human or for the
  apply claim survive.
- 🔁 **Each worker runs `STACKD_MAX_CONCURRENT_JOBS` jobs at once** (default 1), always on
  different environments.
- 🗓️ **The scheduler runs in every API replica**, each task under its own advisory lock (held on a
  dedicated connection), so a task runs once per tick across replicas. Each task runs under a
  time budget and its own error handling: one failing or hanging task is logged and counted, never
  skips the others. The outbound work runs outside the tick — the notification and VCS outboxes and
  the on-demand launches (their wake-ups sent outside the task's lock; each launch change signalled
  on its pool's `LISTEN/NOTIFY` channel, which the Workers and queue pages follow; one pool per run,
  and a pool whose launches keep failing backs off exponentially, SPECS §7.6) in loops of their own, the
  git head poll (at most 8 `ls-remote` at a time) and the daily retention
  purge as separate tasks — so slow receivers or repos never delay worker-loss detection.
- 📊 **No built-in autoscaler**, but `/api/v1/health` and `/api/v1/queue` expose the signals an
  external one (ECS target-tracking, KEDA) can drive; `/metrics` serves Prometheus gauges. On Fargate, mind the
  runner execution model (no DinD): there, the `isolated` runner runs each command as a fresh
  unprivileged uid instead of a container (SPECS §7.4) — accepted in production on one-shot
  workers only, one disposable task per job (SPECS §7.6).
