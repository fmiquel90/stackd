# `tofu test` — no AWS account needed: the provider is mocked.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_region" {
    defaults = { region = "eu-west-3", name = "eu-west-3" }
  }
  mock_data "aws_subnet" {
    defaults = { vpc_id = "vpc-0123456789abcdef0" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:eu-west-3:123456789012:cluster/stackd-ondemand" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:eu-west-3:123456789012:task-definition/stackd-ondemand-worker:1" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/stackd-ondemand-execution" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-west-3:123456789012:log-group:stackd" }
  }
  mock_resource "aws_cloudwatch_event_connection" {
    defaults = {
      arn        = "arn:aws:events:eu-west-3:123456789012:connection/stackd-ondemand-stackd/0b3f"
      secret_arn = "arn:aws:secretsmanager:eu-west-3:123456789012:secret:events!connection/stackd-ondemand-stackd/0b3f"
    }
  }
  mock_resource "aws_sfn_state_machine" {
    defaults = { arn = "arn:aws:states:eu-west-3:123456789012:stateMachine:stackd-ondemand-launcher" }
  }
  mock_resource "aws_api_gateway_stage" {
    defaults = { invoke_url = "https://abc123.execute-api.eu-west-3.amazonaws.com/v1" }
  }
}

variables {
  stackd_api_url = "https://stackd.example.com/"
  pool_token     = "pool-token-0123456789abcdef"
  image          = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-fargate@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  subnet_ids     = ["subnet-0123456789abcdef0"]
  worker_labels  = { tier = "prod", region = "eu-west-3" }
}

run "defaults" {
  command = apply

  # --- the worker task ---

  assert {
    condition     = aws_ecs_task_definition.worker[0].task_role_arn == null
    error_message = "The worker task must have no task role (isolated commands can reach the metadata endpoint)."
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.worker[0].container_definitions)[0].linuxParameters.initProcessEnabled == true
    error_message = "The worker container must run under an init (initProcessEnabled)."
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.worker[0].container_definitions)[0].stopTimeout == 120
    error_message = "stopTimeout must be Fargate's maximum, 120 s."
  }

  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.worker[0].container_definitions)[0].environment : e.name => e.value
      } == {
      STACKD_API_URL               = "https://stackd.example.com"
      STACKD_RUNNER                = "isolated"
      STACKD_ONE_SHOT              = "true"
      STACKD_ONE_SHOT_IDLE_SECONDS = "120"
      STACKD_WORKER_LABELS         = "region=eu-west-3,tier=prod"
    }
    error_message = "The worker environment must be the one-shot isolated settings, and nothing else."
  }

  assert {
    condition     = !nonsensitive(strcontains(aws_ecs_task_definition.worker[0].container_definitions, var.pool_token))
    error_message = "The pool token must never reach the worker task."
  }

  assert {
    condition     = aws_ecs_task_definition.worker[0].requires_compatibilities == toset(["FARGATE"])
    error_message = "The task definition must be Fargate-only."
  }

  # --- the launch workflow ---

  assert {
    condition     = !strcontains(aws_sfn_state_machine.launcher.definition, ".sync")
    error_message = "RunTask must not be .sync: the agent bounds its own lifetime."
  }

  assert {
    condition     = !strcontains(aws_sfn_state_machine.launcher.definition, "FARGATE_SPOT")
    error_message = "Workers must never run on Fargate Spot."
  }

  assert {
    condition     = jsondecode(aws_sfn_state_machine.launcher.definition).States.RunTask.Resource == "arn:aws:states:::ecs:runTask"
    error_message = "RunTask must be the request-response integration."
  }

  assert {
    condition     = jsondecode(aws_sfn_state_machine.launcher.definition).States.RunTask.Arguments.LaunchType == "FARGATE"
    error_message = "RunTask must use the on-demand FARGATE launch type."
  }

  assert {
    condition     = jsondecode(aws_sfn_state_machine.launcher.definition).States.GetToken.Arguments.ApiEndpoint == "{% 'https://stackd.example.com/worker/v1/launches/' & $launch_id & '/token' %}"
    error_message = "GetToken must call the launch token endpoint."
  }

  assert {
    condition = [
      for e in jsondecode(aws_sfn_state_machine.launcher.definition).States.RunTask.Arguments.Overrides.ContainerOverrides[0].Environment : e.Name
    ] == ["STACKD_LAUNCH_TOKEN", "STACKD_LAUNCH_ID", "STACKD_WORKER_NAME"]
    error_message = "RunTask must override the launch token, launch id and worker name."
  }

  assert {
    condition     = !nonsensitive(strcontains(aws_sfn_state_machine.launcher.definition, var.pool_token))
    error_message = "The pool token must stay in the EventBridge connection, out of the definition."
  }

  assert {
    condition = (
      aws_sfn_state_machine.launcher.logging_configuration[0].include_execution_data == false
      && aws_sfn_state_machine.launcher.logging_configuration[0].level == "ERROR"
    )
    error_message = "Execution logs must be ERROR level without execution data (the token)."
  }

  assert {
    condition     = aws_sfn_state_machine.launcher.type == "STANDARD"
    error_message = "The launch workflow must be a Standard state machine (idempotent on the execution name)."
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.launcher.policy).Statement : s.Resource if s.Action == "iam:PassRole"
    ] == [aws_iam_role.execution[0].arn]
    error_message = "The launcher may pass the execution role only."
  }

  # --- the wake-up API ---

  assert {
    condition     = aws_api_gateway_method.start_launch.api_key_required && aws_api_gateway_method.probe.api_key_required
    error_message = "Both wake-up methods must require the API key."
  }

  assert {
    condition     = aws_api_gateway_integration.start_launch.passthrough_behavior == "NEVER"
    error_message = "The caller's body must never be passed through to StartExecution."
  }

  assert {
    condition     = aws_api_gateway_integration.probe.type == "MOCK"
    error_message = "The probe must start nothing."
  }

  assert {
    condition     = strcontains(aws_api_gateway_integration.start_launch.request_templates["application/json"], "arn:aws:states:eu-west-3:123456789012:stateMachine:stackd-ondemand-launcher")
    error_message = "StartExecution must target this module's state machine."
  }

  assert {
    condition     = strcontains(aws_api_gateway_integration.start_launch.request_templates["application/json"], "\"name\": \"$id\", \"input\": \"{\\\"launch_id\\\": \\\"$id\\\"}\"")
    error_message = "The execution must be named after the launch id, its input a JSON string carrying it."
  }

  assert {
    condition     = strcontains(aws_api_gateway_integration_response.start_launch_rejected.response_templates["application/json"], "ExecutionAlreadyExists")
    error_message = "A wake-up for a finished execution must be answered as already handled."
  }

  assert {
    condition     = jsondecode(aws_iam_role_policy.api_gateway.policy).Statement[0].Action == "states:StartExecution"
    error_message = "API Gateway may only start executions."
  }

  # --- network and outputs ---

  assert {
    condition     = length(aws_security_group.worker) == 1 && one(output.security_group_ids) == aws_security_group.worker[0].id
    error_message = "Without security_group_ids, the module creates an egress-only group."
  }

  assert {
    condition     = output.wakeup_url == "https://abc123.execute-api.eu-west-3.amazonaws.com/v1"
    error_message = "wakeup_url must be the stage URL without a trailing slash."
  }
}

run "own_security_groups" {
  command = plan

  variables {
    security_group_ids = ["sg-0123456789abcdef0"]
  }

  assert {
    condition     = length(aws_security_group.worker) == 0
    error_message = "Given security groups, the module creates none."
  }
}

run "ephemeral_storage" {
  command = plan

  variables {
    ephemeral_storage_gib = 50
    cpu_architecture      = "ARM64"
  }

  assert {
    condition     = aws_ecs_task_definition.worker[0].ephemeral_storage[0].size_in_gib == 50
    error_message = "ephemeral_storage_gib must size the task's storage."
  }

  assert {
    condition     = aws_ecs_task_definition.worker[0].runtime_platform[0].cpu_architecture == "ARM64"
    error_message = "cpu_architecture must reach the task definition."
  }
}

# --- validations ---

run "rejects_other_compute" {
  command = plan

  variables {
    compute = "ec2"
  }

  expect_failures = [var.compute]
}

run "fargate_needs_subnets" {
  command = plan

  variables {
    subnet_ids = []
  }

  expect_failures = [data.aws_subnet.first]
}

run "fargate_needs_an_image" {
  command = plan

  variables {
    image = null
  }

  expect_failures = [aws_ecs_task_definition.worker]
}

run "rejects_image_tag" {
  command = plan

  variables {
    image = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-fargate:1.12.2"
  }

  expect_failures = [var.image]
}

run "rejects_short_digest" {
  command = plan

  variables {
    image = "stackd/worker-fargate@sha256:abc"
  }

  expect_failures = [var.image]
}

run "rejects_http_api_url" {
  command = plan

  variables {
    stackd_api_url = "http://stackd.example.com"
  }

  expect_failures = [var.stackd_api_url]
}

run "rejects_token_in_extra_environment" {
  command = plan

  variables {
    extra_environment = { STACKD_POOL_TOKEN = "pool-token-0123456789abcdef" }
  }

  expect_failures = [var.extra_environment]
}

run "rejects_bad_architecture" {
  command = plan

  variables {
    cpu_architecture = "x86"
  }

  expect_failures = [var.cpu_architecture]
}
