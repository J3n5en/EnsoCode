import type { BrowserAnnotationPinSpec, DesignXyRect } from '@shared/browser/designAnnotation';
import {
  parseBrowserLiveAckRequest,
  parseBrowserLiveInputRequest,
  parseBrowserLiveSubscribeRequest,
} from '@shared/browser/liveStream';
import { parseBrowserViewport, viewportToDip } from '@shared/browser/viewport';
import type {
  BrowserCookieImportErrorCode,
  BrowserCookieImportRequest,
  BrowserDesignMoveDirection,
  LocalBrowserKind,
} from '@shared/types/browser';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { ipcMain, type WebContents } from 'electron';
import { browserHost } from '../services/browserHost';
import { BrowserScreencastService } from '../services/browserScreencast';
import { sendToAllWindows } from '../windows/createAppWindow';
import { isMainWebContents } from '../windows/MainWindow';

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const CLEAR_KINDS = new Set(['cookies', 'cache', 'all']);
const MOVE_DIRECTIONS = new Set<BrowserDesignMoveDirection>([
  'parent',
  'child',
  'next',
  'previous',
]);
const LOCAL_BROWSER_KINDS = new Set<LocalBrowserKind>([
  'chrome',
  'chrome-beta',
  'chrome-canary',
  'edge',
  'brave',
  'arc',
  'chromium',
  'safari',
]);

function parseCookieImportRequest(
  value: unknown
): BrowserCookieImportRequest | BrowserCookieImportErrorCode {
  if (!isRecord(value)) return 'invalid-domain';
  if (typeof value.domain !== 'string' || !value.domain.trim()) return 'invalid-domain';
  // 指定来源认不出就拒绝：丢掉这个字段会改从第一个浏览器里读
  for (const key of ['sourceId', 'profile'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return 'profile-not-found';
  }
  if (value.browser !== undefined && !LOCAL_BROWSER_KINDS.has(value.browser as LocalBrowserKind)) {
    return 'unsupported-browser';
  }
  const req: BrowserCookieImportRequest = { domain: value.domain.trim() };
  if (typeof value.sourceId === 'string' && value.sourceId.trim()) {
    req.sourceId = value.sourceId.trim();
  }
  if (value.browser !== undefined) req.browser = value.browser as LocalBrowserKind;
  if (typeof value.profile === 'string' && value.profile.trim()) {
    req.profile = value.profile.trim();
  }
  if (typeof value.includeSubdomains === 'boolean') {
    req.includeSubdomains = value.includeSubdomains;
  }
  return req;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function parseCropRect(value: unknown): DesignXyRect | undefined {
  if (!isRecord(value)) return undefined;
  const { x, y, width, height } = value;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

function parsePinSpec(value: unknown): BrowserAnnotationPinSpec | null {
  if (!isRecord(value)) return null;
  const { id, number, comment, label, elements, region } = value;
  if (
    typeof id !== 'string' ||
    !id ||
    typeof number !== 'number' ||
    !Number.isFinite(number) ||
    typeof comment !== 'string' ||
    typeof label !== 'string' ||
    !Array.isArray(elements)
  ) {
    return null;
  }
  const parsedElements = elements
    .filter(
      (el): el is BrowserAnnotationPinSpec['elements'][number] =>
        isRecord(el) &&
        typeof el.uid === 'string' &&
        typeof el.tagName === 'string' &&
        typeof el.id === 'string' &&
        typeof el.className === 'string' &&
        typeof el.innerText === 'string'
    )
    .map((el) => ({
      uid: el.uid,
      tagName: el.tagName,
      id: el.id,
      className: el.className,
      innerText: el.innerText,
    }));
  let parsedRegion: BrowserAnnotationPinSpec['region'] = null;
  if (region !== null && region !== undefined) {
    if (
      !isRecord(region) ||
      typeof region.left !== 'number' ||
      typeof region.top !== 'number' ||
      typeof region.width !== 'number' ||
      typeof region.height !== 'number'
    ) {
      return null;
    }
    parsedRegion = {
      left: region.left,
      top: region.top,
      width: region.width,
      height: region.height,
    };
  }
  return {
    id,
    number,
    comment,
    label,
    elements: parsedElements,
    region: parsedRegion,
  };
}

const watchedReporters = new WeakSet<WebContents>();

/** 上报方没了 / 整页重载：不把上一代 renderer 的遮挡值永久闩住。 */
function watchOverlayReporter(sender: WebContents): void {
  if (watchedReporters.has(sender)) return;
  watchedReporters.add(sender);
  const reset = () => browserHost.resetOverlayReports();
  sender.on('destroyed', reset);
  sender.on('render-process-gone', reset);
  sender.on('did-start-navigation', (details: unknown) => {
    if (!isRecord(details)) return;
    if (details.isMainFrame === true && details.isSameDocument !== true) reset();
  });
}

/** 遮挡上报只信主窗口 renderer；共用 preload 的设置窗开 Dialog 不得把主窗 guest 沉下去。 */
const fromMainRenderer = (event: { sender: WebContents }): boolean => {
  if (!isMainWebContents(event.sender.id)) return false;
  watchOverlayReporter(event.sender);
  return true;
};

const readViewport = (sender: WebContents, raw: unknown) =>
  raw === null ? null : viewportToDip(parseBrowserViewport(raw), sender.getZoomFactor());

let liveScreencast: BrowserScreencastService | null = null;

/** 右侧面板内嵌浏览器：矩形上报、地址栏动作、清数据。业务在 browserHost。 */
export function registerBrowserHandlers(): void {
  liveScreencast?.dispose();
  const screencast = new BrowserScreencastService(browserHost);
  liveScreencast = screencast;
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_SET_VIEWPORT,
    (event, tabId: unknown, conversationId: unknown, raw: unknown, covered: unknown) => {
      if (!isId(tabId) || !isId(conversationId) || !fromMainRenderer(event)) {
        return browserHost.state('');
      }
      return browserHost.setViewport(
        tabId,
        conversationId,
        readViewport(event.sender, raw),
        covered === true
      );
    }
  );
  ipcMain.on(IPC_CHANNELS.BROWSER_SET_OVERLAY_ACTIVE, (event, active: unknown) => {
    if (!fromMainRenderer(event)) return;
    browserHost.setOverlayActive(active === true);
  });
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_NAVIGATE,
    async (_event, tabId: unknown, conversationId: unknown, url: unknown) => {
      if (!isId(tabId) || !isId(conversationId) || typeof url !== 'string') {
        return { ok: false, error: 'Invalid request' };
      }
      try {
        await browserHost.userNavigate(tabId, conversationId, url);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  ipcMain.handle(IPC_CHANNELS.BROWSER_GO_BACK, (_event, tabId: unknown) => {
    if (isId(tabId)) browserHost.goBack(tabId);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_GO_FORWARD, (_event, tabId: unknown) => {
    if (isId(tabId)) browserHost.goForward(tabId);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_RELOAD, (_event, tabId: unknown) => {
    if (isId(tabId)) browserHost.reload(tabId);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_CLOSE_TAB, async (_event, tabId: unknown) => {
    if (isId(tabId)) await browserHost.closeTab(tabId);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_CLOSE_SESSION, async (_event, conversationId: unknown) => {
    if (isId(conversationId)) await browserHost.closeSession(conversationId);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_CLEAR_DATA, async (_event, kind: unknown) => {
    if (typeof kind !== 'string' || !CLEAR_KINDS.has(kind)) throw new Error('Invalid clear kind');
    await browserHost.clearData(kind as 'cookies' | 'cache' | 'all');
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_RESTORE_TABS, () => browserHost.restorePersistedTabs());
  ipcMain.handle(IPC_CHANNELS.BROWSER_LIST_SEARCHABLE_TABS, () => browserHost.listSearchableTabs());
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_SET_LOCKED,
    async (_event, conversationId: unknown, locked: unknown) => {
      if (!isId(conversationId) || typeof locked !== 'boolean') return;
      await browserHost.setLocked(conversationId, locked);
    }
  );
  ipcMain.handle(IPC_CHANNELS.BROWSER_SET_DEVTOOLS, (_event, tabId: unknown, open: unknown) => {
    if (!isId(tabId) || typeof open !== 'boolean') return browserHost.state('');
    return browserHost.setDevTools(tabId, open);
  });
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_SET_DEVTOOLS_VIEWPORT,
    (event, tabId: unknown, conversationId: unknown, raw: unknown, covered: unknown) => {
      if (!isId(tabId) || !isId(conversationId) || !fromMainRenderer(event)) {
        return browserHost.state('');
      }
      return browserHost.setDevToolsViewport(
        tabId,
        conversationId,
        readViewport(event.sender, raw),
        covered === true
      );
    }
  );
  browserHost.onState((conversationId, tabId, state) => {
    sendToAllWindows(IPC_CHANNELS.BROWSER_STATE, { conversationId, tabId, state });
  });
  browserHost.onReveal((conversationId, tabId) => {
    sendToAllWindows(IPC_CHANNELS.BROWSER_REVEAL, { conversationId, tabId });
  });
  browserHost.onTabClosed((conversationId, tabId) => {
    sendToAllWindows(IPC_CHANNELS.BROWSER_TAB_CLOSED, { conversationId, tabId });
  });
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_SET_DESIGN_MODE,
    async (_event, tabId: unknown, enabled: unknown) => {
      if (!isId(tabId) || typeof enabled !== 'boolean') return browserHost.state('');
      return browserHost.setDesignMode(tabId, enabled);
    }
  );
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_DESCRIBE_SELECTION,
    async (_event, tabId: unknown, crop: unknown) => {
      if (!isId(tabId)) return { elements: [], image: null };
      return browserHost.describeSelection(tabId, parseCropRect(crop));
    }
  );
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_MOVE_SELECTION,
    async (_event, tabId: unknown, direction: unknown) => {
      if (
        !isId(tabId) ||
        typeof direction !== 'string' ||
        !MOVE_DIRECTIONS.has(direction as BrowserDesignMoveDirection)
      ) {
        return { elements: [], description: { elements: [], image: null } };
      }
      return browserHost.moveSelection(tabId, direction as BrowserDesignMoveDirection);
    }
  );
  ipcMain.handle(IPC_CHANNELS.BROWSER_CLEAR_SELECTION, async (_event, tabId: unknown) => {
    if (!isId(tabId)) return false;
    return browserHost.clearSelection(tabId);
  });
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_SET_ANNOTATION_PINS,
    async (_event, tabId: unknown, pageKey: unknown, pins: unknown) => {
      if (!isId(tabId) || typeof pageKey !== 'string' || !Array.isArray(pins)) return false;
      const parsed = pins
        .map(parsePinSpec)
        .filter((pin): pin is BrowserAnnotationPinSpec => pin !== null);
      return browserHost.setAnnotationPins(tabId, pageKey, parsed);
    }
  );
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_OPEN_ANNOTATION_PIN,
    async (_event, tabId: unknown, pinId: unknown, reveal: unknown) => {
      if (!isId(tabId) || (pinId !== null && !isId(pinId))) return null;
      return browserHost.openAnnotationPin(tabId, pinId, reveal === true);
    }
  );
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_READ_DESIGN_CSS,
    async (_event, tabId: unknown, uid: unknown) => {
      if (!isId(tabId) || !isId(uid)) return null;
      return browserHost.readDesignCss(tabId, uid);
    }
  );
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_PREVIEW_DESIGN_CSS,
    async (_event, tabId: unknown, slot: unknown, spec: unknown) => {
      if (!isId(tabId) || (slot !== 'queue' && slot !== 'draft') || !isRecord(spec)) return null;
      const clean: Record<string, Record<string, string | null>> = {};
      for (const [uid, edits] of Object.entries(spec)) {
        if (!isRecord(edits)) continue;
        const entry: Record<string, string | null> = {};
        for (const [prop, val] of Object.entries(edits)) {
          if (typeof val === 'string' || val === null) entry[prop] = val;
        }
        clean[uid] = entry;
      }
      return browserHost.previewDesignCss(tabId, slot, clean);
    }
  );
  browserHost.onDesignMode((event) => {
    sendToAllWindows(IPC_CHANNELS.BROWSER_DESIGN_MODE_EVENT, event);
  });

  ipcMain.handle(IPC_CHANNELS.BROWSER_LIVE_SUBSCRIBE, async (event, raw: unknown) => {
    if (!isMainWebContents(event.sender.id)) {
      return { ok: false, code: 'invalid-request', error: 'Unauthorized sender' };
    }
    const parsed = parseBrowserLiveSubscribeRequest(raw);
    if (!parsed) {
      return { ok: false, code: 'invalid-request', error: 'Invalid subscribe request' };
    }
    return screencast.subscribe(event.sender, parsed);
  });

  ipcMain.handle(IPC_CHANNELS.BROWSER_LIVE_UNSUBSCRIBE, (event, tabId: unknown) => {
    if (!isMainWebContents(event.sender.id) || !isId(tabId)) return;
    screencast.unsubscribe(tabId, event.sender.id);
  });

  ipcMain.on(IPC_CHANNELS.BROWSER_LIVE_ACK, (event, raw: unknown) => {
    if (!isMainWebContents(event.sender.id)) return;
    const parsed = parseBrowserLiveAckRequest(raw);
    if (!parsed) return;
    screencast.ack(parsed.tabId, event.sender.id, parsed.seq, parsed.sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.BROWSER_LIVE_INPUT, async (event, raw: unknown) => {
    if (!isMainWebContents(event.sender.id)) {
      return { ok: false, error: 'Unauthorized sender' };
    }
    const parsed = parseBrowserLiveInputRequest(raw);
    if (!parsed) return { ok: false, error: 'Invalid input request' };
    return screencast.input(parsed);
  });

  ipcMain.handle(IPC_CHANNELS.BROWSER_LIVE_LIST_TABS, (event, conversationId: unknown) => {
    if (!isMainWebContents(event.sender.id)) return [];
    return screencast.listTabs(isId(conversationId) ? conversationId : undefined);
  });

  ipcMain.handle(IPC_CHANNELS.BROWSER_LIST_COOKIE_SOURCES, (event) => {
    if (!isMainWebContents(event.sender.id)) return [];
    return browserHost.listLocalCookieSources();
  });

  ipcMain.handle(IPC_CHANNELS.BROWSER_IMPORT_COOKIES, async (event, raw: unknown) => {
    if (!isMainWebContents(event.sender.id)) {
      return {
        ok: false,
        imported: 0,
        skipped: 0,
        browser: '',
        domain: '',
        errorCode: 'unsupported-browser' as const,
        error: 'Unauthorized sender',
      };
    }
    const parsed = parseCookieImportRequest(raw);
    if (typeof parsed === 'string') {
      return {
        ok: false,
        imported: 0,
        skipped: 0,
        browser: '',
        domain: '',
        errorCode: parsed,
        error: 'Invalid cookie import request',
      };
    }
    return browserHost.importCookies(parsed);
  });

  ipcMain.handle(IPC_CHANNELS.BROWSER_WAKE_TAB, async (event, tabId: unknown) => {
    if (!isMainWebContents(event.sender.id) || !isId(tabId)) return browserHost.state('');
    return browserHost.wakeTab(tabId);
  });
}
