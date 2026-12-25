import type { RemoteScreenWindowFailure } from '@shared/computer/remoteScreen';

/** 移动窗口失败时给用户看的说明；旧版主机不带 reason，用通用说明，不显示内部报错 */
export function moveWindowFailureText(
  t: (key: string) => string,
  reason: RemoteScreenWindowFailure | undefined
): string {
  switch (reason) {
    case 'accessibility':
      return t(
        'EnsoCode lacks the Accessibility permission. On the Mac, open System Settings → Privacy & Security → Accessibility, allow EnsoCode, then restart it.'
      );
    case 'closed':
      return t(
        'This window is closed, minimized or on another desktop. Refresh the list and retry.'
      );
    case 'unreachable':
      return t(
        'macOS cannot control this window. It may be on another desktop, or its app does not support being moved.'
      );
    case 'fullscreen':
      return t('This window is in full screen. Exit full screen, then move it.');
    case 'minimized':
      return t('This window is minimized. Open it from the Dock, then move it.');
    case 'fixed-size':
      return t('This window has a fixed size, so it cannot be fitted to the screen.');
    case 'fixed-position':
    case 'refused':
      return t('This app did not let the window be moved. It is still where it was.');
    case 'unresponsive':
      return t('The app is not responding. Wait a moment and retry.');
    case 'protected':
      return t('For safety, this app’s windows cannot be moved remotely.');
    case 'no-virtual-display':
      return t('The dedicated virtual screen is off. Turn it on, then move the window.');
    default:
      return t('The window could not be moved. Refresh the list and retry.');
  }
}
