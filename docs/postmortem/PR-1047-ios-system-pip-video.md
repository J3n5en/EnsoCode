# PR-1047: System picture-in-picture opened only sometimes on iOS

- **PR**: #1047
- **Date**: 2026-12-26
- **Subsystem**: computer-use / remote screen

## Root Cause

The JPEG path awaited `video.play()` on a canvas stream before calling `requestPictureInPicture()`. A canvas stream emits a frame only when the canvas is drawn, so on a still desktop `play()` never settled. When a frame did arrive later, the tap's activation had expired and WebKit rejected the request. An empty `catch` hid both cases.

## Non-obvious Trap

- A video placed off screen enters picture-in-picture, fires every event and reports `paused=false`, but the window is black. Only a screenshot shows it.
- iOS keeps one window. If the app's chat window is set to open automatically, it replaces the video window when the app goes to the background.
- iPhone simulators report no picture-in-picture support. Use an iPad simulator.

## Invariant / Fence Test Added

- Invariant: the video has a frame before the button is ready, and the request runs inside the click with no `await` before it. Changing transport swaps the stream, never the element.
- Fence: `src/renderer/components/remoteScreen/ScreenPipButton.test.tsx`. Its fake WebKit withholds frames until the canvas is drawn and expires the tap.
- Not fenced: the on-screen position of the video. jsdom cannot see the black window, so the reason is in a comment beside the element.
