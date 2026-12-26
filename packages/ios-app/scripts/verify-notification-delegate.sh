#!/usr/bin/env bash
set -euo pipefail

# 不需要 iOS 模拟器：把 App/EnsoPushManager.swift 编成 Mac Catalyst 后台小程序，
# 按系统的调用方式点通知 / 按按钮，检查完成回调恰好一次且在主线程。

IOS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

SDK="$(xcrun --sdk macosx --show-sdk-path)"
FLAGS=(
  -sdk "$SDK"
  -target "$(uname -m)-apple-ios17.0-macabi"
  -swift-version 5
  -Fsystem "$SDK/System/iOSSupport/System/Library/Frameworks"
  -I "$SDK/System/iOSSupport/usr/lib/swift"
  -L "$SDK/System/iOSSupport/usr/lib/swift"
  -module-cache-path "$TMP_DIR/cache"
)
CONTENTS="$TMP_DIR/Harness.app/Contents"
mkdir -p "$CONTENTS/MacOS"

cat >"$CONTENTS/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.j3n5en.ensocode.notification-harness</string>
  <key>CFBundleExecutable</key><string>Harness</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSBackgroundOnly</key><true/>
</dict></plist>
PLIST

xcrun swiftc "${FLAGS[@]}" -parse-as-library -emit-library -static -emit-module -module-name EnsoCore \
  -emit-module-path "$TMP_DIR/EnsoCore.swiftmodule" -o "$TMP_DIR/libEnsoCore.a" \
  "$IOS_DIR"/Sources/EnsoCore/*.swift
xcrun swiftc "${FLAGS[@]}" -module-name Harness -I "$TMP_DIR" -L "$TMP_DIR" -lEnsoCore \
  "$IOS_DIR/App/EnsoPushManager.swift" "$IOS_DIR/Tests/NotificationDelegateHarness/main.swift" \
  -o "$CONTENTS/MacOS/Harness"
codesign --force --sign - "$TMP_DIR/Harness.app" 2>/dev/null

"$CONTENTS/MacOS/Harness"
