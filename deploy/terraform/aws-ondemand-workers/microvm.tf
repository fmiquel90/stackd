# compute = "lambda_microvm": one Lambda MicroVM per launch, of an image built by
# ../aws-microvm-worker-image.

locals {
  managed_connectors       = "arn:${local.partition}:lambda:${local.region}:aws:network-connector:aws-network-connector"
  microvm_egress_connector = try(coalesce(var.microvm.egress_connector_arn), "${local.managed_connectors}:INTERNET_EGRESS")
  # RunMicrovm and TerminateMicrovm are authorized on the image, not on the MicroVM.
  microvm_image_arns = compact([try(var.microvm.image_arn, null)])
}

# The MicroVM's own role: ship the logs, end itself. Unlike a Fargate task's execution role, its
# credentials are readable inside the MicroVM, by the jobs' commands (repo code) too — never add a
# right here. What they could do with it: write to this log group, and terminate a MicroVM of this
# image whose id they know. The jobs' cloud credentials come from Stackd's OIDC issuer (SPECS §10).
resource "aws_iam_role" "microvm" {
  count = local.fargate ? 0 : 1

  name = "${var.name}-microvm"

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

resource "aws_iam_role_policy" "microvm" {
  count = local.fargate ? 0 : 1

  name = "log-and-terminate"
  role = aws_iam_role.microvm[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "WriteLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.worker.arn}:*"
      },
      {
        Sid      = "TerminateItself"
        Effect   = "Allow"
        Action   = "lambda:TerminateMicrovm"
        Resource = local.microvm_image_arns
      },
    ]
  })

  lifecycle {
    precondition {
      condition     = var.microvm != null
      error_message = "compute = \"lambda_microvm\" needs microvm (the output of the aws-microvm-worker-image module)."
    }
    precondition {
      condition = (
        var.image == null && length(var.subnet_ids) == 0 && length(var.security_group_ids) == 0
        && !var.assign_public_ip && var.ephemeral_storage_gib == null
      )
      error_message = "image, subnet_ids, security_group_ids, assign_public_ip and ephemeral_storage_gib are for compute = \"fargate\" only."
    }
    precondition {
      # RunMicrovm takes 4,096 characters; the rest is the token, the launch id and the worker name.
      condition     = length(jsonencode(local.worker_environment)) <= 3500
      error_message = "extra_environment and worker_labels are too long for a MicroVM's launch payload (3,500 characters in all)."
    }
  }
}
