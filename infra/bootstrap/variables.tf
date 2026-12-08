variable "region" {
  type    = string
  default = "eu-west-2"
}
variable "project" {
  description = "Prefix for every resource name. Changing it after creation recreates everything."
  type        = string
  default     = "govuk-ol"
}
variable "github_repo" {
  description = "owner/name of the repository whose workflows may deploy"
  type        = string
  default     = "digipete/govuk-one-login-experiment"
}
# Newer repositories send an OIDC subject like repo:owner@ownerId/name@repoId:environment:dev.
# The numeric IDs never change, even if the repository is renamed or its name reused.
variable "github_repo_ids" {
  description = "Numeric GitHub IDs as ownerId/repoId. Empty: accept only the repo:owner/name subject format"
  type        = string
  default     = "10462419/1478054513"
}
variable "github_environments" {
  description = "GitHub Environments allowed to assume the deploy role"
  type        = list(string)
  default     = ["dev", "integration"]
}
variable "create_github_oidc_provider" {
  description = "false if this AWS account already has the token.actions.githubusercontent.com provider (only one is allowed per account)"
  type        = bool
  default     = true
}
