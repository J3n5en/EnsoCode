# PR-1124: 手机控屏滚动条改为可拖动滚动球

- **PR**: #1124
- **Date**: 2026-12-27
- **Subsystem**: computer-use / remote screen renderer

## Root Cause

截图里贴右边缘的竖直胶囊（↑ / 横条 / ↓）是手机端 renderer 的 `screen-scroll-strip`（`ScreenLiveView.tsx`），不是 PR #1121 的主机侧横幅胶囊（`remoteScreenBanner.ts` 的 44×32 `<` + 红点）。旧滚动条固定贴右边缘，拖动只读 `clientY` 发 `dy`，既不能移动也不能左右滚动。

## Non-obvious Trap

两个 edge pill 容易看错。PR #1121 改的是主机 Electron overlay 横幅。手机截图里的胶囊是 renderer 的滚动条。改错一端修不到截图问题。滚动球上同一次触摸只有一个结局。400ms 内位移达到 3px 就滚动，`dx` 和 `dy` 都发，增益是 3，球不动。先满 400ms 且位移不到 3px 才进入移动，松手后 8px 内贴边并记住位置。轻点没有副作用，也没有 92px 面板。连接断开时 `gestureEpoch` 清掉长按计时。移动还没松手就回到起点，不写入位置。

## Invariant / Fence Test Added

- Invariant: 滚动球默认是右边缘垂直居中的 44px 圆球。位置按 0..1 记住，限制在安全区内，松手时 8px 内贴边。拖动即二维滚动，长按 400ms 才移动，同一次触摸不会又滚又移。`onBoundsChange` 始终报告 44px 球。圆钮不与球重叠。
- Fence: `src/renderer/components/remoteScreen/ScreenScrollBall.test.tsx`（`pnpm vitest run src/renderer/components/remoteScreen/ScreenScrollBall.test.tsx`）、`scripts/verify-remote-screen-zoom.mjs --only=ball`（真触摸竖屏和横屏各 9 项）。
