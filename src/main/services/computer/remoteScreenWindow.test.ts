import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  class FakeContents {
    private listeners = new Map<string, Handler[]>();
    executeJavaScript = vi.fn(async () => undefined as unknown);
    setWindowOpenHandler(): void {}
    on(event: string, fn: Handler): void {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
    }
    once(event: string, fn: Handler): void {
      const wrapped: Handler = (...args) => {
        this.off(event, wrapped);
        fn(...args);
      };
      this.on(event, wrapped);
    }
    off(event: string, fn: Handler): void {
      const list = this.listeners.get(event) ?? [];
      this.listeners.set(
        event,
        list.filter((item) => item !== fn)
      );
    }
    emit(event: string, ...args: unknown[]): void {
      for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
    }
  }
  class FakeWindow {
    static instances: FakeWindow[] = [];
    static failLoad = false;
    static nextExec: (() => Promise<unknown>) | null = null;
    webContents = new FakeContents();
    showInactive = vi.fn();
    hide = vi.fn();
    destroy = vi.fn();
    setBounds = vi.fn();
    setAlwaysOnTop = vi.fn();
    setContentProtection = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    isDestroyed(): boolean {
      return false;
    }
    isVisible(): boolean {
      return false;
    }
    on(): void {}
    once(): void {}
    loadURL = vi.fn(async () => {
      if (FakeWindow.failLoad) this.webContents.emit('did-fail-load');
      else this.webContents.emit('did-finish-load');
    });
    loadFile = vi.fn(async () => {
      if (FakeWindow.failLoad) this.webContents.emit('did-fail-load');
      else this.webContents.emit('did-finish-load');
    });
    constructor() {
      if (FakeWindow.nextExec) {
        const impl = FakeWindow.nextExec;
        FakeWindow.nextExec = null;
        this.webContents.executeJavaScript.mockImplementationOnce(impl);
      }
      FakeWindow.instances.push(this);
    }
  }
  return { FakeWindow };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/enso-code-test',
    getLocale: () => 'en',
    isReady: () => true,
    on: vi.fn(),
  },
  BrowserWindow: fake.FakeWindow,
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  desktopCapturer: {
    getSources: async () => [],
  },
  session: {
    fromPartition: () => ({
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      setDisplayMediaRequestHandler: () => {},
    }),
  },
}));

import { createElectronRemoteScreenBanner } from './remoteScreenBanner';
import { createElectronCaptureDriver } from './remoteScreenCapture';

describe('remote screen banner and capture windows', () => {
  beforeEach(() => {
    fake.FakeWindow.instances = [];
    fake.FakeWindow.failLoad = false;
    fake.FakeWindow.nextExec = null;
  });

  it('does not report the banner ready when its page fails, and ends the session if the page dies', async () => {
    fake.FakeWindow.failLoad = true;
    const banner = createElectronRemoteScreenBanner();
    await expect(banner.show(() => {})).rejects.toThrow(/load/i);

    fake.FakeWindow.failLoad = false;
    const gone = vi.fn();
    await banner.show(() => {}, gone);
    expect(fake.FakeWindow.instances.at(-1)?.showInactive).toHaveBeenCalled();
    fake.FakeWindow.instances
      .at(-1)
      ?.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(gone).toHaveBeenCalled();
    banner.setIgnoreMouseEvents(true);
    expect(fake.FakeWindow.instances.at(-1)?.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
  });

  it('shrinks the banner to a compact right-edge pill on collapse and restores on expand', async () => {
    const banner = createElectronRemoteScreenBanner();
    await banner.show(() => {});
    const win = fake.FakeWindow.instances.at(-1);
    expect(win).toBeDefined();
    // 初始展开居中
    expect(win!.setBounds).toHaveBeenLastCalledWith({
      x: 540,
      y: 8,
      width: 360,
      height: 36,
    });
    // 点击收起：缩成贴合右侧边角的小胶囊
    win!.webContents.emit('page-title-updated', { preventDefault: vi.fn() }, 'collapse:1');
    expect(win!.setBounds).toHaveBeenLastCalledWith({
      x: 1440 - 44,
      y: 8,
      width: 44,
      height: 32,
    });
    // 再点击胶囊：恢复居中横幅
    win!.webContents.emit('page-title-updated', { preventDefault: vi.fn() }, 'expand:2');
    expect(win!.setBounds).toHaveBeenLastCalledWith({
      x: 540,
      y: 8,
      width: 360,
      height: 36,
    });
  });

  it('treats a capture script that returns nothing as failure, and ends the stream if the renderer dies', async () => {
    const signals: Array<{ kind: string; reason?: string }> = [];
    const driver = createElectronCaptureDriver({
      onFrame: () => {},
      onSignal: (signal) => {
        if (signal.kind === 'stream-ended') signals.push(signal);
      },
    });
    await expect(
      driver.start({
        sessionId: 'sess',
        mediaSourceId: 'screen:1:0',
        maxWidth: 1280,
        maxHeight: 800,
        fps: 8,
        quality: 60,
      })
    ).rejects.toThrow();

    const win = fake.FakeWindow.instances.at(-1);
    expect(win).toBeDefined();
    win!.webContents.executeJavaScript.mockResolvedValue({ ok: true });
    await driver.start({
      sessionId: 'sess',
      mediaSourceId: 'screen:1:0',
      maxWidth: 1280,
      maxHeight: 800,
      fps: 8,
      quality: 60,
    });
    win!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ kind: 'stream-ended', reason: 'crashed' });
  });

  it('does not let a cancelled start rejection clobber a subsequent retry for the same sessionId', async () => {
    const signals: Array<{ kind: string; sessionId?: string; reason?: string }> = [];
    const driver = createElectronCaptureDriver({
      onFrame: () => {},
      onSignal: (signal) => {
        if (signal.kind === 'stream-ended') signals.push(signal);
      },
    });

    let rejectFirst!: (err: Error) => void;
    let markExecEntered!: () => void;
    const execEntered = new Promise<void>((resolve) => {
      markExecEntered = resolve;
    });
    const firstPending = new Promise<never>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const baseParams = {
      sessionId: 'same-sess',
      mediaSourceId: 'screen:1:0',
      maxWidth: 1280,
      maxHeight: 800,
      fps: 8,
      quality: 60,
    };

    fake.FakeWindow.nextExec = () => {
      markExecEntered();
      return firstPending;
    };
    const firstStart = driver.start(baseParams);
    const firstRejected = expect(firstStart).rejects.toThrow();
    await execEntered;

    // Cancel attempt 1 while executeJavaScript is still in flight, then start attempt 2 with same sessionId
    driver.cancelStart?.();
    fake.FakeWindow.nextExec = async () => ({ ok: true });
    await driver.start(baseParams);
    const win2 = fake.FakeWindow.instances.at(-1)!;

    // Attempt 1's rejection arrives after attempt 2 is already live
    rejectFirst(new Error('destroyed'));
    await firstRejected;

    // Attempt 2's activeSessionId must still be intact
    win2.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(signals).toEqual([{ kind: 'stream-ended', sessionId: 'same-sess', reason: 'crashed' }]);
  });
});
