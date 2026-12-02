#!/usr/bin/env bash
# Remove everything this project created in AWS.
#   bash scripts/aws/teardown.sh dev            one environment
#   bash scripts/aws/teardown.sh all            every environment, then the bootstrap
#   add --yes to skip the confirmation prompt (used by the destroy workflow)
# Ends by listing anything still tagged Project=govuk-ol (should be nothing).
source "$(dirname "$0")/common.sh"
TARGET="${1:?usage: teardown.sh <env|all> [--yes]}"
YES="${2:-}"

if [[ "$YES" != "--yes" ]]; then
  read -r -p "This permanently deletes '$TARGET' in account $ACCOUNT (data, users, keys, logs). Type the account ID to continue: " answer
  [[ "$answer" == "$ACCOUNT" ]] || { echo "Cancelled."; exit 1; }
fi

# Terraform needs a package file to evaluate the config, even when destroying.
if [[ ! -f "$ROOT/dist/app.zip" ]]; then
  mkdir -p "$ROOT/dist" && (cd "$ROOT/dist" && echo placeholder > p.txt && zip -q app.zip p.txt && rm p.txt)
fi

destroy_env() { # $1 env
  local env="$1"
  if ! aws s3api head-object --bucket "$TF_STATE_BUCKET" --key "service/$env.tfstate" >/dev/null 2>&1; then
    echo "No state for '$env' - nothing deployed there." >&2
    return 0
  fi
  echo "Destroying environment '$env'..." >&2
  service_init "$env"
  "$TF" -chdir="$ROOT/infra/service" destroy -input=false -auto-approve \
    -var-file="$ROOT/infra/envs/$env.tfvars" -var "region=$AWS_REGION" \
    -var "simulator_image_uri=destroying"
  aws s3 rm "s3://$TF_STATE_BUCKET/service/$env.tfstate" >/dev/null || true
}

if [[ "$TARGET" == "all" ]]; then
  for f in "$ROOT"/infra/envs/*.tfvars; do destroy_env "$(basename "$f" .tfvars)"; done
  echo "Destroying bootstrap (state bucket, ECR repo, GitHub deploy role)..." >&2
  cd "$ROOT/infra/bootstrap"
  [[ -f terraform.tfstate ]] || aws s3 cp "s3://$TF_STATE_BUCKET/bootstrap/terraform.tfstate" terraform.tfstate >/dev/null
  create_oidc="$("$TF" state list 2>/dev/null | grep -q 'aws_iam_openid_connect_provider.github\[0\]' && echo true || echo false)"
  "$TF" init -input=false >/dev/null
  "$TF" destroy -input=false -auto-approve -var "region=$AWS_REGION" -var "create_github_oidc_provider=$create_oidc"
  rm -f terraform.tfstate terraform.tfstate.backup
else
  destroy_env "$TARGET"
fi

echo
bash "$ROOT/scripts/aws/inventory.sh"
