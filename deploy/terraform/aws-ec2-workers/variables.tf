variable "ami_id" {
  description = "Amazon Linux 2023 AMI of the hosts. Null: the latest one at each apply, so an apply after a new release replaces the hosts (drained first)."
  type        = string
  default     = null
}

variable "assign_public_ip" {
  description = "Give the hosts a public IP. Needed in a public subnet without a NAT gateway. No port is open either way."
  type        = bool
  default     = false
}

variable "extra_environment" {
  description = "Additional agent settings, e.g. STACKD_DOCKER_MEMORY or STACKD_HOOK_TIMEOUT_SECONDS. The settings this module manages and the tokens are refused."
  type        = map(string)
  default     = {}

  validation {
    condition = length(setintersection(keys(var.extra_environment), [
      "STACKD_API_URL",
      "STACKD_LAUNCH_TOKEN",
      "STACKD_ONE_SHOT",
      "STACKD_PLUGIN_CACHE_DIR",
      "STACKD_POOL_TOKEN",
      "STACKD_POOL_TOKEN_FILE",
      "STACKD_RUNNER",
      "STACKD_RUNNER_IMAGES",
      "STACKD_WORKER_LABELS",
      "STACKD_WORKER_NAME",
      "STACKD_WORKSPACE_ROOT",
    ])) == 0
    error_message = "extra_environment must not set a setting this module manages nor any token."
  }

  validation {
    condition     = lookup(var.extra_environment, "STACKD_DOCKER_NETWORK", "") != "host"
    error_message = "STACKD_DOCKER_NETWORK must not be host: the jobs could read the host's AWS credentials."
  }

  validation {
    condition     = alltrue([for k, v in var.extra_environment : can(regex("^[A-Z][A-Z0-9_]*$", k)) && !strcontains(v, "\n")])
    error_message = "extra_environment takes environment variable names, and values on one line."
  }
}

variable "host_count" {
  description = "Number of EC2 hosts."
  type        = number
  default     = 1

  validation {
    condition     = var.host_count >= 1 && floor(var.host_count) == var.host_count
    error_message = "host_count must be a whole number, 1 or more."
  }
}

variable "instance_type" {
  description = "EC2 instance type; its architecture picks the AMI, and the images must exist for it. Plan about 1 vCPU and 2 GiB per worker."
  type        = string
  default     = "t3.medium"
}

variable "log_retention_days" {
  description = "Retention of the agents' CloudWatch log group, in days."
  type        = number
  default     = 30
}

variable "name" {
  description = "Name of the Auto Scaling group and prefix of the other resources."
  type        = string
  default     = "stackd-workers"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-]{0,31}$", var.name))
    error_message = "name must start with a letter and hold up to 32 letters, digits or hyphens."
  }
}

variable "pool_token_kms_key_arn" {
  description = "KMS key of the pool token's parameter, when it is not the default aws/ssm key."
  type        = string
  default     = null
}

variable "pool_token_parameter_name" {
  description = "Name of the SSM parameter (SecureString) holding the Stackd pool's token. Created outside of this module, so that the token is in no state."
  type        = string

  validation {
    condition     = can(regex("^[a-zA-Z0-9_./-]+$", var.pool_token_parameter_name))
    error_message = "pool_token_parameter_name must be a parameter name (not an ARN)."
  }
}

variable "runner_images" {
  description = "Runner image per tool version (STACKD_RUNNER_IMAGES), pinned by digest: { \"opentofu:1.12.2\" = \"<repository>@sha256:<digest>\", \"terraform:1.14.9\" = … }."
  type        = map(string)

  validation {
    condition = length(var.runner_images) > 0 && alltrue([
      for tool, image in var.runner_images :
      can(regex("^(opentofu|terraform):[0-9][0-9A-Za-z.-]*$", tool)) && can(regex("^[^@\\s'\"$`]+@sha256:[0-9a-f]{64}$", image))
    ])
    error_message = "runner_images must map opentofu:<version> or terraform:<version> to <repository>@sha256:<64 hex characters>."
  }
}

variable "security_group_ids" {
  description = "Security groups of the hosts. Empty: the module creates one allowing all egress and no ingress."
  type        = list(string)
  default     = []
}

variable "stackd_api_url" {
  description = "Base URL of the Stackd API as the hosts reach it, e.g. https://stackd.example.com."
  type        = string

  validation {
    condition     = can(regex("^https://[^/?#\\s'\"]+(/[^?#\\s'\"]*)?$", var.stackd_api_url))
    error_message = "stackd_api_url must be an https:// URL without query, fragment, spaces or quotes."
  }
}

variable "stop_grace_seconds" {
  description = "How long a stopped worker gets to finish its job before it is killed. At least max(drain timeout, apply budget + 300) + cancel grace + 30: 1350 with Stackd's defaults, rounded up."
  type        = number
  default     = 1380

  validation {
    condition     = var.stop_grace_seconds >= 60 && var.stop_grace_seconds <= 7000
    error_message = "stop_grace_seconds must be between 60 and 7000 (AWS holds a leaving host for 7200 s at most)."
  }
}

variable "subnet_ids" {
  description = "Subnets of the hosts. They need egress to Stackd and to whatever the jobs reach."
  type        = list(string)

  validation {
    condition     = length(var.subnet_ids) > 0
    error_message = "subnet_ids must name at least one subnet."
  }
}

variable "tags" {
  description = "Tags added to every resource."
  type        = map(string)
  default     = {}
}

variable "volume_size_gib" {
  description = "Root volume of a host: images, provider cache and workspaces."
  type        = number
  default     = 50
}

variable "worker_image" {
  description = "Agent image (worker/Dockerfile, published with each release), pinned by digest: <repository>@sha256:<digest>."
  type        = string

  validation {
    condition     = can(regex("^[^@\\s'\"$`]+@sha256:[0-9a-f]{64}$", var.worker_image))
    error_message = "worker_image must be pinned by digest: <repository>@sha256:<64 hex characters>."
  }
}

variable "worker_labels" {
  description = "Labels the workers declare (STACKD_WORKER_LABELS), added under their pool's labels."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([
      for k, v in var.worker_labels : can(regex("^[^,=\\s]+$", k)) && can(regex("^[^,=\\n]*$", v))
    ])
    error_message = "worker_labels keys must be non-empty without ',', '=' or spaces; values must not contain ',' or '='."
  }
}

variable "workers_per_host" {
  description = "Agents on each host, one job at a time each. Prefer this to STACKD_MAX_CONCURRENT_JOBS: an on-demand pool counts idle workers, not free slots."
  type        = number
  default     = 2

  validation {
    condition     = var.workers_per_host >= 1 && var.workers_per_host <= 50 && floor(var.workers_per_host) == var.workers_per_host
    error_message = "workers_per_host must be a whole number between 1 and 50."
  }
}
