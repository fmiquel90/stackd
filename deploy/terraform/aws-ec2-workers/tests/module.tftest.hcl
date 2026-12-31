# `tofu test` / `terraform test` — no AWS account needed: the provider is mocked.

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
  mock_data "aws_ec2_instance_type" {
    defaults = { supported_architectures = ["x86_64"] }
  }
  mock_data "aws_ssm_parameter" {
    defaults = { insecure_value = "ami-0123456789abcdef0" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/stackd-workers-host" }
  }
  mock_resource "aws_iam_instance_profile" {
    defaults = { arn = "arn:aws:iam::123456789012:instance-profile/stackd-workers-host" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-west-3:123456789012:log-group:/stackd/stackd-workers" }
  }
  mock_resource "aws_launch_template" {
    defaults = { id = "lt-0123456789abcdef0", latest_version = 1 }
  }
}

variables {
  stackd_api_url            = "https://stackd.example.com/"
  pool_token_parameter_name = "/stackd/pool-token"
  subnet_ids                = ["subnet-0123456789abcdef0"]
  worker_image              = "ghcr.io/fmiquel90/stackd/worker@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  runner_images = {
    "opentofu:1.12.2"  = "ghcr.io/fmiquel90/stackd/opentofu@sha256:2222222222222222222222222222222222222222222222222222222222222222"
    "terraform:1.14.9" = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/terraform@sha256:3333333333333333333333333333333333333333333333333333333333333333"
  }
  worker_labels = { tier = "prod" }
}

run "defaults" {
  command = apply

  # --- the host ---

  assert {
    condition     = one(aws_launch_template.host.metadata_options).http_tokens == "required" && one(aws_launch_template.host.metadata_options).http_put_response_hop_limit == 1
    error_message = "Job containers must not reach the host's credentials: IMDSv2, one hop."
  }

  assert {
    condition     = length(aws_security_group.host) == 1
    error_message = "Without security_group_ids, the module creates an egress-only group."
  }

  assert {
    condition     = strcontains(base64decode(aws_launch_template.host.user_data), "\nSTACKD_RUNNER=docker\n") && strcontains(base64decode(aws_launch_template.host.user_data), "\nSTACKD_RUNNER_IMAGES=${jsonencode(var.runner_images)}\n") && strcontains(base64decode(aws_launch_template.host.user_data), "\nSTACKD_WORKER_LABELS=tier=prod\n")
    error_message = "The agents must get the docker runner, its images and their labels."
  }

  assert {
    condition     = strcontains(base64decode(aws_launch_template.host.user_data), "docker login --username AWS --password-stdin 123456789012.dkr.ecr.eu-west-3.amazonaws.com\n") && !strcontains(base64decode(aws_launch_template.host.user_data), "--password-stdin ghcr.io")
    error_message = "The host must log in to ECR registries only."
  }

  assert {
    condition     = length(base64decode(aws_launch_template.host.user_data)) < 16384
    error_message = "User data is limited to 16 KB."
  }

  # --- leaving ---

  assert {
    condition     = one(aws_autoscaling_group.host.initial_lifecycle_hook).lifecycle_transition == "autoscaling:EC2_INSTANCE_TERMINATING"
    error_message = "A host must be held until its workers have drained."
  }

  assert {
    condition     = strcontains(base64decode(aws_launch_template.host.user_data), "ExecStop=/usr/bin/docker stop -t 1380 ") && strcontains(base64decode(aws_launch_template.host.user_data), "TimeoutStopSec=1410\n")
    error_message = "Docker and systemd must both wait for the drain."
  }

  assert {
    condition     = one(one(aws_autoscaling_group.host.instance_refresh).preferences).min_healthy_percentage == 100
    error_message = "New hosts must be up before the old ones drain."
  }

  # --- rights ---

  assert {
    condition = {
      for s in jsondecode(aws_iam_role_policy.host.policy).Statement : s.Sid => s.Resource
      } == {
      ReadPoolToken = "arn:aws:ssm:eu-west-3:123456789012:parameter/stackd/pool-token"
      WriteLogs     = "arn:aws:logs:eu-west-3:123456789012:log-group:/stackd/stackd-workers:*"
      ReportDrained = "arn:aws:autoscaling:eu-west-3:123456789012:autoScalingGroup:*:autoScalingGroupName/stackd-workers"
      PullImages    = ["arn:aws:ecr:eu-west-3:123456789012:repository/stackd/terraform"]
      LogInToEcr    = ["*"]
      OpenSessions  = "*"
    }
    error_message = "The host's role must be limited to its token, images, logs, group and sessions."
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.host.policy).Statement : s.Sid
      if length([for action in flatten([s.Action]) : action if startswith(action, "ssm:Get")]) > 0
    ] == ["ReadPoolToken"]
    error_message = "The host may read the pool token, and no other parameter."
  }
}

run "public_images_and_own_key" {
  command = plan

  variables {
    runner_images          = { "opentofu:1.12.2" = "ghcr.io/fmiquel90/stackd/opentofu@sha256:2222222222222222222222222222222222222222222222222222222222222222" }
    security_group_ids     = ["sg-0123456789abcdef0"]
    pool_token_kms_key_arn = "arn:aws:kms:eu-west-3:123456789012:key/0b3f"
  }

  assert {
    condition     = length(local.ecr_images) == 0 && length(aws_security_group.host) == 0
    error_message = "Public images need no ECR login; given security groups, the module creates none."
  }
}

# --- validations ---

run "rejects_image_tag" {
  command = plan

  variables {
    worker_image = "ghcr.io/fmiquel90/stackd/worker:latest"
  }

  expect_failures = [var.worker_image]
}

run "rejects_unknown_tool" {
  command = plan

  variables {
    runner_images = { "pulumi:3.0.0" = "ghcr.io/x/y@sha256:2222222222222222222222222222222222222222222222222222222222222222" }
  }

  expect_failures = [var.runner_images]
}

run "rejects_token_in_extra_environment" {
  command = plan

  variables {
    extra_environment = { STACKD_POOL_TOKEN = "pool-token-0123456789abcdef" }
  }

  expect_failures = [var.extra_environment]
}

run "rejects_host_network" {
  command = plan

  variables {
    extra_environment = { STACKD_DOCKER_NETWORK = "host" }
  }

  expect_failures = [var.extra_environment]
}

run "rejects_a_grace_longer_than_the_hook" {
  command = plan

  variables {
    stop_grace_seconds = 7200
  }

  expect_failures = [var.stop_grace_seconds]
}
