import { remoteScreenWindowUrl } from '@shared/nodeSettings';
import type { BrowserWindowConstructorOptions, WebContents } from 'electron';

export interface RemoteScreenWindowLike {
  webContents: WebContents;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  close(): void;
  loadURL(url: string): Promise<unknown>;
  on(event: 'closed', listener: () => void): unknown;
  once(event: 'ready-to-show', listener: () => void): unknown;
}

export interface RemoteScreenWindowDeps {
  createWindow(options: BrowserWindowConstructorOptions): RemoteScreenWindowLike;
  /** 无边框 / 原生红绿灯的位置与底色；平台差异在 windows/windowChrome 一处决定 */
  windowChrome(): BrowserWindowConstructorOptions;
  preloadPath: string;
  /** 把窗口的 webContents 登记成该节点的界面：资源、隧道与导航守卫都靠它 */
  attachSurface(contents: WebContents, nodeId: string): void;
  attachEditContextMenu(win: RemoteScreenWindowLike, contents: WebContents): void;
  /** 首次显示；验收模式下由调用方决定不聚焦 */
  present(win: RemoteScreenWindowLike): void;
  onClosed(nodeId: string): void;
}

export interface OpenRemoteScreenWindowOptions {
  nodeId: string;
  /** 宿主平台，写进主界面 URL 的 ?platform= */
  platform: string;
}

export type OpenRemoteScreenWindowResult = { ok: true } | { ok: false; error: string };

/**
 * 独立远程控屏窗口：本机 guest 的一扇窗，内容是**宿主**的主界面产物（enso-node://），
 * 窗口控件走本机 window: 通道，画面与输入走隧道回宿主。
 * 窗口与节点一对一：切走节点、节点被删或主窗口关闭时一并收掉。
 */
export class RemoteScreenWindowManager {
  private win: RemoteScreenWindowLike | null = null;
  private nodeId: string | null = null;

  constructor(private readonly deps: RemoteScreenWindowDeps) {}

  open({ nodeId, platform }: OpenRemoteScreenWindowOptions): OpenRemoteScreenWindowResult {
    if (this.win && !this.win.isDestroyed()) {
      if (this.win.isMinimized()) this.win.restore();
      this.deps.present(this.win);
      return { ok: true };
    }
    if (!nodeId) return { ok: false, error: 'invalid node' };

    const win = this.deps.createWindow({
      width: 1280,
      height: 800,
      minWidth: 480,
      minHeight: 320,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#000000',
      ...this.deps.windowChrome(),
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
        preload: this.deps.preloadPath,
      },
    });
    this.win = win;
    this.nodeId = nodeId;
    this.deps.attachSurface(win.webContents, nodeId);
    this.deps.attachEditContextMenu(win, win.webContents);
    win.once('ready-to-show', () => this.deps.present(win));
    win.on('closed', () => {
      const closedNode = this.nodeId;
      this.win = null;
      this.nodeId = null;
      if (closedNode) this.deps.onClosed(closedNode);
    });
    // 登记完 surface 才能取到节点资源；取不到时收窗，不留一个空白死窗口
    void win.loadURL(remoteScreenWindowUrl(nodeId, platform)).catch(() => {
      if (!win.isDestroyed()) win.close();
    });
    return { ok: true };
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) this.win.close();
  }

  isOpen(): boolean {
    return Boolean(this.win && !this.win.isDestroyed());
  }

  isNode(nodeId: string): boolean {
    return this.isOpen() && this.nodeId === nodeId;
  }

  /** 切到别的节点（含「本机」）时收窗 */
  closeUnlessNode(nodeId: string): void {
    if (this.isOpen() && this.nodeId !== nodeId) this.close();
  }

  closeIfNode(nodeId: string): void {
    if (this.isNode(nodeId)) this.close();
  }
}
