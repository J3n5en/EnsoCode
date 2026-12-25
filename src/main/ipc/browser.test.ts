import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => unknown>(),
  listeners: new Map<string, (...args: any[]) => unknown>(),
  host: {
    setOverlayActive: vi.fn(),
    setViewport: vi.fn(() => 'state'),
    setDevToolsViewport: vi.fn(() => 'state'),
    resetOverlayReports: vi.fn(),
    state: vi.fn(() => 'empty'),
    onState: vi.fn(),
    onReveal: vi.fn(),
    onTabClosed: vi.fn(),
    onDesignMode: vi.fn(),
    onTabDestroyed: vi.fn(() => () => {}),
    onDevToolsChanged: vi.fn(() => () => {}),
    onStateChanged: vi.fn(() => () => {}),
    ensureLiveTab: vi.fn(async () => null),
    listLiveTabs: vi.fn(() => []),
    setLiveStreamActive: vi.fn(),
    dispatchLiveInput: vi.fn(async () => ({ ok: true as const })),
    describeSelection: vi.fn(async () => ({ elements: [], image: null })),
    moveSelection: vi.fn(async () => ({
      elements: [],
      description: { elements: [], image: null },
    })),
    clearSelection: vi.fn(async () => true),
    setAnnotationPins: vi.fn(async () => true),
    openAnnotationPin: vi.fn(async () => null),
    readDesignCss: vi.fn(async () => null),
    previewDesignCss: vi.fn(async () => null),
    listLocalCookieSources: vi.fn(() => []),
    importCookies: vi.fn(async () => ({
      ok: true,
      imported: 2,
      skipped: 0,
      browser: 'Google Chrome',
      domain: 'example.com',
    })),
    wakeTab: vi.fn(async () => 'woken-state'),
  },
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: (channel: string, handler: (...args: any[]) => unknown) => {
      mocks.listeners.set(channel, handler);
    },
  },
}));
vi.mock('../services/browserHost', () => ({ browserHost: mocks.host }));
vi.mock('../windows/createAppWindow', () => ({ sendToAllWindows: () => {} }));
vi.mock('../windows/MainWindow', () => ({ isMainWebContents: (id: number) => id === 1 }));

import {
  BROWSER_IMPORT_COOKIES_CHANNEL,
  BROWSER_LIST_COOKIE_SOURCES_CHANNEL,
  BROWSER_WAKE_TAB_CHANNEL,
} from '@shared/types/browser';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { registerBrowserHandlers } from './browser';

const sender = (id: number) => {
  const listeners: Record<string, ((...args: any[]) => void)[]> = {};
  return {
    id,
    on(name: string, fn: (...args: any[]) => void) {
      listeners[name] = [...(listeners[name] ?? []), fn];
    },
    emit(name: string, ...args: any[]) {
      for (const fn of listeners[name] ?? []) fn(...args);
    },
  };
};

beforeEach(() => {
  mocks.handlers.clear();
  mocks.listeners.clear();
  for (const fn of Object.values(mocks.host)) fn.mockClear();
  registerBrowserHandlers();
});

it('浮层 / 矩形上报只认主窗口 renderer', () => {
  const overlay = mocks.listeners.get(IPC_CHANNELS.BROWSER_SET_OVERLAY_ACTIVE)!;
  const setViewport = mocks.handlers.get(IPC_CHANNELS.BROWSER_SET_VIEWPORT)!;
  const setDevtoolsViewport = mocks.handlers.get(IPC_CHANNELS.BROWSER_SET_DEVTOOLS_VIEWPORT)!;

  overlay({ sender: sender(2) }, true);
  expect(mocks.host.setOverlayActive).not.toHaveBeenCalled();
  setViewport({ sender: sender(2) }, 'tab', 'conv', null, true);
  expect(mocks.host.setViewport).not.toHaveBeenCalled();
  setDevtoolsViewport({ sender: sender(2) }, 'tab', 'conv', null, true);
  expect(mocks.host.setDevToolsViewport).not.toHaveBeenCalled();

  overlay({ sender: sender(1) }, true);
  expect(mocks.host.setOverlayActive).toHaveBeenCalledWith(true);
  setViewport({ sender: sender(1) }, 'tab', 'conv', null, true);
  expect(mocks.host.setViewport).toHaveBeenCalledWith('tab', 'conv', null, true);
});

it('上报方崩溃 / 销毁 / 整页重载后清掉浮层闩锁', () => {
  const overlay = mocks.listeners.get(IPC_CHANNELS.BROWSER_SET_OVERLAY_ACTIVE)!;

  const crashed = sender(1);
  overlay({ sender: crashed }, true);
  crashed.emit('render-process-gone', {}, { reason: 'crashed' });
  expect(mocks.host.resetOverlayReports).toHaveBeenCalledTimes(1);
  crashed.emit('destroyed');
  expect(mocks.host.resetOverlayReports).toHaveBeenCalledTimes(2);

  const reloaded = sender(1);
  overlay({ sender: reloaded }, true);
  reloaded.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  reloaded.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  expect(mocks.host.resetOverlayReports).toHaveBeenCalledTimes(2);
  reloaded.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  expect(mocks.host.resetOverlayReports).toHaveBeenCalledTimes(3);
});

it('Design Mode Annotate IPC 校验入参并转发给 browserHost', async () => {
  const describeSelection = mocks.handlers.get(IPC_CHANNELS.BROWSER_DESCRIBE_SELECTION)!;
  const moveSelection = mocks.handlers.get(IPC_CHANNELS.BROWSER_MOVE_SELECTION)!;
  const clearSelection = mocks.handlers.get(IPC_CHANNELS.BROWSER_CLEAR_SELECTION)!;
  const setPins = mocks.handlers.get(IPC_CHANNELS.BROWSER_SET_ANNOTATION_PINS)!;
  const openPin = mocks.handlers.get(IPC_CHANNELS.BROWSER_OPEN_ANNOTATION_PIN)!;
  const readCss = mocks.handlers.get(IPC_CHANNELS.BROWSER_READ_DESIGN_CSS)!;
  const previewCss = mocks.handlers.get(IPC_CHANNELS.BROWSER_PREVIEW_DESIGN_CSS)!;

  await describeSelection({}, '', undefined);
  expect(mocks.host.describeSelection).not.toHaveBeenCalled();
  await describeSelection({}, 'tab-1', { x: 10, y: 20, width: 100, height: 50 });
  expect(mocks.host.describeSelection).toHaveBeenCalledWith('tab-1', {
    x: 10,
    y: 20,
    width: 100,
    height: 50,
  });

  await moveSelection({}, 'tab-1', 'invalid');
  expect(mocks.host.moveSelection).not.toHaveBeenCalled();
  await moveSelection({}, 'tab-1', 'parent');
  expect(mocks.host.moveSelection).toHaveBeenCalledWith('tab-1', 'parent');

  await clearSelection({}, 'tab-1');
  expect(mocks.host.clearSelection).toHaveBeenCalledWith('tab-1');

  await setPins({}, 'tab-1', 'http://localhost:3000', []);
  expect(mocks.host.setAnnotationPins).toHaveBeenCalledWith('tab-1', 'http://localhost:3000', []);

  await openPin({}, 'tab-1', 'pin-1', true);
  expect(mocks.host.openAnnotationPin).toHaveBeenCalledWith('tab-1', 'pin-1', true);

  await readCss({}, 'tab-1', 'uid-1');
  expect(mocks.host.readDesignCss).toHaveBeenCalledWith('tab-1', 'uid-1');

  await previewCss({}, 'tab-1', 'draft', { 'uid-1': { color: 'red' } });
  expect(mocks.host.previewDesignCss).toHaveBeenCalledWith('tab-1', 'draft', {
    'uid-1': { color: 'red' },
  });
});

it('Browser Live IPC 校验来源与入参并转发给 screencast/browserHost', async () => {
  const subscribe = mocks.handlers.get(IPC_CHANNELS.BROWSER_LIVE_SUBSCRIBE)!;
  const input = mocks.handlers.get(IPC_CHANNELS.BROWSER_LIVE_INPUT)!;
  const listTabs = mocks.handlers.get(IPC_CHANNELS.BROWSER_LIVE_LIST_TABS)!;

  // Untrusted sender rejected
  await expect(subscribe({ sender: sender(2) }, { tabId: 'tab-1' })).resolves.toMatchObject({
    ok: false,
    code: 'invalid-request',
  });
  await expect(
    input({ sender: sender(2) }, { tabId: 'tab-1', action: { kind: 'back' } })
  ).resolves.toMatchObject({ ok: false });
  expect(listTabs({ sender: sender(2) }, 'conv-1')).toEqual([]);

  // Invalid payload rejected
  await expect(subscribe({ sender: sender(1) }, { tabId: '' })).resolves.toMatchObject({
    ok: false,
    code: 'invalid-request',
  });
  await expect(
    input({ sender: sender(1) }, { tabId: 'tab-1', action: { kind: 'bad' } })
  ).resolves.toMatchObject({ ok: false });

  // Valid trusted requests forwarded
  await input({ sender: sender(1) }, { tabId: 'tab-1', action: { kind: 'tap', fx: 0.5, fy: 0.5 } });
  expect(mocks.host.dispatchLiveInput).toHaveBeenCalledWith(
    'tab-1',
    undefined,
    { kind: 'tap', fx: 0.5, fy: 0.5 },
    undefined
  );

  listTabs({ sender: sender(1) }, 'conv-1');
  expect(mocks.host.listLiveTabs).toHaveBeenCalledWith('conv-1');
});

it('Cookie import 与 tab wake IPC 校验主窗口来源与参数并转发给 browserHost', async () => {
  const listSources = mocks.handlers.get(BROWSER_LIST_COOKIE_SOURCES_CHANNEL)!;
  const importCookies = mocks.handlers.get(BROWSER_IMPORT_COOKIES_CHANNEL)!;
  const wakeTab = mocks.handlers.get(BROWSER_WAKE_TAB_CHANNEL)!;

  expect(listSources({ sender: sender(2) })).toEqual([]);
  expect(mocks.host.listLocalCookieSources).not.toHaveBeenCalled();
  listSources({ sender: sender(1) });
  expect(mocks.host.listLocalCookieSources).toHaveBeenCalledOnce();

  await expect(
    importCookies({ sender: sender(2) }, { domain: 'example.com' })
  ).resolves.toMatchObject({ ok: false });
  await expect(importCookies({ sender: sender(1) }, { domain: '' })).resolves.toMatchObject({
    ok: false,
    errorCode: 'invalid-domain',
  });
  await importCookies(
    { sender: sender(1) },
    { domain: 'example.com', browser: 'chrome', sourceId: 'chrome:Default' }
  );
  expect(mocks.host.importCookies).toHaveBeenCalledWith({
    domain: 'example.com',
    browser: 'chrome',
    sourceId: 'chrome:Default',
  });

  // 认不出的浏览器必须拒绝：静默丢掉会改从默认浏览器里读
  mocks.host.importCookies.mockClear();
  await expect(
    importCookies({ sender: sender(1) }, { domain: 'example.com', browser: 'firefox' })
  ).resolves.toMatchObject({ ok: false, errorCode: 'unsupported-browser' });
  await expect(
    importCookies({ sender: sender(1) }, { domain: 'example.com', sourceId: 7 })
  ).resolves.toMatchObject({ ok: false });
  expect(mocks.host.importCookies).not.toHaveBeenCalled();

  await expect(wakeTab({ sender: sender(2) }, 'tab-1')).resolves.toBe('empty');
  expect(mocks.host.wakeTab).not.toHaveBeenCalled();
  await expect(wakeTab({ sender: sender(1) }, 'tab-1')).resolves.toBe('woken-state');
  expect(mocks.host.wakeTab).toHaveBeenCalledWith('tab-1');
});
