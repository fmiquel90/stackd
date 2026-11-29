resource "aws_ecs_cluster" "main" {
  name = var.name

  setting {
    name  = "containerInsights"
    value = var.container_insights ? "enabled" : "disabled"
  }

  tags = var.tags
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/ecs/${var.name}-worker"
  retention_in_days = var.log_retention_days

  tags = var.tags
}

# Pulls the image and ships the logs — nothing else. The jobs' cloud credentials come from Stackd's
# OIDC issuer (SPECS §10), never from the task.
resource "aws_iam_role" "execution" {
  name = "${var.name}-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
      }
    }]
  })

  tags = var.tags
}

resource "aws_iam_role_policy" "execution" {
  name = "pull-and-log"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "PullImage"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken", "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = "*"
      },
      {
        Sid      = "WriteLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.worker.arn}:*"
      },
    ]
  })
}

resource "aws_security_group" "worker" {
  count = length(var.security_group_ids) == 0 ? 1 : 0

  name        = "${var.name}-worker"
  description = "Stackd on-demand workers: egress only"
  vpc_id      = data.aws_subnet.first.vpc_id

  tags = var.tags
}

resource "aws_vpc_security_group_egress_rule" "worker_ipv4" {
  count = length(var.security_group_ids) == 0 ? 1 : 0

  security_group_id = aws_security_group.worker[0].id
  description       = "Stackd, git hosts, provider registries, cloud APIs"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "worker_ipv6" {
  count = length(var.security_group_ids) == 0 ? 1 : 0

  security_group_id = aws_security_group.worker[0].id
  description       = "Stackd, git hosts, provider registries, cloud APIs"
  ip_protocol       = "-1"
  cidr_ipv6         = "::/0"
}

# No task role, on purpose: the isolated runner's commands (tofu, hooks — repo code) share the
# task's network namespace and could read its credentials from the task metadata endpoint.
resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.cpu)
  memory                   = tostring(var.memory)
  execution_role_arn       = aws_iam_role.execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  dynamic "ephemeral_storage" {
    for_each = var.ephemeral_storage_gib == null ? [] : [var.ephemeral_storage_gib]

    content {
      size_in_gib = ephemeral_storage.value
    }
  }

  container_definitions = jsonencode([{
    name      = local.container_name
    image     = var.image
    essential = true
    # The agent runs as root (the isolated runner switches uids) under an init that reaps the
    # processes it kills.
    user = "0"
    linuxParameters = {
      initProcessEnabled = true
    }
    # Fargate's maximum: a StopTask's SIGTERM drain is cut by SIGKILL after 120 s. Nothing in this
    # design sends SIGTERM during a job (no .sync to abort, no Spot); only a manual StopTask does.
    stopTimeout = 120
    environment = [
      for k, v in merge(var.extra_environment, {
        STACKD_API_URL               = local.api_url
        STACKD_RUNNER                = "isolated"
        STACKD_ONE_SHOT              = "true"
        STACKD_ONE_SHOT_IDLE_SECONDS = tostring(var.one_shot_idle_seconds)
        STACKD_WORKER_LABELS         = join(",", [for lk, lv in var.worker_labels : "${lk}=${lv}"])
      }) : { name = k, value = v }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.worker.name
        awslogs-region        = local.region
        awslogs-stream-prefix = "worker"
      }
    }
  }])

  tags = var.tags
}
