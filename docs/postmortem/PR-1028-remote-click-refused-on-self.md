# PR-1028: Remote clicks refused while EnsoCode is frontmost

- **PR**: #1028
- **Date**: 2026-12-25
- **Subsystem**: computer-use / remote screen

## Root Cause

`RemoteScreenController.assertTargetsAllowed` refused every click, drag, scroll and key aimed at EnsoCode's own process. Hover skips that check. A maximized EnsoCode window covers almost every point, and points with no ordinary window (menu bar, Dock) fall back to the frontmost app, so every click looked dead while hover worked.

## Non-obvious Trap

PR #1020 changed how the mouse events were posted, but the click was refused before anything was posted. The refusal was only a renderer `console.warn`, and a unit test asserted it as correct, so the suite stayed green. Also, `windows()` lists layers 0-8 only: system password prompts float above that and must be checked separately, or the point resolves to the window below them.

## Invariant / Fence Test Added

- Invariant: a person on remote screen may operate EnsoCode itself; password managers, keychains and system auth prompts stay refused whoever is frontmost; a refused input reaches the phone and the log.
- Fence: `src/main/services/computer/remoteScreen.test.ts` (`pnpm vitest run src/main/services/computer/remoteScreen.test.ts`)
- Real input check: `scripts/verify-remote-click-foreground.mjs`. It moves the real mouse, so ask before running it.
