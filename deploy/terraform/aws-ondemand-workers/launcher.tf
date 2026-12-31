# The launch workflow: get a single-use registration token from Stackd, start one worker with it (a
# Fargate task or a Lambda MicroVM), report the worker (or the failure) back to Stackd.
#
# RunTask and RunMicrovm are request-response integrations, never `.sync`: the agent bounds its own
# lifetime (one job, or STACKD_ONE_SHOT_IDLE_SECONDS without one), so an execution lasts seconds,
# and stopping or timing out an execution can never stop a running apply.

# Holds the pool token (in a Secrets Manager secret EventBridge manages). The connection adds the
# `Authorization: Bearer <pool token>` header to the workflow's HTTP calls.
resource "aws_cloudwatch_event_connection" "stackd" {
  name               = "${var.name}-stackd"
  description        = "Stackd pool token for the on-demand worker launcher"
  authorization_type = "API_KEY"

  auth_parameters {
    api_key {
      key   = "Authorization"
      value = "Bearer ${var.pool_token}"
    }
  }
}

resource "aws_cloudwatch_log_group" "launcher" {
  # The vendedlogs prefix keeps CloudWatch's resource policy small (Step Functions log delivery).
  name              = "/aws/vendedlogs/states/${local.state_machine_name}"
  retention_in_days = var.log_retention_days

  tags = var.tags
}

locals {
  launches_endpoint = "${local.api_url}/worker/v1/launches/"

  http_invocation = {
    ConnectionArn = aws_cloudwatch_event_connection.stackd.arn
  }

  # Transient answers from Stackd or EventBridge: retried with backoff. Anything else fails at once.
  http_retry = [{
    ErrorEquals = [
      "States.Http.StatusCode.429",
      "States.Http.StatusCode.500",
      "States.Http.StatusCode.502",
      "States.Http.StatusCode.503",
      "States.Http.StatusCode.504",
      "States.Timeout",
      "Events.ConnectionResource.ConcurrentModification",
      "Events.ConnectionResource.InternalError",
    ]
    IntervalSeconds = 2
    MaxAttempts     = 4
    BackoffRate     = 2
    JitterStrategy  = "FULL"
  }]

  # Every failure before the worker exists is reported to Stackd (the error text is cut to Stackd's
  # 1,000-character limit). A failed launch's outstanding token is cleared by Stackd.
  catch_report_failed = {
    ErrorEquals = ["States.ALL"]
    Assign = {
      error = "{% $substring($join([$states.errorOutput.Error, $states.errorOutput.Cause], ': '), 0, 1000) %}"
    }
    Output = {}
    Next   = "ReportFailed"
  }

  # What starts the worker, per compute. Each assigns `external_id` (what Stackd shows of the
  # launch), clears the token and goes to ReportLaunched, or to ReportFailed.
  fargate_states = {
    RunTask = {
      Type     = "Task"
      Resource = "arn:aws:states:::ecs:runTask"
      Arguments = {
        Cluster        = one(aws_ecs_cluster.main[*].arn)
        TaskDefinition = one(aws_ecs_task_definition.worker[*].arn)
        # On-demand Fargate only, never Spot: a Spot reclaim gives 2 minutes, an apply needs its
        # whole window.
        LaunchType      = "FARGATE"
        PlatformVersion = "LATEST"
        NetworkConfiguration = {
          AwsvpcConfiguration = {
            Subnets        = var.subnet_ids
            SecurityGroups = local.security_group_ids
            AssignPublicIp = var.assign_public_ip ? "ENABLED" : "DISABLED"
          }
        }
        StartedBy     = "{% $launch_id %}"
        PropagateTags = "TASK_DEFINITION"
        Overrides = {
          ContainerOverrides = [{
            Name = local.container_name
            Environment = [
              { Name = "STACKD_LAUNCH_TOKEN", Value = "{% $token %}" },
              { Name = "STACKD_LAUNCH_ID", Value = "{% $launch_id %}" },
              { Name = "STACKD_WORKER_NAME", Value = "{% '${var.name}-' & $launch_id %}" },
            ]
          }]
        }
      }
      # The request-response RunTask succeeds even when ECS started nothing (`Failures`).
      Assign = {
        external_id  = "{% $count($states.result.Tasks) > 0 ? $states.result.Tasks[0].TaskArn : '' %}"
        run_failures = "{% $count($states.result.Failures) > 0 ? $string($states.result.Failures) : 'no task started' %}"
        token        = ""
      }
      Output = {}
      Retry = [{
        ErrorEquals     = ["ECS.ThrottlingException", "ECS.ServerException"]
        IntervalSeconds = 2
        MaxAttempts     = 3
        BackoffRate     = 2
        JitterStrategy  = "FULL"
      }]
      Catch = [local.catch_report_failed]
      Next  = "TaskStarted"
    }

    TaskStarted = {
      Type = "Choice"
      Choices = [{
        Condition = "{% $external_id != '' %}"
        Next      = "ReportLaunched"
      }]
      Default = "NoTaskStarted"
    }

    NoTaskStarted = {
      Type   = "Pass"
      Assign = { error = "{% $substring('RunTask started no task: ' & $run_failures, 0, 1000) %}" }
      Output = {}
      Next   = "ReportFailed"
    }
  }

  microvm_states = {
    RunMicrovm = {
      Type     = "Task"
      Resource = "arn:aws:states:::aws-sdk:lambdamicrovms:runMicrovm"
      # No IdlePolicy: it watches inbound traffic, which a worker has none of, and would suspend it
      # in the middle of its job.
      Arguments = {
        ClientToken              = "{% $launch_id %}" # a retried call starts no second MicroVM
        ImageIdentifier          = try(var.microvm.image_arn, null)
        ImageVersion             = try(var.microvm.image_version, null)
        ExecutionRoleArn         = one(aws_iam_role.microvm[*].arn)
        IngressNetworkConnectors = ["${local.managed_connectors}:NO_INGRESS"]
        EgressNetworkConnectors  = [local.microvm_egress_connector]
        # Lambda's maximum. The agent terminates its MicroVM when it exits; this is the backstop.
        MaximumDurationInSeconds = 28800
        Logging                  = { CloudWatch = { LogGroup = aws_cloudwatch_log_group.worker.name } }
        # Read by worker/agent/microvm.py.
        RunHookPayload = "{% $string({'region': '${local.region}', 'environment': $merge([$parse($settings), {'STACKD_LAUNCH_TOKEN': $token, 'STACKD_LAUNCH_ID': $launch_id, 'STACKD_WORKER_NAME': '${var.name}-' & $launch_id}])}) %}"
      }
      Assign = {
        external_id = "{% $states.result.MicrovmId %}"
        token       = ""
      }
      Output = {}
      Retry = [{
        ErrorEquals = [
          "LambdaMicrovms.InsufficientCapacityException",
          "LambdaMicrovms.InternalServerException",
          "LambdaMicrovms.ThrottlingException",
        ]
        IntervalSeconds = 2
        MaxAttempts     = 3
        BackoffRate     = 2
        JitterStrategy  = "FULL"
      }]
      Catch = [local.catch_report_failed]
      Next  = "ReportLaunched"
    }
  }

  common_states = {
    Start = {
      Type = "Pass"
      Assign = merge(
        { launch_id = "{% $states.input.launch_id %}" },
        # As a JSON string: a setting's value is never taken for a JSONata expression.
        local.fargate ? {} : { settings = jsonencode(local.worker_environment) },
      )
      Output = {}
      Next   = "GetToken"
    }

    # The response body holds the registration token. Output is emptied so the token is not
    # carried in the states' input/output, and it goes only to the worker (RunTask's container
    # override, RunMicrovm's hook payload) — but the state's result itself is still recorded in the
    # execution history (see README).
    GetToken = {
      Type     = "Task"
      Resource = "arn:aws:states:::http:invoke"
      Arguments = {
        ApiEndpoint      = "{% '${local.launches_endpoint}' & $launch_id & '/token' %}"
        Method           = "POST"
        InvocationConfig = local.http_invocation
        Headers          = { "content-type" = "application/json" }
        RequestBody      = {}
      }
      Assign = { token = "{% $states.result.ResponseBody.registration_token %}" }
      Output = {}
      Retry  = local.http_retry
      Catch  = [local.catch_report_failed]
      Next   = local.fargate ? "RunTask" : "RunMicrovm"
    }

    ReportLaunched = {
      Type     = "Task"
      Resource = "arn:aws:states:::http:invoke"
      Arguments = {
        ApiEndpoint      = "{% '${local.launches_endpoint}' & $launch_id & '/status' %}"
        Method           = "POST"
        InvocationConfig = local.http_invocation
        Headers          = { "content-type" = "application/json" }
        RequestBody = {
          state       = "launched"
          external_id = "{% $external_id %}"
        }
      }
      Output = "{% {'launch_id': $launch_id, 'external_id': $external_id} %}"
      Retry  = local.http_retry
      Catch = [
        {
          # The worker registered before this report: the launch has moved on, nothing to do.
          ErrorEquals = ["States.Http.StatusCode.409"]
          Output      = "{% {'launch_id': $launch_id, 'external_id': $external_id} %}"
          Next        = "Launched"
        },
        {
          # The worker runs: never report it failed. Stackd accepts its registration from a
          # `pending` launch too, and times the launch out otherwise.
          ErrorEquals = ["States.ALL"]
          Next        = "ReportLaunchedFailed"
        },
      ]
      Next = "Launched"
    }

    Launched = {
      Type = "Succeed"
    }

    ReportLaunchedFailed = {
      Type  = "Fail"
      Error = "ReportLaunchedFailed"
      Cause = "The worker was started but Stackd could not be told; the launch stays pending until the worker registers or it times out."
    }

    ReportFailed = {
      Type     = "Task"
      Resource = "arn:aws:states:::http:invoke"
      Arguments = {
        ApiEndpoint      = "{% '${local.launches_endpoint}' & $launch_id & '/status' %}"
        Method           = "POST"
        InvocationConfig = local.http_invocation
        Headers          = { "content-type" = "application/json" }
        RequestBody = {
          state = "failed"
          error = "{% $error %}"
        }
      }
      Output = {}
      Retry  = local.http_retry
      Catch = [{
        ErrorEquals = ["States.ALL"]
        Output      = {}
        Next        = "LaunchFailed"
      }]
      Next = "LaunchFailed"
    }

    LaunchFailed = {
      Type  = "Fail"
      Error = "LaunchFailed"
      Cause = "{% $error %}"
    }
  }

  definition = {
    Comment        = "Start one Stackd one-shot worker for a launch (SPECS 7.6)"
    QueryLanguage  = "JSONata"
    TimeoutSeconds = var.launch_timeout_seconds
    StartAt        = "Start"
    # Through JSON: the two sets of states are of different types, which a conditional refuses.
    States = merge(
      local.common_states,
      jsondecode(local.fargate ? jsonencode(local.fargate_states) : jsonencode(local.microvm_states)),
    )
  }
}

resource "aws_iam_role" "launcher" {
  name = "${var.name}-launcher"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "states.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
        ArnLike      = { "aws:SourceArn" = local.state_machine_arn }
      }
    }]
  })

  tags = var.tags
}

locals {
  start_worker_statements = concat(
    [for statement in [
      {
        Sid      = "RunWorkerTask"
        Effect   = "Allow"
        Action   = "ecs:RunTask"
        Resource = "arn:${local.partition}:ecs:${local.region}:${local.account_id}:task-definition/${var.name}-worker:*"
        Condition = {
          ArnEquals = { "ecs:cluster" = one(aws_ecs_cluster.main[*].arn) }
        }
      },
      {
        Sid      = "TagWorkerTask"
        Effect   = "Allow"
        Action   = "ecs:TagResource"
        Resource = "arn:${local.partition}:ecs:${local.region}:${local.account_id}:task/${var.name}/*"
        Condition = {
          StringEquals = { "ecs:CreateAction" = "RunTask" }
        }
      },
      {
        # The execution role only: the task has no task role.
        Sid      = "PassExecutionRole"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = one(aws_iam_role.execution[*].arn)
        Condition = {
          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }
        }
      },
    ] : statement if local.fargate],
    [for statement in [
      {
        Sid      = "RunWorkerMicrovm"
        Effect   = "Allow"
        Action   = "lambda:RunMicrovm"
        Resource = local.microvm_image_arns
      },
      {
        # Needed on every RunMicrovm. The service authorization reference lists no resource type for
        # it; the connectors themselves are fixed in the workflow.
        Sid      = "PassNetworkConnectors"
        Effect   = "Allow"
        Action   = "lambda:PassNetworkConnector"
        Resource = "*"
      },
      {
        Sid      = "PassMicrovmRole"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = one(aws_iam_role.microvm[*].arn)
        Condition = {
          StringEquals = { "iam:PassedToService" = "lambda.amazonaws.com" }
        }
      },
    ] : statement if !local.fargate],
  )
}

resource "aws_iam_role_policy" "launcher" {
  name = "launch-workers"
  role = aws_iam_role.launcher.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.start_worker_statements, [
      {
        Sid      = "CallStackdLauncherApi"
        Effect   = "Allow"
        Action   = "states:InvokeHTTPEndpoint"
        Resource = local.state_machine_arn
        Condition = {
          StringEquals = { "states:HTTPMethod" = "POST" }
          StringLike   = { "states:HTTPEndpoint" = "${local.launches_endpoint}*" }
        }
      },
      {
        Sid      = "UsePoolTokenConnection"
        Effect   = "Allow"
        Action   = "events:RetrieveConnectionCredentials"
        Resource = aws_cloudwatch_event_connection.stackd.arn
      },
      {
        Sid      = "ReadPoolTokenSecret"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
        Resource = aws_cloudwatch_event_connection.stackd.secret_arn
      },
      {
        # Step Functions log delivery: these actions take no resource-level permission.
        Sid    = "DeliverLogs"
        Effect = "Allow"
        Action = [
          "logs:CreateLogDelivery",
          "logs:DeleteLogDelivery",
          "logs:DescribeLogGroups",
          "logs:DescribeResourcePolicies",
          "logs:GetLogDelivery",
          "logs:ListLogDeliveries",
          "logs:PutResourcePolicy",
          "logs:UpdateLogDelivery",
        ]
        Resource = "*"
      },
    ])
  })
}

resource "aws_sfn_state_machine" "launcher" {
  name       = local.state_machine_name
  type       = "STANDARD"
  role_arn   = aws_iam_role.launcher.arn
  definition = jsonencode(local.definition)

  # ERROR level without execution data: the registration token is in GetToken's result and in
  # the parameters of the state that starts the worker, and must not be copied into CloudWatch Logs.
  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.launcher.arn}:*"
    include_execution_data = false
    level                  = "ERROR"
  }

  tags = var.tags

  depends_on = [aws_iam_role_policy.launcher]
}
