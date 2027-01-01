import { Check, Copy, MessageCircleQuestion, Quote } from 'lucide-react';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { addToast } from '@/components/ui/toast';
import { useIsMobile } from '@/hooks/useViewport';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';
import { insertComposerQuote } from './composerMentionBridge';
import type { QuoteSegment } from './mentionComposer';
import {
  buildQuoteSegment,
  encodeQuoteHtml,
  formatQuoteMarkdown,
  type QuoteAnchorRect,
  quoteButtonPosition,
  selectionQuoteText,
  selectionRowKey,
} from './quoteSelection';

const BASE_BUTTON_SIZE = { width: 184, height: 28 };
const SIDE_QUESTION_BUTTON_SIZE = { width: 292, height: 28 };
const COPIED_FEEDBACK_MS = 1200;
const TOUCH_RELEASE_GRACE_MS = 400;

function execCommandCopyPreservingSelection(text: string): boolean {
  if (typeof document.execCommand !== 'function') return false;
  const selection = window.getSelection();
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      if (typeof range.cloneRange === 'function') savedRanges.push(range.cloneRange());
    }
  }
  let area: HTMLTextAreaElement | null = null;
  try {
    area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area?.remove();
    if (selection && savedRanges.length > 0) {
      selection.removeAllRanges();
      for (const range of savedRanges) selection.addRange(range);
    }
  }
}

function writePlainClipboard(text: string): Promise<boolean> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!clipboard?.writeText) return Promise.resolve(execCommandCopyPreservingSelection(text));
  try {
    return Promise.resolve(clipboard.writeText(text)).then(
      () => true,
      () => execCommandCopyPreservingSelection(text)
    );
  } catch {
    return Promise.resolve(execCommandCopyPreservingSelection(text));
  }
}

async function writeQuotedClipboard(quote: QuoteSegment): Promise<boolean> {
  const text = formatQuoteMarkdown(quote.text);
  const html = encodeQuoteHtml(quote);
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (clipboard?.write && typeof ClipboardItem !== 'undefined') {
    try {
      await clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([text], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ]);
      return true;
    } catch {
      // 双格式写入失败时退回只写 text/plain 的 Markdown 引用块
    }
  }
  return writePlainClipboard(text);
}

/** 视口内的消息操作行 / 模型抬头：按钮不能压在它们上面 */
function visibleObstacles(container: HTMLElement, viewportHeight: number): QuoteAnchorRect[] {
  const rects: QuoteAnchorRect[] = [];
  for (const element of container.querySelectorAll('[data-quote-skip]')) {
    const r = element.getBoundingClientRect();
    if (r.height > 0 && r.bottom > 0 && r.top < viewportHeight) rects.push(r);
  }
  return rects;
}

/** 时间线里选中文字时浮出的「引用 / 复制引用 / 侧边提问」按钮 */
export function QuoteSelectionButton({
  containerRef,
  conversationId,
  canSideQuestion = false,
}: {
  containerRef: RefObject<HTMLElement | null>;
  conversationId?: string;
  canSideQuestion?: boolean;
}) {
  const { t } = useI18n();
  const enabled = useSettingsStore((s) => s.quoteSelectionButton);
  const mobile = useIsMobile();
  const [anchor, setAnchor] = useState<{
    key: string;
    text: string;
    rect: QuoteAnchorRect;
    top: number;
    left: number;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const releaseHoldTimerRef = useRef<number | null>(null);
  const holdSelectionRef = useRef(false);
  const mountedRef = useRef(true);
  const updateRef = useRef<() => void>(() => {});
  const lastSelectionKeyRef = useRef<string | null>(null);
  const sideQuestionParentId = canSideQuestion && conversationId ? conversationId : undefined;
  const buttonSize = sideQuestionParentId ? SIDE_QUESTION_BUTTON_SIZE : BASE_BUTTON_SIZE;

  useEffect(() => {
    if (!enabled) {
      setAnchor(null);
      return;
    }
    const update = () => {
      if (holdSelectionRef.current) return;
      const container = containerRef.current;
      const selection = window.getSelection();
      const text = container ? selectionQuoteText(selection, container) : null;
      if (!text || !selection || !container) {
        lastSelectionKeyRef.current = null;
        setAnchor(null);
        return;
      }
      const selectionKey = `${selectionRowKey(selection, container) ?? ''}:${text}`;
      if (lastSelectionKeyRef.current !== selectionKey) {
        lastSelectionKeyRef.current = selectionKey;
        setCopiedKey(null);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
      }
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const obstacles = visibleObstacles(container, viewport.height);
      setAnchor({
        key: selectionKey,
        text,
        rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        ...quoteButtonPosition(rect, viewport, buttonSize, mobile, obstacles),
      });
    };
    updateRef.current = update;
    const container = containerRef.current;
    const observer =
      container && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (observer && container) observer.observe(container);
    document.addEventListener('selectionchange', update);
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
      updateRef.current = () => {};
    };
  }, [enabled, mobile, containerRef, buttonSize]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (releaseHoldTimerRef.current !== null) {
        window.clearTimeout(releaseHoldTimerRef.current);
      }
    };
  }, []);

  const anchorKey = anchor?.key ?? null;
  const copied = anchorKey !== null && copiedKey === anchorKey;

  // biome-ignore lint/correctness/useExhaustiveDependencies: copied 与 sideQuestionParentId 会改变工具栏真实宽度，需重测定位
  useLayoutEffect(() => {
    if (!enabled || !anchor) return;
    const bar = toolbarRef.current;
    if (!bar) return;
    const measured = bar.getBoundingClientRect();
    if (!(measured.width > 0 && measured.height > 0)) return;
    const container = containerRef.current;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const obstacles = container ? visibleObstacles(container, viewport.height) : [];
    const next = quoteButtonPosition(
      anchor.rect,
      viewport,
      { width: Math.ceil(measured.width), height: Math.ceil(measured.height) },
      mobile,
      obstacles
    );
    if (Math.abs(next.top - anchor.top) < 0.5 && Math.abs(next.left - anchor.left) < 0.5) return;
    setAnchor((current) => (current ? { ...current, ...next } : current));
  }, [enabled, anchor, copied, sideQuestionParentId, mobile, containerRef]);

  if (!enabled || !anchor || !anchorKey) return null;

  const holdSelection = () => {
    holdSelectionRef.current = true;
    if (releaseHoldTimerRef.current !== null) {
      window.clearTimeout(releaseHoldTimerRef.current);
      releaseHoldTimerRef.current = null;
    }
  };
  const releaseSelectionHold = (delayMs: number) => {
    if (releaseHoldTimerRef.current !== null) {
      window.clearTimeout(releaseHoldTimerRef.current);
    }
    releaseHoldTimerRef.current = window.setTimeout(() => {
      releaseHoldTimerRef.current = null;
      holdSelectionRef.current = false;
      updateRef.current();
    }, delayMs);
  };
  const releaseHoldNow = () => {
    holdSelectionRef.current = false;
    if (releaseHoldTimerRef.current !== null) {
      window.clearTimeout(releaseHoldTimerRef.current);
      releaseHoldTimerRef.current = null;
    }
  };
  const resetCopiedState = () => {
    lastSelectionKeyRef.current = null;
    setCopiedKey(null);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  const handleCopyQuote = () => {
    releaseHoldNow();
    const key = anchorKey;
    const quote = buildQuoteSegment(anchor.text);
    if (!quote) return;
    void writeQuotedClipboard(quote).then((ok) => {
      if (!mountedRef.current) return;
      if (!ok) {
        addToast({ type: 'error', title: t('Copy failed') });
        return;
      }
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey((current) => (current === key ? null : current));
      }, COPIED_FEEDBACK_MS);
    });
  };

  return createPortal(
    <div
      ref={toolbarRef}
      data-enso="quote-selection-toolbar"
      style={{ top: anchor.top, left: anchor.left }}
      className="fixed z-50 inline-flex h-7 max-w-[calc(100vw-16px)] items-center overflow-hidden rounded-full border bg-card text-xs text-foreground shadow-float"
      // 按下时不能抢走选区，否则 click 时选区已经没了
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.pointerType !== 'mouse') holdSelection();
      }}
      onPointerUp={(event) => {
        if (event.pointerType !== 'mouse') releaseSelectionHold(TOUCH_RELEASE_GRACE_MS);
      }}
      onPointerCancel={(event) => {
        if (event.pointerType !== 'mouse') releaseSelectionHold(0);
      }}
    >
      <button
        type="button"
        data-enso="quote-selection"
        title={t('Quote into the input box')}
        onClick={() => {
          releaseHoldNow();
          const quote = buildQuoteSegment(anchor.text);
          if (!quote || !insertComposerQuote(quote, conversationId)) return;
          resetCopiedState();
          window.getSelection()?.removeAllRanges();
          setAnchor(null);
        }}
        className="inline-flex h-full min-w-0 items-center justify-center gap-1 whitespace-nowrap px-2.5 transition-colors hover:bg-muted"
      >
        <Quote className="h-3 w-3 shrink-0" />
        <span className="truncate">{t('Quote')}</span>
      </button>
      <button
        type="button"
        data-enso="copy-quote-selection"
        data-copied={copied ? 'true' : undefined}
        title={t('Copy quote')}
        onClick={handleCopyQuote}
        className="inline-flex h-full min-w-0 items-center justify-center gap-1 whitespace-nowrap border-l border-border/60 px-2.5 transition-colors hover:bg-muted"
      >
        {copied ? <Check className="h-3 w-3 shrink-0" /> : <Copy className="h-3 w-3 shrink-0" />}
        <span className="truncate">{copied ? t('Copied') : t('Copy quote')}</span>
      </button>
      {sideQuestionParentId && (
        <button
          type="button"
          data-enso="side-question-selection"
          title={t('Ask a side question about the selected text')}
          onClick={() => {
            releaseHoldNow();
            const quote = buildQuoteSegment(anchor.text);
            if (!quote || !sideQuestionParentId) return;
            resetCopiedState();
            void Promise.all([import('@/stores/sessions'), import('@/lib/sidePanelDock')]).then(
              ([{ useSessionsStore }, { openSideQuestionTab }]) => {
                useSessionsStore.getState().enqueueSideQuestionQuote(sideQuestionParentId, quote);
                openSideQuestionTab(sideQuestionParentId);
              }
            );
            window.getSelection()?.removeAllRanges();
            setAnchor(null);
          }}
          className="inline-flex h-full min-w-0 items-center justify-center gap-1 whitespace-nowrap border-l border-border/60 px-2.5 transition-colors hover:bg-muted"
        >
          <MessageCircleQuestion className="h-3 w-3 shrink-0" />
          <span className="truncate">{t('Side Question')}</span>
        </button>
      )}
    </div>,
    document.body
  );
}
