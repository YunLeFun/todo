#!/bin/bash
# Shared Release build for the credential-free check and the signing job.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${PLATFORM:?}" "${MODE:?}"
case "$PLATFORM" in
  ios) scheme=YunleTodo; destination=generic/platform=iOS ;;
  macos) scheme=YunleTodoMac; destination=generic/platform=macOS ;;
  *) exit 2 ;;
esac
out="$RUNNER_TEMP/apple"
mkdir -p "$out"
cd "apps/$PLATFORM"
xcodegen generate
args=(-project "$scheme.xcodeproj" -scheme "$scheme" -configuration Release
      -destination "$destination" -derivedDataPath "$out/derived" -archivePath "$out/app.xcarchive")
if [[ "$PLATFORM" == ios && "$MODE" == publish ]]; then
  # Xcode expands the per-target profile setting, not the shell.
  # shellcheck disable=SC2016
  args+=(CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=QT792GAY4C "CODE_SIGN_IDENTITY=Apple Distribution"
         'PROVISIONING_PROFILE_SPECIFIER=$(TODO_PROFILE_$(TARGET_NAME))'
         "TODO_PROFILE_YunleTodo=${APP_UUID:?}" "TODO_PROFILE_YunleTodoShare=${SHARE_UUID:?}"
         "TODO_PROFILE_YunleTodoWidgets=${WIDGETS_UUID:?}")
else
  args+=(CODE_SIGNING_ALLOWED=NO)
fi
if [[ "$PLATFORM" == macos ]]; then
  args+=('ARCHS=arm64 x86_64' ONLY_ACTIVE_ARCH=NO)
fi
xcodebuild "${args[@]}" archive
app="$out/app.xcarchive/Products/Applications/YunTodo.app"
if [[ "$PLATFORM" == macos ]]; then
  archs=$(lipo -archs "$app/Contents/MacOS/YunTodo")
  [[ " $archs " == *" x86_64 "* && " $archs " == *" arm64 "* ]]
  info="$app/Contents/Info.plist"
else
  info="$app/Info.plist"
  for extension in YunTodoWidgets YunTodoShare; do
    test -f "$app/PlugIns/$extension.appex/Info.plist"
  done
fi
test "$(plutil -extract CFBundleIdentifier raw "$info")" = fun.yunle.todo
version=$(plutil -extract CFBundleShortVersionString raw "$info")
build=$(plutil -extract CFBundleVersion raw "$info")
[[ "$version" =~ ^[0-9]+(\.[0-9]+){1,2}$ && "$build" =~ ^[0-9]+$ ]]
printf '%s %s (%s)\n' "$PLATFORM" "$version" "$build" | tee -a "$GITHUB_STEP_SUMMARY"
printf 'VERSION=%s\nBUILD=%s\n' "$version" "$build" >> "$GITHUB_ENV"
