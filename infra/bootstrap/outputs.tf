output "account_id" { value = local.account_id }
output "region" { value = var.region }
output "tfstate_bucket" { value = aws_s3_bucket.tfstate.bucket }
output "simulator_ecr_url" { value = aws_ecr_repository.simulator.repository_url }
output "github_deploy_role_arn" { value = aws_iam_role.github_deploy.arn }
output "github_variables" {
  description = "Set these as GitHub repository variables (Settings > Secrets and variables > Actions > Variables)"
  value = {
    AWS_DEPLOY_ROLE_ARN = aws_iam_role.github_deploy.arn
    AWS_REGION          = var.region
    TF_STATE_BUCKET     = aws_s3_bucket.tfstate.bucket
    SIMULATOR_ECR_URL   = aws_ecr_repository.simulator.repository_url
  }
}
