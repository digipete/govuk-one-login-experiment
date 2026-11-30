#!/usr/bin/env bash
# Makes the simulator send deliberately bad tokens and checks the app REJECTS each one.
# Prereqs: simulator on :3000 and app on :8080 (npm run simulator / npm run start:sim).
set -uo pipefail
cd "$(dirname "$0")/.."
cfg() { curl -s -X POST localhost:3000/config -H 'content-type: application/json' -d "$1" >/dev/null; }
fails=0
run() { # $1 label, $2 error json, $3 EXPECT_ERROR mode
  cfg "{\"errorConfiguration\":$2}"
  out=$(EXPECT_ERROR=$3 node test/e2e.mjs 2>&1)
  if grep -q PASS <<<"$out"; then
    printf "  rejected  %-32s %s\n" "$1" "$(grep -o 'rejection message: .*' <<<"$out" | cut -c20-90)"
  else
    printf "  ACCEPTED  %-32s <-- SECURITY FAILURE\n" "$1"; fails=$((fails+1))
  fi
}
echo "ID token validation:"
for e in INVALID_SIGNATURE NONCE_NOT_MATCHING INVALID_AUD INVALID_ISS TOKEN_EXPIRED INCORRECT_VOT INVALID_ALG_HEADER; do
  run "$e" "{\"idTokenErrors\":[\"$e\"]}" 1
done
echo "Core identity JWT validation:"
for e in INVALID_SIGNATURE INVALID_AUD INVALID_ISS INCORRECT_SUB TOKEN_EXPIRED INVALID_ALG_HEADER; do
  run "$e" "{\"coreIdentityErrors\":[\"$e\"]}" verify
done
cfg '{"errorConfiguration":{}}'
echo; [[ $fails -eq 0 ]] && echo "All bad tokens rejected." || { echo "$fails bad token(s) accepted"; exit 1; }
