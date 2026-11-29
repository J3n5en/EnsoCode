/**
 * 没有缓存构建时只有启动画面，没有 renderer 侧栏可开；桌面又不在线就会一直停在这里。
 * 启动画面上给一个打开设备抽屉的按钮。有快照时不走这里，由 sidebarPass 放行侧栏。
 */
export interface SplashEntryView {
  /** 已判定无法使用（旧桌面/只读等），只剩跳转链接 */
  stopped: boolean;
  /** 设备抽屉已建好 */
  canOpen: boolean;
  /** 启动画面正显示 */
  splash: boolean;
}

export function splashEntryVisible(view: SplashEntryView): boolean {
  return !view.stopped && view.canOpen && view.splash;
}
