# PR-NNNN: Fitted window left black bars on the phone

- **PR**: #NNNN
- **Date**: 2026-12-26
- **Subsystem**: computer-use / remote screen

## Root Cause

"Fit to screen" sized the window for the whole display minus a fixed 28 pt menu bar. macOS caps a resized window at the space between the menu bar and the Dock. On a 1470x956 display the request was 475x928 and the window became 475x842, so a 440x956 iPhone showed 40 pt of extra black above and below the picture.

## Non-obvious Trap

`placeAxWindow` returned ok with the real bounds, but the fit code dropped them and reported the requested size. The test fakes accepted every size, so the suite stayed green.

## Invariant / Fence Test Added

- Invariant: the fit uses the display's work area and the measured bounds. If the system or the app gives another size, the other side is adjusted once.
- Fence: `src/main/services/computer/remoteScreen.test.ts`, "fitting on a Mac whose menu bar and Dock take space".
