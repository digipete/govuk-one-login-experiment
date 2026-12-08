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
