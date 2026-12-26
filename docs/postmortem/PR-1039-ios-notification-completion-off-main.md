# PR-1039: Notification tap aborted the iOS app

- **PR**: #1039
- **Date**: 2026-12-26
- **Subsystem**: ios-app / notifications

## Root Cause

`EnsoPushManager` implemented `UNUserNotificationCenterDelegate` with `nonisolated ... async` methods. The compiler-generated bridge calls the system completion handler on a Swift concurrency thread. UIKit takes a state snapshot inside the `didReceive` handler and asserts the main thread, so the app aborted with `Call must be made on main thread`.

## Non-obvious Trap

The method body hopped to the main actor correctly, and the session did open. Only the compiler-generated completion call after the body was off main, so nothing in the source looked wrong. The compiler gives no warning.

## Invariant / Fence Test Added

- Invariant: notification delegate methods take the explicit completion handler and call it exactly once on the main thread.
- Fence: `packages/ios-app/Tests/NotificationDelegateHarness/main.swift` (`bash packages/ios-app/scripts/verify-notification-delegate.sh`, run by `.github/workflows/ios-ipa.yml`)
