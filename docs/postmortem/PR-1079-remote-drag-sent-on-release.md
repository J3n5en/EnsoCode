# PR-1079: Remote drags only happened after the button came up

- **PR**: #1079
- **Date**: 2026-12-26
- **Subsystem**: computer-use / remote screen input

## Root Cause

The page treated a real mouse like a finger. It collected the drag locally and sent one `drag` command on release, and it ignored moves with no button down. The computer replayed the whole path at once, so a selection never grew while dragging.

## Non-obvious Trap

- Live dragging means the computer holds a button for someone else. Every way a session can end must release it, including a press still being checked when the viewer leaves.
- Windows refuses `SendInput` from normal processes on the lock screen, so the release fails exactly when it is needed. It has to be retried until it works.
- A dragged window moves its own coordinate origin. Map points with the window position at press time, or the pointer runs away.
- macOS needs `leftMouseDragged` while the button is down. Apps ignore plain `mouseMoved` for selections.

## Invariant / Fence Test Added

- Invariant: a drag is streamed as `dragStart`, `dragMove`, `dragEnd`, and the button is released on any interruption or after 3 seconds of silence.
- Fence: `src/main/services/computer/remoteScreenDrag.test.ts`, `src/renderer/components/remoteScreen/ScreenMouse.test.tsx` (`pnpm vitest run src/main/services/computer/remoteScreenDrag.test.ts src/renderer/components/remoteScreen/ScreenMouse.test.tsx`)
