output "cluster_arn" {
  description = "ARN of the ECS cluster the worker tasks run in (null on Lambda MicroVMs)."
  value       = one(aws_ecs_cluster.main[*].arn)
}

output "launcher_log_group_name" {
  description = "CloudWatch log group of the launch workflow (ERROR level, no execution data)."
  value       = aws_cloudwatch_log_group.launcher.name
}

output "security_group_ids" {
  description = "Security groups of the worker tasks (empty on Lambda MicroVMs)."
  value       = local.security_group_ids
}

output "state_machine_arn" {
  description = "ARN of the launch workflow (one execution per launch, named after the launch id)."
  value       = aws_sfn_state_machine.launcher.arn
}

output "task_definition_arn" {
  description = "ARN of the worker task definition (null on Lambda MicroVMs)."
  value       = one(aws_ecs_task_definition.worker[*].arn)
}

output "wakeup_api_key" {
  description = "The pool's wake-up key: paste it into the pool's wakeup_api_key in Stackd."
  value       = aws_api_gateway_api_key.stackd.value
  sensitive   = true
}

output "wakeup_url" {
  description = "The pool's wake-up URL (no trailing slash: Stackd appends /launches/{id} and /probe)."
  value       = trimsuffix(aws_api_gateway_stage.wakeup.invoke_url, "/")
}

output "worker_log_group_name" {
  description = "CloudWatch log group of the workers (the agent's log lines)."
  value       = aws_cloudwatch_log_group.worker.name
}
