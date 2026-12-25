# PR-1032: Remote screen stayed blurry after picking 4K

- **PR**: #1032
- **Date**: 2026-12-26
- **Subsystem**: computer-use / remote screen

## Root Cause

The capture page reopened the desktop stream to change its size, and opened the new stream before stopping the old one. While one stream of a source is live, Chromium hands the next `getUserMedia` the same capture device, so the new `maxWidth` / `maxHeight` had no effect. A portrait window opened under a landscape budget stayed at 588x862 and was shown at 1320x1935.

## Non-obvious Trap

`updateOptions` returned ok, and the size in its result was calculated, not measured. The fake `getUserMedia` in the unit tests honoured every request, so the suite stayed green.

## Invariant / Fence Test Added

- Invariant: capture opens once at the upper limit; quality and viewport only change `scaleResolutionDownTo` and the JPEG canvas.
- Fence: `src/main/services/computer/remoteScreenCapturePage.test.ts`. Its fake shares the open device like Chromium does.
