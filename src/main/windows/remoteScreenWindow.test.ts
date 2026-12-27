import type { BrowserWindowConstructorOptions, WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { RemoteScreenWindowManager } from './remoteScreenWindow';

const NODE = 'node-1';

function createFakeWindow(loadError?: Error) {
  const listeners = new Map<string, (() => void)[]>();
  const once = new Map<string, (() => void)[]>();
  const state = { destroyed: false, minimized: false };
  const win = {
    options: {} as BrowserWindowConstructorOptions,
    state,
    webContents: { id: 7 } as unknown as WebContents,
    isDestroyed: () => state.destroyed,
    isMinimized: () => state.minimized,
    restore: vi.fn(() => {
      state.minimized = false;
    }),
    show: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(() => {
      if (state.destroyed) return;
      state.destroyed = true;
      for (const listener of listeners.get('closed') ?? []) listener();
    }),
    loadURL: vi.fn((_url: string) => (loadError ? Promise.reject(loadError) : Promise.resolve())),
    on: (event: string, listener: () => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return undefined;
    },
    once: (event: string, listener: () => void) => {
      once.set(event, [...(once.get(event) ?? []), listener]);
      return undefined;
    },
    emit: (event: string) => {
      const pending = once.get(event) ?? [];
      once.delete(event);
      for (const listener of pending) listener();
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
  return win;
}

function harness(loadError?: Error) {
  const windows: ReturnType<typeof createFakeWindow>[] = [];
  const deps = {
    createWindow: vi.fn((options: BrowserWindowConstructorOptions) => {
      const win = createFakeWindow(loadError);
      win.options = options;
      windows.push(win);
      return win;
    }),
    windowChrome: vi.fn(() => ({ frame: false, titleBarStyle: 'hidden' as const })),
    preloadPath: '/preload/nodeRemote.mjs',
    attachSurface: vi.fn(),
    attachEditContextMenu: vi.fn(),
    present: vi.fn(),
    onClosed: vi.fn(),
  };
  return { deps, windows, manager: new RemoteScreenWindowManager(deps) };
}

describe('RemoteScreenWindowManager', () => {
  it('建窗：无边框、独立 preload、先登记 surface 再加载节点主界面的窗口标记地址', () => {
    const { deps, manager, windows } = harness();
    expect(manager.open({ nodeId: NODE, platform: 'darwin' })).toEqual({ ok: true });

    const win = windows[0] as ReturnType<typeof createFakeWindow>;
    expect(deps.createWindow).toHaveBeenCalledTimes(1);
    expect(win.options).toMatchObject({
      frame: false,
      width: 1280,
      height: 800,
      minWidth: 480,
      show: false,
      webPreferences: { preload: '/preload/nodeRemote.mjs', contextIsolation: true },
    });
    expect(deps.attachSurface).toHaveBeenCalledWith(win.webContents, NODE);
    expect(deps.attachSurface.mock.invocationCallOrder[0]).toBeLessThan(
      win.loadURL.mock.invocationCallOrder[0] as number
    );
    expect(win.loadURL).toHaveBeenCalledWith(
      expect.stringMatching(/\/r\/index\.html\?platform=darwin&ensoWindow=/)
    );
  });

  it('第二次打开只把已有窗口还原并叫到前面，不建第二个', () => {
    const { deps, manager, windows } = harness();
    manager.open({ nodeId: NODE, platform: 'darwin' });
    const win = windows[0] as ReturnType<typeof createFakeWindow>;
    win.state.minimized = true;
    deps.present.mockClear();

    expect(manager.open({ nodeId: NODE, platform: 'darwin' })).toEqual({ ok: true });
    expect(deps.createWindow).toHaveBeenCalledTimes(1);
    expect(win.restore).toHaveBeenCalledTimes(1);
    expect(deps.present).toHaveBeenCalledWith(win);
  });

  it('ready-to-show 才显示，关窗回调带上节点 id', () => {
    const { deps, manager, windows } = harness();
    manager.open({ nodeId: NODE, platform: 'win32' });
    const win = windows[0] as ReturnType<typeof createFakeWindow>;
    expect(deps.present).not.toHaveBeenCalled();
    win.emit('ready-to-show');
    expect(deps.present).toHaveBeenCalledWith(win);

    win.close();
    expect(deps.onClosed).toHaveBeenCalledWith(NODE);
    expect(manager.isOpen()).toBe(false);
  });

  it('切到别的节点收窗，回到同一个节点不动', () => {
    const { manager, windows } = harness();
    manager.open({ nodeId: NODE, platform: 'darwin' });
    const win = windows[0] as ReturnType<typeof createFakeWindow>;
    manager.closeUnlessNode(NODE);
    expect(win.close).not.toHaveBeenCalled();
    manager.closeUnlessNode('local');
    expect(win.close).toHaveBeenCalledTimes(1);
    expect(manager.isOpen()).toBe(false);
  });

  it('节点被删才收窗', () => {
    const { manager, windows } = harness();
    manager.open({ nodeId: NODE, platform: 'darwin' });
    const win = windows[0] as ReturnType<typeof createFakeWindow>;
    manager.closeIfNode('other');
    expect(win.close).not.toHaveBeenCalled();
    manager.closeIfNode(NODE);
    expect(win.close).toHaveBeenCalledTimes(1);
  });

  it('加载失败不留死窗口', async () => {
    const { deps, manager, windows } = harness(new Error('offline'));
    manager.open({ nodeId: NODE, platform: 'darwin' });
    const win = windows[0] as ReturnType<typeof createFakeWindow>;
    await Promise.resolve();
    await Promise.resolve();
    expect(win.close).toHaveBeenCalled();
    expect(deps.onClosed).toHaveBeenCalledWith(NODE);
    expect(manager.isOpen()).toBe(false);
  });
});
