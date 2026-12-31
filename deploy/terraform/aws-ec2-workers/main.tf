# Permanent Stackd workers on dedicated EC2 hosts (docs/guide/ec2-workers.md):
#
#   Stackd ◀──claim, report (https, outbound only)── agent ×N on each host
#   agent ──Docker socket──▶ one fresh container per tofu command and per hook (STACKD_RUNNER=docker)
#
# The hosts are in an Auto Scaling group for two reasons, neither of them scaling: a dead host is
# replaced, and a host on its way out is held until its workers have drained.

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "aws_region" "current" {}

data "aws_subnet" "first" {
  id = var.subnet_ids[0]
}

data "aws_ec2_instance_type" "host" {
  instance_type = var.instance_type
}

data "aws_ssm_parameter" "ami" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-${local.architecture}"
}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  region     = data.aws_region.current.region

  architecture = contains(data.aws_ec2_instance_type.host.supported_architectures, "arm64") ? "arm64" : "x86_64"

  security_group_ids = length(var.security_group_ids) > 0 ? var.security_group_ids : aws_security_group.host[*].id

  workspace_root   = "/var/lib/stackd/workspaces"
  plugin_cache_dir = "/var/lib/stackd/plugin-cache"

  worker_environment = merge(var.extra_environment, {
    STACKD_API_URL          = trimsuffix(var.stackd_api_url, "/")
    STACKD_RUNNER           = "docker"
    STACKD_RUNNER_IMAGES    = jsonencode(var.runner_images)
    STACKD_WORKER_LABELS    = join(",", [for k, v in var.worker_labels : "${k}=${v}"])
    STACKD_POOL_TOKEN_FILE  = "/run/stackd/pool/token"
    STACKD_WORKSPACE_ROOT   = local.workspace_root
    STACKD_PLUGIN_CACHE_DIR = local.plugin_cache_dir
  })

  images = distinct(concat([var.worker_image], values(var.runner_images)))
  # <account>.dkr.ecr.<region>.<suffix>/<repository>@sha256:… — the others are pulled anonymously.
  ecr_images = [
    for image in local.images :
    regex("^(?P<registry>(?P<account>[0-9]{12})\\.dkr\\.ecr\\.(?P<region>[a-z0-9-]+)\\.[^/]+)/(?P<repository>[^@]+)@", image)
    if can(regex("^[0-9]{12}\\.dkr\\.ecr\\.", image))
  ]

  lifecycle_hook_name = "drain-workers"
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/stackd/${var.name}"
  retention_in_days = var.log_retention_days

  tags = var.tags
}

resource "aws_security_group" "host" {
  count = length(var.security_group_ids) == 0 ? 1 : 0

  name        = "${var.name}-host"
  description = "Stackd worker hosts: egress only"
  vpc_id      = data.aws_subnet.first.vpc_id

  tags = var.tags
}

resource "aws_vpc_security_group_egress_rule" "host_ipv4" {
  count = length(var.security_group_ids) == 0 ? 1 : 0

  security_group_id = aws_security_group.host[0].id
  description       = "Stackd, git hosts, registries, cloud APIs"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "host_ipv6" {
  count = length(var.security_group_ids) == 0 ? 1 : 0

  security_group_id = aws_security_group.host[0].id
  description       = "Stackd, git hosts, registries, cloud APIs"
  ip_protocol       = "-1"
  cidr_ipv6         = "::/0"
}

resource "aws_launch_template" "host" {
  name_prefix            = "${var.name}-"
  image_id               = coalesce(var.ami_id, data.aws_ssm_parameter.ami.insecure_value)
  instance_type          = var.instance_type
  update_default_version = true

  iam_instance_profile {
    arn = aws_iam_instance_profile.host.arn
  }

  network_interfaces {
    associate_public_ip_address = var.assign_public_ip
    security_groups             = local.security_group_ids
  }

  # IMDSv2 with a single hop: the host reads its role, a container on the bridge network can't. The
  # jobs' cloud credentials come from Stackd's OIDC issuer (SPECS §10), never from the host.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  block_device_mappings {
    device_name = "/dev/xvda"

    ebs {
      volume_type           = "gp3"
      volume_size           = var.volume_size_gib
      encrypted             = true
      delete_on_termination = true
    }
  }

  # No secret here: user data is readable by whoever may describe the instance. The host fetches the
  # pool token itself.
  user_data = base64encode(templatefile("${path.module}/templates/user_data.sh.tftpl", {
    environment         = local.worker_environment
    images              = local.images
    lifecycle_hook_name = local.lifecycle_hook_name
    log_group_name      = aws_cloudwatch_log_group.worker.name
    name                = var.name
    plugin_cache_dir    = local.plugin_cache_dir
    pool_token_name     = var.pool_token_parameter_name
    region              = local.region
    registries          = { for image in local.ecr_images : image.registry => image.region... }
    stop_grace_seconds  = var.stop_grace_seconds
    worker_image        = var.worker_image
    workers_per_host    = var.workers_per_host
    workspace_root      = local.workspace_root
  }))

  tag_specifications {
    resource_type = "instance"
    tags          = merge(var.tags, { Name = var.name })
  }

  tag_specifications {
    resource_type = "volume"
    tags          = merge(var.tags, { Name = var.name })
  }

  tags = var.tags
}

resource "aws_autoscaling_group" "host" {
  name                = var.name
  vpc_zone_identifier = var.subnet_ids
  min_size            = var.host_count
  desired_capacity    = var.host_count
  max_size            = var.host_count * 2 # room for the replacements of a refresh, nothing scales

  launch_template {
    id      = aws_launch_template.host.id
    version = aws_launch_template.host.latest_version
  }

  # Whatever takes a host out (a refresh, a smaller host_count, a destroy), AWS waits for the host to
  # say that its workers have drained: templates/user_data.sh.tftpl, stackd-drain-watch. The timeout
  # is AWS's maximum, for a host that never answers. Inline rather than a resource of its own: that
  # one would be destroyed before the group, and cut the jobs of a `tofu destroy`.
  initial_lifecycle_hook {
    name                 = local.lifecycle_hook_name
    lifecycle_transition = "autoscaling:EC2_INSTANCE_TERMINATING"
    heartbeat_timeout    = 7200
    default_result       = "CONTINUE"
  }

  # A new launch template version replaces the hosts: the new ones first, then the old ones drain.
  instance_refresh {
    strategy = "Rolling"

    preferences {
      min_healthy_percentage = 100
      max_healthy_percentage = 200
      instance_warmup        = 180
    }
  }

  dynamic "tag" {
    for_each = var.tags

    content {
      key                 = tag.key
      value               = tag.value
      propagate_at_launch = false # the launch template tags the instances
    }
  }

  timeouts {
    delete = "130m" # the hosts drain first
  }

  # What a host needs from its first boot until the end of its drain: created before the hosts, and
  # destroyed after them.
  depends_on = [
    aws_iam_role_policy.host,
    aws_vpc_security_group_egress_rule.host_ipv4,
    aws_vpc_security_group_egress_rule.host_ipv6,
  ]
}
