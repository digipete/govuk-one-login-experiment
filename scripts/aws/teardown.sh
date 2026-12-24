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
  local found
  # Only a definite "not there" counts as nothing deployed. Anything else (expired login, no
  # access, network) must stop here, or `all` would go on to delete the state of a live environment.
  if ! found="$(aws s3api head-object --bucket "$TF_STATE_BUCKET" --key "service/$env.tfstate" 2>&1)"; then
    [[ "$found" == *"(404)"* ]] || { echo "Could not check the state of '$env': $found" >&2; exit 1; }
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
  # Deleting the bucket deletes all state in it, so nothing may still be deployed from it.
  # (An environment whose tfvars file was removed from the repository would show up here.)
  if aws s3api head-bucket --bucket "$TF_STATE_BUCKET" >/dev/null 2>&1; then
    left="$(aws s3api list-objects-v2 --bucket "$TF_STATE_BUCKET" --prefix service/ --query 'Contents[].Key' --output text)"
    if [[ "$left" == *.tfstate* ]]; then
      echo "Stopped: $TF_STATE_BUCKET still holds state for: $left. Destroy those environments first." >&2
      exit 1
    fi
  fi
  cd "$BOOTSTRAP_DIR"
  restore_bootstrap_state
  if [[ -f terraform.tfstate ]]; then
    "$TF" init -input=false >/dev/null
    # GitHub's OIDC provider is one per account. If another project's role still signs in through
    # it, leave it in AWS, or that project could no longer deploy or destroy from GitHub.
    others="$(aws iam list-roles --output json | python3 -c '
import json, sys
print(" ".join(r["RoleName"] for r in json.load(sys.stdin)["Roles"]
  if "token.actions.githubusercontent.com" in json.dumps(r["AssumeRolePolicyDocument"]) and r["RoleName"] != sys.argv[1]))' "$PROJECT-github-deploy")"
    in_state="$("$TF" state list)"
    if [[ -n "$others" && "$in_state" == *'aws_iam_openid_connect_provider.github[0]'* ]]; then
      echo "Leaving the GitHub OIDC provider in place: still used by $others" >&2
      "$TF" state rm 'aws_iam_openid_connect_provider.github[0]' >/dev/null
    fi
    # create=true only avoids looking the provider up, which fails if it has already gone.
    "$TF" destroy -input=false -auto-approve -var "region=$AWS_REGION" -var "create_github_oidc_provider=true" || {
      backup_bootstrap_state || true
      echo "Bootstrap teardown did not finish. Fix the error above and run this again: it carries on from here." >&2
      exit 1
    }
    rm -f terraform.tfstate terraform.tfstate.backup
  else
    echo "No bootstrap state found, here or in $TF_STATE_BUCKET. If the list below is not empty, see docs/REBUILD.md." >&2
  fi
else
  destroy_env "$TARGET"
fi

echo
bash "$ROOT/scripts/aws/inventory.sh"
