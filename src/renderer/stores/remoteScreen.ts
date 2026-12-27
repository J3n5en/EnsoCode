import { create } from 'zustand';

/**
 * expanded = 内嵌铺满（浏览器客户端，或所在电脑不认识独立窗口通道时的回退）；
 * pip = 内嵌视图收成右下角小窗；
 * external = 已在本机独立窗口打开，主界面只放占位提示，不再跑第二份画面。
 */
export type RemoteScreenViewState = 'closed' | 'expanded' | 'pip' | 'external';

interface RemoteScreenStore {
  view: RemoteScreenViewState;
}

export const useRemoteScreenStore = create<RemoteScreenStore>(() => ({
  view: 'closed',
}));

/** 优先开独立窗口；通道不存在或所在电脑不支持时回退到内嵌视图 */
export async function openScreenLive(): Promise<void> {
  try {
    if (await window.electronAPI?.window.openRemoteScreen?.()) {
      useRemoteScreenStore.setState({ view: 'external' });
      return;
    }
  } catch {}
  useRemoteScreenStore.setState({ view: 'expanded' });
}

export function minimizeScreenLive(): void {
  useRemoteScreenStore.setState((state) => (state.view === 'expanded' ? { view: 'pip' } : state));
}

export function closeScreenLive(): void {
  if (useRemoteScreenStore.getState().view === 'external') {
    void window.electronAPI?.window.closeRemoteScreen?.().catch(() => {});
  }
  useRemoteScreenStore.setState({ view: 'closed' });
}

/**
 * 独立窗口已经开着时点入口：聚焦 / 还原那扇窗，不改视图状态。
 * 主窗口不因为它在跑而被接管，所以这里只有「把窗口拿到前面来」这一件事。
 */
export function focusScreenLive(): void {
  void window.electronAPI?.window.openRemoteScreen?.().catch(() => {});
}

export function useRemoteScreenView(): RemoteScreenViewState {
  return useRemoteScreenStore((s) => s.view);
}

/**
 * 主界面与独立窗口对齐状态：刷新后独立窗口还开着就补回占位；
 * 窗口关掉（退出、系统关闭、切走节点）时收回占位。返回退订。
 */
export function syncRemoteScreenWindow(): () => void {
  const api = window.electronAPI?.window;
  if (!api?.isRemoteScreenOpen) return () => {};
  void api
    .isRemoteScreenOpen()
    .then((open) => {
      if (open) useRemoteScreenStore.setState({ view: 'external' });
    })
    .catch(() => {});
  return (
    api.onRemoteScreenClosed?.(() => {
      if (useRemoteScreenStore.getState().view === 'external') {
        useRemoteScreenStore.setState({ view: 'closed' });
      }
    }) ?? (() => {})
  );
}
