import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { is } from '@electron-toolkit/utils';
import { firstExistingPath } from '@shared/appServerMode';
import { supportsNativeLiquidGlass } from '@shared/uiStyle';
import {
  app,
  BaseWindow,
  BrowserWindow,
  Menu,
  type NativeImage,
  nativeImage,
  nativeTheme,
  screen,
  type WebContents,
  WebContentsView,
} from 'electron';
import { getActiveAppIconPng } from '../services/appIcon';
import { peekExtensionPlugins } from '../services/extensionPlugins';
import { sendToRemoteRenderers } from '../services/remoteRenderer/senders';
import { attachAppNavigationGuard, openExternalWebUrl } from './appNavigation';
import { setMacNativeGlass } from './macNativeGlass';
import { shouldReloadRenderer } from './rendererGone';
import { showWindow } from './verifyLaunch';
import { attachPinnedWorkbenchBoundsSync, attachWindowsRestoreWake } from './win32Restore';
import { fitWindowBounds } from './windowBounds';
import { defaultWindowSurfaceColor, windowChromeOptions } from './windowChrome';
import {
  resolveWindowsAppUserModelId,
  shouldSetWindowIcon,
  windowIconCandidates,
  windowsTaskbarAppDetails,
} from './windowIcon';

export interface CreateWindowOptions {
  /** renderer 入口 html 文件名（不含扩展名），对应 electron.vite renderer input */
  entry: string;
  width: number;
  height: number;
  minWidth?: number;
  minHeight?: number;
  /** 持久化窗口位置/尺寸的状态文件名，不传则不持久化 */
  stateFile?: string;
  parent?: BaseWindow;
  /** 主窗口：UI 走独立顶层 WebContentsView，guest 网页才能垫在下面 */
  pinWorkbenchView?: boolean;
}

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

function loadWindowState(stateFile: string, defaults: WindowState): WindowState {
  try {
    const statePath = join(app.getPath('userData'), stateFile);
    if (existsSync(statePath)) {
      return { ...defaults, ...JSON.parse(readFileSync(statePath, 'utf-8')) };
    }
  } catch {}
  return defaults;
}

const workbenchViews = new WeakMap<BaseWindow, WebContentsView>();
const coverViews = new WeakMap<BaseWindow, WebContentsView>();
const windowFromWebContentsMap = new WeakMap<WebContents, BaseWindow>();
const windowSurfaceColors = new WeakMap<BaseWindow, string>();
const workbenchTransparentState = new WeakMap<BaseWindow, boolean>();
const windowNativeGlassState = new WeakMap<BaseWindow, boolean>();

type AppWindowCreatedListener = (win: BaseWindow) => void;
const appWindowCreatedListeners = new Set<AppWindowCreatedListener>();

/**
 * BaseWindow 不会触发 app 的 browser-window-created 事件，
 * 需要感知所有应用窗口创建的模块（窗口状态同步、localUi 关闭追踪）在此注册。
 */
export function onAppWindowCreated(listener: AppWindowCreatedListener): () => void {
  appWindowCreatedListeners.add(listener);
  return () => {
    appWindowCreatedListeners.delete(listener);
  };
}

function ownWebContents(win: BaseWindow): WebContents | undefined {
  return 'webContents' in win ? (win as BrowserWindow).webContents : undefined;
}

export function windowFromWebContents(contents: WebContents): BaseWindow | null {
  const mapped = windowFromWebContentsMap.get(contents);
  if (mapped) return mapped.isDestroyed() ? null : mapped;
  const win = BrowserWindow.fromWebContents(contents);
  return win && !win.isDestroyed() ? win : null;
}

export function getWorkbenchView(win: BaseWindow): WebContentsView | undefined {
  return workbenchViews.get(win);
}

/** 同步不透明主题底色：未开浏览器挖孔时工作区视图同步刷实底色，避免全屏透明合成 */
export function setWindowSurfaceColor(win: BaseWindow, color: string): void {
  if (win.isDestroyed()) return;
  windowSurfaceColors.set(win, color);
  if (windowNativeGlassState.get(win)) return;
  win.setBackgroundColor(color);
  const workbench = workbenchViews.get(win);
  if (workbench && !workbench.webContents.isDestroyed() && !workbenchTransparentState.get(win)) {
    workbench.setBackgroundColor(color);
  }
}

function resolveWorkbenchSurface(win: BaseWindow): string {
  return windowSurfaceColors.get(win) ?? defaultWindowSurfaceColor(nativeTheme.shouldUseDarkColors);
}

/** 仅在内嵌浏览器挖孔激活时将工作区 WebContentsView 切为透明，关闭后恢复不透明底色 */
export function setWorkbenchTransparent(win: BaseWindow, transparent: boolean): void {
  if (win.isDestroyed()) return;
  const workbench = workbenchViews.get(win);
  if (!workbench || workbench.webContents.isDestroyed()) return;
  if (Boolean(workbenchTransparentState.get(win)) === transparent) return;
  workbenchTransparentState.set(win, transparent);
  const keepTransparent = transparent || Boolean(windowNativeGlassState.get(win));
  workbench.setBackgroundColor(keepTransparent ? '#00000000' : resolveWorkbenchSurface(win));
}

/** 切换 macOS 原生液态玻璃，并同步窗口外壳与工作区视图透明状态 */
export function setWindowNativeGlass(win: BaseWindow, enabled: boolean, dark?: boolean): boolean {
  if (win.isDestroyed()) return false;
  const active = setMacNativeGlass(win, enabled, dark);
  const prev = Boolean(windowNativeGlassState.get(win));
  windowNativeGlassState.set(win, active);
  const workbench = workbenchViews.get(win);
  if (active) {
    win.setBackgroundColor('#00000000');
    if (workbench && !workbench.webContents.isDestroyed()) {
      workbench.setBackgroundColor('#00000000');
    }
  } else if (prev) {
    const surface = resolveWorkbenchSurface(win);
    win.setBackgroundColor(surface);
    if (workbench && !workbench.webContents.isDestroyed() && !workbenchTransparentState.get(win)) {
      workbench.setBackgroundColor(surface);
    }
  }
  return active;
}

/** 盖在 workbench 之上铺满窗口的层（远程节点界面）；null 撤掉 */
export function setWindowCover(win: BaseWindow, view: WebContentsView | null): void {
  if (!view) {
    coverViews.delete(win);
    return;
  }
  coverViews.set(win, view);
  win.contentView.addChildView(view);
}

/** 调整过子视图层级后（browserHost 会把 workbench 与网页提到最上）把覆盖层放回最上 */
export function raiseWindowCover(win: BaseWindow): void {
  const view = coverViews.get(win);
  if (view) win.contentView.addChildView(view);
}

/** 主窗口 UI 的 webContents（pin 后不是 win.webContents） */
export function getWindowWebContents(win: BaseWindow): WebContents {
  const workbench = workbenchViews.get(win);
  if (workbench) return workbench.webContents;
  const own = ownWebContents(win);
  if (own) return own;
  throw new Error('BaseWindow has no attached WebContents');
}

/** destroy 窗口前先 close，避免 WebContentsView 把 renderer 进程留下来。 */
export function closeWindowWebContents(win: BaseWindow): void {
  if (win.isDestroyed()) return;
  const workbench = workbenchViews.get(win);
  if (workbench && !workbench.webContents.isDestroyed()) workbench.webContents.close();
  const own = ownWebContents(win);
  if (own && !own.isDestroyed()) own.close();
}

export function sendToWindow(win: BaseWindow, channel: string, ...args: unknown[]): void {
  if (win.isDestroyed()) return;
  const contents = workbenchViews.get(win)?.webContents ?? ownWebContents(win);
  if (!contents || contents.isDestroyed()) return;
  contents.send(channel, ...args);
}

export function sendToAllWindows(channel: string, ...args: unknown[]): void {
  for (const win of BaseWindow.getAllWindows()) sendToWindow(win, channel, ...args);
  sendToRemoteRenderers(channel, args);
}

function webPreferences(): Electron.WebPreferences {
  return {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: false,
    preload: join(import.meta.dirname, '../preload/index.mjs'),
  };
}

/** 仅作原生外壳的 BrowserWindow 不挂 preload，避免空壳进程白加载 preload 与 node 环境 */
export function outerWindowWebPreferences(pinWorkbenchView: boolean): Electron.WebPreferences {
  if (!pinWorkbenchView) return webPreferences();
  return {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
  };
}

export function attachEditContextMenu(win: BaseWindow, contents: WebContents): void {
  contents.on('context-menu', (event, params) => {
    if (params.isEditable) {
      event.preventDefault();
      Menu.buildFromTemplate([
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      ]).popup({ window: win, x: params.x, y: params.y });
      return;
    }
    if (params.selectionText) {
      event.preventDefault();
      Menu.buildFromTemplate([{ role: 'copy', enabled: params.editFlags.canCopy }]).popup({
        window: win,
        x: params.x,
        y: params.y,
      });
    }
  });
}

function attachWebContentsHandlers(win: BaseWindow, contents: WebContents, entry: string): void {
  attachEditContextMenu(win, contents);
  contents.setWindowOpenHandler(({ url }) => {
    openExternalWebUrl(url);
    return { action: 'deny' };
  });
  // 页面带完整 preload：同窗跳到外站等于把 window.electronAPI 交给对方。
  // 子 frame 另外放行已启用插件已同意嵌入的外部页面 origin（views.embed）
  attachAppNavigationGuard(
    contents,
    rendererUrl(entry),
    (url) => peekExtensionPlugins()?.embedAllowed(url) ?? false
  );

  let goneAt = 0;
  let goneCount = 0;
  contents.on('render-process-gone', (_event, details) => {
    const now = Date.now();
    if (now - goneAt > 60_000) goneCount = 0;
    goneAt = now;
    goneCount += 1;
    console.error(
      `[renderer] render-process-gone entry=${entry} reason=${details.reason} exitCode=${details.exitCode} count=${goneCount}`
    );
    if (win.isDestroyed() || contents.isDestroyed()) return;
    if (!shouldReloadRenderer(details.reason, goneCount)) return;
    contents.reload();
  });
}

function rendererFile(entry: string): string {
  return join(import.meta.dirname, `../renderer/${entry}.html`);
}

/** 窗口实际加载的地址；导航守卫据此划定「本应用」的范围 */
function rendererUrl(entry: string): string {
  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    return `${process.env.ELECTRON_RENDERER_URL}/${entry}.html`;
  }
  return pathToFileURL(rendererFile(entry)).href;
}

function loadRenderer(contents: WebContents, entry: string): void {
  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    void contents.loadURL(rendererUrl(entry));
  } else {
    void contents.loadFile(rendererFile(entry));
  }
}

function createPinnedWorkbench(
  win: BaseWindow,
  entry: string,
  surfaceColor: string
): WebContentsView {
  const view = new WebContentsView({ webPreferences: webPreferences() });
  view.setBackgroundColor(surfaceColor);
  win.contentView.addChildView(view);
  const { resync } = attachPinnedWorkbenchBoundsSync(win, view);
  if (process.platform === 'win32') {
    screen.on('display-metrics-changed', resync);
    win.on('closed', () => {
      screen.removeListener('display-metrics-changed', resync);
    });
  }
  workbenchViews.set(win, view);
  workbenchTransparentState.set(win, false);
  windowFromWebContentsMap.set(view.webContents, win);
  attachWebContentsHandlers(win, view.webContents, entry);
  view.webContents.once('did-finish-load', () => {
    if (!win.isDestroyed()) showWindow(win);
  });
  loadRenderer(view.webContents, entry);
  return view;
}

function saveWindowState(win: BaseWindow, stateFile: string): void {
  try {
    const bounds = win.getBounds();
    const state: WindowState = { ...bounds, isMaximized: win.isMaximized() };
    writeFileSync(join(app.getPath('userData'), stateFile), JSON.stringify(state));
  } catch {}
}

/** macOS 红绿灯自定义位置（按 44px 标题栏垂直居中） */
export const TRAFFIC_LIGHT_POSITION = { x: 16, y: 16 };

function resolveWindowIcon(): string | undefined {
  if (
    !shouldSetWindowIcon({
      platform: process.platform,
      isPackaged: app.isPackaged,
    })
  ) {
    return undefined;
  }
  return (
    firstExistingPath(
      windowIconCandidates({
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        cwd: process.cwd(),
      }),
      existsSync
    ) ?? undefined
  );
}

/** 用户在设置里换过图标时，新开的窗口也用它；平台规则与默认图标一致 */
function customWindowIcon(): NativeImage | undefined {
  if (
    !shouldSetWindowIcon({
      platform: process.platform,
      isPackaged: app.isPackaged,
    })
  ) {
    return undefined;
  }
  const png = getActiveAppIconPng();
  if (!png) return undefined;
  const image = nativeImage.createFromBuffer(png);
  return image.isEmpty() ? undefined : image;
}

/**
 * 通用无边框窗口创建：
 * - macOS: hiddenInset 保留 traffic lights
 * - Windows: 自定义标题栏内容与原生窗口按钮共存
 * - Linux: 隐藏标题栏，渲染层自绘窗口按钮
 */
export function createAppWindow(
  options: CreateWindowOptions & { pinWorkbenchView: true }
): BaseWindow;
export function createAppWindow(options: CreateWindowOptions): BrowserWindow;
export function createAppWindow(options: CreateWindowOptions): BaseWindow {
  const isMac = process.platform === 'darwin';
  const isWindows = process.platform === 'win32';
  const pinnedWorkbench = Boolean(options.pinWorkbenchView);

  const defaults: WindowState = { width: options.width, height: options.height };
  const state = options.stateFile
    ? fitWindowBounds(
        loadWindowState(options.stateFile, defaults),
        screen.getAllDisplays().map((display) => display.workArea),
        screen.getPrimaryDisplay().workArea
      )
    : defaults;

  const icon = resolveWindowIcon();
  const dark = nativeTheme.shouldUseDarkColors;
  const surfaceColor = defaultWindowSurfaceColor(dark);
  // macOS 26+ 主窗口需以 transparent:true 初始化合成管线，底层挂载 NSGlassEffectView 才能透出桌面而非黑底
  const allowMacNativeGlass =
    pinnedWorkbench && isMac && supportsNativeLiquidGlass(process.platform, release());
  const baseOptions = {
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: options.minWidth,
    minHeight: options.minHeight,
    parent: options.parent,
    ...windowChromeOptions(process.platform, pinnedWorkbench, dark),
    ...(allowMacNativeGlass ? { transparent: true, backgroundColor: '#00000000' } : {}),
    ...(isMac && { trafficLightPosition: TRAFFIC_LIGHT_POSITION }),
    show: false,
    ...(icon ? { icon } : {}),
  };

  // macOS 上 Electron 45 裸 BaseWindow 搭配 hiddenInset + WebContentsView 会导致
  // Dock 点击无法激活置顶及右键误判无响应；macOS 保留 BrowserWindow 外壳（无 preload + sandbox），
  // Windows/Linux 继续用原生 BaseWindow 消除外层空渲染进程。
  const useBaseWindow = pinnedWorkbench && !isMac;
  const win: BaseWindow = useBaseWindow
    ? new BaseWindow(baseOptions)
    : new BrowserWindow({
        ...baseOptions,
        webPreferences: outerWindowWebPreferences(pinnedWorkbench),
      });
  if (!useBaseWindow) {
    const browserWin = win as BrowserWindow;
    windowFromWebContentsMap.set(browserWin.webContents, browserWin);
  }
  windowSurfaceColors.set(win, surfaceColor);

  const windowIcon = customWindowIcon() ?? icon;
  if (windowIcon) win.setIcon(windowIcon);

  // 任务栏图标按 AUMID → 开始菜单快捷方式查找。win-unpacked 必须使用独立的 AUMID，
  // 否则 Windows 会一直沿用已安装版的方形底板图标。
  if (isWindows) {
    try {
      const appId = resolveWindowsAppUserModelId({
        execPath: process.execPath,
        isPackaged: app.isPackaged,
      });
      win.setAppDetails(
        windowsTaskbarAppDetails({
          execPath: process.execPath,
          appId,
          displayName: app.getName(),
        })
      );
    } catch (error) {
      console.warn('[window] setAppDetails failed', error);
    }
  }

  if (state.isMaximized) {
    win.maximize();
  }

  if (isWindows) {
    attachWindowsRestoreWake(win);
  }

  if (options.stateFile) {
    win.on('close', () => saveWindowState(win, options.stateFile as string));
  }

  if (pinnedWorkbench) {
    createPinnedWorkbench(win, options.entry, surfaceColor);
  } else {
    const browserWin = win as BrowserWindow;
    windowFromWebContentsMap.set(browserWin.webContents, browserWin);
    browserWin.once('ready-to-show', () => {
      showWindow(browserWin);
    });
    attachWebContentsHandlers(browserWin, browserWin.webContents, options.entry);
    loadRenderer(browserWin.webContents, options.entry);
  }

  for (const listener of appWindowCreatedListeners) {
    listener(win);
  }

  // 验收截图要看见窗口。主窗口是 BaseWindow，showWindow 的 showInactive 调不到，
  // 创建时 show:true 又会抢焦点，所以建好后再 show 一次，不 focus。
  if (
    process.env.ENSO_VERIFY === '1' &&
    process.env.ENSO_VERIFY_SHOW === '1' &&
    !win.isDestroyed()
  ) {
    win.show();
  }

  return win;
}
