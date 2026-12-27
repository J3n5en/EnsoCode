# PR-1096: The remote-screen video dropped H.264 on a quiet desktop

- **PR**: #1096
- **Date**: 2026-12-27
- **Subsystem**: computer-use / remote screen

## Root Cause

`watchCodec` decided the H.264 encoder could not keep up from the encoded frame rate alone: below a quarter of the target for three 1.5 s samples, it renegotiated to VP8. A desktop that is not repainting delivers almost no frames to encode, so a still screen reads exactly like a starved encoder. On Windows the capture source emits frames only when the screen changes (taskbar clock, cursor), so H.264 was dropped within about 4.5 s of every connect and the session settled on software VP8.

## Non-obvious Trap

`outbound-rtp.framesPerSecond` answers "how many frames left the encoder", not "was the encoder the bottleneck". A quiet capture and a CPU-starved encoder look identical in that one number; `qualityLimitationReason` stays `none` in both the idle and the fine cases measured here, so the only honest discriminator is the capture side's own frame counter (`getVideoPlaybackQuality().totalVideoFrames`), which keeps ticking in the hidden capture window. Renegotiating to VP8 then also looks like a permanent downgrade, because `preferH264` is sticky for the rest of the session.

## Invariant / Fence Test Added

- Invariant: the H.264 fallback only fires when the encoder drops at least half of the frames the capture source produced; a quiet desktop never counts as a slow encoder.
- Fence: `src/main/services/computer/remoteScreenCapturePage.test.ts` (`pnpm test:changed`), cases "keeps H.264 when the desktop itself is producing almost no frames" and "renegotiates on VP8 when H.264 is encoding far below the target".
