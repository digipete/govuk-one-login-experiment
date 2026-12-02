#!/usr/bin/env bash
# Builds dist/app.zip: the app source, production node_modules and run.sh.
# Terraform deploys this zip. Run from anywhere; needs Node 22 and zip.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/dist"
STAGE="$OUT/app"
rm -rf "$OUT" && mkdir -p "$STAGE"
cp -R "$ROOT/src" "$ROOT/package.json" "$ROOT/package-lock.json" "$ROOT/run.sh" "$STAGE/"
(cd "$STAGE" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null)
chmod 755 "$STAGE/run.sh"
(cd "$STAGE" && zip -qr -X "$OUT/app.zip" .)
echo "Built $OUT/app.zip ($(du -h "$OUT/app.zip" | cut -f1))"
