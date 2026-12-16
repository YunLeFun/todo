#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-build}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECT_PATH="$IOS_DIR/YunleTodo.xcodeproj"
PBXPROJ_PATH="$PROJECT_PATH/project.pbxproj"
DERIVED_DATA="${TODO_IOS_DERIVED_DATA:-$IOS_DIR/build/DerivedData}"

needs_xcodegen() {
  if [ "${FORCE_XCODEGEN:-0}" = "1" ] || [ ! -f "$PBXPROJ_PATH" ]; then
    return 0
  fi
  if find "$IOS_DIR" \
    \( -path "$IOS_DIR/build" -o -path "$PROJECT_PATH" \) -prune -o \
    -type f \( -name "*.swift" -o -name "*.yml" -o -name "*.plist" -o -name "*.strings" -o -name "*.xcprivacy" -o -name "*.xcconfig" -o -name "*.entitlements" \) \
    -newer "$PBXPROJ_PATH" -print -quit | grep -q .; then
    return 0
  fi
  return 1
}

if needs_xcodegen; then
  xcodegen generate --spec "$IOS_DIR/project.yml" --project "$IOS_DIR"
fi

resolve_simulator_id() {
  if [ -n "${TODO_SIMULATOR_ID:-}" ]; then
    local validated
    validated="$(xcrun simctl list devices available -j | python3 -c '
import json, sys
target = sys.argv[1]
data = json.load(sys.stdin)
for runtime, devices in data.get("devices", {}).items():
    if "iOS" not in runtime:
        continue
    for d in devices:
        if d.get("udid") == target and d.get("isAvailable"):
            print(d["udid"])
            sys.exit(0)
' "$TODO_SIMULATOR_ID" || true)"
    if [ -n "$validated" ]; then
      echo "$validated"
      return
    fi
    echo "Warning: TODO_SIMULATOR_ID=$TODO_SIMULATOR_ID is not an available iOS simulator, resolving replacement." >&2
  fi

  local booted
  booted="$(xcrun simctl list devices booted -j | python3 -c '
import json, sys
data = json.load(sys.stdin)
for runtime, devices in data.get("devices", {}).items():
    if "iOS" not in runtime:
        continue
    for d in devices:
        if d.get("state") == "Booted" and d.get("isAvailable"):
            print(d["udid"])
            sys.exit(0)
' || true)"

  if [ -n "$booted" ]; then
    echo "$booted"
    return
  fi

  local first_iphone
  first_iphone="$(xcrun simctl list devices available -j | python3 -c '
import json, sys
data = json.load(sys.stdin)
for runtime in sorted(data.get("devices", {}).keys(), reverse=True):
    if "iOS" not in runtime:
        continue
    for d in data["devices"][runtime]:
        if d.get("isAvailable") and "iPhone" in d.get("name", ""):
            print(d["udid"])
            sys.exit(0)
' || true)"

  if [ -z "$first_iphone" ]; then
    echo "No available iOS iPhone simulator found." >&2
    exit 1
  fi
  echo "$first_iphone"
}

SIM_ID="$(resolve_simulator_id)"

case "$ACTION" in
  build)
    xcodebuild \
      -project "$PROJECT_PATH" \
      -scheme YunleTodo \
      -configuration Debug \
      -destination "platform=iOS Simulator,id=$SIM_ID" \
      -derivedDataPath "$DERIVED_DATA" \
      build
    ;;
  test)
    RESULT_DIR="$(mktemp -d)"
    trap 'rm -rf "$RESULT_DIR"' EXIT
    xcodebuild \
      -project "$PROJECT_PATH" \
      -scheme YunleTodo \
      -configuration Debug \
      -destination "platform=iOS Simulator,id=$SIM_ID" \
      -derivedDataPath "$DERIVED_DATA" \
      -resultBundlePath "$RESULT_DIR/TestResults.xcresult" \
      -parallel-testing-enabled NO \
      test
    ;;
  *)
    echo "Unknown action: $ACTION (expected build or test)" >&2
    exit 1
    ;;
esac
