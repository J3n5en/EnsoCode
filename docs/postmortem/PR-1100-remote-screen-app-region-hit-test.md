# PR-1100: 独立控屏窗口顶栏拖不动，主窗口被整屏占位接管

- **PR**: #1100
- **Date**: 2026-12-27
- **Subsystem**: computer-use / remote screen window

## Root Cause

两个独立问题。

1. 顶栏拖不动：header 是 `.drag-region`，但它所在的 `ScreenLiveView` 根节点铺满窗口并挂着 `.no-drag`。
   Electron 44 起（Chromium 151 的 `app-region` 改为继承、每个布局盒一个矩形），命中区是
   「所有 drag 矩形减去所有 no-drag 矩形」。根节点那一整块 no-drag 把顶栏的 drag 矩形整个减掉，
   窗口任何位置都拖不动。
2. 主窗口被占：`ScreenLiveHost` 在 `external` 状态渲染 `fixed inset-0 bg-black` 的占位页，
   节点层上整片工作区被它接管。

## Non-obvious Trap

`getComputedStyle(el)['-webkit-app-region']` 在命中的元素上仍然写着 `drag`。只有
`ELECTRON_DEBUG_DRAGGABLE_REGIONS=1`（v44.3.0+，配合 `--enable-logging`）打印的
`hit-test region ... N rect(s)` 才是真实命中区。#1098 的验收脚本只断言计算样式，
所以「0 个矩形」全绿上线。

反过来也不能一刀切：内嵌模式整层盖在主窗口上，必须保留 no-drag，否则落在主窗口标题栏矩形里的
拖动会拖主窗口。所以只能按 `inWindow` 分流，并且**叠在顶栏矩形上的浮层要自己挂 no-drag**——
命中区按矩形算、不看遮挡，浮层没有 no-drag 时点它等于拖窗口。

另外这个调试器在 Electron 45.3.1 上会把主进程打满 CPU 并挂住，只能短跑取日志，不能做成常驻检查。

## Invariant / Fence Test Added

- Invariant: 独立窗口的根不得声明 no-drag；顶栏空白处必须有一条约 ≥200px 的 drag 带；叠在顶栏上的浮层必须 no-drag；独立窗口打开时主界面不渲染任何占位层，入口只多一个小圆点。
- Fence: `scripts/verify-remote-screen-window.mjs`（真窗口计算样式逐列采样 + 主窗口模式）、
  `src/renderer/components/remoteScreen/ScreenLiveView.windowChrome.test.tsx`、
  `ScreenLiveHost.test.tsx`、`src/renderer/App.remoteScreen.test.tsx`
  （`pnpm vitest run src/renderer/components/remoteScreen src/renderer/App.remoteScreen.test.tsx`）。
