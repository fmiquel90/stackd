variable "base_image_version" {
  description = "Version of Lambda's managed base image (al2023-1). AWS retires old ones, and an image built on an expired version no longer runs: raise it to rebuild. X86_64 needs 3 or later."
  type        = string
  default     = "4"
}

variable "cpu_architecture" {
  description = "CPU architecture of the MicroVMs; the worker image must be built for it."
  type        = string
  default     = "ARM64"

  validation {
    condition     = contains(["ARM64", "X86_64"], var.cpu_architecture)
    error_message = "cpu_architecture must be ARM64 or X86_64."
  }
}

variable "image" {
  description = "Worker image (deploy/images/worker-fargate.Dockerfile, target microvm), pinned by digest: <repository>@sha256:<digest>. In this account's ECR, or public."
  type        = string

  validation {
    condition     = can(regex("^[^@\\s]+@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must be pinned by digest: <repository>@sha256:<64 hex characters>."
  }
}

variable "log_retention_days" {
  description = "Retention of the image build's CloudWatch log group, in days."
  type        = number
  default     = 30
}

variable "memory" {
  description = "Baseline memory in MiB. vCPUs follow (1 per 2 GiB) and so does the disk (32 GB at 2048); a MicroVM bursts to 4 times its baseline."
  type        = number
  default     = 2048

  validation {
    condition     = contains([512, 1024, 2048, 4096, 8192], var.memory)
    error_message = "memory must be one of 512, 1024, 2048, 4096, 8192."
  }
}

variable "name" {
  description = "Name of the MicroVM image and prefix of the resources around it. One per tool and version, e.g. stackd-worker-terraform."
  type        = string
  default     = "stackd-worker-opentofu"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-]{0,31}$", var.name))
    error_message = "name must start with a letter and hold up to 32 letters, digits or hyphens."
  }
}

variable "tags" {
  description = "Tags added to every resource."
  type        = map(string)
  default     = {}
}
