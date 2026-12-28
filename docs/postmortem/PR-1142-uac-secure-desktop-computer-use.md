# PR-1142: Computer-Use UAC secure desktop input session & exit recovery

- **PR**: #1142
- **Date**: 2026-12-28
- **Subsystem**: computer-use / remote-screen

## Root Cause

`LockServiceClient.captureSecureDesktopFrame()` stopped the secure-desktop session as soon as the first JPEG arrived (`source.stop()` sent `StopSecureDesktop`). A following Computer-Use click/key reached the Rust service with `secure_desktop = None`, so `Core` routed it to the Default-desktop worker; `desktop_worker::target_allowed()` rejects non-Default input desktops and returns `sent:false`. In the remote-screen path, `exitSecureDesktop()` emitted `secure-desktop active:false` before `reopenCapture()` and swallowed reopen failures, while `signal()` still accepted WebRTC/native offers during the secure desktop.

## Non-obvious Trap

A captured frame and the input that follows it are separate protocol commands; the secure desktop worker only exists while the service's `secure_desktop` state is active. Ending the capture session after one frame silently breaks the next input. Also never fall back to local `SendInput` while the secure desktop is active: the caller thread lives on the Default desktop and may inject into the wrong desktop. Tests that mock only `createSecureDesktopPreview` or `sendDesktopMouse` hide both mistakes; wire-level assertions on `07/08/05/06` and on `isWinSecureDesktopActive` are required.

## Invariant / Fence Test Added

- Invariant: Computer-Use secure-desktop capture keeps the session for subsequent input; secure-desktop input fails closed without `SendInput`; remote-screen only announces secure-desktop exit after capture reopens and ignores offers/frames during the secure desktop.
- Fence: `src/main/services/computer/winLock/client.test.ts`, `src/main/services/computer/win32.test.ts`, `src/main/services/computer/remoteScreen.test.ts` (`pnpm test:changed`)
