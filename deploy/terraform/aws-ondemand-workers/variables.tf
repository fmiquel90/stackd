variable "api_throttle_burst_limit" {
  description = "Wake-up API burst limit (requests). Stackd sends at most a pool's max_launches wake-ups per 10 s, plus a re-send every 30 s per pending launch."
  type        = number
  default     = 20
}

variable "api_throttle_rate_limit" {
  description = "Wake-up API steady-state rate limit (requests per second)."
  type        = number
  default     = 10
}

variable "assign_public_ip" {
  description = "Fargate only: give the worker tasks a public IP. Needed in a public subnet without a NAT gateway: the worker must reach Stackd, the git host, the provider registries and the cloud APIs."
  type        = bool
  default     = false
}

variable "compute" {
  description = "What runs a launched worker: \"fargate\" (ECS Fargate; needs image and subnet_ids) or \"lambda_microvm\" (AWS Lambda MicroVMs; needs microvm)."
  type        = string
  default     = "fargate"

  validation {
    condition     = contains(["fargate", "lambda_microvm"], var.compute)
    error_message = "compute must be \"fargate\" or \"lambda_microvm\"."
  }
}

variable "container_insights" {
  description = "Enable CloudWatch Container Insights on the ECS cluster (billed per metric)."
  type        = bool
  default     = false
}

variable "cpu" {
  description = "Fargate only (a MicroVM's size is its image's): task CPU units (1024 = 1 vCPU). Must form a valid Fargate combination with memory."
  type        = number
  default     = 1024

  validation {
    condition     = contains([256, 512, 1024, 2048, 4096, 8192, 16384], var.cpu)
    error_message = "cpu must be one of 256, 512, 1024, 2048, 4096, 8192, 16384."
  }
}

variable "cpu_architecture" {
  description = "Fargate only (a MicroVM's is its image's): CPU architecture of the worker tasks; the image must be built for it."
  type        = string
  default     = "X86_64"

  validation {
    condition     = contains(["X86_64", "ARM64"], var.cpu_architecture)
    error_message = "cpu_architecture must be X86_64 or ARM64."
  }
}

variable "ephemeral_storage_gib" {
  description = "Fargate only: task ephemeral storage in GiB (21-200). Null keeps the Fargate default (20 GiB). The checkout, the providers and the plan live there."
  type        = number
  default     = null

  validation {
    condition     = var.ephemeral_storage_gib == null || (coalesce(var.ephemeral_storage_gib, 21) >= 21 && coalesce(var.ephemeral_storage_gib, 21) <= 200)
    error_message = "ephemeral_storage_gib must be between 21 and 200."
  }
}

variable "extra_environment" {
  description = "Additional agent settings for the worker container, e.g. STACKD_HOOK_TIMEOUT_SECONDS. The launch token, the pool token and the settings this module manages are refused."
  type        = map(string)
  default     = {}

  validation {
    condition = length(setintersection(keys(var.extra_environment), [
      "STACKD_API_URL",
      "STACKD_LAUNCH_ID",
      "STACKD_LAUNCH_TOKEN",
      "STACKD_ONE_SHOT",
      "STACKD_ONE_SHOT_IDLE_SECONDS",
      "STACKD_POOL_TOKEN",
      "STACKD_POOL_TOKEN_FILE",
      "STACKD_RUNNER",
      "STACKD_WORKER_LABELS",
      "STACKD_WORKER_NAME",
    ])) == 0
    error_message = "extra_environment must not set a setting this module manages (API URL, runner, one-shot, labels, name) nor any token."
  }
}

variable "image" {
  description = "Fargate only: worker image (deploy/images/worker-fargate.Dockerfile), pinned by digest: <repository>@sha256:<digest>."
  type        = string
  default     = null

  validation {
    condition     = var.image == null || can(regex("^[^@\\s]+@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must be pinned by digest: <repository>@sha256:<64 hex characters>."
  }
}

variable "launch_timeout_seconds" {
  description = "Upper bound of one launch workflow execution (token, RunTask, status report). It does not bound the worker: the agent bounds its own lifetime."
  type        = number
  default     = 300

  validation {
    condition     = var.launch_timeout_seconds >= 60 && var.launch_timeout_seconds <= 3600
    error_message = "launch_timeout_seconds must be between 60 and 3600."
  }
}

variable "log_retention_days" {
  description = "Retention of the worker and launcher CloudWatch log groups, in days."
  type        = number
  default     = 30
}

variable "memory" {
  description = "Fargate only (a MicroVM's size is its image's): task memory in MiB. Must form a valid Fargate combination with cpu."
  type        = number
  default     = 2048
}

variable "microvm" {
  description = "Lambda MicroVMs only: the image to launch, i.e. the `microvm` output of the aws-microvm-worker-image module. egress_connector_arn: a Lambda network connector (VPC egress) to use instead of the managed internet egress."
  type = object({
    image_arn            = string
    image_version        = string
    egress_connector_arn = optional(string)
  })
  default = null
}

variable "name" {
  description = "Name prefix of every resource; also prefixes the worker names shown in Stackd."
  type        = string
  default     = "stackd-ondemand"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-]{0,31}$", var.name))
    error_message = "name must start with a letter and hold up to 32 letters, digits or hyphens."
  }
}

variable "one_shot_idle_seconds" {
  description = "How long a launched worker waits for its job before it exits (STACKD_ONE_SHOT_IDLE_SECONDS)."
  type        = number
  default     = 120
}

variable "pool_token" {
  description = "Token of the Stackd on-demand worker pool. Held by the EventBridge connection (a Secrets Manager secret); never given to the worker tasks. It also lands in this module's state: protect the state."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.pool_token) >= 16 && can(regex("^[\\x21-\\x7e]+$", var.pool_token))
    error_message = "pool_token must be the pool's token (printable, no spaces)."
  }
}

variable "security_group_ids" {
  description = "Fargate only: security groups of the worker tasks. Empty: the module creates one allowing all egress and no ingress."
  type        = list(string)
  default     = []
}

variable "stackd_api_url" {
  description = "Base URL of the Stackd API as the workers and the launcher reach it, e.g. https://stackd.example.com. HTTPS only (Step Functions HTTP tasks call HTTPS endpoints only)."
  type        = string

  validation {
    condition     = can(regex("^https://[^/?#\\s'\"]+(/[^?#\\s'\"]*)?$", var.stackd_api_url))
    error_message = "stackd_api_url must be an https:// URL without query, fragment, spaces or quotes."
  }
}

variable "subnet_ids" {
  description = "Fargate only: subnets of the worker tasks (awsvpc). They need egress to Stackd and to whatever the jobs reach."
  type        = list(string)
  default     = []
}

variable "tags" {
  description = "Tags added to every resource (and propagated to the worker tasks)."
  type        = map(string)
  default     = {}
}

variable "worker_labels" {
  description = "Labels the launched workers declare (STACKD_WORKER_LABELS), added under their pool's labels."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([
      for k, v in var.worker_labels : can(regex("^[^,=\\s]+$", k)) && can(regex("^[^,=]*$", v))
    ])
    error_message = "worker_labels keys must be non-empty without ',', '=' or spaces; values must not contain ',' or '='."
  }
}
