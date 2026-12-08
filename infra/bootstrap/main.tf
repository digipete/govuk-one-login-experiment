# One-off foundation for the pipeline. Run ONCE per AWS account by a human with admin
# rights:  bash scripts/aws/bootstrap.sh
# Creates: Terraform state bucket, GitHub OIDC trust + deploy role, ECR repo for the simulator.
# Removed by:  bash scripts/aws/teardown.sh all   (after the environments are destroyed)

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  # State is kept locally (infra/bootstrap/terraform.tfstate, git-ignored) and a backup copy
  # is uploaded to the state bucket by bootstrap.sh. It holds no secrets.
}

provider "aws" {
  region = var.region
  default_tags { tags = local.tags }
}

data "aws_caller_identity" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  tags = {
    Project   = var.project
    Component = "bootstrap"
    ManagedBy = "terraform"
    Repo      = var.github_repo
  }
}

# ---------- Terraform state for the environments ----------
resource "aws_s3_bucket" "tfstate" {
  bucket        = "${var.project}-tfstate-${local.account_id}"
  force_destroy = true # teardown must be able to remove it even though it holds old state versions
}
resource "aws_s3_bucket_versioning" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_server_side_encryption_configuration" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}
resource "aws_s3_bucket_public_access_block" "tfstate" {
  bucket                  = aws_s3_bucket.tfstate.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_s3_bucket_policy" "tfstate_tls_only" {
  bucket = aws_s3_bucket.tfstate.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.tfstate.arn, "${aws_s3_bucket.tfstate.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

# ---------- Container image registry for the One Login simulator ----------
resource "aws_ecr_repository" "simulator" {
  name                 = "${var.project}-simulator"
  force_delete         = true
  image_tag_mutability = "MUTABLE"
  image_scanning_configuration { scan_on_push = true }
}
resource "aws_ecr_lifecycle_policy" "simulator" {
  repository = aws_ecr_repository.simulator.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 5 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 5 }
      action       = { type = "expire" }
    }]
  })
}

# ---------- GitHub Actions -> AWS without stored keys (OIDC federation) ----------
resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_github_oidc_provider ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}
data "aws_iam_openid_connect_provider" "github" {
  count = var.create_github_oidc_provider ? 0 : 1
  url   = "https://token.actions.githubusercontent.com"
}
locals {
  github_oidc_arn = var.create_github_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : data.aws_iam_openid_connect_provider.github[0].arn
}

# "owner/name" + "ownerId/repoId" -> "owner@ownerId/name@repoId" (GitHub's ID-based OIDC subject)
locals {
  repo_parts    = split("/", var.github_repo)
  repo_id_parts = split("/", var.github_repo_ids)
  repo_with_ids = var.github_repo_ids == "" ? "" : "${local.repo_parts[0]}@${local.repo_id_parts[0]}/${local.repo_parts[1]}@${local.repo_id_parts[1]}"
}

resource "aws_iam_role" "github_deploy" {
  name        = "${var.project}-github-deploy"
  description = "Assumed by GitHub Actions (${var.github_repo}) to deploy and destroy the service"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = local.github_oidc_arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = { "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" }
        # Only jobs bound to these GitHub Environments in this repo can assume the role.
        # Both subject formats GitHub uses: repo:owner/name:… and repo:owner@ownerId/name@repoId:…
        StringLike = {
          "token.actions.githubusercontent.com:sub" = concat(
            [for e in var.github_environments : "repo:${var.github_repo}:environment:${e}"],
            var.github_repo_ids == "" ? [] : [for e in var.github_environments : "repo:${local.repo_with_ids}:environment:${e}"]
          )
        }
      }
    }]
  })
  max_session_duration = 3600
}

# Broad service permissions, but IAM is limited to roles/policies named "<project>-*",
# so the pipeline cannot touch any other identity in the account.
resource "aws_iam_role_policy_attachment" "github_deploy_poweruser" {
  role       = aws_iam_role.github_deploy.name
  policy_arn = "arn:aws:iam::aws:policy/PowerUserAccess"
}
resource "aws_iam_role_policy" "github_deploy_iam" {
  role = aws_iam_role.github_deploy.name
  name = "scoped-iam"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ManageProjectRoles"
        Effect = "Allow"
        Action = [
          "iam:CreateRole", "iam:DeleteRole", "iam:GetRole", "iam:UpdateRole", "iam:TagRole", "iam:UntagRole",
          "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:GetRolePolicy",
          "iam:ListRolePolicies", "iam:ListAttachedRolePolicies", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
          "iam:ListInstanceProfilesForRole", "iam:PassRole"
        ]
        Resource = "arn:aws:iam::${local.account_id}:role/${var.project}-*"
      },
      {
        Sid      = "DenyChangingOwnRole"
        Effect   = "Deny"
        Action   = ["iam:*"]
        Resource = aws_iam_role.github_deploy.arn
      }
    ]
  })
}
