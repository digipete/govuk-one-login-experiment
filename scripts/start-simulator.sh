#!/usr/bin/env bash
# Runs the GOV.UK One Login simulator configured as if it were our registered client
# (same values you would enter in the admin tool for the integration environment).
# Uses Docker if available, otherwise builds and runs it from source (needs git + Node 22).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PUB="$ROOT/keys/simulator_public_key.pem"
[[ -f "$PUB" ]] || bash "$ROOT/scripts/generate-keys.sh" simulator

export CLIENT_ID="${CLIENT_ID:-experiment-local-client}"
export PUBLIC_KEY="$(cat "$PUB")"
export REDIRECT_URLS="http://localhost:8080/oidc/authorization-code/callback"
export POST_LOGOUT_REDIRECT_URLS="http://localhost:8080/signed-out"
export SCOPES="openid,email,phone"
export CLAIMS="https://vocab.account.gov.uk/v1/coreIdentityJWT,https://vocab.account.gov.uk/v1/address,https://vocab.account.gov.uk/v1/returnCode,https://vocab.account.gov.uk/v1/passport,https://vocab.account.gov.uk/v1/drivingPermit"
export IDENTITY_VERIFICATION_SUPPORTED=true
export CLIENT_LOCS="P0,P2"
export ID_TOKEN_SIGNING_ALGORITHM=ES256
export SIMULATOR_URL="http://localhost:3000"
# true = the simulator shows a form on each /authorize so you can pick the response/errors
export INTERACTIVE_MODE="${INTERACTIVE_MODE:-false}"
# Optional error injection, e.g. ID_TOKEN_ERRORS=NONCE_NOT_MATCHING
export ID_TOKEN_ERRORS="${ID_TOKEN_ERRORS:-}" CORE_IDENTITY_ERRORS="${CORE_IDENTITY_ERRORS:-}" AUTHORISE_ERRORS="${AUTHORISE_ERRORS:-}"

if docker info >/dev/null 2>&1; then
  exec docker run --rm --name onelogin-simulator -p 3000:3000 \
    -e CLIENT_ID -e PUBLIC_KEY -e REDIRECT_URLS -e POST_LOGOUT_REDIRECT_URLS -e SCOPES -e CLAIMS \
    -e IDENTITY_VERIFICATION_SUPPORTED -e CLIENT_LOCS -e ID_TOKEN_SIGNING_ALGORITHM -e SIMULATOR_URL \
    -e INTERACTIVE_MODE -e ID_TOKEN_ERRORS -e CORE_IDENTITY_ERRORS -e AUTHORISE_ERRORS \
    ghcr.io/govuk-one-login/simulator:latest
fi

echo "Docker not available - running simulator from source"
SIM="$ROOT/.simulator"
if [[ ! -f "$SIM/dist/server.js" ]]; then
  [[ -d "$SIM" ]] || git clone --depth 1 https://github.com/govuk-one-login/simulator "$SIM"
  (cd "$SIM" && npm ci --no-audit --no-fund && npm run build)
fi
cd "$SIM"
exec node dist/server.js
