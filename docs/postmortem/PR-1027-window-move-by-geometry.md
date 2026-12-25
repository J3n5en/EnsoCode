# PR-1027: Window moves matched by stale geometry

- **PR**: #1027
- **Date**: 2026-12-25
- **Subsystem**: computer-use / remote screen

## Root Cause

"Move to this screen" read a window's rect from CGWindowList, then asked System Events to find the window at that rect. CGWindowList lags behind Accessibility after a move or resize, so a second move right after the first found no match and failed. Two stacked windows with the same title resolved to the wrong one.

## Non-obvious Trap

The two sources agree for any window that has been still for a moment, so a manual check or a single move always passes. Script compile checks and unit tests with fake rects cannot show the lag. The failure was also swallowed without a log line.

## Invariant / Fence Test Added

- Invariant: windows are addressed by window number (`_AXUIElementGetWindow`), never by rect or title, and every failed placement logs its cause.
- Fence: `src/main/services/computer/windowPlacement.test.ts`, `src/main/services/computer/windowMover.test.ts` (`pnpm vitest run src/main/services/computer`)
