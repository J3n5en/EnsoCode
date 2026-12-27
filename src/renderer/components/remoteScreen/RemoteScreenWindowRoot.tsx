import { ToastProvider } from '@/components/ui/toast';
import { ScreenLiveView } from './ScreenLiveView';

/**
 * 独立控屏窗口的根：只有画面与顶栏。
 * 窗口按钮作用在这扇 BrowserWindow 上；红色退出 = 结束远程会话并关窗
 * （关窗后本机 main 会断开这个 viewer，宿主随即停流）。
 */
export function RemoteScreenWindowRoot() {
  const closeWindow = () => void window.electronAPI?.window.close().catch(() => {});
  return (
    <>
      <ToastProvider />
      <ScreenLiveView
        chrome="window"
        minimized={false}
        onMinimize={() => void window.electronAPI?.window.minimize().catch(() => {})}
        onExpand={() => void window.electronAPI?.window.openRemoteScreen?.().catch(() => {})}
        onClose={closeWindow}
      />
    </>
  );
}
