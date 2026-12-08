#!/usr/bin/env bash
# ONE-OFF, run by a human with admin rights in the target account:
#   AWS_PROFILE=newacct bash scripts/aws/bootstrap.sh
# Creates the state bucket, the ECR repo for the simulator and the GitHub OIDC deploy role
# (infra/bootstrap). Safe to re-run: Terraform only changes what differs.
source "$(dirname "$0")/common.sh"
cd "$ROOT/infra/bootstrap"

# Restore local state from the backup if this machine has none (e.g. a fresh clone).
if [[ ! -f terraform.tfstate ]] && aws s3 cp "s3://$TF_STATE_BUCKET/bootstrap/terraform.tfstate" terraform.tfstate >/dev/null 2>&1; then
  echo "Restored bootstrap state from s3://$TF_STATE_BUCKET/bootstrap/terraform.tfstate" >&2
fi

"$TF" init -input=false >/dev/null

# Only one GitHub OIDC provider may exist per account; reuse it if someone already made one.
create_oidc=true
if aws iam list-open-id-connect-providers --query 'OpenIDConnectProviderList[].Arn' --output text | grep -q token.actions.githubusercontent.com; then
  if ! "$TF" state list 2>/dev/null | grep -q 'aws_iam_openid_connect_provider.github\[0\]'; then
    create_oidc=false
    echo "Existing GitHub OIDC provider found: reusing it (teardown will leave it alone)." >&2
  fi
fi

"$TF" apply -input=false -var "region=$AWS_REGION" -var "create_github_oidc_provider=$create_oidc" ${AUTO_APPROVE:+-auto-approve}
aws s3 cp terraform.tfstate "s3://$("$TF" output -raw tfstate_bucket)/bootstrap/terraform.tfstate" >/dev/null
echo
echo "Bootstrap state backed up to s3://$("$TF" output -raw tfstate_bucket)/bootstrap/terraform.tfstate"
echo "Now set these GitHub repository variables (Settings > Secrets and variables > Actions > Variables):"
"$TF" output -json github_variables | python3 -c 'import sys,json; [print(f"  {k} = {v}") for k,v in json.load(sys.stdin).items()]'
echo "  ALERT_EMAILS = you@example.com   (comma-separated)"
