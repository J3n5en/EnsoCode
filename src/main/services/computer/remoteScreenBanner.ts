import { app, BrowserWindow, screen } from 'electron';
import { isAppQuitting } from '../appQuitWatchdog';
import { showOnAllSpaces } from './floatingWindow';

const BAR_HEIGHT = 36;
const BAR_WIDTH = 360;
const COLLAPSED_WIDTH = 44;
const COLLAPSED_HEIGHT = 32;
const BAR_TOP_MARGIN = 8;
const IDLE_DESTROY_MS = 25_000;

function bannerHtml(zh: boolean): string {
  const title = zh ? '正在远程查看/控制此屏幕' : 'Remote screen control active';
  const action = zh ? '断开连接' : 'Disconnect';
  const collapseTip = zh ? '收起到右侧边角' : 'Minimize to edge';
  const expandTip = zh ? '展开远程控屏提示' : 'Expand remote screen banner';
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;user-select:none;
font:600 12px/1.2 -apple-system,BlinkMacSystemFont,sans-serif;color:#fff;-webkit-font-smoothing:antialiased}
#bar{height:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 8px 0 12px;
border-radius:10px;background:rgba(17,24,39,.92);box-shadow:inset 0 0 0 1px rgba(255,255,255,.16);box-sizing:border-box}
#left{display:flex;align-items:center;gap:8px;min-width:0}
#actions{display:flex;align-items:center;gap:6px;flex:none}
.dot{width:8px;height:8px;border-radius:999px;background:#ef4444;flex:none;box-shadow:0 0 0 3px rgba(239,68,68,.28)}
#txt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#collapse{width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;
border:0;border-radius:6px;background:rgba(255,255,255,.1);color:rgba(255,255,255,.85);
font:600 14px/1 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;padding:0;flex:none}
#collapse:hover{background:rgba(255,255,255,.2);color:#fff}
#btn{border:0;border-radius:6px;background:#ef4444;color:#fff;font:600 12px/1 -apple-system,BlinkMacSystemFont,sans-serif;
padding:6px 10px;cursor:pointer;flex:none}
#btn:hover{background:#dc2626}
#btn:active,#collapse:active,#pill:active{transform:scale(.96)}
#pill{display:none;width:100%;height:100%;align-items:center;justify-content:center;gap:6px;
border:0;border-radius:10px 0 0 10px;background:rgba(17,24,39,.88);color:rgba(255,255,255,.9);
box-shadow:inset 1px 0 0 rgba(255,255,255,.16),inset 0 1px 0 rgba(255,255,255,.16),inset 0 -1px 0 rgba(255,255,255,.16);
cursor:pointer;padding:0 4px 0 8px;box-sizing:border-box}
#pill:hover{background:rgba(17,24,39,.96);color:#fff}
#pill .chev{font:600 14px/1 -apple-system,BlinkMacSystemFont,sans-serif;opacity:.8}
body.collapsed #bar{display:none}
body.collapsed #pill{display:flex}
</style></head><body>
<div id="bar">
  <div id="left"><span class="dot"></span><span id="txt">${title}</span></div>
  <div id="actions">
    <button id="collapse" type="button" title="${collapseTip}" aria-label="${collapseTip}">&#8250;</button>
    <button id="btn" type="button">${action}</button>
  </div>
</div>
<button id="pill" type="button" title="${expandTip}" aria-label="${expandTip}">
  <span class="chev">&#8249;</span><span class="dot"></span>
</button>
<script>
document.getElementById('btn').addEventListener('click', () => {
  document.title = 'disconnect:' + Date.now();
});
document.getElementById('collapse').addEventListener('click', () => {
  document.body.classList.add('collapsed');
  document.title = 'collapse:' + Date.now();
});
document.getElementById('pill').addEventListener('click', () => {
  document.body.classList.remove('collapsed');
  document.title = 'expand:' + Date.now();
});
</script></body></html>`;
}

export interface RemoteScreenBanner {
  show(onDisconnect: () => void, onGone?: (reason: string) => void): Promise<void>;
  hide(): void;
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
  let collapsed = false;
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
    if (collapsed) {
      const x = Math.round(area.x + area.width - COLLAPSED_WIDTH);
      const y = area.y + BAR_TOP_MARGIN;
      target.setBounds({ x, y, width: COLLAPSED_WIDTH, height: COLLAPSED_HEIGHT });
      return;
    }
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
      } else if (title.startsWith('collapse:')) {
        collapsed = true;
        if (!created.isDestroyed()) layout(created);
      } else if (title.startsWith('expand:')) {
        collapsed = false;
        if (!created.isDestroyed()) layout(created);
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
      collapsed = false;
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
      await target.webContents
        .executeJavaScript("document.body.classList.remove('collapsed')")
        .catch(() => undefined);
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
