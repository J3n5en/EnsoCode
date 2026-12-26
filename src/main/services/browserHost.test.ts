import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

/** 下一次 loadURL 永不结束：模拟一直加载不完的页面 */
let hangNextLoad = false;
/** 下一次历史恢复按这个错误码失败 */
let failNextRestore: string | null = null;
const fakeTabs: Array<{
  contents: EventEmitter & {
    id: number;
    getURL: () => string;
    getTitle: () => string;
    isLoading: () => boolean;
    isDestroyed: () => boolean;
    isDevToolsOpened: () => boolean;
    isCurrentlyAudible: ReturnType<typeof vi.fn<() => boolean>>;
    close: ReturnType<typeof vi.fn>;
    loadURL: ReturnType<typeof vi.fn>;
    reload: ReturnType<typeof vi.fn>;
    reloadIgnoringCache: ReturnType<typeof vi.fn>;
    executeJavaScript: ReturnType<typeof vi.fn>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    navigationHistory: {
      canGoBack: () => boolean;
      canGoForward: () => boolean;
      clear: ReturnType<typeof vi.fn>;
      getAllEntries: () => Array<{ url: string; title: string; pageState?: string }>;
      getActiveIndex: () => number;
      restore: ReturnType<typeof vi.fn>;
    };
    debugger: EventEmitter & {
      isAttached: () => boolean;
      attach: ReturnType<typeof vi.fn>;
      detach: ReturnType<typeof vi.fn<() => void>>;
      sendCommand: ReturnType<typeof vi.fn>;
    };
  };
}> = [];

// getSession() 里 fire-and-forget 地动态导入 proxyConfig，真实模块会连带加载 agentHost 等一长串依赖；
// 全量跑测试负载高时，加载拖到本文件环境拆除之后，报成未处理的 EnvironmentTeardownError
vi.mock('./proxyConfig', () => ({ getProxyConfig: () => ({ attachSession: () => {} }) }));
vi.mock('electron', () => {
  class FakeWebContentsView {
    webContents: (typeof fakeTabs)[number]['contents'];
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    setBorderRadius = vi.fn();
    setVisible = vi.fn();
    getBounds = () => ({ x: 0, y: 0, width: 1280, height: 800 });
    constructor() {
      const dbgEmitter = new EventEmitter();
      let attached = false;
      const dbg = Object.assign(dbgEmitter, {
        isAttached: () => attached,
        attach: vi.fn(() => {
          attached = true;
        }),
        detach: vi.fn(() => {
          attached = false;
        }),
        sendCommand: vi.fn(async () => ({})),
      });
      let currentUrl = 'https://example.com/a';
      let destroyed = false;
      const wcEmitter = new EventEmitter();
      const contents = Object.assign(wcEmitter, {
        id: fakeTabs.length + 1,
        getURL: () => currentUrl,
        getTitle: () => 'Test',
        isLoading: () => false,
        isDestroyed: () => destroyed,
        isDevToolsOpened: () => false,
        isCurrentlyAudible: vi.fn(() => false),
        setDevToolsWebContents: vi.fn(),
        openDevTools: vi.fn(),
        closeDevTools: vi.fn(),
        setBackgroundThrottling: vi.fn(),
        close: vi.fn(() => {
          destroyed = true;
          wcEmitter.emit('destroyed');
        }),
        loadURL: vi.fn(async (url: string) => {
          currentUrl = url;
          if (!hangNextLoad) return;
          hangNextLoad = false;
          await new Promise(() => {});
        }),
        reload: vi.fn(),
        reloadIgnoringCache: vi.fn(),
        executeJavaScript: vi.fn(async () => true),
        setWindowOpenHandler: vi.fn(),
        navigationHistory: {
          canGoBack: () => false,
          canGoForward: () => false,
          clear: vi.fn(),
          getAllEntries: () => [],
          getActiveIndex: () => 0,
          restore: vi.fn(async () => {
            const code = failNextRestore;
            failNextRestore = null;
            if (code) throw Object.assign(new Error(code), { code });
          }),
        },
        debugger: dbg,
      });
      this.webContents = contents;
      fakeTabs.push({ contents });
    }
  }
  const fakeSession = {
    on: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    cookies: { flushStore: vi.fn(async () => {}) },
    flushStorageData: vi.fn(async () => {}),
    clearCache: vi.fn(async () => {}),
  };
  return {
    app: { isPackaged: false, getPath: () => '/tmp' },
    session: {
      fromPartition: () => fakeSession,
    },
    WebContentsView: FakeWebContentsView,
  };
});

import { session } from 'electron';
import {
  BrowserHost,
  dragInputEvents,
  EMPTY_CACHE_CLEAR_MS,
  hiddenTabCdpCommands,
  interpretPageAction,
  isBrowserPartition,
  pageScreenshotCdpParams,
  partitionName,
  shownTabCdpCommands,
} from './browserHost';

describe('partitionName', () => {
  it('dev 与打包版分罐，且都是 persist', () => {
    expect(partitionName(true)).toBe('persist:enso-browser');
    expect(partitionName(false)).toBe('persist:enso-dev-browser');
    expect(isBrowserPartition(partitionName(true))).toBe(true);
    expect(isBrowserPartition(partitionName(false))).toBe(true);
  });
  it('clear 只认我们自己的罐', () => {
    expect(isBrowserPartition('persist:enso')).toBe(false);
    expect(isBrowserPartition('enso-browser')).toBe(false);
    expect(isBrowserPartition('')).toBe(false);
  });
});

describe('BrowserHost tab sleep keeps what the user is doing', () => {
  const viewport = { x: 0, y: 0, width: 640, height: 480 };
  const sleepOptions = { maxHiddenViews: 4, hiddenTtlMs: 60_000, sweepIntervalMs: 10_000 };

  async function hiddenTab(host: BrowserHost, id: string, session = 's1') {
    await host.userNavigate(id, session, `https://example.com/${id}`);
    const contents = fakeTabs.at(-1)!.contents;
    host.setViewport(id, session, viewport);
    host.setViewport(id, session, null);
    return contents;
  }

  async function withHost(run: (host: BrowserHost) => Promise<void>) {
    vi.useFakeTimers();
    fakeTabs.length = 0;
    const host = new BrowserHost({ sleep: sleepOptions });
    try {
      await run(host);
      await host.dispose();
    } finally {
      vi.useRealTimers();
    }
  }

  it('does not sleep a tab that is loading, playing muted video, or downloading', () =>
    withHost(async (host) => {
      const loading = await hiddenTab(host, 'loading');
      loading.isLoading = () => true;
      const video = await hiddenTab(host, 'video');
      video.emit('media-started-playing');
      const download = await hiddenTab(host, 'download');
      const item = new EventEmitter();
      const onDownload = vi
        .mocked(session.fromPartition('x').on as unknown as ReturnType<typeof vi.fn>)
        .mock.calls.findLast(([name]) => name === 'will-download')?.[1] as
        | ((event: unknown, item: EventEmitter, contents: unknown) => void)
        | undefined;
      onDownload?.({}, item, download);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(['loading', 'video', 'download'].map((id) => host.state(id).sleeping)).toEqual([
        false,
        false,
        false,
      ]);

      loading.isLoading = () => false;
      video.emit('media-paused');
      item.emit('done');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(['loading', 'video', 'download'].map((id) => host.state(id).sleeping)).toEqual([
        true,
        true,
        true,
      ]);
    }));

  it('does not sleep a tab holding text the user typed, until that text is gone', () =>
    withHost(async (host) => {
      const form = await hiddenTab(host, 'form');
      form.emit('input-event', {}, { type: 'keyDown' });
      form.executeJavaScript.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(host.state('form').sleeping).toBe(false);

      form.executeJavaScript.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(host.state('form').sleeping).toBe(true);
    }));

  it('brings back the history position and page state instead of only the last URL', () =>
    withHost(async (host) => {
      const entries = [
        { url: 'https://example.com/list', title: 'List', pageState: 'a' },
        { url: 'https://example.com/item', title: 'Item', pageState: 'b' },
        { url: 'https://example.com/next', title: 'Next', pageState: 'c' },
      ];
      const page = await hiddenTab(host, 'page');
      page.navigationHistory.getAllEntries = () => entries;
      page.navigationHistory.getActiveIndex = () => 1;
      await vi.advanceTimersByTimeAsync(80_000);
      expect(host.state('page').sleeping).toBe(true);

      await host.wakeTab('page');
      const woken = fakeTabs.at(-1)!.contents;
      expect(woken.navigationHistory.restore).toHaveBeenCalledWith({ entries, index: 1 });
      expect(woken.loadURL).not.toHaveBeenCalled();
    }));

  it('reloads the URL when Chromium refuses to restore a submitted form page', () =>
    withHost(async (host) => {
      const page = await hiddenTab(host, 'page');
      page.navigationHistory.getAllEntries = () => [{ url: 'https://example.com/page', title: '' }];
      await vi.advanceTimersByTimeAsync(80_000);
      failNextRestore = 'ERR_CACHE_MISS';
      await host.wakeTab('page');
      expect(fakeTabs.at(-1)!.contents.loadURL).toHaveBeenCalledWith('https://example.com/page');
    }));

  it('keeps a sleeping tab when another session asks to navigate it', () =>
    withHost(async (host) => {
      await hiddenTab(host, 'mine');
      await vi.advanceTimersByTimeAsync(80_000);
      expect(host.state('mine').sleeping).toBe(true);
      await expect(host.userNavigate('mine', 'other', 'https://evil.test/')).rejects.toThrow(
        'owner mismatch'
      );
      expect(host.state('mine')).toMatchObject({
        sleeping: true,
        url: 'https://example.com/mine',
      });
    }));

  it('keeps tab indexes stable while tabs sleep and wake', () =>
    withHost(async (host) => {
      const order = async () =>
        ((await host.invoke('s1', 'tabs', {})) as { tabs: Array<{ tabId: string }> }).tabs.map(
          (tab) => tab.tabId
        );
      const first = await hiddenTab(host, 'first');
      await vi.advanceTimersByTimeAsync(1_000);
      const second = await hiddenTab(host, 'second');
      second.isCurrentlyAudible.mockReturnValue(true);
      expect(await order()).toEqual(['first', 'second']);
      host.setViewport('first', 's1', viewport);
      await vi.advanceTimersByTimeAsync(1_000);
      host.setViewport('first', 's1', null);
      await vi.advanceTimersByTimeAsync(80_000);
      expect(first.close).toHaveBeenCalled();
      expect(await order()).toEqual(['first', 'second']);
      await host.wakeTab('first');
      expect(await order()).toEqual(['first', 'second']);
    }));

  it('does not leave an agent waiting forever for a page that never finishes loading', () =>
    withHost(async (host) => {
      await hiddenTab(host, 'hang');
      await vi.advanceTimersByTimeAsync(80_000);
      hangNextLoad = true;
      let done = false;
      void host.invoke('s1', 'tabs', { action: 'select', tabId: 'hang' }).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(done).toBe(true);
    }));

  it('tells the agent when the user closes the sleeping tab it was using', () =>
    withHost(async (host) => {
      const actor = { sessionId: 'agent-1', name: 'Agent' };
      await hiddenTab(host, 'used');
      await host.invoke('s1', 'tabs', { action: 'select', tabId: 'used' }, actor);
      host.setViewport('used', 's1', viewport);
      host.setViewport('used', 's1', null);
      host.releaseActor('agent-1');
      await vi.advanceTimersByTimeAsync(80_000);
      expect(host.state('used').sleeping).toBe(true);
      await host.closeTab('used');
      await expect(host.invoke('s1', 'snapshot', {}, actor)).rejects.toThrow('was closed');
    }));
});

describe('BrowserHost designMode across navigation', () => {
  it('re-registers Runtime.addBinding and re-injects design runtime on subsequent dom-ready after navigating to another URL', async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await host.userNavigate('tab-nav', 'session-1', 'https://example.com/start');
    const created = fakeTabs[0];
    expect(created).toBeDefined();
    const contents = created!.contents;

    // First page dom-ready
    contents.emit('dom-ready');
    await host.setDesignMode('tab-nav', true);

    const addBindingCallsBefore = contents.debugger.sendCommand.mock.calls.filter(
      ([method]) => method === 'Runtime.addBinding'
    ).length;
    expect(addBindingCallsBefore).toBeGreaterThanOrEqual(1);

    // Navigate via address bar to another URL while Annotate is active
    await host.userNavigate('tab-nav', 'session-1', 'https://another-domain.example.org/page');
    contents.emit('did-navigate');
    contents.emit('dom-ready');
    await new Promise((resolve) => setTimeout(resolve, 10));

    const addBindingCallsAfter = contents.debugger.sendCommand.mock.calls.filter(
      ([method]) => method === 'Runtime.addBinding'
    ).length;
    expect(addBindingCallsAfter).toBeGreaterThan(addBindingCallsBefore);

    // Verify that clicking an element on the newly navigated page emits exactly one 'select' event
    const received: unknown[] = [];
    const off = host.onDesignMode((event) => {
      if (event.type === 'select') received.push(event);
    });
    contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
      name: 'ensoDesignMode',
      payload: JSON.stringify({
        type: 'select',
        elements: [
          {
            tag: 'button',
            component: 'BuyButton',
            rect: { x: 10, y: 20, width: 80, height: 32 },
            uid: 'cursor-el-1',
            hueIndex: 0,
          },
        ],
        region: null,
        addToChat: false,
        viewportWidth: 1280,
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    off();
    expect(received).toHaveLength(1);
  });

  it('allows browser_tabs select by tabId so the agent can jump back to an annotated browser tab', async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await host.userNavigate('tab-first', 'session-1', 'https://example.com');
    await host.userNavigate('tab-second', 'session-1', 'https://example.org');

    const res = (await host.invoke('session-1', 'tabs', {
      action: 'select',
      tabId: 'tab-first',
    })) as { selected: string; tabs: Array<{ tabId: string; active: boolean }> };

    expect(res.selected).toBe('tab-first');
    expect(res.tabs.find((t) => t.tabId === 'tab-first')?.active).toBe(true);
  });
});

describe('BrowserHost 标注模式的 debugger 监听', () => {
  // 审计发现：debugger 每断开一次，再进标注模式就在同一个 debugger 上多挂一份监听，
  // N 轮后同一条 Runtime.bindingCalled 被处理 N 次，约 10 轮触发 MaxListenersExceededWarning
  it('debugger 断开后多轮重进标注模式，同一条页面消息仍只处理一次', async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await host.userNavigate('tab-dbg', 'session-1', 'https://example.com/start');
    const contents = fakeTabs[0]!.contents;
    contents.emit('dom-ready');
    await host.setDesignMode('tab-dbg', true);
    for (let round = 0; round < 3; round += 1) {
      // 真实 Electron 里 debugger 断开（DevTools 抢占、显式 detach）会发 detach 事件
      contents.debugger.detach();
      contents.debugger.emit('detach', {}, 'target closed');
      await host.setDesignMode('tab-dbg', false);
      await host.setDesignMode('tab-dbg', true);
    }

    const drawing: unknown[] = [];
    const off = host.onDesignMode((event) => {
      if (event.type === 'drawing') drawing.push(event);
    });
    contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
      name: 'ensoDesignMode',
      payload: JSON.stringify({ type: 'drawing', drawing: true }),
    });
    off();
    expect(drawing).toHaveLength(1);
  });
});

describe('BrowserHost tab 生命周期', () => {
  // 审计发现：destroyTab 在 await flush() 期间同 id 的 tab 被重建，旧 webContents 的 destroyed 回调按 id 删表，把新 tab 删掉
  it('关闭 tab 途中同一 tab 被重新打开，旧页面销毁时不会删掉新 tab', async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await host.userNavigate('tab-reopen', 'session-1', 'https://example.com/old');
    const closing = host.closeTab('tab-reopen');
    // closeTab 已同步摘掉旧 tab、正等 flush：此时用户又打开同一个 tab
    await host.userNavigate('tab-reopen', 'session-1', 'https://example.com/new');
    await closing;
    expect(host.state('tab-reopen').url).toBe('https://example.com/new');
  });
});

describe('BrowserHost CDP 连接失败', () => {
  // 审计发现：cdp() 里 debugger.attach 没有保护，抛错时 layout() 里 void this.cdp(...) 变成未处理的 rejection
  it('debugger 连不上时布局照常进行，不留下未处理的 rejection', async () => {
    fakeTabs.length = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const host = new BrowserHost();
      const children: unknown[] = [];
      host.setHostWindow(
        () =>
          ({
            isDestroyed: () => false,
            contentView: {
              children,
              addChildView: (view: unknown) => {
                if (!children.includes(view)) children.push(view);
              },
              removeChildView: (view: unknown) => {
                children.splice(children.indexOf(view), 1);
              },
            },
          }) as never
      );
      await host.userNavigate('tab-cdp', 'session-1', 'https://example.com');
      const contents = fakeTabs[0]!.contents;
      contents.debugger.attach.mockImplementation(() => {
        throw new Error('Another debugger is already attached');
      });
      // 首次 dom-ready 触发 layout，给隐藏的 tab 下发 CDP 命令
      contents.emit('dom-ready');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('BrowserHost browser_reload 与 browser_cdp 报错', () => {
  it('browser_cdp 无 tab 时明确指出它不建 tab，需先 browser_navigate', async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await expect(
      host.invoke('s1', 'cdp', { method: 'Runtime.evaluate', params: { expression: '1' } })
    ).rejects.toThrow(/browser_cdp does not create a tab.*browser_navigate/i);
  });

  it('browser_cdp 在 tab 尚未 dom-ready 时给出明确提示', async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await host.invoke('s1', 'navigate', { url: 'https://example.com/' });
    await expect(
      host.invoke('s1', 'cdp', { method: 'Runtime.evaluate', params: { expression: '1' } })
    ).rejects.toThrow(/Tab is not ready yet.*dom-ready/i);
    await host.dispose();
  });

  it('browser_reload 支持普通重载与 ignoreCache，并等待 dom-ready', async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await host.invoke('s1', 'navigate', { url: 'https://example.com/reload' });
    const contents = fakeTabs[0]!.contents;
    const commit = () => {
      contents.emit('did-navigate');
      contents.emit('dom-ready');
    };
    contents.reload.mockImplementation(commit);
    contents.reloadIgnoringCache.mockImplementation(commit);

    await expect(host.invoke('s1', 'reload', {})).resolves.toMatchObject({
      url: 'https://example.com/reload',
    });
    expect(contents.reload).toHaveBeenCalledTimes(1);

    await expect(host.invoke('s1', 'reload', { ignoreCache: true })).resolves.toMatchObject({
      url: 'https://example.com/reload',
    });
    expect(contents.reloadIgnoringCache).toHaveBeenCalledTimes(1);
    await host.dispose();
  });

  const openTab = async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await host.invoke('s1', 'navigate', { url: 'https://example.com/reload' });
    const contents = fakeTabs[0]!.contents;
    contents.emit('dom-ready');
    return { host, contents };
  };
  const outcomeOf = (pending: Promise<unknown>) => {
    const outcome = { state: 'pending', message: '' };
    pending.then(
      () => {
        outcome.state = 'resolved';
      },
      (error: Error) => {
        outcome.state = 'rejected';
        outcome.message = error.message;
      }
    );
    return outcome;
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  // 以下事件顺序取自真实 Electron 的记录
  it('旧文档还在解析时重载：旧文档的 dom-ready 不算重载完成', async () => {
    const { host, contents } = await openTab();
    const outcome = outcomeOf(host.invoke('s1', 'reload', {}));
    contents.emit('dom-ready');
    await tick();
    expect(outcome.state).toBe('pending');
    contents.emit('did-navigate');
    contents.emit('dom-ready');
    await tick();
    expect(outcome.state).toBe('resolved');
    await host.dispose();
  });

  it('重载失败时报出网络错误，不把错误页当成功', async () => {
    const { host, contents } = await openTab();
    const outcome = outcomeOf(host.invoke('s1', 'reload', {}));
    contents.emit(
      'did-fail-provisional-load',
      {},
      -102,
      'ERR_CONNECTION_REFUSED',
      'https://example.com/reload',
      true
    );
    contents.emit('dom-ready');
    await tick();
    expect(outcome).toMatchObject({
      state: 'rejected',
      message: expect.stringContaining('ERR_CONNECTION_REFUSED'),
    });
    await host.dispose();
  });

  it('子 frame 加载失败不影响重载结果', async () => {
    const { host, contents } = await openTab();
    const outcome = outcomeOf(host.invoke('s1', 'reload', {}));
    contents.emit('did-fail-provisional-load', {}, -102, 'ERR_FAILED', 'https://ads.test/', false);
    contents.emit('did-navigate');
    contents.emit('dom-ready');
    await tick();
    expect(outcome.state).toBe('resolved');
    await host.dispose();
  });

  it('页面没换成新文档就停止加载（204 / 下载 / 离开确认）时立即报错', async () => {
    const { host, contents } = await openTab();
    const outcome = outcomeOf(host.invoke('s1', 'reload', {}));
    contents.emit('did-stop-loading');
    await tick();
    expect(outcome).toMatchObject({
      state: 'rejected',
      message: expect.stringContaining('did not load a new page'),
    });
    await host.dispose();
  });

  it('重载途中 tab 被关闭时立即报错', async () => {
    const { host, contents } = await openTab();
    const outcome = outcomeOf(host.invoke('s1', 'reload', {}));
    contents.emit('destroyed');
    await tick();
    expect(outcome).toMatchObject({
      state: 'rejected',
      message: expect.stringContaining('closed'),
    });
    await host.dispose();
  });

  it('重载超时后报错，并且不在页面上留下监听器', async () => {
    const { host, contents } = await openTab();
    const emitter = contents as unknown as EventEmitter;
    const count = () =>
      emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0);
    const before = count();
    vi.useFakeTimers();
    try {
      const outcome = outcomeOf(host.invoke('s1', 'reload', {}));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(outcome).toMatchObject({
        state: 'rejected',
        message: expect.stringContaining('timed out'),
      });
      expect(count()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
    await host.dispose();
  });

  it('browser_cdp 把 CDP 返回的真实错误告诉模型', async () => {
    const { host, contents } = await openTab();
    contents.debugger.sendCommand.mockRejectedValue(new Error('Could not find node with given id'));
    await expect(
      host.invoke('s1', 'cdp', { method: 'DOM.describeNode', params: { nodeId: 999 } })
    ).rejects.toThrow('Could not find node with given id');
    await host.dispose();
  });

  it('about: 被拒时只给模型补上工具建议，面板地址栏不带工具名', async () => {
    const { host } = await openTab();
    await expect(host.invoke('s1', 'navigate', { url: 'about:blank' })).rejects.toThrow(
      /about: URLs are not allowed.*browser_tabs action:new.*dom-ready/
    );
    await expect(host.userNavigate('tab-user', 's1', 'about:blank')).rejects.toThrow(
      /^(?!.*browser_).*about: URLs are not allowed/
    );
    await host.dispose();
  });
});

describe('pageScreenshotCdpParams', () => {
  const clip = { x: 0, y: 0, width: 1280, height: 800, scale: 1 };

  it('默认 beyond viewport，给被挡住的无头 tab 离屏出帧', () => {
    expect(pageScreenshotCdpParams(clip)).toEqual({
      format: 'png',
      captureBeyondViewport: true,
      clip,
    });
  });

  it('冻帧必须拍当前合成视口，否则 position:fixed 顶栏会丢', () => {
    expect(pageScreenshotCdpParams(undefined, { captureBeyondViewport: false })).toEqual({
      format: 'png',
      captureBeyondViewport: false,
      fromSurface: true,
    });
  });
});

describe('hidden tab rendering', () => {
  it('emulates focus so background tabs keep rAF without being the visible Chrome tab', () => {
    expect(hiddenTabCdpCommands()).toEqual(
      expect.arrayContaining([
        {
          method: 'Emulation.setFocusEmulationEnabled',
          params: { enabled: true },
        },
        expect.objectContaining({ method: 'Emulation.setDeviceMetricsOverride' }),
      ])
    );
    expect(shownTabCdpCommands()).toEqual(
      expect.arrayContaining([
        { method: 'Emulation.setFocusEmulationEnabled', params: { enabled: false } },
        { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
      ])
    );
  });
});

describe('interpretPageAction', () => {
  it('keeps covered distinct from stale so the model re-snapshots instead of retrying a dead ref', () => {
    expect(interpretPageAction('e1', 'ok')).toBeNull();
    expect(interpretPageAction('e1', 'covered')?.message).toMatch(/covered|hittable/);
    expect(interpretPageAction('e1', 'stale')?.message).toMatch(/stale/);
    expect(interpretPageAction('e1', 'not-editable')?.message).toMatch(/not editable/);
  });
});

describe('dragInputEvents', () => {
  it('emits a trusted mouseDown-move-mouseUp path so HTML5 drag can start', () => {
    const events = dragInputEvents({ x: 10, y: 20 }, { x: 110, y: 80 });
    expect(events[0]).toMatchObject({ type: 'mouseDown', x: 10, y: 20, button: 'left' });
    expect(events.at(-1)).toMatchObject({ type: 'mouseUp', x: 110, y: 80, button: 'left' });
    const moves = events.filter((event) => event.type === 'mouseMove');
    expect(moves.length).toBeGreaterThanOrEqual(8);
    expect(moves[0]?.button).toBe('left');
    expect(
      events.some((event) => event.type === 'mouseMove' && event.x === 10 && event.y === 20)
    ).toBe(false);
    const firstMove = moves[0];
    expect(firstMove).toBeDefined();
    const nudge = Math.hypot((firstMove?.x ?? 0) - 10, (firstMove?.y ?? 0) - 20);
    expect(nudge).toBeGreaterThanOrEqual(7);
  });
});

describe('BrowserHost memory & lifecycle bounds', () => {
  it('closing DevTools destroys its WebContentsView renderer process', async () => {
    fakeTabs.length = 0;
    const host = new BrowserHost();
    await host.userNavigate('tab-dt', 'session-dt', 'https://example.com');
    expect(fakeTabs).toHaveLength(1);

    host.setDevTools('tab-dt', true);
    expect(fakeTabs).toHaveLength(2);
    const dtContents = fakeTabs[1]!.contents;

    host.setDevTools('tab-dt', false);
    expect(dtContents.close).toHaveBeenCalledOnce();
    await host.dispose();
  });

  it('sleeps a hidden in-app http tab after 10 min TTL while preserving metadata, and keeps file previews and headless bot or agent tabs', async () => {
    vi.useFakeTimers();
    try {
      fakeTabs.length = 0;
      const host = new BrowserHost();
      await host.userNavigate('tab-idle', 'session-idle', 'https://example.com');
      const httpContents = fakeTabs[0]!.contents;
      const viewport = { x: 0, y: 0, width: 320, height: 240 };
      host.setViewport('tab-idle', 'session-idle', viewport);
      host.setViewport('tab-idle', 'session-idle', null);
      // Not slept yet at 9 minutes
      await vi.advanceTimersByTimeAsync(9 * 60 * 1000);
      expect(httpContents.close).not.toHaveBeenCalled();

      // Slept after 10 minutes TTL with metadata preserved
      await vi.advanceTimersByTimeAsync(60 * 1000 + 30_000);
      expect(httpContents.close).toHaveBeenCalledOnce();
      expect(host.state('tab-idle')).toMatchObject({
        tabId: 'tab-idle',
        url: 'https://example.com/',
        title: 'Test',
        sleeping: true,
      });

      // Switching back wakes the tab and reloads its preserved URL
      host.setViewport('tab-idle', 'session-idle', viewport);
      await vi.advanceTimersByTimeAsync(10);
      expect(fakeTabs).toHaveLength(2);
      expect(fakeTabs[1]!.contents.loadURL).toHaveBeenCalledWith('https://example.com/');
      expect(host.state('tab-idle').sleeping).toBe(false);

      fakeTabs.length = 0;
      const preview = new BrowserHost();
      await preview.userNavigate('tab-file', 'session-file', 'https://example.com');
      const fileContents = fakeTabs[0]!.contents;
      await (fileContents.loadURL as (url: string) => Promise<void>)('file:///tmp/preview.html');
      preview.setViewport('tab-file', 'session-file', viewport);
      preview.setViewport('tab-file', 'session-file', null);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 30_000);
      expect(fileContents.close).not.toHaveBeenCalled();
      expect(preview.state('tab-file').url).toBe('file:///tmp/preview.html');

      fakeTabs.length = 0;
      const headless = new BrowserHost();
      await headless.invoke(
        'bot-chat:chat-1',
        'navigate',
        { url: 'https://example.com' },
        { sessionId: 'bot-1', name: 'Ada' }
      );
      headless.releaseActor('bot-1');
      const botContents = fakeTabs[0]!.contents;
      await headless.invoke(
        'conv-agent',
        'navigate',
        { url: 'https://example.org' },
        { sessionId: 'agent-1', name: 'Agent' }
      );
      const agentContents = fakeTabs[1]!.contents;
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 30_000);
      expect(botContents.close).not.toHaveBeenCalled();
      expect(agentContents.close).not.toHaveBeenCalled();
      await host.dispose();
      await preview.dispose();
      await headless.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces maxHiddenViews=4 LRU sleeping, respects audible/PiP/agent/inspect exemptions, and wakes transparently for agents', async () => {
    vi.useFakeTimers();
    try {
      fakeTabs.length = 0;
      const host = new BrowserHost();
      const viewport = { x: 0, y: 0, width: 640, height: 480 };

      // Open and hide 5 tabs -> oldest (tab-1) should sleep via LRU while 4 newest stay alive
      for (let i = 1; i <= 5; i++) {
        const id = `tab-${i}`;
        await host.userNavigate(id, `sess-${i}`, `https://example.com/${i}`);
        host.setViewport(id, `sess-${i}`, viewport);
        await vi.advanceTimersByTimeAsync(1_000);
        host.setViewport(id, `sess-${i}`, null);
      }
      await vi.advanceTimersByTimeAsync(50);

      expect(fakeTabs[0]!.contents.close).toHaveBeenCalledOnce();
      expect(host.state('tab-1')).toMatchObject({
        tabId: 'tab-1',
        url: 'https://example.com/1',
        sleeping: true,
      });
      for (let i = 2; i <= 5; i++) {
        expect(host.state(`tab-${i}`).sleeping).toBe(false);
      }

      // Agent targeting sleeping tab-1 wakes it transparently and reloads its preserved URL
      const prevCount = fakeTabs.length;
      const selectRes = (await host.invoke('sess-1', 'tabs', {
        action: 'select',
        tabId: 'tab-1',
      })) as { selected: string; tabs: Array<{ tabId: string; sleeping?: boolean }> };
      expect(selectRes.selected).toBe('tab-1');
      expect(fakeTabs.length).toBeGreaterThan(prevCount);
      expect(fakeTabs.at(-1)!.contents.loadURL).toHaveBeenCalledWith('https://example.com/1');
      expect(host.state('tab-1').sleeping).toBe(false);

      // Exemptions: audible, PiP mirrored, DevTools inspecting, recording, agent-claimed never sleep
      const exemptHost = new BrowserHost({
        sleep: { maxHiddenViews: 0, hiddenTtlMs: 60_000, sweepIntervalMs: 10_000 },
      });
      fakeTabs.length = 0;
      await exemptHost.userNavigate('aud', 's-ex', 'https://example.com/aud');
      fakeTabs[0]!.contents.isCurrentlyAudible.mockReturnValue(true);
      await exemptHost.userNavigate('pip', 's-ex', 'https://example.com/pip');
      exemptHost.setPipActive('pip', true);
      await exemptHost.userNavigate('rec', 's-ex', 'https://example.com/rec');
      exemptHost.setRecordingActive('rec', true);
      await exemptHost.userNavigate('dt', 's-ex', 'https://example.com/dt');
      exemptHost.setDevTools('dt', true);

      for (const id of ['aud', 'pip', 'rec', 'dt']) {
        exemptHost.setViewport(id, 's-ex', viewport);
        exemptHost.setViewport(id, 's-ex', null);
      }
      await vi.advanceTimersByTimeAsync(120_000);
      for (const id of ['aud', 'pip', 'rec', 'dt']) {
        expect(exemptHost.state(id).sleeping).toBe(false);
      }

      await host.dispose();
      await exemptHost.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-clears HTTP cache after all tabs stay closed/hibernated for 2 minutes', async () => {
    vi.useFakeTimers();
    try {
      fakeTabs.length = 0;
      const guestSession = session.fromPartition('persist:enso-dev-browser');
      const clearCache = guestSession.clearCache as ReturnType<typeof vi.fn>;
      clearCache.mockClear();

      const host = new BrowserHost();
      await host.userNavigate('tab-c1', 'session-c1', 'https://example.com');
      await host.hibernateAll();
      expect(clearCache).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(EMPTY_CACHE_CLEAR_MS - 1);
      expect(clearCache).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(clearCache).toHaveBeenCalledOnce();
      await host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels pending empty-cache clear when a new tab opens before 2 minutes', async () => {
    vi.useFakeTimers();
    try {
      fakeTabs.length = 0;
      const guestSession = session.fromPartition('persist:enso-dev-browser');
      const clearCache = guestSession.clearCache as ReturnType<typeof vi.fn>;
      clearCache.mockClear();

      const host = new BrowserHost();
      await host.userNavigate('tab-c2', 'session-c2', 'https://example.com');
      await host.hibernateAll();

      await vi.advanceTimersByTimeAsync(EMPTY_CACHE_CLEAR_MS / 2);
      await host.userNavigate('tab-c3', 'session-c3', 'https://example.org');

      await vi.advanceTimersByTimeAsync(EMPTY_CACHE_CLEAR_MS);
      expect(clearCache).not.toHaveBeenCalled();
      await host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
