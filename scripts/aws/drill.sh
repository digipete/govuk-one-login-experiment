#!/usr/bin/env bash
# Rebuild drill: proves the scripts can still build everything, remove everything and build it
# again, against a SIMULATED AWS on this machine (test/drill/fake-aws.py). It never touches real AWS.
#   pip install 'moto[server]==5.2.7' awscli && bash scripts/aws/drill.sh
# Runs monthly and on infrastructure changes: .github/workflows/rebuild-drill.yml
# It can't check real AWS permissions, quotas or the external steps in docs/REBUILD.md.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${DRILL_PORT:-5599}"
WORK="$(mktemp -d)"
PROJECT="$(sed -n 's/^PROJECT="${PROJECT:-\(.*\)}"$/\1/p' "$ROOT/scripts/aws/common.sh")"

# Work on copies, so state files and builds in this checkout are left alone. "$WORK/b" is a
# second fresh clone: teardown has to work from a machine that has never seen the project.
mkdir "$WORK/a"
(cd "$ROOT" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -c) | tar -x -C "$WORK/a"
cp -R "$WORK/a" "$WORK/b"

# Fake credentials and a local address for every AWS call, whatever this shell was set up with.
unset AWS_PROFILE AWS_SESSION_TOKEN AWS_EXECUTION_ENV TF_STATE_BUCKET SIMULATOR_ECR_URL
export AWS_ACCESS_KEY_ID=drill AWS_SECRET_ACCESS_KEY=drill AWS_EC2_METADATA_DISABLED=true
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null
export AWS_REGION=eu-west-2 AWS_DEFAULT_REGION=eu-west-2 CHECKPOINT_DISABLE=1 NO_COLOR=1 TF_CLI_ARGS=-no-color
export AWS_ENDPOINT_URL="http://127.0.0.1:$PORT" AWS_ENDPOINT_URL_S3_CONTROL="http://localhost:$PORT"
export NO_PROXY="127.0.0.1,localhost,.localhost" no_proxy="127.0.0.1,localhost,.localhost"
export TF_PLUGIN_CACHE_DIR="${TF_PLUGIN_CACHE_DIR:-$WORK/plugins}"; mkdir -p "$TF_PLUGIN_CACHE_DIR"
export MOTO_IAM_LOAD_MANAGED_POLICIES=true
# Terraform calls <account>.localhost for one S3 API.
getent hosts 123456789012.localhost >/dev/null || {
  echo "Add this line to /etc/hosts first: 127.0.0.1 123456789012.localhost" >&2; exit 1; }

python3 "$ROOT/test/drill/fake-aws.py" "$PORT" >"$WORK/aws.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null; rm -rf "$WORK"' EXIT
for _ in $(seq 40); do curl -s "$AWS_ENDPOINT_URL/moto-api/" >/dev/null && break; sleep 0.5; done
[[ "$(aws sts get-caller-identity --query Account --output text)" == 123456789012 ]] || { echo "Not the simulated AWS: stopping." >&2; exit 1; }

step() { # $1 title, rest: command. Quiet unless it fails.
  local title="$1"; shift
  if "$@" >"$WORK/out" 2>&1; then echo "ok   $title"; else
    echo "FAIL $title"; tail -n 60 "$WORK/out"; echo "--- simulated AWS"; grep -E 'Error|" 5[0-9][0-9] ' "$WORK/aws.log" | sort | uniq -c | tail -n 10; exit 1
  fi
}
refuses() { ! "$@"; }
nothing_left() {
  local left
  left="$(aws resourcegroupstaggingapi get-resources --tag-filters "Key=Project,Values=$PROJECT" --query 'ResourceTagMappingList[].ResourceARN' --output text
    aws iam list-roles --query "Roles[?starts_with(RoleName, '$PROJECT-')].RoleName" --output text
    aws lambda list-functions --query 'Functions[].FunctionName' --output text
    aws dynamodb list-tables --query 'TableNames' --output text
    aws secretsmanager list-secrets --query 'SecretList[].Name' --output text
    aws logs describe-log-groups --query 'logGroups[].logGroupName' --output text
    aws apigatewayv2 get-apis --query 'Items[].Name' --output text
    [[ "$1" == env ]] || aws s3api list-buckets --query 'Buckets[].Name' --output text)"
  if [[ "$1" == env ]]; then left="$(grep -vE "tfstate|:repository/|^$PROJECT-github-deploy\$" <<<"$(tr '\t' '\n' <<<"$left")" || true)"; fi
  left="$(tr -d '[:space:]' <<<"${left//None/}")"
  [[ -z "$left" ]] || { echo "Left behind: $left"; return 1; }
}
provider_there() { [[ "$(aws iam list-open-id-connect-providers --output text)" == *token.actions.githubusercontent.com* ]]; }
state_there() { aws s3api head-object --bucket "$PROJECT-tfstate-123456789012" --key service/dev.tfstate; }

a="$WORK/a/scripts/aws" b="$WORK/b/scripts/aws"
export AUTO_APPROVE=1
step "bootstrap an empty account"                      bash "$a/bootstrap.sh"
step "bootstrap again changes nothing and still works" bash "$a/bootstrap.sh"
step "build dev"                                       bash "$a/deploy.sh" dev
step "remove dev, from a fresh clone"                  bash "$b/teardown.sh" dev --yes
step "nothing of dev is left"                          nothing_left env
step "build dev again"                                 bash "$a/deploy.sh" dev

# Another project in the account signs in from GitHub through the same (one per account) provider.
step "add another project's role" aws iam create-role --role-name another-project-deploy --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Federated":"arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"},"Action":"sts:AssumeRoleWithWebIdentity"}]}'
mv "$WORK/b/infra/envs/dev.tfvars" "$WORK/dev.tfvars"
step "refuse to remove everything while an environment it doesn't know of is live" refuses bash "$b/teardown.sh" all --yes
mv "$WORK/dev.tfvars" "$WORK/b/infra/envs/dev.tfvars"
step "...and that environment's state is still there"  state_there
step "remove everything, from a fresh clone"           bash "$b/teardown.sh" all --yes
step "nothing is left"                                 nothing_left all
step "the other project can still sign in from GitHub" provider_there
step "removing everything twice is harmless"           bash "$b/teardown.sh" all --yes
step "bootstrap from nothing again"                    bash "$b/bootstrap.sh"
step "build dev from nothing again"                    bash "$b/deploy.sh" dev
echo "Rebuild drill passed."
