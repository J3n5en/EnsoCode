# PR-1051: Sending cursor moves faster made the picture slower on lossy Wi-Fi

- **PR**: #1051
- **Date**: 2026-12-26
- **Subsystem**: computer-use / remote screen

## Root Cause

libwebrtc paces screen-share video at 1.0 times the bitrate. More cursor moves mean more small frames, so frames queued in the pacer: p50 rose from about 180 ms to 250 ms on simulated Wi-Fi with 2% loss. The app now sets `WebRTC-ProbingScreenshareBwe` with a pacing factor of 2.5.

## Non-obvious Trap

The latency script first read the finger target from the on-screen cursor dot. The old dot was drawn one frame late, so the old version looked about 17 ms faster than it was, and the fix looked useless. Compare against the finger position, never against something the change itself moves. Run old and new in turns: host load alone moved p50 by 100 ms.

## Invariant / Fence Test Added

- Invariant: the pacing switch is set before Electron is ready; dropped sessions and gestures take unsent moves with them.
- Fence: `src/main/index.test.ts`, `src/renderer/components/remoteScreen/ScreenAutoRecover.test.tsx`, `src/renderer/components/remoteScreen/screenMoveSender.test.ts`. Measure with `node scripts/bench-remote-screen-latency.mjs`.
