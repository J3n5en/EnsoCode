# PR-1098: 独立控屏窗口必须跑宿主的节点主界面

- **PR**: #1098
- **Date**: 2026-12-27
- **Subsystem**: computer-use / remote screen window

## Root Cause

内嵌控屏的顶栏拿不到整窗宽度，不是 header 的问题：它必须给宿主窗口的系统按钮让位
（Windows 右上 138px 原生 caption、macOS 左上红绿灯），那部分宽度算在宿主窗口上。
把画面搬到独立窗口后，让位对象变成这扇窗自己的标题栏，才能按平台分别自绘或留精确 inset。

## Non-obvious Trap

独立窗口不能在本机 renderer 产物里画 ScreenLiveView：它调的是**本机** main 的
`remoteScreen:*`，看到的是本机屏幕。必须加载该节点的 `enso-node://…?ensoWindow=remote-screen`
（宿主下发的产物 + nodeRemote preload），`remoteScreen:` 才经隧道回宿主，`window:` 才落回本机。

另外两个坑：
- Windows 无边框窗口的 drag 区会吞掉子元素点击（#1061），顶栏只在容器上写 `drag-region`，
  交互元素靠 `globals.css` 既有 `.drag-region :is(button,a,input,textarea,select,[role])`
  统一 `no-drag !important`，空白处才可拖。
- 物理键盘转发在 window 捕获阶段 `stopImmediatePropagation`，Esc 退全屏的监听器必须在挂载时
  注册（早于它），否则按键先被发给电脑。

## Invariant / Fence Test Added

- Invariant: 控屏视图的 renderer 必须与节点的 `enso-node://` 源同源；独立窗口也只能加载该源，
  否则画面来源会变成错误的机器。
- Fence: `src/main/windows/remoteScreenWindow.test.ts` 与
  `src/renderer/components/remoteScreen/ScreenLiveView.windowChrome.test.tsx`
  （`corepack pnpm vitest run src/main/windows src/renderer/components/remoteScreen`）。
