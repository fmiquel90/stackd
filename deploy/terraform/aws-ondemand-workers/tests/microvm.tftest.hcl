# compute = "lambda_microvm" — no AWS account needed: the provider is mocked.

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
    defaults = { arn = "arn:aws:iam::123456789012:role/stackd-ondemand-microvm" }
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
  compute           = "lambda_microvm"
  stackd_api_url    = "https://stackd.example.com/"
  pool_token        = "pool-token-0123456789abcdef"
  worker_labels     = { tier = "prod" }
  extra_environment = { STACKD_HOOK_TIMEOUT_SECONDS = "600" }
  microvm = {
    image_arn     = "arn:aws:lambda:eu-west-3:123456789012:microvm-image:stackd-worker-opentofu"
    image_version = "1.0"
  }
}

run "defaults" {
  command = apply

  assert {
    condition     = length(aws_ecs_cluster.main) + length(aws_ecs_task_definition.worker) + length(aws_iam_role.execution) + length(aws_security_group.worker) + length(data.aws_subnet.first) == 0
    error_message = "A MicroVM launcher creates nothing of ECS."
  }

  # --- the launch workflow ---

  assert {
    condition = toset(keys(jsondecode(aws_sfn_state_machine.launcher.definition).States)) == toset([
      "Start", "GetToken", "RunMicrovm", "ReportLaunched", "Launched", "ReportLaunchedFailed", "ReportFailed", "LaunchFailed",
    ])
    error_message = "The workflow must start a MicroVM, and no task."
  }

  assert {
    condition     = jsondecode(aws_sfn_state_machine.launcher.definition).States.GetToken.Next == "RunMicrovm"
    error_message = "The token must go to RunMicrovm."
  }

  assert {
    condition     = !can(jsondecode(aws_sfn_state_machine.launcher.definition).States.RunMicrovm.Arguments.IdlePolicy)
    error_message = "An idle policy would suspend a worker during its job."
  }

  assert {
    condition = (
      jsondecode(aws_sfn_state_machine.launcher.definition).States.RunMicrovm.Arguments.IngressNetworkConnectors
      == ["arn:aws:lambda:eu-west-3:aws:network-connector:aws-network-connector:NO_INGRESS"]
      && jsondecode(aws_sfn_state_machine.launcher.definition).States.RunMicrovm.Arguments.EgressNetworkConnectors
      == ["arn:aws:lambda:eu-west-3:aws:network-connector:aws-network-connector:INTERNET_EGRESS"]
    )
    error_message = "A worker takes no inbound traffic, and reaches the internet by default."
  }

  assert {
    condition = (
      jsondecode(aws_sfn_state_machine.launcher.definition).States.RunMicrovm.Arguments.ClientToken == "{% $launch_id %}"
      && jsondecode(aws_sfn_state_machine.launcher.definition).States.RunMicrovm.Arguments.ImageIdentifier == var.microvm.image_arn
      && jsondecode(aws_sfn_state_machine.launcher.definition).States.RunMicrovm.Arguments.ImageVersion == "1.0"
      && jsondecode(aws_sfn_state_machine.launcher.definition).States.RunMicrovm.Arguments.MaximumDurationInSeconds == 28800
    )
    error_message = "RunMicrovm must be idempotent on the launch id, pin the image version and bound the MicroVM."
  }

  assert {
    condition = jsondecode(jsondecode(aws_sfn_state_machine.launcher.definition).States.Start.Assign.settings) == {
      STACKD_API_URL               = "https://stackd.example.com"
      STACKD_RUNNER                = "isolated"
      STACKD_ONE_SHOT              = "true"
      STACKD_ONE_SHOT_IDLE_SECONDS = "120"
      STACKD_WORKER_LABELS         = "tier=prod"
      STACKD_HOOK_TIMEOUT_SECONDS  = "600"
    }
    error_message = "The agent's settings must reach the launch payload."
  }

  assert {
    condition     = !nonsensitive(strcontains(aws_sfn_state_machine.launcher.definition, var.pool_token))
    error_message = "The pool token must stay in the EventBridge connection, out of the definition."
  }

  # --- rights ---

  assert {
    condition = {
      for s in jsondecode(aws_iam_role_policy.microvm[0].policy).Statement : s.Sid => s.Resource
      } == {
      WriteLogs       = "${aws_cloudwatch_log_group.worker.arn}:*"
      TerminateItself = [var.microvm.image_arn]
    }
    error_message = "The MicroVM's role is readable by the jobs: logs and terminate on this image, nothing else."
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.launcher.policy).Statement : s.Sid if !contains(["CallStackdLauncherApi", "UsePoolTokenConnection", "ReadPoolTokenSecret", "DeliverLogs"], s.Sid)
    ] == ["RunWorkerMicrovm", "PassNetworkConnectors", "PassMicrovmRole"]
    error_message = "The launcher must only have the MicroVM rights, none on ECS."
  }

  assert {
    condition     = output.cluster_arn == null && output.task_definition_arn == null && length(output.security_group_ids) == 0 && output.worker_log_group_name == "/aws/lambda-microvms/stackd-ondemand-worker"
    error_message = "The ECS outputs are empty, and the logs go to the MicroVM log group."
  }
}

run "own_egress_connector" {
  command = plan

  variables {
    microvm = {
      image_arn            = "arn:aws:lambda:eu-west-3:123456789012:microvm-image:stackd-worker-opentofu"
      image_version        = "1.0"
      egress_connector_arn = "arn:aws:lambda:eu-west-3:123456789012:network-connector:vpc"
    }
  }

  assert {
    condition     = local.microvm_egress_connector == "arn:aws:lambda:eu-west-3:123456789012:network-connector:vpc"
    error_message = "egress_connector_arn must replace the internet egress."
  }
}

# --- validations ---

run "needs_the_microvm_image" {
  command = plan

  variables {
    microvm = null
  }

  expect_failures = [aws_iam_role_policy.microvm]
}

run "rejects_fargate_inputs" {
  command = plan

  variables {
    subnet_ids = ["subnet-0123456789abcdef0"]
  }

  expect_failures = [aws_iam_role_policy.microvm]
}

run "rejects_a_payload_too_long" {
  command = plan

  variables {
    extra_environment = { STACKD_LONG = join("", [for i in range(400) : "0123456789"]) }
  }

  expect_failures = [aws_iam_role_policy.microvm]
}
