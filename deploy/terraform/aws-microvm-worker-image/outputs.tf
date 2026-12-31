output "build_log_group_name" {
  description = "CloudWatch log group of the image build (Dockerfile, /ready and /validate)."
  value       = aws_cloudwatch_log_group.build.name
}

output "microvm" {
  description = "The image and the version to launch: aws-ondemand-workers' `microvm` input."
  value = {
    image_arn     = awscc_lambda_microvm_image.worker.image_arn
    image_version = awscc_lambda_microvm_image.worker.latest_active_image_version
  }
}
