# `tofu test` / `terraform test` — no AWS account needed: the AWS providers are mocked.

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
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/stackd-worker-opentofu-build" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { id = "stackd-worker-opentofu-1", bucket = "stackd-worker-opentofu-1", arn = "arn:aws:s3:::stackd-worker-opentofu-1" }
  }
}

mock_provider "awscc" {
  mock_resource "awscc_lambda_microvm_image" {
    defaults = {
      image_arn                   = "arn:aws:lambda:eu-west-3:123456789012:microvm-image:stackd-worker-opentofu"
      latest_active_image_version = "1.0"
    }
  }
}

variables {
  image = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-microvm@sha256:0000000000000000000000000000000000000000000000000000000000000000"
}

run "defaults" {
  command = apply

  assert {
    condition     = one(data.archive_file.artifact.source).content == "FROM ${var.image}\n" && one(data.archive_file.artifact.source).filename == "Dockerfile"
    error_message = "The code artifact must be the pinned worker image and nothing else."
  }

  assert {
    condition     = awscc_lambda_microvm_image.worker.code_artifact.uri == "s3://stackd-worker-opentofu-1/${sha256("FROM ${var.image}\n")}.zip"
    error_message = "A new worker image must give a new artifact, hence a new MicroVM image version."
  }

  assert {
    condition = (
      awscc_lambda_microvm_image.worker.hooks.port == 9000
      && awscc_lambda_microvm_image.worker.hooks.microvm_hooks.run == "ENABLED"
      && awscc_lambda_microvm_image.worker.hooks.microvm_image_hooks.ready == "ENABLED"
      && awscc_lambda_microvm_image.worker.hooks.microvm_image_hooks.validate == "ENABLED"
    )
    error_message = "The agent starts on /run, and /ready and /validate must check the image."
  }

  assert {
    condition     = length(awscc_lambda_microvm_image.worker.environment_variables) == 0
    error_message = "Nothing per-launch may be in the snapshot."
  }

  assert {
    condition     = one(awscc_lambda_microvm_image.worker.cpu_configurations).architecture == "ARM_64" && one(awscc_lambda_microvm_image.worker.resources).minimum_memory_in_mi_b == 2048
    error_message = "Architecture and memory must reach the image."
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.build.policy).Statement : s.Resource if s.Sid == "PullWorkerImage"
    ] == ["arn:aws:ecr:eu-west-3:123456789012:repository/stackd/worker-microvm"]
    error_message = "The build role may pull the worker image's repository only."
  }

  assert {
    condition     = output.microvm == { image_arn = "arn:aws:lambda:eu-west-3:123456789012:microvm-image:stackd-worker-opentofu", image_version = "1.0" }
    error_message = "The output must be aws-ondemand-workers' microvm input."
  }
}

run "public_image_x86" {
  command = plan

  variables {
    image            = "ghcr.io/example/worker-microvm@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    cpu_architecture = "X86_64"
  }

  assert {
    condition     = one(awscc_lambda_microvm_image.worker.cpu_configurations).architecture == "X86_64"
    error_message = "cpu_architecture must reach the image."
  }

  assert {
    condition     = local.ecr_repository == null
    error_message = "An image outside ECR needs no ECR right."
  }
}

# --- validations ---

run "rejects_image_tag" {
  command = plan

  variables {
    image = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-microvm:1.12.2"
  }

  expect_failures = [var.image]
}

run "rejects_other_memory" {
  command = plan

  variables {
    memory = 3072
  }

  expect_failures = [var.memory]
}

run "rejects_bad_architecture" {
  command = plan

  variables {
    cpu_architecture = "ARM_64"
  }

  expect_failures = [var.cpu_architecture]
}
