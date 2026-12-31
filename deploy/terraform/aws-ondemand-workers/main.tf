# On-demand Stackd workers in this AWS account (SPECS §7.6, docs/guide/on-demand-workers.md):
#
#   Stackd ──POST /launches/{id} (x-api-key)──▶ API Gateway ──StartExecution(name = id)──▶ Step Functions
#   Step Functions ──POST /worker/v1/launches/{id}/token (pool token, EventBridge connection)──▶ Stackd
#   Step Functions ──ecs:runTask (no .sync)──▶ Fargate task: one-shot agent, one job, exit
#             (or ──lambda:RunMicrovm──▶ Lambda MicroVM: same agent, one job, terminates itself)
#   Step Functions ──POST /worker/v1/launches/{id}/status launched|failed──▶ Stackd
#
# Stackd holds no AWS right: it only holds the wake-up URL and key. The pool token stays here.

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "aws_region" "current" {}

data "aws_subnet" "first" {
  count = local.fargate ? 1 : 0

  id = try(var.subnet_ids[0], "")

  lifecycle {
    precondition {
      condition     = length(var.subnet_ids) > 0
      error_message = "compute = \"fargate\" needs subnet_ids."
    }
  }
}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  region     = data.aws_region.current.region

  fargate = var.compute == "fargate"

  api_url = trimsuffix(var.stackd_api_url, "/")

  # The agent's settings, whatever runs it. The launch token, launch id and worker name come with
  # each launch.
  worker_environment = merge(var.extra_environment, {
    STACKD_API_URL               = local.api_url
    STACKD_RUNNER                = "isolated"
    STACKD_ONE_SHOT              = "true"
    STACKD_ONE_SHOT_IDLE_SECONDS = tostring(var.one_shot_idle_seconds)
    STACKD_WORKER_LABELS         = join(",", [for lk, lv in var.worker_labels : "${lk}=${lv}"])
  })

  container_name     = "agent"
  state_machine_name = "${var.name}-launcher"
  # Built rather than read from the resource: the launcher's role and API Gateway's role name it,
  # and the state machine needs its role first.
  state_machine_arn = "arn:${local.partition}:states:${local.region}:${local.account_id}:stateMachine:${local.state_machine_name}"

  security_group_ids = length(var.security_group_ids) > 0 ? var.security_group_ids : aws_security_group.worker[*].id
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = local.fargate ? "/ecs/${var.name}-worker" : "/aws/lambda-microvms/${var.name}-worker"
  retention_in_days = var.log_retention_days

  tags = var.tags
}
