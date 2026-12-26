# PR-1091: The remote-screen video waited for the desktop to change before its first frame

- **PR**: #1091
- **Date**: 2026-12-27
- **Subsystem**: computer-use / remote screen

## Root Cause

The capture page's desktop track only produces frames when the desktop repaints. On a static screen the WebRTC channel connected in about 100 ms but the encoder had nothing to send, so the viewer stayed on the JPEG layer until the next repaint (about one second on Windows, where the taskbar clock ticks). The connect was fast; the picture was missing.

## Non-obvious Trap

Three Chromium behaviours cost most of the debugging time. `requestFrame()` lives on the `CanvasCaptureMediaStreamTrack`, not on the `MediaStream`, so calling it on the stream silently does nothing. A canvas track with `contentHint = 'detail'` is switched to screencast mode, which drops its first frame entirely (`framesEncoded = 0`, `packetsSent = 0`). And `video.requestVideoFrameCallback` fires on repeated presentations of the same frame, so it cannot answer "did the desktop change"; `getVideoPlaybackQuality().totalVideoFrames` can.

## Invariant / Fence Test Added

- Invariant: on connect the capture page sends the picture already on screen as the video's first frame, attaches that track before any frame is pushed, and returns to the desktop track only after a new desktop frame has been decoded.
- Fence: `src/main/services/computer/remoteScreenCapturePage.test.ts` (`pnpm test:changed`); measure with `node scripts/bench-remote-screen-latency.mjs --connect --net=lan`.
