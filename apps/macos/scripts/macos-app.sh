#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-build}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
IOS_DIR="$(cd "$MACOS_DIR/../ios" && pwd)"
PROJECT_PATH="$MACOS_DIR/YunleTodoMac.xcodeproj"
PBXPROJ_PATH="$PROJECT_PATH/project.pbxproj"
DERIVED_DATA="${TODO_MACOS_DERIVED_DATA:-$MACOS_DIR/build/DerivedData}"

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
  if find "$IOS_DIR/Shared" "$IOS_DIR/YunleTodo/SharedLists" "$IOS_DIR/YunleTodo/Notifications" "$IOS_DIR/YunleTodo/App" "$IOS_DIR/YunleTodo/UI" \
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
      -scheme YunleTodoMac \
      -configuration Debug \
      -destination "platform=macOS" \
      -derivedDataPath "$DERIVED_DATA" \
      build
    ;;
  test)
    RESULT_DIR="$(mktemp -d)"
    trap 'rm -rf "$RESULT_DIR"' EXIT
    xcodebuild \
      -project "$PROJECT_PATH" \
      -scheme YunleTodoMac \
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
    BUILT_APP="$DERIVED_DATA/Build/Products/$INSTALL_CONFIG/YunTodo.app"
    LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/Current/Frameworks/LaunchServices.framework/Versions/Current/Support/lsregister"

    xcodebuild \
      -project "$PROJECT_PATH" \
      -scheme YunleTodoMac \
      -configuration "$INSTALL_CONFIG" \
      -destination "platform=macOS" \
      -derivedDataPath "$DERIVED_DATA" \
      build

    if [ ! -d "$BUILT_APP" ]; then
      echo "Built app missing at $BUILT_APP" >&2
      exit 1
    fi
    codesign --verify --deep --strict "$BUILT_APP"

    mkdir -p "$INSTALL_DIR"
    BACKUP_DIR="$(mktemp -d)"
    BACKUP_APP=""
    restore_backup() {
      if [ -n "$BACKUP_APP" ] && [ -d "$BACKUP_APP" ]; then
        rm -rf "$TARGET_APP"
        ditto "$BACKUP_APP" "$TARGET_APP"
      fi
    }
    cleanup_install() {
      rm -rf "$BACKUP_DIR"
    }
    trap cleanup_install EXIT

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
        kill -TERM "$pid" 2>/dev/null || true
      fi
    done < <(running_pids)

    for _ in {1..50}; do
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
      restore_backup
      echo "Failed to install $TARGET_APP; restored previous backup." >&2
      exit 1
    fi

    codesign --verify --deep --strict "$TARGET_APP"

    if [ -x "$LSREGISTER" ]; then
      for stale in \
        "$DERIVED_DATA/Build/Products/Debug/YunleTodo.app" \
        "$DERIVED_DATA/Build/Products/Release/YunleTodo.app" \
        "$DERIVED_DATA/Build/Products/Debug/YunTodo.app" \
        "$DERIVED_DATA/Build/Products/Release/YunTodo.app"; do
        if [ -d "$stale" ]; then
          "$LSREGISTER" -u "$stale" >/dev/null 2>&1 || true
        fi
      done
      rm -rf "$DERIVED_DATA/Build/Products/Debug/YunleTodo.app" "$DERIVED_DATA/Build/Products/Release/YunleTodo.app"
      "$LSREGISTER" -f -R -trusted "$TARGET_APP" >/dev/null 2>&1 || "$LSREGISTER" -f "$TARGET_APP"
    fi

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
