import { ToastProvider } from '@/components/ui/toast';
import { UiStyleHost } from '@/components/ui-styles/UiStyleHost';
import { useBackgroundImage } from '@/hooks/useBackgroundImage';
import { useSettingsStore } from '@/stores/settings';
import { ScreenLiveView } from './ScreenLiveView';

function WindowBackdrop() {
  useBackgroundImage();
  return <UiStyleHost />;
}

/**
 * 独立控屏窗口的根：只有画面与顶栏。
 * 窗口按钮作用在这扇 BrowserWindow 上；红色退出 = 结束远程会话并关窗
 * （关窗后本机 main 会断开这个 viewer，宿主随即停流）。
 */
export function RemoteScreenWindowRoot() {
  const glass = useSettingsStore((s) => s.uiStyle === 'liquid-glass');
  const closeWindow = () => void window.electronAPI?.window.close().catch(() => {});
  return (
    <div className="relative isolate h-screen">
      {glass && <WindowBackdrop />}
      <ToastProvider />
      <ScreenLiveView
        chrome="window"
        minimized={false}
        onMinimize={() => void window.electronAPI?.window.minimize().catch(() => {})}
        onExpand={() => void window.electronAPI?.window.openRemoteScreen?.().catch(() => {})}
        onClose={closeWindow}
      />
    </div>
  );
}
