import {
  app,
  BaseWindow,
  type BrowserWindow,
  powerMonitor,
  session,
  type WebContents,
  webContents,
} from 'electron';
import { isServerMode } from '../services/appServerMode';
import { partitionName } from '../services/browserPartition';
import { isMainRenderer } from '../services/renderers';
import { type ChromiumRendererInfo, installLocalUi, type LocalUi } from '../services/uiHost';
import {
  getWindowWebContents,
  getWorkbenchView,
  onAppWindowCreated,
} from '../windows/createAppWindow';
import { focusMainWindow, getMainWindow } from '../windows/MainWindow';

const windowClosed = new Set<(webContentsId: number) => void>();
const trackedWindows = new WeakSet<BaseWindow>();

function ownWebContents(win: BaseWindow): WebContents | undefined {
  return 'webContents' in win ? (win as BrowserWindow).webContents : undefined;
}

function contentsOf(win: BaseWindow): WebContents | null {
  try {
    return getWindowWebContents(win);
  } catch {
    return null;
  }
}

function alive(contents: WebContents | null | undefined): contents is WebContents {
  return Boolean(contents && !contents.isDestroyed());
}

function chromiumRenderers(): ChromiumRendererInfo {
  const browserSession = session.fromPartition(partitionName(app.isPackaged));
  const mainPids = new Set<number>();
  const browserPids = new Set<number>();
  const titles = new Map<number, string>();
  for (const contents of webContents.getAllWebContents()) {
    if (contents.isDestroyed()) continue;
    const pid = contents.getOSProcessId();
    if (pid <= 0) continue;
    if (isMainRenderer(contents.id)) mainPids.add(pid);
    else if (contents.session === browserSession) browserPids.add(pid);
    const title = contents.getTitle() || contents.getURL();
    if (title && !titles.has(pid)) titles.set(pid, title);
  }
  return { mainPids, browserPids, titles };
}

const desktopUi: LocalUi = {
  mainContents() {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return null;
    const contents = contentsOf(win);
    return alive(contents) ? contents : null;
  },
  allContents() {
    return BaseWindow.getAllWindows()
      .filter((win) => !win.isDestroyed())
      .map(contentsOf)
      .filter(alive);
  },
  windowContentIds() {
    const ids: number[] = [];
    for (const win of BaseWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      const contents = contentsOf(win);
      if (alive(contents)) ids.push(contents.id);
    }
    return ids;
  },
  onWindowClosed(listener) {
    windowClosed.add(listener);
  },
  anyFocused() {
    return BaseWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isFocused());
  },
  inputIdleMs() {
    return powerMonitor.getSystemIdleTime() * 1000;
  },
  focusMain() {
    focusMainWindow();
  },
  chromiumRenderers,
  trayMode: isServerMode,
};

function trackWindowClosed(window: BaseWindow): void {
  if (trackedWindows.has(window)) return;
  trackedWindows.add(window);
  // closed 时窗口已销毁，win.webContents 会抛错，创建时先记下已有 webContents 的 id
  const own = ownWebContents(window);
  const ownId = own && !own.isDestroyed() ? own.id : undefined;
  const workbench = getWorkbenchView(window)?.webContents;
  const workbenchId = workbench && !workbench.isDestroyed() ? workbench.id : undefined;
  window.once('closed', () => {
    const ids = new Set<number>();
    if (ownId !== undefined) ids.add(ownId);
    if (workbenchId !== undefined) ids.add(workbenchId);
    // 非 BaseWindow 路径若创建事件早于 view 挂载，closed 时再补取一次
    const ui = getWorkbenchView(window)?.webContents;
    if (ui && !ui.isDestroyed()) ids.add(ui.id);
    for (const id of ids) for (const listener of windowClosed) listener(id);
  });
}

export function installDesktopLocalUi(): void {
  installLocalUi(desktopUi);
  onAppWindowCreated(trackWindowClosed);
  app.on('browser-window-created', (_event, window) => {
    trackWindowClosed(window);
  });
}
