import type { ConnState } from '../client';

/**
 * 壳自己的「切换设备」入口：renderer 的侧栏只有在线且快照揭开后才点得到，
 * 桌面不在线时启动画面和快照会一直盖着它，所以壳要自带一个打开设备抽屉的按钮。
 */
export type DeviceEntrySpot = 'splash' | 'status' | null;

export interface DeviceEntryView {
  /** 已判定无法使用（旧桌面/只读等），只剩跳转链接 */
  stopped: boolean;
  /** 设备抽屉已建好 */
  canOpen: boolean;
  /** 启动画面正显示 */
  splash: boolean;
  /** 上次的界面快照正盖着 renderer（快照不跑脚本，点不到 renderer 的侧栏） */
  covered: boolean;
  state: ConnState;
}

export function deviceEntrySpot(view: DeviceEntryView): DeviceEntrySpot {
  if (view.stopped || !view.canOpen) return null;
  if (view.splash) return 'splash';
  return view.state === 'online' && !view.covered ? null : 'status';
}

export const DEVICE_ENTRY_IDS = {
  splash: 'splash-devices',
  status: 'status-devices',
} as const;

export function renderDeviceEntry(doc: Document, spot: DeviceEntrySpot): void {
  for (const [where, id] of Object.entries(DEVICE_ENTRY_IDS)) {
    const button = doc.getElementById(id);
    if (button) button.hidden = spot !== where;
  }
}

export function bindDeviceEntry(doc: Document, open: () => void): void {
  for (const id of Object.values(DEVICE_ENTRY_IDS)) {
    doc.getElementById(id)?.addEventListener('click', open);
  }
}
