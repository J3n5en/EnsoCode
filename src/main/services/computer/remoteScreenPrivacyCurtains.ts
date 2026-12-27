/**
 * 防窥黑屏窗的生命周期：每块物理屏一扇全黑窗，盖住桌面。
 * 只负责「铺到哪些屏、各多大」，窗口本身（contentProtection、置顶、穿透）由传入的 ports 创建。
 * 显示器增减或分辨率变化时必须跟着走，否则被控端会露出一块没盖住的桌面。
 */

export interface CurtainBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CurtainDisplay {
  /** 稳定的显示器标识，用来判断同一块屏 */
  id: string;
  bounds: CurtainBounds;
}

export interface CurtainWindow {
  setBounds(bounds: CurtainBounds): void;
  isDestroyed(): boolean;
  destroy(): void;
}

export interface PrivacyCurtainPorts {
  displays(): CurtainDisplay[];
  createCurtain(display: CurtainDisplay): CurtainWindow;
  /** 显示器增加、移除或分辨率变化；返回退订 */
  onDisplaysChanged(callback: () => void): () => void;
}

export interface PrivacyCurtainController {
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  dispose(): void;
}

export function createPrivacyCurtains(ports: PrivacyCurtainPorts): PrivacyCurtainController {
  let enabled = false;
  const windows = new Map<string, CurtainWindow>();
  let unsubscribe: (() => void) | null = null;

  const destroyAll = () => {
    for (const win of windows.values()) {
      if (!win.isDestroyed()) win.destroy();
    }
    windows.clear();
  };

  /** 缺口补窗、多余撤窗、剩下的只改大小：不先撤再建，中间那一帧不会露出桌面 */
  const sync = () => {
    const displays = ports.displays();
    const seen = new Set<string>();
    for (const display of displays) {
      seen.add(display.id);
      const existing = windows.get(display.id);
      if (existing && !existing.isDestroyed()) {
        existing.setBounds(display.bounds);
        continue;
      }
      const created = ports.createCurtain(display);
      created.setBounds(display.bounds);
      windows.set(display.id, created);
    }
    for (const [id, win] of [...windows]) {
      if (seen.has(id)) continue;
      if (!win.isDestroyed()) win.destroy();
      windows.delete(id);
    }
  };

  const teardown = () => {
    unsubscribe?.();
    unsubscribe = null;
    destroyAll();
  };

  return {
    setEnabled(next) {
      if (next === enabled) {
        // 开着的时候再叫一次当自检：有窗被别处销毁了就补回来
        if (next) sync();
        return;
      }
      enabled = next;
      if (!next) {
        teardown();
        return;
      }
      unsubscribe = ports.onDisplaysChanged(() => {
        if (enabled) sync();
      });
      sync();
    },
    isEnabled: () => enabled,
    dispose() {
      enabled = false;
      teardown();
    },
  };
}
