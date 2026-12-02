terraform {
  required_version = ">= 1.10"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    tls     = { source = "hashicorp/tls", version = "~> 4.0" }
    random  = { source = "hashicorp/random", version = "~> 3.6" }
    archive = { source = "hashicorp/archive", version = "~> 2.7" }
  }
  # Partial config: bucket and key are passed by scripts/aws/deploy.sh (-backend-config),
  # so each environment has its own state file in the bootstrap bucket.
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = var.region
  # Every resource carries these tags, so scripts/aws/inventory.sh can find anything
  # left behind, and Cost Explorer can show the cost of this project per environment.
  default_tags {
    tags = {
      Project     = var.project
      Environment = var.env
      ManagedBy   = "terraform"
      Repo        = var.github_repo
    }
  }
}
