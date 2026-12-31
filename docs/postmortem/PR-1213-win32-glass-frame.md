# PR-1213 Windows 10 液态玻璃主窗口的圆角与缩放边

- **PR** #1213
- **日期** 2026-12-31
- **子系统** Windows 主窗口、原生标题栏

## Root Cause

Windows 10 不支持 DWM 的窗口圆角。主工作台在不透明的 BaseWindow 内，
只给渲染层加圆角仍会露出宿主的矩形底色。Electron 的页面截图不含这个宿主和原生按钮。

## Non-obvious Trap

SetWindowRgn 使用含缩放边的 HWND 物理坐标。直接传 Electron 的 DIP 宽高会裁掉右侧和底部，
只覆盖客户区又会失去边缘拖拽。125% 缩放时用 getBounds / setBounds 往返还会累积舍入误差。
退出全屏时 Electron 会重放先前的窗口样式，在全屏中关闭玻璃需等恢复普通窗口后再还原外框。

## Invariant / Fence Test Added

- 普通窗口只裁掉客户区四角，保留非客户区缩放。最大化、全屏不裁切，切换主题不改变客户区大小。
- `src/main/windows/win32GlassFrame.test.ts` 覆盖缩放、重入、最大化、全屏和还原。
- `src/main/ipc/window.settingsDeepLink.test.ts` 限制外框开关只能来自主工作台。
- 实机验收需在纯色窗口上截取含外沿的桌面图，用 125% 缩放往返切换风格并比较物理客户区。
