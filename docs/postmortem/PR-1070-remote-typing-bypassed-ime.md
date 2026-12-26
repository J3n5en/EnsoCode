# PR-1070: Remote typing never reached the computer's input method

- **PR**: #1070
- **Date**: 2026-12-26
- **Subsystem**: computer-use / remote screen input

## Root Cause

Remote screen reused the typing path built for AI agents, which bypasses the input method on purpose. Windows sends `KEYEVENTF_UNICODE`. macOS switches the system input source to ABC before both `typeText` and `keyChord`, so even real key codes never reached a Chinese input method.

## Non-obvious Trap

- On macOS, a key code alone does not mean the input method sees the key. The input source at the time the app handles the event decides.
- An active input method has no layout data. Read `TISCopyCurrentKeyboardLayoutInputSource`, and look keys up only after the input method is restored, or the lookup sees ABC.
- `UCKeyTranslate` with the no-dead-keys option reports a dead key as if it typed its character. `VkKeyScanExW` can do the same on Windows, so the result is checked with `ToUnicodeEx`.

## Invariant / Fence Test Added

- Invariant: characters a person types one by one are real keys under the user's own input source. Committed text, AI typing and lock screen passwords still bypass it.
- Fence: `src/main/services/computer/macosNative.test.ts`, `src/main/services/computer/win32.test.ts`, `src/renderer/components/remoteScreen/ScreenLiveKeyboard.test.tsx` (`pnpm vitest run src/main/services/computer src/renderer/components/remoteScreen`)
