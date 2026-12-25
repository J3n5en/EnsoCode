import {
  type BrowserLiveFrame,
  type BrowserLiveInputAction,
  type BrowserLiveStatusEvent,
  type BrowserLiveTabSummary,
  clientPointToNormalized,
} from '@shared/browser/liveStream';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Globe,
  Hand,
  Keyboard,
  Layers,
  Loader2,
  RefreshCw,
  RotateCw,
  Send,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { resolveSidePanelDockConversationId } from '@/lib/sidePanelDockId';
import { cn } from '@/lib/utils';
import { useWorkbenchCovered } from '@/stores/appView';
import { useSessionsStore } from '@/stores/sessions';
import { useSidePanelShown } from '@/stores/sidePanel';
import type { BrowserSurface } from './BrowserView';
import { usePanelVisibility } from './panelVisibility';

export interface BrowserLiveViewProps {
  conversationId: string;
  panelApi: BrowserSurface;
  active?: boolean;
}

export interface DecodedFrameImage {
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D) => void;
  close: () => void;
}

export type FrameDecodeFn = (frame: BrowserLiveFrame) => Promise<DecodedFrameImage>;

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function defaultDecodeFrame(frame: BrowserLiveFrame): Promise<DecodedFrameImage> {
  if (typeof createImageBitmap === 'function' && typeof Blob !== 'undefined') {
    const blob = new Blob([base64ToBytes(frame.dataBase64)], { type: frame.mime });
    const bitmap = await createImageBitmap(blob);
    return {
      width: bitmap.width || frame.width,
      height: bitmap.height || frame.height,
      draw: (ctx) => ctx.drawImage(bitmap, 0, 0),
      close: () => bitmap.close(),
    };
  }
  const img = new Image();
  img.src = `data:${frame.mime};base64,${frame.dataBase64}`;
  if (typeof img.decode === 'function') {
    await img.decode();
  } else {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode live browser frame'));
    });
  }
  return {
    width: img.naturalWidth || frame.width,
    height: img.naturalHeight || frame.height,
    draw: (ctx) => ctx.drawImage(img, 0, 0),
    close: () => {},
  };
}

/**
 * 单槽最新帧解码器：正在解码时新帧直接覆盖待解码槽位，丢弃中间旧帧，
 * 避免慢速移动网络或解码抖动导致画面延迟堆积。
 */
export class LatestFrameDecoder {
  private decoding = false;
  private pending: BrowserLiveFrame | null = null;
  private disposed = false;

  constructor(
    private readonly decode: FrameDecodeFn,
    private readonly onPaint: (frame: BrowserLiveFrame, image: DecodedFrameImage) => void,
    private readonly onDone: (frame: BrowserLiveFrame) => void
  ) {}

  push(frame: BrowserLiveFrame): void {
    if (this.disposed) return;
    if (this.decoding) {
      this.pending = frame;
      return;
    }
    void this.run(frame);
  }

  dispose(): void {
    this.disposed = true;
    this.pending = null;
  }

  private async run(initial: BrowserLiveFrame): Promise<void> {
    this.decoding = true;
    let current: BrowserLiveFrame | null = initial;
    while (current && !this.disposed) {
      const frame = current;
      current = null;
      let decoded: DecodedFrameImage | null = null;
      try {
        decoded = await this.decode(frame);
        if (!this.disposed) {
          this.onPaint(frame, decoded);
        }
      } catch {
        // 单帧解码失败不中断流；继续确认并消费下一帧
      } finally {
        decoded?.close();
        if (!this.disposed) {
          this.onDone(frame);
        }
      }
      if (!this.disposed && this.pending) {
        current = this.pending;
        this.pending = null;
      }
    }
    this.decoding = false;
  }
}

const DRAG_THRESHOLD_PX = 8;
const DOUBLE_TAP_WINDOW_MS = 300;
const DOUBLE_TAP_MAX_DIST_PX = 24;
const SCROLL_FLUSH_INTERVAL_MS = 45;

const QUICK_KEYS: ReadonlyArray<{ label: string; key: string }> = [
  { label: 'Enter', key: 'Enter' },
  { label: 'Tab', key: 'Tab' },
  { label: 'Esc', key: 'Escape' },
  { label: '⌫', key: 'Backspace' },
  { label: '↑', key: 'ArrowUp' },
  { label: '↓', key: 'ArrowDown' },
];

const EMPTY_SUMMARY = (tabId: string, conversationId: string): BrowserLiveTabSummary => ({
  tabId,
  conversationId,
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  locked: false,
  devtoolsOpen: false,
  claimedBy: null,
  active: true,
});

/** 同一 renderer 里多个面板共享一个 sender。按 tab 引用计数，最后一个离开才退订。 */
const liveTabSubscribers = new Map<string, number>();

function acquireLiveTab(tabId: string): boolean {
  const next = (liveTabSubscribers.get(tabId) ?? 0) + 1;
  liveTabSubscribers.set(tabId, next);
  return next === 1;
}

function releaseLiveTab(tabId: string): boolean {
  const current = liveTabSubscribers.get(tabId) ?? 0;
  if (current <= 1) {
    liveTabSubscribers.delete(tabId);
    return current === 1;
  }
  liveTabSubscribers.set(tabId, current - 1);
  return false;
}

function liveHostErrorText(error: unknown, t: (key: string) => string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("No handler registered for 'browser:live-")) {
    return t('The built-in browser is not available in full view. Check it on the computer.');
  }
  return message;
}

function isRemoteOffline(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message === 'remote-offline';
}

export function BrowserLiveView({ conversationId, panelApi, active }: BrowserLiveViewProps) {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const dockConversationId = useSessionsStore((s) =>
    resolveSidePanelDockConversationId(s.conversations, conversationId)
  );
  const sidebarOpen = useSidePanelShown(dockConversationId);
  const isActiveConversation = useSessionsStore((s) => s.activeId === dockConversationId);
  const workbenchCovered = useWorkbenchCovered();
  const hostVisible = (active ?? (sidebarOpen && isActiveConversation)) && !workbenchCovered;
  const panelVisible = usePanelVisibility().visible;

  const [activeTabId, setActiveTabId] = useState(panelApi.id);
  const [summary, setSummary] = useState<BrowserLiveTabSummary>(() =>
    EMPTY_SUMMARY(panelApi.id, conversationId)
  );
  const [tabs, setTabs] = useState<BrowserLiveTabSummary[]>([]);
  const [tabsOpen, setTabsOpen] = useState(false);
  const [address, setAddress] = useState('');
  const [editing, setEditing] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [textDraft, setTextDraft] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [docVisible, setDocVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState === 'visible'
  );

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const frameSizeRef = useRef<{ width: number; height: number }>({ width: 1280, height: 800 });
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    pendingDx: number;
    pendingDy: number;
    lastFlushAt: number;
  } | null>(null);

  useEffect(() => {
    setActiveTabId(panelApi.id);
  }, [panelApi.id]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => setDocVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    if (!editing) setAddress(summary.url);
  }, [summary.url, editing]);

  useEffect(() => {
    const title = summary.title.trim() || tRef.current('Browser');
    panelApi.setTitle(title);
  }, [panelApi, summary.title]);

  const sendInput = useCallback(
    async (action: BrowserLiveInputAction) => {
      setInputError(null);
      try {
        const res = await window.electronAPI.browser.live.input({
          tabId: activeTabId,
          conversationId,
          action,
        });
        if (!res.ok) {
          if (!isRemoteOffline(res.error)) setInputError(res.error);
        } else if (res.state) {
          setSummary(res.state);
        }
        return res;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!isRemoteOffline(message)) setInputError(message);
        return { ok: false as const, error: message };
      }
    },
    [activeTabId, conversationId]
  );

  const refreshTabs = useCallback(async () => {
    try {
      const list = await window.electronAPI.browser.live.listTabs();
      setTabs(list);
    } catch {
      setTabs([]);
    }
  }, []);

  const shouldStream = hostVisible && panelVisible && docVisible;

  useEffect(() => {
    if (!shouldStream || retryToken < 0) return;
    const ownSubscription = acquireLiveTab(activeTabId);
    let disposed = false;
    setConnecting(true);
    setStreamError(null);
    setHasFrame(false);

    const decoder = new LatestFrameDecoder(
      defaultDecodeFrame,
      (frame, image) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        if (canvas.width !== image.width || canvas.height !== image.height) {
          canvas.width = image.width;
          canvas.height = image.height;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          image.draw(ctx);
        }
        frameSizeRef.current = {
          width: frame.width || image.width,
          height: frame.height || image.height,
        };
        setHasFrame(true);
        setConnecting(false);
        setStreamError(null);
        setSummary((prev) => ({
          ...prev,
          tabId: frame.tabId,
          url: frame.url,
          title: frame.title,
          loading: frame.loading,
          canGoBack: frame.canGoBack,
          canGoForward: frame.canGoForward,
          locked: frame.locked,
          claimedBy: frame.claimedBy,
          tookOver: frame.tookOver === true,
        }));
      },
      (frame) => {
        window.electronAPI.browser.live.ack({
          tabId: frame.tabId,
          seq: frame.seq,
          sessionId: frame.sessionId,
        });
      }
    );

    const offFrame = window.electronAPI.browser.live.onFrame((frame) => {
      if (frame.tabId !== activeTabId) return;
      decoder.push(frame);
    });

    const offStatus = window.electronAPI.browser.live.onStatus((event: BrowserLiveStatusEvent) => {
      if (event.tabId !== activeTabId) return;
      if (event.kind === 'state') {
        setSummary(event.state);
        return;
      }
      if (event.kind === 'stopped') {
        setConnecting(false);
        if (event.reason === 'devtools-open') {
          setStreamError(
            tRef.current('DevTools is open on host. Close DevTools to resume live view.')
          );
        } else if (event.reason === 'tab-closed') {
          setStreamError(tRef.current('Browser tab was closed on host.'));
        } else if (event.reason === 'detached') {
          setStreamError(event.error ?? tRef.current('Live stream stopped'));
        }
      }
    });

    // 用户按重试时即便另有面板占着计数也要重新订阅：流已经停了
    if (ownSubscription || retryToken > 0) {
      void window.electronAPI.browser.live
        .subscribe({
          tabId: activeTabId,
          conversationId,
          options: { quality: 68, maxWidth: 1280, maxHeight: 900, everyNthFrame: 1 },
        })
        .then((res) => {
          if (disposed) return;
          if (!res.ok) {
            setConnecting(false);
            setStreamError(
              res.code === 'devtools-open'
                ? tRef.current('DevTools is open on host. Close DevTools to resume live view.')
                : liveHostErrorText(res.error, tRef.current)
            );
            return;
          }
          setSummary(res.state);
          setConnecting(false);
          void refreshTabs();
        })
        .catch((error: unknown) => {
          if (disposed) return;
          setConnecting(false);
          setStreamError(liveHostErrorText(error, tRef.current));
        });
    } else {
      setConnecting(false);
      void refreshTabs();
    }

    return () => {
      disposed = true;
      decoder.dispose();
      offFrame();
      offStatus();
      if (releaseLiveTab(activeTabId)) {
        void window.electronAPI.browser.live.unsubscribe(activeTabId).catch(() => {});
      }
    };
  }, [activeTabId, conversationId, shouldStream, retryToken, refreshTabs]);

  const mapPointer = useCallback((clientX: number, clientY: number) => {
    const targetEl = canvasRef.current ?? stageRef.current;
    if (!targetEl) return null;
    const rect = targetEl.getBoundingClientRect();
    const { width, height } = frameSizeRef.current;
    return clientPointToNormalized(clientX, clientY, rect, width, height);
  }, []);

  const flushScroll = useCallback(
    (clientX: number, clientY: number, force = false) => {
      const drag = dragRef.current;
      if (!drag) return;
      const now = Date.now();
      if (!force && now - drag.lastFlushAt < SCROLL_FLUSH_INTERVAL_MS) return;
      if (Math.abs(drag.pendingDx) < 1 && Math.abs(drag.pendingDy) < 1) return;
      const point = mapPointer(clientX, clientY);
      const dx = drag.pendingDx;
      const dy = drag.pendingDy;
      drag.pendingDx = 0;
      drag.pendingDy = 0;
      drag.lastFlushAt = now;
      if (!point) return;
      void sendInput({ kind: 'scroll', fx: point.fx, fy: point.fy, dx, dy });
    },
    [mapPointer, sendInput]
  );

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (summary.locked || event.button > 0) return;
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
      pendingDx: 0,
      pendingDy: 0,
      lastFlushAt: 0,
    };
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const totalDist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    if (!drag.moved && totalDist >= DRAG_THRESHOLD_PX) {
      drag.moved = true;
    }
    if (drag.moved) {
      // 自然触摸滚动：手指上滑 -> 页面向下滚（dy > 0）
      drag.pendingDx += drag.lastX - event.clientX;
      drag.pendingDy += drag.lastY - event.clientY;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      flushScroll(event.clientX, event.clientY);
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (drag.moved) {
      flushScroll(event.clientX, event.clientY, true);
      return;
    }
    const point = mapPointer(event.clientX, event.clientY);
    if (!point) return;
    const now = Date.now();
    const prev = lastTapRef.current;
    const isDouble =
      prev !== null &&
      now - prev.at <= DOUBLE_TAP_WINDOW_MS &&
      Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= DOUBLE_TAP_MAX_DIST_PX;
    lastTapRef.current = isDouble ? null : { at: now, x: event.clientX, y: event.clientY };
    void sendInput({ kind: isDouble ? 'doubleTap' : 'tap', fx: point.fx, fy: point.fy });
  };

  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (summary.locked) return;
    const point = mapPointer(event.clientX, event.clientY);
    if (!point) return;
    void sendInput({
      kind: 'scroll',
      fx: point.fx,
      fy: point.fy,
      dx: event.deltaX,
      dy: event.deltaY,
    });
  };

  const onStageKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (summary.locked) return;
    if (event.nativeEvent.isComposing) return;
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
    event.preventDefault();
    void sendInput({
      kind: 'key',
      key: event.key,
      modifiers: {
        ...(event.shiftKey ? { shift: true } : {}),
        ...(event.ctrlKey ? { ctrl: true } : {}),
        ...(event.altKey ? { alt: true } : {}),
        ...(event.metaKey ? { meta: true } : {}),
      },
    });
  };

  const submitAddress = async () => {
    setEditing(false);
    const target = address.trim();
    if (!target) return;
    const res = await sendInput({ kind: 'navigate', url: target });
    if (!res.ok && !isRemoteOffline(res.error)) setInputError(res.error || t('Navigation failed'));
  };

  const submitQuickText = async () => {
    const text = textDraft;
    if (!text) return;
    setTextDraft('');
    await sendInput({ kind: 'type', text });
  };

  const iconButton =
    'flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent';

  const hasRemoteControlBanner =
    summary.tookOver !== true && (summary.locked || summary.claimedBy !== null);
  const showsPage = summary.url.startsWith('http') || summary.url.startsWith('file:');

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-component="browser-live-view">
      <div className="relative flex min-h-[40px] shrink-0 items-center gap-1 border-b bg-background px-2 py-1">
        <button
          type="button"
          className={iconButton}
          disabled={summary.locked || !summary.canGoBack}
          onClick={() => void sendInput({ kind: 'back' })}
          aria-label={t('Back')}
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          className={iconButton}
          disabled={summary.locked || !summary.canGoForward}
          onClick={() => void sendInput({ kind: 'forward' })}
          aria-label={t('Forward')}
        >
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          className={iconButton}
          disabled={summary.locked}
          onClick={() => void sendInput({ kind: 'reload' })}
          aria-label={t('Reload')}
        >
          <RotateCw className={cn('h-3.5 w-3.5', summary.loading && 'animate-spin')} />
        </button>

        <form
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs focus-within:border-ring"
          onSubmit={(e) => {
            e.preventDefault();
            void submitAddress();
          }}
        >
          <Globe className="h-3 w-3 shrink-0 text-muted-foreground" />
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            onFocus={(e) => {
              setEditing(true);
              e.target.select();
            }}
            onBlur={() => setEditing(false)}
            placeholder={t('Enter a URL')}
            spellCheck={false}
            disabled={summary.locked}
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground disabled:opacity-60"
          />
        </form>

        <button
          type="button"
          className={cn(iconButton, tabsOpen && 'bg-muted text-foreground')}
          onClick={() => {
            const next = !tabsOpen;
            setTabsOpen(next);
            if (next) void refreshTabs();
          }}
          aria-label={t('Switch tab')}
          aria-expanded={tabsOpen}
        >
          <Layers className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          className={cn(iconButton, keyboardOpen && 'bg-muted text-foreground')}
          onClick={() => setKeyboardOpen((open) => !open)}
          aria-label={t('Keyboard input')}
          aria-pressed={keyboardOpen}
        >
          <Keyboard className="h-3.5 w-3.5" />
        </button>

        {tabsOpen && (
          <div
            role="menu"
            className="absolute top-full right-2 z-30 mt-1 max-h-64 w-64 overflow-y-auto rounded-md border bg-popover p-1 shadow-lg"
          >
            {tabs.length === 0 ? (
              <div className="px-2.5 py-2 text-xs text-muted-foreground">
                {t('No other open tabs')}
              </div>
            ) : (
              tabs.map((tab) => (
                <button
                  key={tab.tabId}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setTabsOpen(false);
                    setActiveTabId(tab.tabId);
                    setSummary(tab);
                  }}
                  className={cn(
                    'flex w-full flex-col gap-0.5 rounded px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-muted',
                    tab.tabId === activeTabId && 'bg-muted/80 font-medium'
                  )}
                >
                  <span className="truncate text-foreground">{tab.title || t('Browser')}</span>
                  <span className="truncate text-[10px] text-muted-foreground">
                    {tab.url || tab.tabId}
                  </span>
                </button>
              ))
            )}
          </div>
        )}
      </div>

      {hasRemoteControlBanner && (
        <div
          data-slot="browser-live-takeover-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <Hand className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {summary.claimedBy
                ? t('{{name}} is using this tab', { name: summary.claimedBy.name })
                : t('Enso is in control')}
            </span>
          </span>
          <button
            type="button"
            onClick={() => void sendInput({ kind: 'takeover' })}
            className="shrink-0 rounded-md border border-amber-500/30 bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-xs hover:bg-muted"
          >
            {t('Take control')}
          </button>
        </div>
      )}

      {inputError && (
        <div className="shrink-0 border-b bg-destructive/10 px-3 py-1 text-xs text-destructive">
          {inputError}
        </div>
      )}

      <div
        ref={stageRef}
        tabIndex={-1}
        role="application"
        aria-label={t('Live browser stream')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onWheel={onWheel}
        onKeyDown={onStageKeyDown}
        className="relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden bg-neutral-950/90 outline-none"
      >
        <canvas
          ref={canvasRef}
          className={cn('h-full w-full object-contain', !hasFrame && 'opacity-0')}
        />

        {streamError && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background/95 p-6 text-center">
            <AlertCircle className="h-6 w-6 text-destructive" />
            <p className="max-w-xs text-sm text-muted-foreground">{streamError}</p>
            <button
              type="button"
              onClick={() => setRetryToken((n) => n + 1)}
              className="flex items-center gap-1.5 rounded-md border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t('Retry')}
            </button>
          </div>
        )}

        {!streamError && !hasFrame && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background p-6 text-center text-sm text-muted-foreground">
            {connecting || summary.loading ? (
              <>
                <Loader2 className="h-5 w-5 animate-spin opacity-60" />
                <p>{t('Connecting live browser…')}</p>
              </>
            ) : !showsPage ? (
              <>
                <Globe className="h-6 w-6 opacity-40" />
                <p>{t('Enter a URL above, or let the agent open a page with browser_navigate.')}</p>
              </>
            ) : null}
          </div>
        )}

        {summary.locked && summary.tookOver !== true && !streamError && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/25">
            <button
              type="button"
              onClick={() => void sendInput({ kind: 'takeover' })}
              className="flex items-center gap-1.5 rounded-full border bg-background px-4 py-2 text-sm shadow-lg hover:bg-muted"
            >
              <Hand className="h-3.5 w-3.5" />
              {t('Take control')}
            </button>
          </div>
        )}
      </div>

      {keyboardOpen && (
        <div
          data-slot="browser-live-keyboard"
          className="flex shrink-0 flex-col gap-1.5 border-t bg-background p-2"
        >
          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              void submitQuickText();
            }}
          >
            <input
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              placeholder={t('Type text to send to page')}
              disabled={summary.locked}
              className="min-w-0 flex-1 rounded-md border bg-background px-2.5 py-1.5 text-xs outline-none focus:border-ring disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={summary.locked || !textDraft}
              aria-label={t('Send')}
              className="flex h-7 items-center gap-1 rounded-md border bg-muted px-2.5 text-xs font-medium text-foreground hover:bg-muted/80 disabled:opacity-40"
            >
              <Send className="h-3 w-3" />
              {t('Send')}
            </button>
          </form>
          <div className="flex flex-wrap items-center gap-1">
            {QUICK_KEYS.map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={summary.locked}
                onClick={() => void sendInput({ kind: 'key', key: item.key })}
                className="rounded border bg-muted/50 px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-40"
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
