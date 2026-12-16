#!/bin/bash
set -euo pipefail
out="$RUNNER_TEMP/apple"
next=$(asc builds next-build-number --app 6841620656 --platform IOS --version "$VERSION" --output json | jq -er .nextBuildNumber)
if [[ ! "$next" =~ ^[0-9]+$ || "$BUILD" -lt "$next" ]]; then
  echo "Use a new iOS build number (next: $next) in all three targets."
  exit 1
fi
# Use Apple's rsync for Xcode's extended attributes during export.
PATH="/usr/bin:/bin:$PATH" xcodebuild -exportArchive -archivePath "$out/app.xcarchive" \
  -exportPath "$out/export" -exportOptionsPlist "$RUNNER_TEMP/signing/export.plist"
ipas=("$out/export/"*.ipa)
[[ ${#ipas[@]} == 1 && -f "${ipas[0]}" ]]
ipa="${ipas[0]}"
ditto -x -k "$ipa" "$out/check"
python3 scripts/apple/verify-ipa.py "$out/check"
shasum -a 256 "$ipa" > "$out/ipa.sha256"
API_PRIVATE_KEYS_DIR="$RUNNER_TEMP/signing" xcrun altool --validate-app "$ipa" \
  --api-key "$ASC_KEY_ID" --api-issuer "$ASC_ISSUER_ID" --output-format json > "$out/validation.json"
jq -e '."success-message" != null' "$out/validation.json"
shasum -a 256 -c "$out/ipa.sha256"
asc builds upload --app 6841620656 --ipa "$ipa" --test-notes "$NOTES" --locale zh-Hans \
  --wait --output json > "$out/upload.json"
id=$(jq -er '.buildId' "$out/upload.json")
echo "TestFlight build ID: $id" >> "$GITHUB_STEP_SUMMARY"
# The internal group has automatic access to all builds.
if [[ "$AUDIENCE" == external ]]; then
  asc builds add-groups --build-id "$id" --group 4b97e077-40ca-43a2-ab59-750153f64b68 --submit --confirm
fi
asc builds groups list --build-id "$id" > "$out/groups.json"
jq -e 'any(.groups[]; .type == "internal")' "$out/groups.json"
asc builds build-beta-detail view --build-id "$id" | jq '.data.attributes' >> "$GITHUB_STEP_SUMMARY"
