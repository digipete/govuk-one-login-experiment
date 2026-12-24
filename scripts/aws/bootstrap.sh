#!/usr/bin/env bash
# ONE-OFF, run by a human with admin rights in the target account:
#   AWS_PROFILE=newacct bash scripts/aws/bootstrap.sh
# Creates the state bucket, the ECR repo for the simulator and the GitHub OIDC deploy role
# (infra/bootstrap). Safe to re-run: Terraform only changes what differs.
source "$(dirname "$0")/common.sh"
cd "$ROOT/infra/bootstrap"

restore_bootstrap_state

"$TF" init -input=false >/dev/null

# Only one GitHub OIDC provider may exist per account; reuse it if one is already there.
# (Outputs are read into variables first: `cmd | grep -q` can fail under pipefail.)
# Override with CREATE_GITHUB_OIDC=true|false.
providers="$(aws iam list-open-id-connect-providers --query 'OpenIDConnectProviderList[].Arn' --output text)"
in_state="$("$TF" state list 2>/dev/null || true)"
create_oidc=true
if [[ "$providers" == *token.actions.githubusercontent.com* && "$in_state" != *'aws_iam_openid_connect_provider.github[0]'* ]]; then
  create_oidc=false
  echo "Existing GitHub OIDC provider found: reusing it (teardown will leave it alone)." >&2
fi
create_oidc="${CREATE_GITHUB_OIDC:-$create_oidc}"

"$TF" apply -input=false -var "region=$AWS_REGION" -var "create_github_oidc_provider=$create_oidc" ${AUTO_APPROVE:+-auto-approve} || {
  backup_bootstrap_state || true
  echo "Bootstrap did not finish. Fix the error above and run this again: it carries on from here." >&2
  exit 1
}
backup_bootstrap_state || { echo "Could not back up the bootstrap state to $BOOTSTRAP_BACKUP. Run this again." >&2; exit 1; }
echo
echo "Bootstrap state backed up to $BOOTSTRAP_BACKUP"
echo "Now set these GitHub repository variables (Settings > Secrets and variables > Actions > Variables):"
"$TF" output -json github_variables | python3 -c 'import sys,json; [print(f"  {k} = {v}") for k,v in json.load(sys.stdin).items()]'
echo "  ALERT_EMAILS = you@example.com   (comma-separated)"
