# Shared settings for scripts/aws/*.sh. Uses whatever AWS credentials are active:
# AWS_PROFILE locally, the OIDC role in GitHub Actions.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export AWS_REGION="${AWS_REGION:-eu-west-2}"
export AWS_DEFAULT_REGION="$AWS_REGION"
PROJECT="${PROJECT:-govuk-ol}"
TF="${TERRAFORM:-terraform}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
TF_STATE_BUCKET="${TF_STATE_BUCKET:-$PROJECT-tfstate-$ACCOUNT}"
SIMULATOR_REPO="$PROJECT-simulator"
SIMULATOR_ECR_URL="${SIMULATOR_ECR_URL:-$ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com/$SIMULATOR_REPO}"
echo "AWS account $ACCOUNT, region $AWS_REGION${AWS_PROFILE:+, profile $AWS_PROFILE}" >&2

service_init() { # $1 env
  "$TF" -chdir="$ROOT/infra/service" init -input=false -reconfigure \
    -backend-config="bucket=$TF_STATE_BUCKET" \
    -backend-config="key=service/$1.tfstate" \
    -backend-config="region=$AWS_REGION" >/dev/null
}
