output "autoscaling_group_name" {
  description = "Auto Scaling group of the hosts."
  value       = aws_autoscaling_group.host.name
}

output "host_role_arn" {
  description = "IAM role of the hosts."
  value       = aws_iam_role.host.arn
}

output "log_group_name" {
  description = "CloudWatch log group of the agents (one stream per worker)."
  value       = aws_cloudwatch_log_group.worker.name
}

output "security_group_ids" {
  description = "Security groups of the hosts."
  value       = local.security_group_ids
}
