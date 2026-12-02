#!/usr/bin/env bash
# Build and deploy one environment:  bash scripts/aws/deploy.sh dev|integration
#   PLAN_ONLY=1        show the plan, change nothing
#   ALERT_EMAILS=a,b   who gets alarm emails
#   SIMULATOR_IMAGE    simulator base image (default ghcr.io/govuk-one-login/simulator:latest)
# Used by GitHub Actions and works the same from a laptop.
source "$(dirname "$0")/common.sh"
ENV="${1:?usage: deploy.sh <env>}"
VARS="$ROOT/infra/envs/$ENV.tfvars"
[[ -f "$VARS" ]] || { echo "No $VARS" >&2; exit 1; }
mkdir -p "$ROOT/dist"

bash "$ROOT/scripts/package-lambda.sh"

args=(-input=false -var-file="$VARS" -var "region=$AWS_REGION")
if grep -Eq '^use_simulator *= *true' "$VARS"; then
  base="${SIMULATOR_IMAGE:-ghcr.io/govuk-one-login/simulator:latest}"
  tag="$(date -u +%Y%m%d%H%M%S)"
  echo "Building simulator image from $base" >&2
  aws ecr get-login-password | docker login --username AWS --password-stdin "${SIMULATOR_ECR_URL%%/*}" >/dev/null
  # Registries occasionally drop a layer download (EOF); retry before building.
  for i in 1 2 3 4 5; do
    docker pull --platform linux/amd64 "$base" >/dev/null && break
    (( i == 5 )) && { echo "Could not pull $base" >&2; exit 1; }
    echo "Pull attempt $i failed; retrying in $((i * 10)) s" >&2; sleep $((i * 10))
  done
  # Lambda needs a plain linux/amd64 manifest (no attestation index). The base is pulled above.
  docker build --platform linux/amd64 --provenance=false --build-arg "SIMULATOR_IMAGE=$base" \
    -t "$SIMULATOR_ECR_URL:$tag" "$ROOT/infra/simulator"
  docker push "$SIMULATOR_ECR_URL:$tag" >/dev/null
  digest="$(aws ecr describe-images --repository-name "$SIMULATOR_REPO" --image-ids "imageTag=$tag" --query 'imageDetails[0].imageDigest' --output text)"
  args+=(-var "simulator_image_uri=$SIMULATOR_ECR_URL@$digest")
  # Reserving concurrency needs >100 left unreserved. New accounts often have a limit of 10.
  limit="$(aws lambda get-account-settings --query AccountLimit.ConcurrentExecutions --output text)"
  if (( limit < 101 )); then
    echo "WARNING: account Lambda concurrency limit is $limit, so the simulator cannot be pinned to one copy." >&2
    echo "         It will still work; ask AWS Support (Service Quotas) to raise the limit to 1000 - it is free." >&2
    args+=(-var "simulator_reserved_concurrency=-1")
  fi
fi
if [[ -n "${ALERT_EMAILS:-}" ]]; then
  args+=(-var "alert_emails=$(python3 -c 'import json,os; print(json.dumps([e.strip() for e in os.environ["ALERT_EMAILS"].split(",") if e.strip()]))')")
fi

service_init "$ENV"
"$TF" -chdir="$ROOT/infra/service" plan "${args[@]}" -out="$ENV.tfplan"
[[ -n "${PLAN_ONLY:-}" ]] && exit 0
"$TF" -chdir="$ROOT/infra/service" apply -input=false "$ENV.tfplan"
"$TF" -chdir="$ROOT/infra/service" output -json > "$ROOT/dist/outputs-$ENV.json"
echo
echo "App:        $("$TF" -chdir="$ROOT/infra/service" output -raw app_url)"
echo "Dashboard:  $("$TF" -chdir="$ROOT/infra/service" output -raw dashboard_url)"
