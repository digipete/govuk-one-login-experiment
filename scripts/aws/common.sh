# Shared settings for scripts/aws/*.sh. Uses whatever AWS credentials are active:
# AWS_PROFILE locally, the OIDC role in GitHub Actions.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# AWS CloudShell: its AWS_REGION is whichever region the console is showing, so don't trust it
# (DEPLOY_REGION overrides). It has no Terraform, and too little home space for the providers.
if [[ "${AWS_EXECUTION_ENV:-}" == "CloudShell" ]]; then
  export AWS_REGION="${DEPLOY_REGION:-eu-west-2}"
  export TF_PLUGIN_CACHE_DIR="${TF_PLUGIN_CACHE_DIR:-/tmp/tf-plugins}"
  mkdir -p "$TF_PLUGIN_CACHE_DIR"
  export PATH="$PATH:/tmp/tf-bin"
  if [[ -z "${TERRAFORM:-}" ]] && ! command -v terraform >/dev/null; then
    v=1.17.3 zip="terraform_1.17.3_linux_amd64.zip"
    echo "Installing Terraform $v into /tmp/tf-bin" >&2
    mkdir -p /tmp/tf-bin
    (cd /tmp/tf-bin && curl -sSfO "https://releases.hashicorp.com/terraform/$v/$zip" \
      && curl -sSf "https://releases.hashicorp.com/terraform/$v/terraform_${v}_SHA256SUMS" | grep " $zip\$" | sha256sum -c - >/dev/null \
      && unzip -qo "$zip" terraform && rm "$zip")
  fi
fi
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

# ---------- Bootstrap state: a local file, with a backup in the state bucket ----------
BOOTSTRAP_DIR="$ROOT/infra/bootstrap"
BOOTSTRAP_BACKUP="s3://$TF_STATE_BUCKET/bootstrap/terraform.tfstate"

# Use the backup if this machine has no local state, or an older one.
restore_bootstrap_state() {
  local tmp; tmp="$(mktemp)"
  if aws s3 cp "$BOOTSTRAP_BACKUP" "$tmp" >/dev/null 2>&1 && python3 - "$tmp" "$BOOTSTRAP_DIR/terraform.tfstate" <<'PY'
import json, os, sys
backup, local = sys.argv[1:]
newer = not os.path.exists(local) or json.load(open(backup))["serial"] > json.load(open(local))["serial"]
sys.exit(0 if newer else 1)
PY
  then
    cp "$tmp" "$BOOTSTRAP_DIR/terraform.tfstate"
    echo "Restored bootstrap state from $BOOTSTRAP_BACKUP" >&2
  fi
  rm -f "$tmp"
}

# Also run after a failure, so a half-finished run can be picked up from another machine.
backup_bootstrap_state() {
  [[ -f "$BOOTSTRAP_DIR/terraform.tfstate" ]] || return 0
  aws s3 cp "$BOOTSTRAP_DIR/terraform.tfstate" "$BOOTSTRAP_BACKUP" >/dev/null 2>&1
}
