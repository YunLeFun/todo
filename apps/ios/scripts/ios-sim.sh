#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-build}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECT_PATH="$IOS_DIR/YunTodo.xcodeproj"
PBXPROJ_PATH="$PROJECT_PATH/project.pbxproj"
# Use .noindex so Spotlight does not index local simulator build artifacts as duplicate apps.
DERIVED_DATA="${TODO_IOS_DERIVED_DATA:-$IOS_DIR/build/DerivedData.noindex}"
LEGACY_DERIVED_DATA="$IOS_DIR/build/DerivedData"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/Current/Frameworks/LaunchServices.framework/Versions/Current/Support/lsregister"
RESULT_DIR=""
LEGACY_WARNED=0
PROTECTED_APP="${MACOS_INSTALL_DIR:-$HOME/Applications}/YunTodo.app"

is_protected_app() {
  local candidate="$1"
  local protected
  [ -n "$candidate" ] && [ -e "$candidate" ] || return 1
  for protected in "${PROTECTED_APP:-}" "/Applications/YunTodo.app" "$HOME/Applications/YunTodo.app"; do
    if [ -n "$protected" ] && [ -e "$protected" ] && [ "$candidate" -ef "$protected" ]; then
      return 0
    fi
  done
  return 1
}

unregister_app_if_safe() {
  local candidate="$1"
  [ -n "$candidate" ] && [ -d "$candidate" ] || return 0
  if is_protected_app "$candidate"; then
    return 0
  fi
  "$LSREGISTER" -u "$candidate" >/dev/null 2>&1 || true
}

has_legacy_products() {
  local root="$1"
  local cfg app_name candidate found=1
  [ -n "$root" ] && [ -d "$root/Build/Products" ] || return 1
  for cfg in Debug-iphonesimulator Release-iphonesimulator; do
    for app_name in YunTodo.app YunleTodo.app; do
      candidate="$root/Build/Products/$cfg/$app_name"
      if [ -d "$candidate" ]; then
        if is_protected_app "$candidate"; then
          return 1
        fi
        found=0
      fi
    done
  done
  return "$found"
}

unregister_products_under() {
  local root="$1"
  local cfg app_name
  [ -n "$root" ] && [ -d "$root/Build/Products" ] || return 0
  for cfg in Debug-iphonesimulator Release-iphonesimulator; do
    for app_name in YunTodo.app YunleTodo.app; do
      unregister_app_if_safe "$root/Build/Products/$cfg/$app_name"
    done
  done
}

unregister_derived_apps() {
  if [ -x "$LSREGISTER" ]; then
    unregister_products_under "$DERIVED_DATA"
  fi
  if [ "$LEGACY_DERIVED_DATA" != "$DERIVED_DATA" ]; then
    if ! { [ -e "$DERIVED_DATA" ] && [ -e "$LEGACY_DERIVED_DATA" ] && [ "$DERIVED_DATA" -ef "$LEGACY_DERIVED_DATA" ]; }; then
      if [ -x "$LSREGISTER" ]; then
        unregister_products_under "$LEGACY_DERIVED_DATA"
      fi
      if [ "$LEGACY_WARNED" = "0" ] && has_legacy_products "$LEGACY_DERIVED_DATA"; then
        LEGACY_WARNED=1
        echo "Warning: Legacy simulator build products exist at $LEGACY_DERIVED_DATA and may still be indexed by Spotlight. Once no Xcode build is using it, remove it with: rm -rf \"$LEGACY_DERIVED_DATA\"" >&2
      fi
    fi
  fi
}

cleanup() {
  local status=$?
  trap - EXIT

  unregister_derived_apps || true

  if [ -n "${RESULT_DIR:-}" ] && [ -d "$RESULT_DIR" ]; then
    rm -rf "$RESULT_DIR" || true
  fi

  exit "$status"
}

trap cleanup EXIT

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
      -scheme YunTodo \
      -configuration Debug \
      -destination "platform=iOS Simulator,id=$SIM_ID" \
      -derivedDataPath "$DERIVED_DATA" \
      build
    ;;
  test)
    RESULT_DIR="$(mktemp -d)"
    xcodebuild \
      -project "$PROJECT_PATH" \
      -scheme YunTodo \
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
