terraform {
  # mock_provider in `tofu test`
  required_version = ">= 1.8"

  required_providers {
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.4, < 3.0"
    }
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0, < 7.0"
    }
    # The MicroVM image itself: up to 6.75.0, hashicorp/aws's aws_lambdamicrovms_image has neither
    # the lifecycle hooks (the agent starts on `/run`) nor the memory size.
    awscc = {
      source  = "hashicorp/awscc"
      version = ">= 1.112.0, < 2.0"
    }
  }
}
