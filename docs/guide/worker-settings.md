# Worker settings & runners

Every setting of a worker, the three ways it can run its commands, and the provider cache. To create a
pool and start a worker, see [Workers & scaling](workers-and-scaling.md).

## Worker settings

| Variable | Default | What it does |
|---|---|---|
| `STACKD_API_URL` | `http://api:8000` | where the worker reaches the API |
| `STACKD_RUNNER` | `local` | `local`, `docker` or `isolated`, see [Runners](#runners); any other value refuses to start |
| `STACKD_POOL_TOKEN` / `STACKD_POOL_TOKEN_FILE` | — | the pool token, or a file holding it |
| `STACKD_WORKER_NAME` | the host name | the worker's name in the UI |
| `STACKD_WORKER_LABELS` | — | the worker's labels, comma-separated `key=value` (`tier=prod,region=eu-west-3`); added to its pool's, see [labels](workers-and-scaling.md#dedicate-a-pool-with-labels). A malformed value refuses to start |
| `STACKD_MAX_CONCURRENT_JOBS` | `1` | jobs run at once, always on different environments (always `1` on a one-shot worker) |
| `STACKD_CANCEL_GRACE_SECONDS` | `120` | after a stop request interrupts the tool (SIGINT), how long it gets to stop by itself before it is killed |
| `STACKD_DRAIN_TIMEOUT_SECONDS` | `1200` | when the worker is stopped, how long its running jobs get to finish before they are stopped, see [Stopping a worker](worker-lifecycle.md#stopping-a-worker) |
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

## One-shot workers

An on-demand pool's launcher (in your cloud account) starts one disposable worker per job (an ECS Fargate task or a Lambda MicroVM) with `STACKD_ONE_SHOT=true` and a `STACKD_LAUNCH_TOKEN` it got for that launch — see [On-demand workers](on-demand-workers.md) for the AWS launcher and its image. Such a worker:

1. registers once with the launch token, which is then spent. A refused registration (the token was already used, has expired, or the runner is not allowed) ends it at once with a non-zero exit; an unreachable API is retried for up to `STACKD_ONE_SHOT_IDLE_SECONDS`;
2. waits for **one** job, up to `STACKD_ONE_SHOT_IDLE_SECONDS` — none came: it deregisters and exits `0`;
3. runs that job, lets it report, deregisters (its launch is then `done`) and exits `0`, whatever the job's outcome. It never takes a second job, and never registers again.

Stopping it during its job drains as any worker (see [Stopping a worker](worker-lifecycle.md#stopping-a-worker)). Its log events are `agent.one_shot_*`.

## Runners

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

## Provider plugin cache

Without a cache, every job's `init` downloads every provider it uses (hundreds of MB for a big stack). Set `STACKD_PLUGIN_CACHE_DIR` to a directory of the worker's host to share them between its jobs (every runner):

- tofu's cache is its `providers/` subdirectory, created on first use. Keep the directory **outside** `STACKD_WORKSPACE_ROOT`, and, when the agent runs in a container, mount it at the **same path** on the host and in the agent's container (the job containers mount it by host path), e.g. `/var/lib/stackd/plugin-cache` (see `deploy/production/worker.compose.yml`).
- Only `init` writes it — the one command that installs providers and runs no repo code. Every other tofu command and platform hook gets it read-only; repo hooks don't see it (on the `isolated` runner, they can read it).
- tofu always checks a cached provider against a checksum before it uses it. `TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE`, which would skip that, is never passed to `init`.
- **With a committed lock file** (`.terraform.lock.hcl`), the versions and checksums are yours.
- **Without one**, the worker supplies the versions it resolved in the last 24 hours, with checksums it asked the registry for. So a new provider version can take up to a day to be used, and two workers can use different versions meanwhile. Commit a lock file where that matters. Pull requests use these versions but never add any. A stack that sets `TF_CLI_*` variables or has a `terraform.d` directory downloads its providers as before.
- Terraform's cache is not safe for concurrent installs: the jobs' `init`s take turns (a lock file next to the cache), so with `STACKD_MAX_CONCURRENT_JOBS` > 1 an `init` may wait for another. Workers on one host may share the directory; workers on different hosts must not (no network filesystem).

!!! warning "Fargate"
    The `docker` runner launches containers; **AWS Fargate does not allow this**. A worker on Fargate uses the `isolated` runner, which a production API accepts only from a [one-shot worker](#one-shot-workers) — which is what an [on-demand pool](on-demand-workers.md) launches.

## See also

- [Workers & scaling](workers-and-scaling.md) · [When a worker stops, or is lost](worker-lifecycle.md)
- [Choosing how workers run](choosing-workers.md) · [Installing in production](installing.md)
