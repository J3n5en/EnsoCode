import { assertDevtoolsIdle, DEVTOOLS_BUSY_ERROR } from '@shared/browser/devtools';
import {
  type BrowserLiveFrame,
  type BrowserLiveInputAction,
  type BrowserLiveInputRequest,
  type BrowserLiveInputResult,
  type BrowserLiveStatusEvent,
  type BrowserLiveStopReason,
  type BrowserLiveSubscribeRequest,
  type BrowserLiveSubscribeResult,
  type BrowserLiveTabSummary,
  type ResolvedBrowserLiveOptions,
  resolveBrowserLiveOptions,
} from '@shared/browser/liveStream';
import { IPC_CHANNELS } from '@shared/types/ipc';

export type BrowserLiveDebuggerMessageListener = (
  event: unknown,
  method: string,
  params: unknown
) => void;
export type BrowserLiveDebuggerDetachListener = (event: unknown, reason: string) => void;

export interface BrowserLiveDebuggerLike {
  isAttached(): boolean;
  attach(version?: string): void;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: 'message', listener: BrowserLiveDebuggerMessageListener): void;
  on(event: 'detach', listener: BrowserLiveDebuggerDetachListener): void;
  removeListener(event: 'message', listener: BrowserLiveDebuggerMessageListener): void;
  removeListener(event: 'detach', listener: BrowserLiveDebuggerDetachListener): void;
}

export interface BrowserLiveTabTarget {
  readonly tabId: string;
  readonly conversationId: string;
  readonly debugger: BrowserLiveDebuggerLike;
  isReady(): boolean;
  isDestroyed(): boolean;
  isDevToolsOpen(): boolean;
  getSummary(): BrowserLiveTabSummary;
  getViewportSize(): { width: number; height: number };
  onReady(listener: () => void): () => void;
}

export interface BrowserLiveHostAdapter {
  ensureLiveTab(tabId: string, conversationId?: string): Promise<BrowserLiveTabTarget | null>;
  listLiveTabs(conversationId?: string): BrowserLiveTabSummary[];
  setLiveStreamActive(tabId: string, active: boolean): void;
  dispatchLiveInput(
    tabId: string,
    conversationId: string | undefined,
    action: BrowserLiveInputAction,
    frameViewport?: { width: number; height: number }
  ): Promise<BrowserLiveInputResult>;
  onTabDestroyed(listener: (tabId: string) => void): () => void;
  onDevToolsChanged(listener: (tabId: string, open: boolean) => void): () => void;
  onStateChanged(listener: (tabId: string, summary: BrowserLiveTabSummary) => void): () => void;
}

export interface BrowserLiveSender {
  readonly id: number;
  readonly online?: boolean;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
  once(event: 'destroyed', listener: () => void): void;
  removeListener?(event: 'destroyed', listener: () => void): void;
  off?(event: 'destroyed', listener: () => void): void;
}

interface StreamSubscriber {
  sender: BrowserLiveSender;
  options: ResolvedBrowserLiveOptions;
  inFlightSeq: number | null;
  pendingFrame: BrowserLiveFrame | null;
  onDestroyed: () => void;
}

interface TabStreamSession {
  tabId: string;
  target: BrowserLiveTabTarget;
  subscribers: Map<number, StreamSubscriber>;
  seq: number;
  cdpActive: boolean;
  effectiveOptions: ResolvedBrowserLiveOptions | null;
  unackedCdpSessionId: number | null;
  lastAckedCdpSessionId: number;
  lastFrameViewport?: { width: number; height: number };
  offReady: (() => void) | null;
  onMessage: ((event: unknown, method: string, params: unknown) => void) | null;
  onDetach: ((event: unknown, reason: string) => void) | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function detachDestroyedListener(sender: BrowserLiveSender, listener: () => void): void {
  if (typeof sender.removeListener === 'function') {
    sender.removeListener('destroyed', listener);
  } else if (typeof sender.off === 'function') {
    sender.off('destroyed', listener);
  }
}

function mergeSubscriberOptions(
  subscribers: Iterable<StreamSubscriber>
): ResolvedBrowserLiveOptions {
  let quality = 10;
  let maxWidth = 160;
  let maxHeight = 160;
  let everyNthFrame = 10;
  let count = 0;
  for (const sub of subscribers) {
    count += 1;
    quality = Math.max(quality, sub.options.quality);
    maxWidth = Math.max(maxWidth, sub.options.maxWidth);
    maxHeight = Math.max(maxHeight, sub.options.maxHeight);
    everyNthFrame = Math.min(everyNthFrame, sub.options.everyNthFrame);
  }
  return count === 0
    ? resolveBrowserLiveOptions()
    : { quality, maxWidth, maxHeight, everyNthFrame };
}

function sameOptions(a: ResolvedBrowserLiveOptions | null, b: ResolvedBrowserLiveOptions): boolean {
  return (
    a !== null &&
    a.quality === b.quality &&
    a.maxWidth === b.maxWidth &&
    a.maxHeight === b.maxHeight &&
    a.everyNthFrame === b.everyNthFrame
  );
}

/**
 * 桌面内嵌浏览器实时截屏流生产者：
 * - 复用 Electron `webContents.debugger` 的 CDP `Page.startScreencast` / `Page.screencastFrameAck`
 * - 按订阅者引用计数启停，最后一名订阅者断开/标签关闭/DevTools 打开时立刻停流清监听
 * - 单槽最新帧覆盖（latest-frame-wins）背压，不积压队列
 */
export class BrowserScreencastService {
  private readonly sessions = new Map<string, TabStreamSession>();
  private readonly cleanups: Array<() => void> = [];

  constructor(private readonly host: BrowserLiveHostAdapter) {
    this.cleanups.push(
      host.onDevToolsChanged((tabId, open) => {
        if (!open) return;
        const session = this.sessions.get(tabId);
        if (session) this.stopSession(session, 'devtools-open', DEVTOOLS_BUSY_ERROR);
      }),
      host.onTabDestroyed((tabId) => {
        const session = this.sessions.get(tabId);
        if (session) this.stopSession(session, 'tab-closed');
      }),
      host.onStateChanged((tabId, state) => {
        const session = this.sessions.get(tabId);
        if (!session) return;
        this.broadcastStatus(session, { tabId, kind: 'state', state });
      })
    );
  }

  activeTabCount(): number {
    return this.sessions.size;
  }

  subscriberCount(tabId: string): number {
    return this.sessions.get(tabId)?.subscribers.size ?? 0;
  }

  listTabs(conversationId?: string): BrowserLiveTabSummary[] {
    return this.host.listLiveTabs(conversationId);
  }

  async subscribe(
    sender: BrowserLiveSender,
    request: BrowserLiveSubscribeRequest
  ): Promise<BrowserLiveSubscribeResult> {
    if (sender.isDestroyed()) {
      return { ok: false, code: 'invalid-request', error: 'Subscriber is no longer available.' };
    }
    const target = await this.host.ensureLiveTab(request.tabId, request.conversationId);
    if (!target || target.isDestroyed()) {
      return { ok: false, code: 'tab-not-found', error: 'Browser tab is not open.' };
    }
    try {
      assertDevtoolsIdle(target.isDevToolsOpen());
    } catch (error) {
      return {
        ok: false,
        code: 'devtools-open',
        error: error instanceof Error ? error.message : DEVTOOLS_BUSY_ERROR,
      };
    }

    const options = resolveBrowserLiveOptions(request.options);
    let session = this.sessions.get(target.tabId);
    const created = !session;
    if (!session) {
      session = {
        tabId: target.tabId,
        target,
        subscribers: new Map(),
        seq: 0,
        cdpActive: false,
        effectiveOptions: null,
        unackedCdpSessionId: null,
        lastAckedCdpSessionId: 0,
        offReady: null,
        onMessage: null,
        onDetach: null,
      };
      this.sessions.set(target.tabId, session);
    }

    const existingSub = session.subscribers.get(sender.id);
    if (existingSub) {
      detachDestroyedListener(existingSub.sender, existingSub.onDestroyed);
    }

    const onDestroyed = () => {
      this.unsubscribe(target.tabId, sender.id);
    };
    sender.once('destroyed', onDestroyed);
    session.subscribers.set(sender.id, {
      sender,
      options,
      inFlightSeq: null,
      pendingFrame: null,
      onDestroyed,
    });

    this.host.setLiveStreamActive(target.tabId, true);

    if (!target.isReady()) {
      if (!session.offReady) {
        const currentSession = session;
        currentSession.offReady = target.onReady(() => {
          currentSession.offReady?.();
          currentSession.offReady = null;
          if (
            this.sessions.get(target.tabId) === currentSession &&
            currentSession.subscribers.size > 0
          ) {
            void this.ensureCdpStarted(currentSession);
          }
        });
      }
      return { ok: true, tabId: target.tabId, state: target.getSummary() };
    }

    const startError = await this.ensureCdpStarted(session);
    if (startError) {
      if (created || session.subscribers.size <= 1) {
        this.stopSession(session, 'detached', undefined, false);
      } else {
        this.removeSubscriber(session, sender.id);
      }
      return startError;
    }

    return { ok: true, tabId: target.tabId, state: target.getSummary() };
  }

  unsubscribe(tabId: string, senderId: number): void {
    const session = this.sessions.get(tabId);
    if (!session) return;
    this.removeSubscriber(session, senderId);
    if (session.subscribers.size === 0) {
      this.stopSession(session, 'unsubscribed', undefined, false);
      return;
    }
    this.maybeAckUnblockedCdp(session);
    if (session.cdpActive) {
      const merged = mergeSubscriberOptions(session.subscribers.values());
      if (!sameOptions(session.effectiveOptions, merged)) {
        void this.ensureCdpStarted(session);
      }
    }
  }

  ack(tabId: string, senderId: number, seq: number, cdpSessionId?: number): void {
    const session = this.sessions.get(tabId);
    if (!session) return;
    const sub = session.subscribers.get(senderId);
    if (!sub) return;
    if (sub.inFlightSeq !== null && seq >= sub.inFlightSeq) {
      sub.inFlightSeq = null;
    }

    const ackId = cdpSessionId ?? session.unackedCdpSessionId;
    if (ackId !== null && ackId > session.lastAckedCdpSessionId) {
      this.sendCdpFrameAck(session, ackId);
    }

    if (
      sub.inFlightSeq === null &&
      sub.pendingFrame !== null &&
      !sub.sender.isDestroyed() &&
      sub.sender.online !== false
    ) {
      const next = sub.pendingFrame;
      sub.pendingFrame = null;
      this.deliverFrame(sub, next);
    }
  }

  async input(request: BrowserLiveInputRequest): Promise<BrowserLiveInputResult> {
    const session = this.sessions.get(request.tabId);
    return this.host.dispatchLiveInput(
      request.tabId,
      request.conversationId,
      request.action,
      session?.lastFrameViewport
    );
  }

  dispose(): void {
    for (const session of [...this.sessions.values()]) {
      this.stopSession(session, 'unsubscribed', undefined, false);
    }
    for (const off of this.cleanups) off();
    this.cleanups.length = 0;
  }

  private removeSubscriber(session: TabStreamSession, senderId: number): void {
    const sub = session.subscribers.get(senderId);
    if (!sub) return;
    detachDestroyedListener(sub.sender, sub.onDestroyed);
    session.subscribers.delete(senderId);
  }

  private async ensureCdpStarted(
    session: TabStreamSession
  ): Promise<Extract<BrowserLiveSubscribeResult, { ok: false }> | null> {
    const { target } = session;
    if (target.isDestroyed()) {
      return { ok: false, code: 'tab-not-found', error: 'Browser tab is closed.' };
    }
    if (target.isDevToolsOpen()) {
      return { ok: false, code: 'devtools-open', error: DEVTOOLS_BUSY_ERROR };
    }

    const desired = mergeSubscriberOptions(session.subscribers.values());
    if (session.cdpActive && sameOptions(session.effectiveOptions, desired)) {
      return null;
    }

    const dbg = target.debugger;
    if (!dbg.isAttached()) {
      try {
        dbg.attach('1.3');
      } catch (error) {
        return {
          ok: false,
          code: 'attach-failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    if (!session.onMessage) {
      session.onMessage = (_event, method, params) => {
        if (method !== 'Page.screencastFrame') return;
        this.handleScreencastFrame(session, params);
      };
      dbg.on('message', session.onMessage);
    }

    if (!session.onDetach) {
      session.onDetach = (_event, reason) => {
        if (this.sessions.get(session.tabId) !== session) return;
        const stopReason: BrowserLiveStopReason = target.isDevToolsOpen()
          ? 'devtools-open'
          : 'detached';
        this.stopSession(
          session,
          stopReason,
          stopReason === 'devtools-open' ? DEVTOOLS_BUSY_ERROR : reason || 'Debugger detached.'
        );
      };
      dbg.on('detach', session.onDetach);
    }

    try {
      await dbg.sendCommand('Page.startScreencast', {
        format: 'jpeg',
        quality: desired.quality,
        maxWidth: desired.maxWidth,
        maxHeight: desired.maxHeight,
        everyNthFrame: desired.everyNthFrame,
      });
      session.cdpActive = true;
      session.effectiveOptions = desired;
      return null;
    } catch (error) {
      return {
        ok: false,
        code: 'attach-failed',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private handleScreencastFrame(session: TabStreamSession, params: unknown): void {
    if (this.sessions.get(session.tabId) !== session) return;
    if (!isRecord(params)) return;
    const data = params.data;
    const cdpSessionId = params.sessionId;
    if (typeof data !== 'string' || typeof cdpSessionId !== 'number') return;

    const meta = isRecord(params.metadata) ? params.metadata : null;
    const fallbackViewport = session.target.getViewportSize();
    const width =
      meta && typeof meta.deviceWidth === 'number' && meta.deviceWidth > 0
        ? Math.round(meta.deviceWidth)
        : fallbackViewport.width;
    const height =
      meta && typeof meta.deviceHeight === 'number' && meta.deviceHeight > 0
        ? Math.round(meta.deviceHeight)
        : fallbackViewport.height;
    session.lastFrameViewport = { width, height };

    const summary = session.target.getSummary();
    const frame: BrowserLiveFrame = {
      tabId: session.tabId,
      seq: ++session.seq,
      sessionId: cdpSessionId,
      width,
      height,
      mime: 'image/jpeg',
      dataBase64: data,
      url: summary.url,
      title: summary.title,
      loading: summary.loading,
      canGoBack: summary.canGoBack,
      canGoForward: summary.canGoForward,
      locked: summary.locked,
      claimedBy: summary.claimedBy,
      timestamp: Date.now(),
    };

    session.unackedCdpSessionId = cdpSessionId;

    for (const [senderId, sub] of [...session.subscribers.entries()]) {
      if (sub.sender.isDestroyed()) {
        this.removeSubscriber(session, senderId);
        continue;
      }
      if (sub.sender.online === false) {
        // 断线挂起中的远端不推帧，避免塞满重连保留窗口；仅保留最新一帧槽位
        sub.pendingFrame = frame;
        continue;
      }
      if (sub.inFlightSeq === null) {
        this.deliverFrame(sub, frame);
      } else {
        // 背压：仅保留最新帧，丢弃旧未发帧
        sub.pendingFrame = frame;
      }
    }

    if (session.subscribers.size === 0) {
      this.stopSession(session, 'unsubscribed', undefined, false);
    }
  }

  private deliverFrame(sub: StreamSubscriber, frame: BrowserLiveFrame): void {
    if (sub.sender.isDestroyed()) return;
    sub.inFlightSeq = frame.seq;
    sub.sender.send(IPC_CHANNELS.BROWSER_LIVE_FRAME, frame);
  }

  private sendCdpFrameAck(session: TabStreamSession, sessionId: number): void {
    session.lastAckedCdpSessionId = Math.max(session.lastAckedCdpSessionId, sessionId);
    if (session.unackedCdpSessionId !== null && sessionId >= session.unackedCdpSessionId) {
      session.unackedCdpSessionId = null;
    }
    if (session.target.isDestroyed()) return;
    const dbg = session.target.debugger;
    if (!dbg.isAttached()) return;
    void dbg.sendCommand('Page.screencastFrameAck', { sessionId }).catch(() => {});
  }

  private maybeAckUnblockedCdp(session: TabStreamSession): void {
    if (session.unackedCdpSessionId === null) return;
    for (const sub of session.subscribers.values()) {
      if (sub.inFlightSeq !== null) return;
    }
    this.sendCdpFrameAck(session, session.unackedCdpSessionId);
  }

  private broadcastStatus(session: TabStreamSession, event: BrowserLiveStatusEvent): void {
    for (const [senderId, sub] of [...session.subscribers.entries()]) {
      if (sub.sender.isDestroyed()) {
        this.removeSubscriber(session, senderId);
        continue;
      }
      if (sub.sender.online === false) continue;
      sub.sender.send(IPC_CHANNELS.BROWSER_LIVE_STATUS, event);
    }
  }

  private stopSession(
    session: TabStreamSession,
    reason: BrowserLiveStopReason,
    error?: string,
    notify = true
  ): void {
    if (this.sessions.get(session.tabId) !== session) return;
    this.sessions.delete(session.tabId);

    session.offReady?.();
    session.offReady = null;

    const dbg = session.target.debugger;
    if (session.onMessage) {
      dbg.removeListener('message', session.onMessage);
      session.onMessage = null;
    }
    if (session.onDetach) {
      dbg.removeListener('detach', session.onDetach);
      session.onDetach = null;
    }
    if (session.cdpActive && !session.target.isDestroyed() && dbg.isAttached()) {
      void dbg.sendCommand('Page.stopScreencast', {}).catch(() => {});
    }
    session.cdpActive = false;
    session.effectiveOptions = null;

    const status: BrowserLiveStatusEvent = {
      tabId: session.tabId,
      kind: 'stopped',
      reason,
      ...(error ? { error } : {}),
    };
    for (const [senderId, sub] of [...session.subscribers.entries()]) {
      if (notify && !sub.sender.isDestroyed() && sub.sender.online !== false) {
        sub.sender.send(IPC_CHANNELS.BROWSER_LIVE_STATUS, status);
      }
      this.removeSubscriber(session, senderId);
    }

    this.host.setLiveStreamActive(session.tabId, false);
  }
}
