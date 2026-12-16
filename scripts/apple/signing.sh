#!/bin/bash
# Only run on a fresh GitHub-hosted macOS runner, never on a developer's keychain.
set -euo pipefail
umask 077
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$GITHUB_REF" == refs/heads/main ]]
: "${APPLE_P12_BASE64:?}" "${APPLE_P12_PASSWORD:?}" "${ASC_KEY_ID:?}" "${ASC_ISSUER_ID:?}" "${ASC_PRIVATE_KEY_BASE64:?}"
dir="$RUNNER_TEMP/signing"
mkdir -m 700 "$dir"
keychain="$dir/ci.keychain-db"
password=$(openssl rand -hex 32)
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 7200 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security list-keychains -d user -s "$keychain"
printf '%s' "$APPLE_P12_BASE64" | base64 -D > "$dir/signing.p12"
security import "$dir/signing.p12" -k "$keychain" -P "$APPLE_P12_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
identity='Developer ID Application'
if [[ "$PLATFORM" == ios ]]; then identity='Apple Distribution'; fi
security find-identity -v -p codesigning "$keychain" | grep -F "$identity:" | grep -q '(QT792GAY4C)'
[[ "$ASC_KEY_ID" =~ ^[A-Z0-9]+$ ]]
printf '%s' "$ASC_PRIVATE_KEY_BASE64" | base64 -D > "$dir/AuthKey_$ASC_KEY_ID.p8"
if [[ "$PLATFORM" == ios ]]; then
  python3 scripts/apple/profiles.py
fi
