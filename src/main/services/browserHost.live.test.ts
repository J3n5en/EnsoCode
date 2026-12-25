import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_TAKEOVER_NOTICE } from './browserTabClaims';

const fakeTabs: Array<{
  contents: EventEmitter & {
    id: number;
    getURL: () => string;
    getTitle: () => string;
    isLoading: () => boolean;
    isDestroyed: () => boolean;
    isDevToolsOpened: () => boolean;
    focus: ReturnType<typeof vi.fn>;
    sendInputEvent: ReturnType<typeof vi.fn>;
    insertText: ReturnType<typeof vi.fn>;
    setBackgroundThrottling: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    loadURL: ReturnType<typeof vi.fn>;
    reload: ReturnType<typeof vi.fn>;
    executeJavaScript: ReturnType<typeof vi.fn>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    navigationHistory: {
      canGoBack: () => boolean;
      canGoForward: () => boolean;
      goBack: ReturnType<typeof vi.fn>;
      goForward: ReturnType<typeof vi.fn>;
      getActiveIndex: () => number;
      getEntryAtIndex: (idx: number) => { url: string } | undefined;
      clear: ReturnType<typeof vi.fn>;
    };
    debugger: EventEmitter & {
      isAttached: () => boolean;
      attach: ReturnType<typeof vi.fn>;
      detach: ReturnType<typeof vi.fn>;
      sendCommand: ReturnType<typeof vi.fn>;
    };
  };
}> = [];

vi.mock('./proxyConfig', () => ({ getProxyConfig: () => ({ attachSession: () => {} }) }));
vi.mock('electron', () => {
  class FakeWebContentsView {
    webContents: (typeof fakeTabs)[number]['contents'];
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    setBorderRadius = vi.fn();
    setVisible = vi.fn();
    getBounds = () => ({ x: 0, y: 0, width: 1000, height: 500 });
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
      let currentUrl = 'https://example.com';
      let destroyed = false;
      const wcEmitter = new EventEmitter();
      const contents = Object.assign(wcEmitter, {
        id: fakeTabs.length + 1,
        getURL: () => currentUrl,
        getTitle: () => 'Example Title',
        isLoading: () => false,
        isDestroyed: () => destroyed,
        isDevToolsOpened: () => false,
        setDevToolsWebContents: vi.fn(),
        openDevTools: vi.fn(),
        closeDevTools: vi.fn(),
        focus: vi.fn(),
        sendInputEvent: vi.fn(),
        insertText: vi.fn(async () => {}),
        setBackgroundThrottling: vi.fn(),
        close: vi.fn(() => {
          destroyed = true;
          wcEmitter.emit('destroyed');
        }),
        loadURL: vi.fn(async (url: string) => {
          currentUrl = url;
        }),
        reload: vi.fn(),
        executeJavaScript: vi.fn(async () => 'ok'),
        setWindowOpenHandler: vi.fn(),
        navigationHistory: {
          canGoBack: () => true,
          canGoForward: () => false,
          goBack: vi.fn(),
          goForward: vi.fn(),
          getActiveIndex: () => 1,
          getEntryAtIndex: () => ({ url: 'https://example.com/prev' }),
          clear: vi.fn(),
        },
        debugger: dbg,
      });
      this.webContents = contents;
      fakeTabs.push({ contents });
    }
  }
  const fakeSession = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    on: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    cookies: { flushStore: vi.fn(async () => {}) },
    flushStorageData: vi.fn(async () => {}),
    clearCache: vi.fn(async () => {}),
  };
  return {
    app: { isPackaged: false, getPath: () => '/tmp' },
    session: { fromPartition: () => fakeSession },
    WebContentsView: FakeWebContentsView,
  };
});

import { BrowserHost } from './browserHost';

describe('BrowserHost live stream integration', () => {
  beforeEach(() => {
    fakeTabs.length = 0;
  });

  it('maps normalized coordinates for tap/scroll and forwards type/key events', async () => {
    const host = new BrowserHost();
    const target = await host.ensureLiveTab('tab-live', 'conv-1');
    expect(target).not.toBeNull();
    const wc = fakeTabs[0].contents;

    const tapRes = await host.dispatchLiveInput('tab-live', 'conv-1', {
      kind: 'tap',
      fx: 0.5,
      fy: 0.25,
    });
    expect(tapRes.ok).toBe(true);
    expect(wc.sendInputEvent).toHaveBeenCalledWith({ type: 'mouseMove', x: 500, y: 125 });
    expect(wc.sendInputEvent).toHaveBeenCalledWith({
      type: 'mouseDown',
      x: 500,
      y: 125,
      button: 'left',
      clickCount: 1,
    });
    expect(wc.sendInputEvent).toHaveBeenCalledWith({
      type: 'mouseUp',
      x: 500,
      y: 125,
      button: 'left',
      clickCount: 1,
    });

    await host.dispatchLiveInput('tab-live', 'conv-1', {
      kind: 'scroll',
      fx: 0.2,
      fy: 0.5,
      dx: 10,
      dy: 120,
    });
    expect(wc.sendInputEvent).toHaveBeenCalledWith({
      type: 'mouseWheel',
      x: 200,
      y: 250,
      deltaX: -10,
      deltaY: -120,
      canScroll: true,
    });

    await host.dispatchLiveInput('tab-live', 'conv-1', { kind: 'type', text: 'hello 世界' });
    expect(wc.insertText).toHaveBeenCalledWith('hello 世界');

    await host.dispatchLiveInput('tab-live', 'conv-1', {
      kind: 'key',
      key: 'Enter',
      modifiers: { ctrl: true },
    });
    expect(wc.sendInputEvent).toHaveBeenCalledWith({
      type: 'keyDown',
      keyCode: 'Return',
      modifiers: ['control'],
    });
    expect(wc.sendInputEvent).toHaveBeenCalledWith({
      type: 'keyUp',
      keyCode: 'Return',
      modifiers: ['control'],
    });

    await host.dispose();
  });

  it('enforces URL policy on remote navigate and notifies claimed agent on remote takeover', async () => {
    const host = new BrowserHost();
    const actor = { sessionId: 'agent-1', name: 'Alice' };

    await host.invoke('conv-1', 'navigate', { url: 'https://example.com' }, actor);
    const tabs = host.listLiveTabs('conv-1');
    expect(tabs).toHaveLength(1);
    const tabId = tabs[0].tabId;
    expect(tabs[0].claimedBy).toEqual({ conversationId: 'agent-1', name: 'Alice' });

    // Unsafe URL is blocked
    const blocked = await host.dispatchLiveInput(tabId, 'conv-1', {
      kind: 'navigate',
      url: 'javascript:alert(1)',
    });
    expect(blocked.ok).toBe(false);

    // Lock the tab as agent, then verify remote tap is blocked until takeover
    fakeTabs[0].contents.emit('dom-ready');
    await host.setLocked('conv-1', true);
    const whileLocked = await host.dispatchLiveInput(tabId, 'conv-1', {
      kind: 'tap',
      fx: 0.5,
      fy: 0.5,
    });
    expect(whileLocked.ok).toBe(false);

    // Remote user clicks takeover -> unlocks tab and marks claim as taken over
    const takeover = await host.dispatchLiveInput(tabId, 'conv-1', { kind: 'takeover' });
    expect(takeover.ok).toBe(true);
    if (takeover.ok) expect(takeover.state?.locked).toBe(false);

    // Next non-snapshot agent op receives BROWSER_TAKEOVER_NOTICE
    await expect(host.invoke('conv-1', 'press_key', { key: 'Enter' }, actor)).rejects.toThrow(
      BROWSER_TAKEOVER_NOTICE
    );

    await host.dispose();
  });

  it('disables background throttling while a tab is actively live-streamed', async () => {
    const host = new BrowserHost();
    await host.ensureLiveTab('tab-stream', 'conv-1');
    const wc = fakeTabs[0].contents;

    host.setLiveStreamActive('tab-stream', true);
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(false);

    host.setLiveStreamActive('tab-stream', false);
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(true);

    await host.dispose();
  });

  it('submits a form when the phone presses Enter without a modifier', async () => {
    const host = new BrowserHost();
    await host.ensureLiveTab('tab-live', 'conv-1');
    const wc = fakeTabs[0].contents;

    await host.dispatchLiveInput('tab-live', 'conv-1', { kind: 'key', key: 'Enter' });

    expect(wc.sendInputEvent).toHaveBeenCalledWith({
      type: 'char',
      keyCode: 'Return',
      modifiers: [],
    });
    await host.dispose();
  });

  it('sends only the second click when the phone reports a double tap after a tap', async () => {
    const host = new BrowserHost();
    await host.ensureLiveTab('tab-live', 'conv-1');
    const wc = fakeTabs[0].contents;

    await host.dispatchLiveInput('tab-live', 'conv-1', { kind: 'tap', fx: 0.5, fy: 0.5 });
    await host.dispatchLiveInput('tab-live', 'conv-1', { kind: 'doubleTap', fx: 0.5, fy: 0.5 });

    const clicks = wc.sendInputEvent.mock.calls
      .map((call) => call[0] as { type: string; clickCount?: number })
      .filter((event) => event.type === 'mouseDown' || event.type === 'mouseUp')
      .map((event) => `${event.type}:${event.clickCount}`);
    expect(clicks).toEqual(['mouseDown:1', 'mouseUp:1', 'mouseDown:2', 'mouseUp:2']);
    await host.dispose();
  });

  it('reports tookOver so the phone can hide Take control while the agent still holds the tab', async () => {
    const host = new BrowserHost();
    const actor = { sessionId: 'agent-1', name: 'Alice' };
    await host.invoke('conv-1', 'navigate', { url: 'https://example.com' }, actor);
    const tabId = host.listLiveTabs('conv-1')[0]?.tabId;
    expect(tabId).toBeTruthy();
    const before = host.listLiveTabs('conv-1')[0];
    expect(before?.claimedBy).toEqual({ conversationId: 'agent-1', name: 'Alice' });
    expect(before?.locked).toBe(false);
    expect(before?.tookOver).not.toBe(true);

    const takeover = await host.dispatchLiveInput(tabId ?? '', 'conv-1', { kind: 'takeover' });
    expect(takeover.ok).toBe(true);
    if (takeover.ok) {
      expect(takeover.state?.claimedBy).toEqual({ conversationId: 'agent-1', name: 'Alice' });
      expect(takeover.state?.locked).toBe(false);
      expect(takeover.state?.tookOver).toBe(true);
    }
    await host.dispose();
  });

  it('does not reapply hidden-tab device emulation when a phone opens the live view', async () => {
    const host = new BrowserHost();
    await host.ensureLiveTab('tab-stream', 'conv-1');
    const wc = fakeTabs[0].contents;
    wc.emit('dom-ready');
    wc.debugger.sendCommand.mockClear();

    host.setLiveStreamActive('tab-stream', true);

    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    expect(wc.debugger.sendCommand).not.toHaveBeenCalledWith(
      'Emulation.setDeviceMetricsOverride',
      expect.anything()
    );
    await host.dispose();
  });

  it('does not move desktop keyboard focus when the tab is not already shown in a focused window', async () => {
    const host = new BrowserHost();
    await host.ensureLiveTab('tab-live', 'conv-1');
    const wc = fakeTabs[0].contents;

    await host.dispatchLiveInput('tab-live', 'conv-1', { kind: 'key', key: 'a' });
    await host.dispatchLiveInput('tab-live', 'conv-1', { kind: 'tap', fx: 0.2, fy: 0.2 });

    expect(wc.sendInputEvent).toHaveBeenCalled();
    expect(wc.focus).not.toHaveBeenCalled();
    await host.dispose();
  });
});
