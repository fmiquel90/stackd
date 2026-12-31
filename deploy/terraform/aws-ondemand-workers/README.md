# aws-ondemand-workers

OpenTofu/Terraform module that starts **one disposable Stackd worker per job** in your AWS account,
on ECS Fargate or AWS Lambda MicroVMs, when Stackd wakes it up (SPECS §7.6). Stackd holds no AWS right: it only holds the
wake-up URL and key this module outputs. The guide is
[On-demand workers](../../../docs/guide/on-demand-workers.md).

```
Stackd ──POST {wakeup_url}/launches/{id} (x-api-key)──▶ API Gateway ──StartExecution(name = id)──▶ Step Functions
Step Functions ──POST /worker/v1/launches/{id}/token (Bearer pool token)──▶ Stackd → single-use stkl_ token
Step Functions ──ecs:runTask (FARGATE, no .sync, token as a container override)──▶ worker task
Step Functions ──POST /worker/v1/launches/{id}/status {launched, task ARN} | {failed, error}──▶ Stackd
worker task: registers with the token, claims one job, runs it, deregisters, exits
```

With `compute = "lambda_microvm"`, the third step is `lambda:RunMicrovm` and the worker a MicroVM: see
[Lambda MicroVMs](#lambda-microvms).

## What it creates

| Piece | Resources |
|---|---|
| Wake-up API | REST API Gateway (regional): `POST /launches/{launch_id}` → `states:StartExecution` (service integration, no Lambda); `GET /probe` → MOCK 200. Both require the API key; usage plan + stage throttling |
| Launch workflow | Step Functions **Standard** state machine (JSONata), its role and log group (ERROR level, no execution data) |
| Pool token | EventBridge connection (`API_KEY` auth, header `Authorization: Bearer <pool token>`), stored by EventBridge in Secrets Manager. Used by the workflow's HTTP tasks only — never given to a task |
| Workers (Fargate) | ECS cluster, Fargate task definition (`initProcessEnabled`, `stopTimeout` 120, **no task role**), execution role (image pull + logs only), log group, an egress-only security group unless you pass your own |
| Workers (Lambda MicroVMs) | the MicroVMs' execution role (its logs, terminating itself), log group. The image comes from [aws-microvm-worker-image](../aws-microvm-worker-image/README.md) |

## Usage

```hcl
module "stackd_workers" {
  source = "git::https://github.com/fmiquel90/stackd.git//deploy/terraform/aws-ondemand-workers?ref=<tag>"

  stackd_api_url = "https://stackd.example.com"
  pool_token     = var.stackd_pool_token # the on-demand pool's token
  image          = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-fargate@sha256:<digest>"
  subnet_ids     = ["subnet-0123456789abcdef0"] # private subnets with a NAT gateway

  worker_labels = { tier = "prod" }
}

output "wakeup_url" {
  value = module.stackd_workers.wakeup_url
}

output "wakeup_api_key" {
  value     = module.stackd_workers.wakeup_api_key
  sensitive = true
}
```

Then set the pool to `on_demand` in Stackd with `wakeup_url`, the key (`tofu output -raw
wakeup_api_key`) and `tools` = the image's OpenTofu version exactly (`{"opentofu": ["1.12.2"]}`).

The image is `deploy/images/worker-fargate.Dockerfile` (agent + OpenTofu, isolated runner), pushed
to a registry the task can pull from (ECR in the same account needs no extra setting), pinned by
digest. Build it for `cpu_architecture`.

## Inputs

| Name | Default | Description |
|---|---|---|
| `stackd_api_url` | — | Stackd base URL, `https://` only (Step Functions HTTP tasks call HTTPS endpoints only) |
| `pool_token` | — | the on-demand pool's token (sensitive) |
| `compute` | `"fargate"` | or `"lambda_microvm"` |
| `image` | — (Fargate) | worker image, `<repository>@sha256:<digest>` (a tag is refused) |
| `subnet_ids` | — (Fargate) | task subnets; egress to Stackd, git hosts, provider registries, cloud APIs |
| `microvm` | — (Lambda MicroVMs) | `{image_arn, image_version, egress_connector_arn?}`: the output of `aws-microvm-worker-image`, plus a VPC network connector if the workers must leave through your VPC |
| `name` | `"stackd-ondemand"` | resource name prefix; worker names are `<name>-<launch id>` |
| `cpu` / `memory` | `1024` / `2048` | Fargate: a valid combination |
| `cpu_architecture` | `"X86_64"` | Fargate: or `"ARM64"` |
| `ephemeral_storage_gib` | `null` (20 GiB) | Fargate: 21–200 |
| `security_group_ids` | `[]` | Fargate; empty: an egress-only group is created |
| `assign_public_ip` | `false` | Fargate: `true` in a public subnet without NAT |
| `worker_labels` | `{}` | `STACKD_WORKER_LABELS` of the workers |
| `one_shot_idle_seconds` | `120` | how long a worker waits for its job |
| `extra_environment` | `{}` | other agent settings (`STACKD_HOOK_TIMEOUT_SECONDS`, …); module-managed settings and tokens refused |
| `launch_timeout_seconds` | `300` | bound of one workflow execution (not of the worker) |
| `api_throttle_rate_limit` / `api_throttle_burst_limit` | `10` / `20` | wake-up API throttling |
| `log_retention_days` | `30` | both log groups |
| `container_insights` | `false` | ECS Container Insights |
| `tags` | `{}` | added to every resource, propagated to the tasks |

## Outputs

`wakeup_url` (no trailing slash), `wakeup_api_key` (sensitive), `state_machine_arn`, `cluster_arn`,
`task_definition_arn`, `security_group_ids` (null, null and empty on Lambda MicroVMs),
`worker_log_group_name`, `launcher_log_group_name`.

## Behaviour

- **Idempotent wake-ups.** The execution is named after the launch id, its input is
  `{"launch_id": "<id>"}`. Stackd re-sends a wake-up every 30 s while the launch is `pending`: for
  a running execution StartExecution is idempotent; for a finished one it returns
  `ExecutionAlreadyExists`, which the API answers **200** (already handled). A launch id that is not
  a UUID is refused (400) and starts nothing. The caller's body is never passed to Step Functions.
- **RunTask without `.sync`.** The agent bounds its own lifetime (one job, or
  `one_shot_idle_seconds` without one), so an execution lasts seconds; nothing in this module can
  stop a running job. The launch is reported `launched` with the task ARN right after RunTask. If
  the worker registers first, Stackd answers that report 409 and the workflow ends successfully.
- **Failures.** A failed token request or RunTask — including a RunTask that returns `Failures`
  and no task — is reported `failed` with the error (cut to 1,000 characters). HTTP 429/5xx and
  EventBridge internal errors are retried with backoff. If the `launched` report itself fails, the
  task is left running and the launch is not reported failed: Stackd accepts its registration from
  `pending` too, and times the launch out otherwise.
- **On-demand Fargate only** (`LaunchType = FARGATE`), never Fargate Spot: a Spot reclaim gives two
  minutes' notice, an apply needs its whole window.

## Lambda MicroVMs

> **Not yet run on a real AWS account** (PLAN #85).

- **RunMicrovm** is called with the launch id as client token, no ingress, internet egress (or your
  connector), the maximum duration (8 hours) and **no idle policy**: it watches inbound traffic only
  and would suspend a worker during its job.
- **The worker ends its MicroVM itself.** Lambda does not say that a MicroVM stops with its main
  process, so the image's supervisor (`worker/agent/microvm.py`) calls `TerminateMicrovm` once the
  agent has exited. If that fails for two minutes, it logs `microvm.terminate_error` and the MicroVM
  is billed until the 8 hours are up: alert on it.
- **Its role is readable by the jobs.** Unlike a Fargate task's execution role, the MicroVM's
  credentials are on its metadata endpoint, which the jobs' commands (repository code) can reach. They
  only allow writing to the worker log group and terminating a MicroVM of this image whose id is
  known. Never add a right to that role.

## Security notes

- **No task role** (Fargate). The isolated runner's commands (tofu, hooks — repository code) share the task's
  network namespace, so they could read a task role's credentials from the metadata endpoint. The
  jobs' cloud credentials come from Stackd's OIDC issuer (SPECS §10): give your roles a trust policy
  on Stackd's issuer, not on this task.
- **The pool token** lives in the EventBridge connection's Secrets Manager secret and in this
  module's **state** (it is an input). Protect the state like the secret it holds. Only the
  launcher's role may read the secret.
- **The registration token is visible for its short life.** The single-use `stkl_` token appears in
  the Step Functions execution history (GetToken's result, RunTask's or RunMicrovm's parameters) and
  in the task's container overrides (`ecs:DescribeTasks`). Logs never carry it (ERROR level, no execution data).
  It is consumed by the worker's registration within seconds, expires after 10 minutes, and is
  cleared by Stackd when the launch fails. Restrict `states:GetExecutionHistory` and
  `ecs:DescribeTasks` on these resources to the people who operate them.
- **SIGTERM drain is cut at 120 s.** `stopTimeout` is Fargate's maximum; a manual `StopTask` during
  an apply gives the agent 120 s before SIGKILL, far less than the apply window.

## Tests

```bash
tofu fmt -check -recursive
tofu init -backend=false
tofu validate
tofu test   # mocked AWS provider, no account needed
```

The same commands work with `terraform`; CI runs both.

`tofu test` checks the validations (compute, image digest, URL, reserved settings) and the
invariants above: no `.sync` and no `FARGATE_SPOT` in the workflow, no task role,
`initProcessEnabled`, API key on both methods, no pass-through body, the pool token absent from the
task and the workflow definition. It does not exercise AWS itself.
