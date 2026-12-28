#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
ANDROID_DIR="$ROOT/packages/android-app"
TARGET_DIR="$ANDROID_DIR/app/src/main/assets/webapp"

echo "[android-app] building @enso/phone web bundle..."
(cd "$ROOT" && pnpm --filter @enso/phone build)

echo "[android-app] syncing packages/phone/dist -> packages/android-app/app/src/main/assets/webapp"
rm -rf "$TARGET_DIR"
mkdir -p "$TARGET_DIR"
cp -R "$ROOT/packages/phone/dist/." "$TARGET_DIR/"
echo "[android-app] sync complete ($(find "$TARGET_DIR" -type f | wc -l | tr -d ' ') files)"
