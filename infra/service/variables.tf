variable "env" {
  description = "Environment name: dev, integration, ..."
  type        = string
}
variable "region" {
  type    = string
  default = "eu-west-2"
}
variable "project" {
  type    = string
  default = "govuk-ol"
}
variable "github_repo" {
  type    = string
  default = "digipete/govuk-one-login-experiment"
}

# ---------- Identity provider ----------
variable "use_simulator" {
  description = "true: deploy the One Login simulator alongside the app and point the app at it. false: use real One Login (oidc_* variables)."
  type        = bool
  default     = false
}
variable "simulator_image_uri" {
  description = "ECR image (with digest) built from infra/simulator/Dockerfile. Required when use_simulator = true."
  type        = string
  default     = ""
}
variable "simulator_reserved_concurrency" {
  description = "The simulator keeps auth codes in memory, so it must run as ONE copy. Needs the account's concurrency limit to be > 100; set -1 on new accounts with a limit of 10 (works, but rare parallel requests may fail)."
  type        = number
  default     = 1
}
variable "oidc_issuer" {
  description = "Real One Login issuer, e.g. https://oidc.integration.account.gov.uk/ (ignored with the simulator)"
  type        = string
  default     = ""
}
variable "oidc_client_id" {
  description = "Client ID from the One Login admin tool (ignored with the simulator)"
  type        = string
  default     = ""
}
variable "iv_issuer" {
  type    = string
  default = ""
}
variable "iv_did_uri" {
  type    = string
  default = ""
}
variable "oidc_scopes" {
  type    = string
  default = "openid email phone"
}

# ---------- App ----------
variable "app_zip" {
  description = "Path to the Lambda package built by scripts/package-lambda.sh"
  type        = string
  default     = "../../dist/app.zip"
}
variable "lambda_adapter_layer_version" {
  description = "AWS Lambda Web Adapter layer version (https://github.com/awslabs/aws-lambda-web-adapter)"
  type        = number
  default     = 30
}
variable "frontend_return_urls" {
  description = "Exact front-end URLs (origin + path) users may be sent back to after sign-in/sign-out"
  type        = list(string)
  default     = []
}
variable "frontend_trusted_principals" {
  description = "IAM principal ARNs (any account) allowed to assume the front-end caller role. Empty = principals in this account only."
  type        = list(string)
  default     = []
}

# ---------- Operations ----------
variable "alert_emails" {
  description = "Addresses that receive alarm emails. Each must click the confirmation link AWS sends."
  type        = list(string)
  default     = []
}
variable "log_retention_days" {
  type    = number
  default = 30
}

variable "require_prototype_password" {
  description = "Put the prototype behind HTTP basic auth (password generated into Secrets Manager). Set false only to make it deliberately public."
  type        = bool
  default     = true
}
variable "prototype_username" {
  description = "User name for the prototype's HTTP basic auth"
  type        = string
  default     = "prototype"
}
