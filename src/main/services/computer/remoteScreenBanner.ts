import { app, BrowserWindow, screen } from 'electron';
import { isAppQuitting } from '../appQuitWatchdog';
import { showOnAllSpaces } from './floatingWindow';

const BAR_HEIGHT = 40;
const BAR_WIDTH = 420;
const BAR_TOP_MARGIN = 8;
const IDLE_DESTROY_MS = 25_000;

function bannerHtml(zh: boolean): string {
  const title = zh ? '正在远程查看/控制此屏幕' : 'Remote screen control active';
  const action = zh ? '断开连接' : 'Disconnect';
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;user-select:none;
font:600 13px/1.2 -apple-system,BlinkMacSystemFont,sans-serif;color:#fff;-webkit-font-smoothing:antialiased}
#bar{height:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 10px 0 14px;
border-radius:10px;background:rgba(17,24,39,.92);box-shadow:inset 0 0 0 1px rgba(255,255,255,.16)}
#left{display:flex;align-items:center;gap:8px;min-width:0}
#dot{width:8px;height:8px;border-radius:999px;background:#ef4444;flex:none;box-shadow:0 0 0 3px rgba(239,68,68,.28)}
#txt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#btn{border:0;border-radius:7px;background:#ef4444;color:#fff;font:600 12px/1 -apple-system,BlinkMacSystemFont,sans-serif;
padding:7px 12px;cursor:pointer;flex:none}
#btn:hover{background:#dc2626}
#btn:active{transform:scale(.97)}
</style></head><body><div id="bar"><div id="left"><span id="dot"></span><span id="txt">${title}</span></div><button id="btn" type="button">${action}</button></div>
<script>
document.getElementById('btn').addEventListener('click', () => {
  document.title = 'disconnect:' + Date.now();
});
</script></body></html>`;
}

export interface RemoteScreenBanner {
  show(onDisconnect: () => void, onGone?: (reason: string) => void): Promise<void>;
  hide(): void;
  setIgnoreMouseEvents?(ignore: boolean): void;
  dispose(): void;
  /** 注入指针期间让点击穿透，避免手机点到采集画面里看不见的断开按钮 */
  setIgnoreMouseEvents(ignore: boolean): void;
  /** 横幅在屏幕上的位置；输入检查要跳过它，改看它底下的窗口 */
  bounds?(): { x: number; y: number; width: number; height: number } | null;
}

export function createElectronRemoteScreenBanner(): RemoteScreenBanner {
  let win: BrowserWindow | null = null;
  let onDisconnectCb: (() => void) | null = null;
  let onGoneCb: ((reason: string) => void) | null = null;
  let ready: Promise<void> = Promise.resolve();
  let disposing = false;
  let destroyTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDestroyTimer = () => {
    if (!destroyTimer) return;
    clearTimeout(destroyTimer);
    destroyTimer = undefined;
  };

  const scheduleDestroy = () => {
    clearDestroyTimer();
    const target = win;
    if (!target || target.isDestroyed()) return;
    destroyTimer = setTimeout(() => {
      destroyTimer = undefined;
      if (win !== target || onDisconnectCb || target.isDestroyed()) return;
      target.destroy();
      win = null;
    }, IDLE_DESTROY_MS);
    destroyTimer.unref?.();
  };

  const layout = (target: BrowserWindow) => {
    const area = screen.getPrimaryDisplay().workArea;
    const width = Math.min(BAR_WIDTH, Math.max(260, area.width - 24));
    const x = Math.round(area.x + (area.width - width) / 2);
    const y = area.y + BAR_TOP_MARGIN;
    target.setBounds({ x, y, width, height: BAR_HEIGHT });
  };

  const ensureWindow = (): BrowserWindow => {
    if (win && !win.isDestroyed()) return win;
    const zh = app.getLocale().toLowerCase().startsWith('zh');
    const created = new BrowserWindow({
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      type: process.platform === 'darwin' ? 'panel' : undefined,
      skipTaskbar: process.platform !== 'darwin',
      focusable: false,
      acceptFirstMouse: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: true,
      alwaysOnTop: true,
      width: BAR_WIDTH,
      height: BAR_HEIGHT,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    created.setAlwaysOnTop(true, 'screen-saver');
    showOnAllSpaces(created);
    created.setContentProtection(true);
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    created.webContents.on('will-navigate', (event) => event.preventDefault());
    created.webContents.on('page-title-updated', (event, title) => {
      event.preventDefault();
      if (title.startsWith('disconnect:')) {
        const cb = onDisconnectCb;
        onDisconnectCb = null;
        cb?.();
      }
    });
    created.webContents.on('render-process-gone', () => {
      const gone = onGoneCb;
      onDisconnectCb = null;
      onGoneCb = null;
      gone?.('crashed');
    });
    created.on('close', (event) => {
      if (disposing || isAppQuitting()) return;
      event.preventDefault();
      const cb = onDisconnectCb;
      onDisconnectCb = null;
      created.hide();
      scheduleDestroy();
      cb?.();
    });
    let settled = false;
    ready = new Promise<void>((resolve, reject) => {
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const fail = () => {
        if (settled) return;
        settled = true;
        reject(new Error('Remote screen banner failed to load'));
      };
      created.webContents.once('did-finish-load', finish);
      created.webContents.once('did-fail-load', fail);
      void created
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(bannerHtml(zh))}`)
        .then(finish, fail);
    });
    win = created;
    return created;
  };

  return {
    async show(onDisconnect, onGone) {
      if (!app.isReady()) throw new Error('Remote screen banner failed to load');
      clearDestroyTimer();
      onDisconnectCb = onDisconnect;
      onGoneCb = onGone ?? null;
      const target = ensureWindow();
      target.setIgnoreMouseEvents(false);
      layout(target);
      try {
        await ready;
      } catch (error) {
        if (win === target) {
          if (!target.isDestroyed()) target.destroy();
          win = null;
        }
        onDisconnectCb = null;
        onGoneCb = null;
        throw error instanceof Error ? error : new Error('Remote screen banner failed to load');
      }
      if (target.isDestroyed()) throw new Error('Remote screen banner failed to load');
      if (!target.isVisible()) target.showInactive();
    },
    hide() {
      onDisconnectCb = null;
      onGoneCb = null;
      if (!win || win.isDestroyed()) return;
      win.setIgnoreMouseEvents(false);
      win.hide();
      scheduleDestroy();
    },
    setIgnoreMouseEvents(ignore) {
      if (!win || win.isDestroyed()) return;
      win.setIgnoreMouseEvents(ignore);
    },
    bounds() {
      if (!win || win.isDestroyed() || !win.isVisible()) return null;
      return win.getBounds();
    },
    dispose() {
      disposing = true;
      onDisconnectCb = null;
      onGoneCb = null;
      clearDestroyTimer();
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
    },
  };
}
