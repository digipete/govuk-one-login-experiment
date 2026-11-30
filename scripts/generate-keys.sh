#!/usr/bin/env bash
# Guide step 3: generate an RSA 2048 key pair exactly as the One Login docs specify.
# Generate a SEPARATE pair per environment: simulator, integration, production.
#   usage: bash scripts/generate-keys.sh [simulator|integration]
set -euo pipefail
ENV_NAME="${1:-simulator}"
DIR="$(cd "$(dirname "$0")/.." && pwd)/keys"
mkdir -p "$DIR"
PRIV="$DIR/${ENV_NAME}_private_key.pem"
PUB="$DIR/${ENV_NAME}_public_key.pem"
if [[ -f "$PRIV" ]]; then
  echo "Key already exists: $PRIV (delete it yourself to regenerate)"
  exit 0
fi
openssl genpkey -algorithm RSA -out "$PRIV" -pkeyopt rsa_keygen_bits:2048
openssl rsa -pubout -in "$PRIV" -out "$PUB" 2>/dev/null
chmod 600 "$PRIV"
echo "Created $PRIV (keep secret, never commit)"
echo "Created $PUB (this is what you register with One Login)"
