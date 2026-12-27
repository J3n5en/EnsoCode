# PR-1099: An AV1 capability probe that never answers blocked the whole video path

- **PR**: #1099
- **Date**: 2026-12-27
- **Subsystem**: computer-use / remote screen

## Root Cause

The sender asked `navigator.mediaCapabilities.encodingInfo` which codec to offer and `await`ed that promise before `createOffer`. The viewer did the same with `decodingInfo` before `setRemoteDescription`. Both calls are backed by the GPU process. If it never answers, the promise never settles and neither side finishes: the capture page emits no offer at all and the viewer sends no answer, so the session silently stays on JPEG until it ends.

## Non-obvious Trap

A capability probe reads like a pure query, so it is easy to await without a bound. It sits in front of the negotiation, not beside it, which makes its failure mode identical to "WebRTC is broken" while every awaited step looks correct. The sender's promise is also memoized (`av1Probe`), so a probe that is still pending when the timeout fires must be pinned to "no hardware AV1": letting the late answer land after the timeout would flip AV1 back to the front mid-session and reorder the next offer.

## Invariant / Fence Test Added

- Invariant: an AV1 encode or decode probe that does not settle within 1 s is treated as "no hardware AV1", and a later answer never changes that verdict.
- Fence: `src/main/services/computer/remoteScreenCapturePage.test.ts` ("still offers a picture when the AV1 encoder probe never answers") and `src/renderer/components/remoteScreen/screenCodecHint.test.ts` ("stops waiting for a decoding probe that never answers") via `pnpm test:changed`.
