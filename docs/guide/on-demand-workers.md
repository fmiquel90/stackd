# On-demand workers (AWS Fargate, Lambda MicroVMs)

An **on-demand pool** has no long-lived workers: when a run needs one, Stackd wakes up a launcher
in **your** AWS account, which starts **one disposable worker per job** on ECS Fargate or as an
[AWS Lambda MicroVM](#lambda-microvms). The worker registers, runs that one job, deregisters and
exits; the task is thrown away. Nothing runs (and
nothing is billed for compute) while no run waits.

Stackd holds **no AWS right**: it only knows the launcher's URL and a wake-up key, which can do
nothing but start a launch. The pool token stays in your account. The jobs' cloud credentials come
from Stackd's OIDC issuer, as for any worker ([Cloud credentials](cloud-credentials.md)).

The launcher is the OpenTofu/Terraform module `deploy/terraform/aws-ondemand-workers`, and the
worker the image `deploy/images/worker-fargate.Dockerfile`. This page describes Fargate, the default;
[Lambda MicroVMs](#lambda-microvms) lists what differs. [Choosing how workers
run](choosing-workers.md) compares both with permanent workers.

## How a launch works

```mermaid
sequenceDiagram
    participant S as Stackd
    participant G as API Gateway
    participant F as Step Functions
    participant T as Fargate task
    S->>G: POST /launches/{id} (x-api-key)
    G->>F: StartExecution(name = launch id)
    F->>S: POST /worker/v1/launches/{id}/token (pool token)
    S-->>F: single-use registration token (stkl_…)
    F->>T: ecs:RunTask, token as a container override
    F->>S: POST /worker/v1/launches/{id}/status launched + task ARN
    T->>S: POST /worker/v1/register (registration token, consumed)
    T->>S: claim one job, run it, report
    T->>S: POST /worker/v1/deregister → launch done
    Note over T: the task exits
```

1. A run is claimable, the environment's labels and the stack's tool version match an on-demand
   pool of the stack's space, and no idle worker of that pool can take it: Stackd creates a
   **launch** (`pending`) and sends the wake-up. Nothing secret travels in it.
2. API Gateway starts a Step Functions execution **named after the launch** — re-sending the same
   wake-up (Stackd does every 30 s while the launch is `pending`) never starts a second one.
3. The workflow exchanges the pool token for a single-use registration token, starts the task with
   it, and reports the task ARN (`launched`) — or the error (`failed`). It ends within seconds: it
   does not wait for the task, so nothing in it can stop a running apply.
4. The worker ([one-shot mode](workers-and-scaling.md#one-shot-workers), `isolated` runner)
   registers with the token, runs one job — the one that woke it up or any other compatible job of
   the pool — deregisters and exits. With no job within 120 s it exits anyway.

Stackd fails a launch still `pending` after 5 minutes (`wakeup_unanswered`) or `launched` but never
registered after 10 minutes (`worker_never_registered`). The pool's recent launches are listed in
Stackd (`GET /api/v1/worker-pools/{id}/launches`, the pool's **Launches** on the Workers page, kept
live over the WebSocket): `error` is why a launch failed, `last_wakeup_error` what the last wake-up
got back (`HTTP 403`, `timeout`…) — the cause a `wakeup_unanswered` failure reports. A pool whose
launches keep failing backs off rather than calling its launcher forever (see
[Troubleshooting](#troubleshooting)).

When two on-demand pools of a space can both take a run (their labels and tools overlap), only one
launches a worker for it: the first by name. The other takes the run over only if that launch fails.

## Set it up

### 1. Create the pool

Create the pool as `manual` first: the module needs its token, and the pool needs the module's URL
and key before it can be `on_demand`. A pool serves the runs of its space only: add `space_id` to the
request for another space than `default`
([One pool per space](workers-and-scaling.md#one-pool-per-space)).

```bash
AUTH="Authorization: Bearer $TOKEN"
curl -s -X POST https://stackd.example.com/api/v1/worker-pools \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name": "fargate", "labels": {"runner": "fargate"}}' | jq '{id, token}'
```

The token is shown once. Keep the pool's `id`.

### 2. Build and push the worker image

The image carries the agent and **one tool version**, verified at build time (signature, then
checksum): OpenTofu by default, or Terraform with `--build-arg TOOL=terraform --build-arg
TERRAFORM_VERSION=1.14.9` (BUSL-licensed: your choice to make). Build it for the CPU architecture you will run, push it to a registry the task can pull
from (ECR in the same account needs nothing more), and note its **digest**:

```bash
docker buildx build -f deploy/images/worker-fargate.Dockerfile \
  --build-arg OPENTOFU_VERSION=1.12.2 \
  --platform linux/amd64 -t 123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-fargate:1.12.2 \
  --push .
```

See `deploy/images/README.md` for what the image contains.

### 3. Apply the module

```hcl
module "stackd_workers" {
  source = "git::https://github.com/fmiquel90/stackd.git//deploy/terraform/aws-ondemand-workers?ref=<tag>"

  stackd_api_url = "https://stackd.example.com"
  pool_token     = var.stackd_pool_token
  image          = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-fargate@sha256:<digest>"
  subnet_ids     = ["subnet-0123456789abcdef0"]
}
```

- `stackd_api_url` must be **https** and reachable from the internet (Step Functions calls it) and
  from the subnets (the workers call it).
- The subnets need egress to Stackd, your git host, the provider registries and whatever your
  stacks manage: private subnets with a NAT gateway, or public subnets with `assign_public_ip =
  true`. Without `security_group_ids`, the module creates an egress-only group.
- `cpu`/`memory` (default 1 vCPU / 2 GiB) and `ephemeral_storage_gib` size each job's task.
- The pool token is stored in an EventBridge connection (a Secrets Manager secret) **and in the
  module's state**: protect the state.

Every input is listed in the module's `README.md`.

### 4. Switch the pool to on-demand

```bash
WAKEUP_URL=$(tofu output -raw wakeup_url)
WAKEUP_KEY=$(tofu output -raw wakeup_api_key)
curl -s -X PATCH https://stackd.example.com/api/v1/worker-pools/$POOL_ID \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d "{\"launch_mode\": \"on_demand\", \"wakeup_url\": \"$WAKEUP_URL\",
       \"wakeup_api_key\": \"$WAKEUP_KEY\", \"max_launches\": 5,
       \"tools\": {\"opentofu\": [\"1.12.2\"]}}"
```

- `tools` must be **exactly** the tool and version baked into the image (`{"terraform":
  ["1.14.9"]}` for a Terraform one): the launch is decided
  before the worker registers, from this declaration alone. A stack whose `tool_version` the image
  does not have would get a worker that cannot run it.
- `max_launches` caps the workers of the pool starting or running at once.
- The key is write-only: Stackd stores it encrypted and never returns it.
- A production Stackd (`STACKD_ENV=production`) takes an https `wakeup_url` on a public host only.
- An on-demand pool needs the URL, the key and `tools`: a request that leaves one out is refused
  (422) with one `errors[]` entry per missing field (`"loc": ["body", "tools"]`…).

### 5. Probe the launcher

```bash
curl -s -X POST https://stackd.example.com/api/v1/worker-pools/$POOL_ID/wakeup-probe -H "$AUTH"
# → {"ok": true, "status": 200, "error": null}
```

The probe calls `GET {wakeup_url}/probe` with the key: a mock in API Gateway that checks the key and
starts nothing. A `403` means a wrong key.

### 6. Route runs to the pool

In the pool's space, give the environments that should run on Fargate labels the pool satisfies (here
`runner: fargate`, see [labels](workers-and-scaling.md#dedicate-a-pool-with-labels)). Their next run
wakes a worker up.

### 7. Cloud credentials for the jobs

The worker task has **no IAM role**: the commands of a job (tofu, hooks — repository code) share
the task's network, and could otherwise read the task's credentials from the metadata endpoint.
Give your environments a cloud integration whose roles trust Stackd's OIDC issuer, exactly as for
any other worker: [Cloud credentials](cloud-credentials.md).

## Lambda MicroVMs

!!! warning "Not yet run on a real AWS account"
    The modules are tested with mocked providers, and the images against a local stand-in for the
    MicroVM hooks. Try it on a test pool first.

A MicroVM is a small virtual machine restored from a snapshot in which the worker is already running.
The launch flow is the same, with `lambda:RunMicrovm` in place of `ecs:RunTask`.

| | Fargate | Lambda MicroVMs |
|---|---|---|
| Start | pulls the image: tens of seconds to a minute or two | restores a snapshot: seconds, according to AWS |
| Isolation between jobs | one task per job | one virtual machine per job |
| Size | 0.25–16 vCPU, fixed | 0.25–4 vCPU baseline (0.5–8 GiB), bursting to 4 times |
| Longest job | none | **8 hours**, set by AWS |
| Network | your subnets, or a public IP | managed internet egress, or a VPC network connector; no inbound |
| Upkeep | none | rebuild the image when AWS retires its base image (about every 90 days at worst) |
| Role readable by the jobs | none | logs, and terminating a MicroVM of the same image |
| Price per vCPU-hour | lower | higher: compare on AWS's pricing pages for your region |

Choose MicroVMs when the wait before short plans matters; keep Fargate for long applies, large jobs or
the lowest cost per hour. Both can serve one Stackd: one pool, and one launcher, each.

To set it up, follow the steps above with these differences:

1. **Step 2 — the image** is built with `--target microvm`, for `linux/arm64` by default, and pushed to
   ECR in the same account and region:

    ```bash
    # OpenTofu
    docker buildx build -f deploy/images/worker-fargate.Dockerfile --target microvm \
      --build-arg OPENTOFU_VERSION=1.12.2 \
      --platform linux/arm64 -t $ECR/stackd/worker-microvm:opentofu-1.12.2 --push .

    # Terraform 1.14 (BUSL-licensed)
    docker buildx build -f deploy/images/worker-fargate.Dockerfile --target microvm \
      --build-arg TOOL=terraform --build-arg TERRAFORM_VERSION=1.14.9 \
      --platform linux/arm64 -t $ECR/stackd/worker-microvm:terraform-1.14.9 --push .
    ```

2. **Step 3 — two modules**: one builds the MicroVM image from it, the other is the launcher. The first
   needs the `hashicorp/awscc` provider besides `hashicorp/aws`, both configured for the same region.

    ```hcl
    module "worker_terraform" {
      source = "git::https://github.com/fmiquel90/stackd.git//deploy/terraform/aws-microvm-worker-image?ref=<tag>"

      name  = "stackd-worker-terraform"
      image = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-microvm@sha256:<digest>"
    }

    module "stackd_workers_terraform" {
      source = "git::https://github.com/fmiquel90/stackd.git//deploy/terraform/aws-ondemand-workers?ref=<tag>"

      name           = "stackd-terraform"
      compute        = "lambda_microvm"
      microvm        = module.worker_terraform.microvm
      stackd_api_url = "https://stackd.example.com"
      pool_token     = var.stackd_terraform_pool_token
    }
    ```

3. **Step 4 — the pool's `tools`** name that image's tool: `{"terraform": ["1.14.9"]}`. For OpenTofu
   **and** Terraform, set up two pools, each with its image and its launcher.

A MicroVM that could not terminate itself logs `microvm.terminate_error` in the worker log group and
is billed until its 8 hours are up: alert on it.

## Troubleshooting

**The queue shows `launch_failed`.** The pool's launches are failing and the pool is **backing
off**: after a failed launch, Stackd starts no new one for 1 minute, then doubles the wait with each
consecutive failure (2, 4, 8, 16 minutes, then every 30 minutes), and launches one worker at a time
until one registers. The queue shows the run as `launch_failed` with the last launch's error while
the pool waits, and `launching` while its one retry is under way. The API logs
`scheduler.launch_backoff` once per failure (pool, failure count, until when, the error). The
waits are `STACKD_LAUNCH_BACKOFF_BASE_SECONDS` (60) and `STACKD_LAUNCH_BACKOFF_MAX_SECONDS` (1800).

Read the error in the queue or the pool's **Launches**:

- `wakeup_unanswered: HTTP 403` — a wrong wake-up key. `HTTP 404`, a timeout or a connection
  error — a wrong `wakeup_url` or a launcher that is down. **Test wake-up** confirms the fix.
- `wakeup_unanswered: no launch reported after N wake-up(s)` — API Gateway accepted the wake-ups
  but the workflow never reported back: look at the Step Functions execution named after the
  launch id (the pool token in the EventBridge connection, the task definition, the subnets).
- `worker_never_registered` — the task started but the worker never registered: its logs in
  CloudWatch (the image, the network path to Stackd, the token's 10-minute life).
- Another error — the one the workflow reported (`ecs:RunTask` refused, no capacity…).

**Fixing the pool's launch settings resets the backoff**: any change saved with **Launch
settings…** (or a `PATCH` of `launch_mode`, `wakeup_url`, the key, `max_launches` or `tools`)
makes the next pass launch for the whole demand at once, without waiting. A worker registering
resets it too.

## Limits

- **Cold start.** A job starts once its task has pulled the image and the agent registered:
  typically tens of seconds to a minute or two on Fargate, more for a large image. Use long-lived
  workers where that matters.
- **No Fargate Spot.** Fargate workers run on on-demand Fargate only: a Spot reclaim gives two minutes'
  notice, an apply needs its whole window.
- **120 s to stop.** Fargate kills a task 120 s after a `StopTask` (its maximum `stopTimeout`), far
  less than the agent's drain allows an apply. Nothing in this design stops a task during its job;
  don't stop one by hand during an apply.
- **The registration token is visible for its short life** in the Step Functions execution history
  and in the task's container overrides (`ecs:DescribeTasks`). It is never written to logs, the
  worker consumes it within seconds, it expires after 10 minutes, and a failed launch's token is
  revoked. Restrict who may read the execution history and describe the tasks in that account.
- **One job per task.** A task never takes a second job, even with the same stack queued again: each
  job pays a cold start.
- **One tool version per image** (and per pool's `tools`). For several versions, run one image
  — one module instance and one pool — per version.

## Cost

You pay AWS, per launch: one Step Functions Standard execution (a handful of state transitions),
one API Gateway request per wake-up, and the Fargate task's vCPU, memory and ephemeral storage for
its lifetime (the job plus the cold start, at most the idle timeout when no job comes), plus
CloudWatch Logs ingestion. The orchestration is negligible next to the Fargate time; between runs,
the only standing cost is the secret holding the pool token and the stored logs. See the AWS
pricing pages of these services for your region.

## See also

- [Choosing how workers run](choosing-workers.md) — the models compared, and how to mix them.
- [Workers & scaling](workers-and-scaling.md) — one-shot workers, the `isolated` runner, labels.
- [Cloud credentials](cloud-credentials.md) — the OIDC roles the jobs use.
- SPECS §7.6 — the launcher protocol.
