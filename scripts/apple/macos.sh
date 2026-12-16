#!/bin/bash
set -euo pipefail
out="$RUNNER_TEMP/apple"
disk="$out/disk"
app="$disk/YunTodo.app"
identity=$(security find-identity -v -p codesigning "$RUNNER_TEMP/signing/ci.keychain-db" \
  | awk '/Developer ID Application: .*\(QT792GAY4C\)/ {print $2}')
[[ "$identity" =~ ^[[:xdigit:]]{40}$ ]]
mkdir "$disk"
ditto "$out/app.xcarchive/Products/Applications/YunTodo.app" "$app"
codesign --force --sign "$identity" --timestamp --options runtime \
  --entitlements apps/macos/Config/YunleTodoMac.entitlements "$app"
codesign --verify --deep --strict "$app"
codesign -d --entitlements - --xml "$app" > "$out/entitlements.plist"
plutil -lint "$out/entitlements.plist"
plutil -convert json -o - "$out/entitlements.plist" | jq -e '."com.apple.security.get-task-allow" != true and ."com.apple.security.app-sandbox" == true'
ln -s /Applications "$disk/Applications"
cd "$out"
dmg=YunTodo-macOS-universal.dmg
hdiutil create -srcfolder disk -volname YunTodo -format UDZO "$dmg"
codesign --sign "$identity" --timestamp "$dmg"
xcrun notarytool submit "$dmg" --key "$ASC_PRIVATE_KEY_PATH" --key-id "$ASC_KEY_ID" \
  --issuer "$ASC_ISSUER_ID" --wait --timeout 30m --output-format json > notary.json
jq -e '.status == "Accepted"' notary.json
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
spctl --assess -t open --context context:primary-signature -v "$dmg"
shasum -a 256 "$dmg" > SHA256SUMS-macos.txt
