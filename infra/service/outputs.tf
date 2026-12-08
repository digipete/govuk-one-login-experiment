output "app_url" {
  description = "Public URL of the relying party"
  value       = local.app_url
}
output "simulator_url" { value = local.sim_url }
output "oidc_issuer" { value = local.oidc_issuer }
output "oidc_client_id" { value = local.oidc_client_id }
output "callback_url" {
  description = "Register this redirect URI in the One Login admin tool (real environments)"
  value       = local.callback_url
}
output "post_logout_redirect_url" { value = local.signed_out_url }
output "rp_public_key_pem" {
  description = "Register this public key in the One Login admin tool (real environments)"
  value       = tls_private_key.rp.public_key_pem
}
output "internal_api_base_url" { value = "${local.app_url}/internal/v1" }
output "frontend_caller_role_arn" {
  description = "The front-end server assumes this role and SigV4-signs /internal/* calls"
  value       = aws_iam_role.frontend_caller.arn
}
output "app_function_name" { value = aws_lambda_function.app.function_name }
output "app_alias_name" { value = aws_lambda_alias.app_live.name }
output "app_log_group" { value = aws_cloudwatch_log_group.app.name }
output "dynamodb_table" { value = aws_dynamodb_table.app.name }
output "alerts_topic_arn" { value = aws_sns_topic.alerts.arn }
output "dashboard_url" {
  value = "https://${local.region}.console.aws.amazon.com/cloudwatch/home?region=${local.region}#dashboards/dashboard/${aws_cloudwatch_dashboard.main.dashboard_name}"
}
output "alarms_url" {
  value = "https://${local.region}.console.aws.amazon.com/cloudwatch/home?region=${local.region}#alarmsV2:?search=${local.name}"
}
output "logs_insights_url" {
  value = "https://${local.region}.console.aws.amazon.com/cloudwatch/home?region=${local.region}#logsV2:logs-insights"
}
output "prototype_username" { value = var.require_prototype_password ? var.prototype_username : null }
output "prototype_password_secret_arn" {
  description = "Secrets Manager secret holding the prototype's basic-auth password"
  value       = aws_secretsmanager_secret.prototype_password.arn
}
