# The host's role: read the pool token, pull the images, ship the logs, say that it has drained. Job
# containers can't reach it (metadata_options in main.tf), but whoever is root on the host can.
resource "aws_iam_role" "host" {
  name = "${var.name}-host"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = var.tags
}

resource "aws_iam_instance_profile" "host" {
  name = "${var.name}-host"
  role = aws_iam_role.host.name

  tags = var.tags
}

resource "aws_iam_role_policy" "host" {
  name = "run-workers"
  role = aws_iam_role.host.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Sid      = "ReadPoolToken"
          Effect   = "Allow"
          Action   = "ssm:GetParameter"
          Resource = "arn:${local.partition}:ssm:${local.region}:${local.account_id}:parameter/${trimprefix(var.pool_token_parameter_name, "/")}"
        },
        {
          Sid      = "WriteLogs"
          Effect   = "Allow"
          Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
          Resource = "${aws_cloudwatch_log_group.worker.arn}:*"
        },
        {
          Sid      = "ReportDrained"
          Effect   = "Allow"
          Action   = "autoscaling:CompleteLifecycleAction"
          Resource = "arn:${local.partition}:autoscaling:${local.region}:${local.account_id}:autoScalingGroup:*:autoScalingGroupName/${var.name}"
        },
        {
          # A shell without SSH nor an open port: `aws ssm start-session`. Not the managed policy
          # AmazonSSMManagedInstanceCore, which also reads every parameter of the account.
          Sid    = "OpenSessions"
          Effect = "Allow"
          Action = [
            "ssm:UpdateInstanceInformation",
            "ssmmessages:CreateControlChannel",
            "ssmmessages:CreateDataChannel",
            "ssmmessages:OpenControlChannel",
            "ssmmessages:OpenDataChannel",
          ]
          Resource = "*"
        },
      ],
      [for key in compact([var.pool_token_kms_key_arn]) : {
        Sid      = "DecryptPoolToken"
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = key
      }],
      length(local.ecr_images) == 0 ? [] : [
        {
          Sid    = "PullImages"
          Effect = "Allow"
          Action = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
          Resource = distinct([
            for image in local.ecr_images : "arn:${local.partition}:ecr:${image.region}:${image.account}:repository/${image.repository}"
          ])
        },
        {
          # Takes no resource-level permission.
          Sid      = "LogInToEcr"
          Effect   = "Allow"
          Action   = ["ecr:GetAuthorizationToken"]
          Resource = ["*"]
        },
      ],
    )
  })
}
