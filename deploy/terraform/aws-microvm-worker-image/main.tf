# The Lambda MicroVM image of the on-demand Stackd workers (SPECS §7.6): the worker image
# (deploy/images/worker-fargate.Dockerfile, target `microvm`), started once by Lambda and
# snapshotted. aws-ondemand-workers launches one MicroVM of it per job.
#
#   ECR image (digest) ◀─FROM─ Dockerfile ─zip─▶ S3 ─▶ Lambda builds, calls /ready, snapshots

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "aws_region" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  region     = data.aws_region.current.region

  # The whole code artifact: everything was built, verified and pinned in the worker image.
  dockerfile = "FROM ${var.image}\n"

  # <account>.dkr.ecr.<region>.<suffix>/<repository>@sha256:… — null for another registry.
  ecr            = try(regex("^(?P<account>[0-9]{12})\\.dkr\\.ecr\\.(?P<region>[a-z0-9-]+)\\.[^/]+/(?P<repository>[^@]+)@", var.image), null)
  ecr_repository = local.ecr == null ? null : "arn:${local.partition}:ecr:${local.ecr.region}:${local.ecr.account}:repository/${local.ecr.repository}"
}

# --- code artifact ---

# Through a resource, so that a new Dockerfile defers the archive to the apply: read during the
# plan, the zip would be missing from an apply run on another machine (as Stackd's are).
resource "terraform_data" "dockerfile" {
  input = local.dockerfile
}

data "archive_file" "artifact" {
  type        = "zip"
  output_path = "${path.module}/.terraform/${var.name}.zip"

  source {
    filename = "Dockerfile"
    content  = terraform_data.dockerfile.output
  }
}

resource "aws_s3_bucket" "artifact" {
  bucket_prefix = "${lower(var.name)}-"
  force_destroy = true # nothing but the generated Dockerfile

  tags = var.tags
}

resource "aws_s3_bucket_public_access_block" "artifact" {
  bucket = aws_s3_bucket.artifact.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_object" "artifact" {
  bucket = aws_s3_bucket.artifact.id
  key    = "${sha256(local.dockerfile)}.zip"
  source = data.archive_file.artifact.output_path

  tags = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

# --- build role ---

resource "aws_cloudwatch_log_group" "build" {
  name              = "/aws/lambda-microvms/${var.name}-build"
  retention_in_days = var.log_retention_days

  tags = var.tags
}

resource "aws_iam_role" "build" {
  name = "${var.name}-build"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
        ArnLike      = { "aws:SourceArn" = "arn:${local.partition}:lambda:${local.region}:${local.account_id}:microvm-image:*" }
      }
    }]
  })

  tags = var.tags
}

resource "aws_iam_role_policy" "build" {
  name = "build-image"
  role = aws_iam_role.build.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Sid      = "ReadCodeArtifact"
          Effect   = "Allow"
          Action   = "s3:GetObject"
          Resource = "${aws_s3_bucket.artifact.arn}/*"
        },
        {
          Sid      = "WriteBuildLogs"
          Effect   = "Allow"
          Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
          Resource = "${aws_cloudwatch_log_group.build.arn}:*"
        },
      ],
      [for repository in compact([local.ecr_repository]) : {
        Sid      = "PullWorkerImage"
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = repository
      }],
      [for repository in compact([local.ecr_repository]) : {
        # Takes no resource-level permission.
        Sid      = "LogInToEcr"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      }],
    )
  })
}

# --- image ---

resource "awscc_lambda_microvm_image" "worker" {
  name        = var.name
  description = "Stackd on-demand worker"

  base_image_arn     = "arn:${local.partition}:lambda:${local.region}:aws:microvm-image:al2023-1"
  base_image_version = var.base_image_version
  build_role_arn     = aws_iam_role.build.arn
  code_artifact      = { uri = "s3://${aws_s3_object.artifact.bucket}/${aws_s3_object.artifact.key}" }

  cpu_configurations = [{ architecture = var.cpu_architecture == "ARM64" ? "ARM_64" : "X86_64" }]
  resources          = [{ minimum_memory_in_mi_b = var.memory }]

  # The standard capabilities: `/ready` fails the build if one the agent needs is missing.
  additional_os_capabilities = []
  # Settings and token come with each launch: what is set here is in every MicroVM's snapshot.
  environment_variables = []

  egress_network_connectors = ["arn:${local.partition}:lambda:${local.region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS"]

  # worker/agent/microvm.py. Suspend and resume are not used, and it terminates its MicroVM itself.
  hooks = {
    port = 9000
    microvm_image_hooks = {
      ready                       = "ENABLED"
      ready_timeout_in_seconds    = 120
      validate                    = "ENABLED"
      validate_timeout_in_seconds = 120
    }
    microvm_hooks = {
      run                    = "ENABLED"
      run_timeout_in_seconds = 30
    }
  }

  logging = { cloudwatch = { log_group = aws_cloudwatch_log_group.build.name } }

  tags = [for k, v in var.tags : { key = k, value = v }]

  depends_on = [aws_iam_role_policy.build]
}
