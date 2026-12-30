import { BaseWindow, dialog, type WebContents } from 'electron';
import { windowFromWebContents } from '../windows/createAppWindow';
import { setArtifactDesktopBridge } from './artifacts';

/** 桌面壳：为 Artifact 导出提供原生保存对话框 */
export function registerArtifactDesktopHandlers(): void {
  setArtifactDesktopBridge({
    async pickSavePath(event, defaultFileName) {
      const win = windowFromWebContents(event.sender as unknown as WebContents);
      const owner = win && !win.isDestroyed() ? win : BaseWindow.getFocusedWindow();
      const options = { defaultPath: defaultFileName };
      const result = owner
        ? await dialog.showSaveDialog(owner, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return null;
      return result.filePath;
    },
  });
}
