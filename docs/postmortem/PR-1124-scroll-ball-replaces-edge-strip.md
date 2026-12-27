# PR-1124: 手机控屏滚动条改为可拖动滚动球

- **PR**: #1124
- **Date**: 2026-12-27
- **Subsystem**: computer-use / remote screen renderer

## Root Cause

截图里贴右边缘的竖直胶囊（↑ / 横条 / ↓）是手机端 renderer 的 `screen-scroll-strip`（`ScreenLiveView.tsx`），不是 PR #1121 的主机侧横幅胶囊（`remoteScreenBanner.ts` 的 44×32 `<` + 红点）。旧滚动条固定贴右边缘，拖动只读 `clientY` 发 `dy`，既不能移动也不能左右滚动。

## Non-obvious Trap

两个「edge pill」很容易混淆：PR #1121 改的是主机 Electron overlay 横幅，手机截图里的胶囊是 renderer 的滚动条；改错一端完全修不到截图问题。另外圆球拖动用于挪位置，滚动必须另设「轻点展开 92px 四方滚动面板再拖」入口；收起面板后浏览器补发的 click 会落在新出现的圆球上，需用 `ignoreNextClickRef` 防止立刻又展开。

## Invariant / Fence Test Added

- Invariant: 滚动球默认右边缘垂直居中、8px 拖动/点击阈值与 8px 贴边吸附、位置归一化持久化并按安全区 clamp；展开面板拖动同时发 `dx`/`dy`，轻点收起不改位置；圆钮不与球/面板重叠。
- Fence: `src/renderer/components/remoteScreen/ScreenScrollBall.test.tsx`（`pnpm vitest run src/renderer/components/remoteScreen/ScreenScrollBall.test.tsx`）、`scripts/verify-remote-screen-zoom.mjs --only=ball`（真触摸竖/横屏各 11 项）。
