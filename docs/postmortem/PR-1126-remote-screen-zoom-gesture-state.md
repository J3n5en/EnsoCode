# PR-1126: 远程控屏缩放与悬浮预览混淆

- **PR**: #1126
- **Date**: 2026-12-28
- **Subsystem**: computer-use / remote screen renderer

## Root Cause

完整控屏视图 `ScreenLiveView` 的缩放停在 #1020 的 1×–4×：触控板/滚轮连续事件只 `setTransform` 不更新 `transformRef`，下一次事件按旧倍率重算；放大后双击仍作为远端双击发给电脑；比例徽标常驻不消失。截图里的圆角小窗是最小化悬浮预览（`minimized`），拖动只移动预览窗口，正文是展开按钮，容易误认成完整视图平移失灵。

## Non-obvious Trap

`transformRef.current` 只在 React 渲染时同步，连续 wheel/pinch 事件在渲染前读到的还是旧倍率，缩放会被吞或跳变。触摸双击经 `touchGesture` 的 `doubleTap` 发射器，鼠标/触控板双击走 `lastTapRef` 两条路径，缩放态本地复原必须两边都拦，否则会误发远端双击。另：缩放徽标的淡出定时器要随倍率变化重置并在退出缩放或卸载时清理，避免旧 timer 把新徽标藏掉。

## Invariant / Fence Test Added

- Invariant: 缩放范围 0.5×–4×；连续 Ctrl+滚轮/捏合按当前倍率累算；缩放或平移后双击本地复原并居中；普通滚轮只滚动；resize 后平移重新 clamp；徽标显示后自动淡出。
- Fence: `src/shared/computer/remoteScreenTransform.test.ts`、`src/renderer/components/remoteScreen/ScreenTwoFingers.test.tsx`、`src/renderer/components/remoteScreen/ScreenLiveView.test.tsx`（`pnpm vitest run ...`）
