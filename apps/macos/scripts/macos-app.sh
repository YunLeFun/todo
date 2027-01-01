#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-build}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
IOS_DIR="$(cd "$MACOS_DIR/../ios" && pwd)"
PROJECT_PATH="$MACOS_DIR/YunTodoMac.xcodeproj"
PBXPROJ_PATH="$PROJECT_PATH/project.pbxproj"
# Use .noindex so Spotlight does not index local build artifacts as duplicate apps
# (note: local dSYMs under .noindex require explicit paths for symbolication; release archives are unaffected).
DERIVED_DATA="${TODO_MACOS_DERIVED_DATA:-$MACOS_DIR/build/DerivedData.noindex}"
LEGACY_DERIVED_DATA="$MACOS_DIR/build/DerivedData"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/Current/Frameworks/LaunchServices.framework/Versions/Current/Support/lsregister"
RESULT_DIR=""
BACKUP_DIR=""
KEEP_BACKUP_DIR=0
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
  for cfg in Debug Release; do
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
  for cfg in Debug Release; do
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
        echo "Warning: Legacy build products exist at $LEGACY_DERIVED_DATA and may still be indexed by Spotlight. Once no Xcode build is using it, remove it with: rm -rf \"$LEGACY_DERIVED_DATA\"" >&2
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

  if [ -n "${BACKUP_DIR:-}" ] && [ -d "$BACKUP_DIR" ]; then
    if [ "${KEEP_BACKUP_DIR:-0}" = "1" ]; then
      echo "Preserved backup directory at $BACKUP_DIR" >&2
    else
      rm -rf "$BACKUP_DIR" || true
    fi
  fi

  exit "$status"
}

trap cleanup EXIT

needs_xcodegen() {
  if [ "${FORCE_XCODEGEN:-0}" = "1" ] || [ ! -f "$PBXPROJ_PATH" ]; then
    return 0
  fi
  if find "$MACOS_DIR" \
    \( -path "$MACOS_DIR/build" -o -path "$PROJECT_PATH" \) -prune -o \
    -type f \( -name "*.swift" -o -name "*.yml" -o -name "*.plist" -o -name "*.strings" -o -name "*.xcprivacy" -o -name "*.xcconfig" -o -name "*.entitlements" \) \
    -newer "$PBXPROJ_PATH" -print -quit | grep -q .; then
    return 0
  fi
  if find "$IOS_DIR/Shared" "$IOS_DIR/YunTodo/SharedLists" "$IOS_DIR/YunTodo/Notifications" "$IOS_DIR/YunTodo/App" "$IOS_DIR/YunTodo/UI" \
    -type f -name "*.swift" -newer "$PBXPROJ_PATH" -print -quit | grep -q .; then
    return 0
  fi
  return 1
}

if needs_xcodegen; then
  xcodegen generate --spec "$MACOS_DIR/project.yml" --project "$MACOS_DIR"
fi

case "$ACTION" in
  build)
    xcodebuild \
      -project "$PROJECT_PATH" \
      -scheme YunTodoMac \
      -configuration Debug \
      -destination "platform=macOS" \
      -derivedDataPath "$DERIVED_DATA" \
      build
    ;;
  test)
    RESULT_DIR="$(mktemp -d)"
    xcodebuild \
      -project "$PROJECT_PATH" \
      -scheme YunTodoMac \
      -configuration Debug \
      -destination "platform=macOS" \
      -derivedDataPath "$DERIVED_DATA" \
      -resultBundlePath "$RESULT_DIR/TestResults.xcresult" \
      -parallel-testing-enabled NO \
      test
    ;;
  install)
    INSTALL_CONFIG="${MACOS_INSTALL_CONFIGURATION:-Release}"
    INSTALL_DIR="${MACOS_INSTALL_DIR:-$HOME/Applications}"
    TARGET_APP="$INSTALL_DIR/YunTodo.app"
    TARGET_BINARY="$TARGET_APP/Contents/MacOS/YunTodo"
    BUILT_PRODUCTS_CONFIG_DIR="$DERIVED_DATA/Build/Products/$INSTALL_CONFIG"
    BUILT_APP="$BUILT_PRODUCTS_CONFIG_DIR/YunTodo.app"
    PROTECTED_APP="$TARGET_APP"

    if { [ -e "$INSTALL_DIR" ] && [ -e "$BUILT_PRODUCTS_CONFIG_DIR" ] && [ "$INSTALL_DIR" -ef "$BUILT_PRODUCTS_CONFIG_DIR" ]; } || \
       { [ -e "$TARGET_APP" ] && [ -e "$BUILT_APP" ] && [ "$BUILT_APP" -ef "$TARGET_APP" ]; }; then
      echo "Refusing to install: built app and target app resolve to the same path ($TARGET_APP)." >&2
      exit 1
    fi

    xcodebuild \
      -project "$PROJECT_PATH" \
      -scheme YunTodoMac \
      -configuration "$INSTALL_CONFIG" \
      -destination "platform=macOS" \
      -derivedDataPath "$DERIVED_DATA" \
      build

    if [ ! -d "$BUILT_APP" ]; then
      echo "Built app missing at $BUILT_APP" >&2
      exit 1
    fi
    if [ -e "$TARGET_APP" ] && [ "$BUILT_APP" -ef "$TARGET_APP" ]; then
      echo "Refusing to install: built app and target app resolve to the same path ($TARGET_APP)." >&2
      exit 1
    fi
    codesign --verify --deep --strict "$BUILT_APP"

    if [ -d "$TARGET_APP" ] && [ -f "$TARGET_APP/Contents/Info.plist" ] && [ -f "$BUILT_APP/Contents/Info.plist" ]; then
      existing_bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$TARGET_APP/Contents/Info.plist" 2>/dev/null || true)"
      built_bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$BUILT_APP/Contents/Info.plist" 2>/dev/null || true)"
      if [ -n "$existing_bundle_id" ] && [ -n "$built_bundle_id" ] && [ "$existing_bundle_id" != "$built_bundle_id" ]; then
        echo "Warning: Replacing $existing_bundle_id at $TARGET_APP with $built_bundle_id ($INSTALL_CONFIG)." >&2
      fi
    fi

    mkdir -p "$INSTALL_DIR"
    BACKUP_DIR="$(mktemp -d)"
    BACKUP_APP=""
    restore_backup() {
      if [ -n "$BACKUP_APP" ] && [ -d "$BACKUP_APP" ]; then
        if rm -rf "$TARGET_APP" && ditto "$BACKUP_APP" "$TARGET_APP"; then
          return 0
        fi
        KEEP_BACKUP_DIR=1
        echo "Error: Failed to restore backup from $BACKUP_APP to $TARGET_APP." >&2
        return 1
      fi
      return 0
    }

    if [ -d "$TARGET_APP" ]; then
      BACKUP_APP="$BACKUP_DIR/YunTodo.app.backup"
      ditto "$TARGET_APP" "$BACKUP_APP"
    fi

    running_pids() {
      while read -r pid command; do
        if [ "$command" = "$TARGET_BINARY" ]; then
          printf '%s\n' "$pid"
        fi
      done < <(ps -axo pid=,comm=)
    }

    while read -r pid; do
      if [ -n "$pid" ]; then
        # Ask AppKit to quit so applicationShouldTerminate can finish token rotation.
        # Never force-quit if the app is still saving its session.
        /usr/bin/osascript -l JavaScript - "$pid" <<'JXA'
ObjC.import("AppKit")
function run(args) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(args[0]))
  if (app && !app.isTerminated) app.terminate
}
JXA
      fi
    done < <(running_pids)

    for _ in {1..150}; do
      if [ -z "$(running_pids)" ]; then
        break
      fi
      sleep 0.1
    done
    if [ -n "$(running_pids)" ]; then
      echo "Existing YunTodo.app at $TARGET_APP is still running. Close it and retry." >&2
      exit 1
    fi

    if ! (rm -rf "$TARGET_APP" && ditto "$BUILT_APP" "$TARGET_APP"); then
      if [ -n "$BACKUP_APP" ] && [ -d "$BACKUP_APP" ]; then
        if restore_backup; then
          echo "Failed to install $TARGET_APP; restored previous backup." >&2
        else
          echo "Failed to install $TARGET_APP; backup restore also failed." >&2
        fi
      else
        echo "Failed to install $TARGET_APP." >&2
      fi
      exit 1
    fi

    if ! codesign --verify --deep --strict "$TARGET_APP"; then
      if [ -n "$BACKUP_APP" ] && [ -d "$BACKUP_APP" ]; then
        if restore_backup; then
          echo "Installed app failed codesign verification at $TARGET_APP; restored previous backup." >&2
        else
          echo "Installed app failed codesign verification at $TARGET_APP; backup restore also failed." >&2
        fi
      else
        echo "Installed app failed codesign verification at $TARGET_APP." >&2
      fi
      exit 1
    fi

    unregister_derived_apps
    if [ -x "$LSREGISTER" ]; then
      if ! "$LSREGISTER" -f -R -trusted "$TARGET_APP" >/dev/null 2>&1; then
        if ! "$LSREGISTER" -f "$TARGET_APP" >/dev/null 2>&1; then
          echo "Warning: Failed to register $TARGET_APP with LaunchServices." >&2
        fi
      fi
    fi

    for alt_app in "/Applications/YunTodo.app" "$HOME/Applications/YunTodo.app"; do
      if [ -d "$alt_app" ] && [ ! "$alt_app" -ef "$TARGET_APP" ]; then
        echo "Warning: Another YunTodo.app exists at $alt_app alongside $TARGET_APP; launchers may show duplicate entries." >&2
      fi
    done

    echo "Installed: $TARGET_APP ($INSTALL_CONFIG)"
    codesign -dv --verbose=2 "$TARGET_APP" 2>&1 | grep -E "Executable=|Identifier=|Authority=|TeamIdentifier=" || true
    /usr/libexec/PlistBuddy -c 'Print :CFBundleDisplayName' "$TARGET_APP/Contents/Info.plist" || true
    /usr/libexec/PlistBuddy -c 'Print :LSHasLocalizedDisplayName' "$TARGET_APP/Contents/Info.plist" || true
    ;;
  *)
    echo "Unknown action: $ACTION (expected build, test, or install)" >&2
    exit 1
    ;;
esac
