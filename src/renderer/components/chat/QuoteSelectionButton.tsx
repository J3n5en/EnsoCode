import { Check, Copy, MessageCircleQuestion, Quote } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { addToast } from '@/components/ui/toast';
import { useIsMobile } from '@/hooks/useViewport';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';
import { insertComposerQuote } from './composerMentionBridge';
import {
  buildQuoteSegment,
  formatQuotedSelection,
  type QuoteAnchorRect,
  type QuoteSourceRole,
  quoteButtonPosition,
  selectionQuoteDetails,
} from './quoteSelection';

const BASE_BUTTON_SIZE = { width: 184, height: 28 };
const SIDE_QUESTION_BUTTON_SIZE = { width: 292, height: 28 };
const COPIED_FEEDBACK_MS = 1200;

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
  quoteSourceLabel,
}: {
  containerRef: RefObject<HTMLElement | null>;
  conversationId?: string;
  canSideQuestion?: boolean;
  quoteSourceLabel?: string;
}) {
  const { t } = useI18n();
  const enabled = useSettingsStore((s) => s.quoteSelectionButton);
  const mobile = useIsMobile();
  const [anchor, setAnchor] = useState<{
    text: string;
    role: QuoteSourceRole;
    rowKey: string;
    top: number;
    left: number;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const releaseHoldTimerRef = useRef<number | null>(null);
  const holdSelectionRef = useRef(false);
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
      const details = container ? selectionQuoteDetails(selection, container) : null;
      if (!details || !selection || !container) {
        lastSelectionKeyRef.current = null;
        setAnchor(null);
        return;
      }
      const selectionKey = `${details.rowKey}:${details.text}`;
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
        ...details,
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

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (releaseHoldTimerRef.current !== null) {
        window.clearTimeout(releaseHoldTimerRef.current);
      }
    },
    []
  );

  if (!enabled || !anchor) return null;

  const anchorKey = `${anchor.rowKey}:${anchor.text}`;
  const copied = copiedKey === anchorKey;
  const roleLabel =
    anchor.role === 'user'
      ? t('User')
      : anchor.role === 'assistant'
        ? t('Assistant reply')
        : anchor.role === 'tool'
          ? t('Tool output')
          : anchor.role === 'thinking'
            ? t('Thinking process')
            : anchor.role === 'plugin'
              ? t('Plugin message')
              : t('System message');
  const quoteSource = quoteSourceLabel ? `${roleLabel} · ${quoteSourceLabel}` : roleLabel;

  const holdSelection = () => {
    holdSelectionRef.current = true;
    if (releaseHoldTimerRef.current !== null) {
      window.clearTimeout(releaseHoldTimerRef.current);
      releaseHoldTimerRef.current = null;
    }
  };
  const releaseSelectionHold = () => {
    if (releaseHoldTimerRef.current !== null) {
      window.clearTimeout(releaseHoldTimerRef.current);
    }
    releaseHoldTimerRef.current = window.setTimeout(() => {
      releaseHoldTimerRef.current = null;
      holdSelectionRef.current = false;
      updateRef.current();
    }, 0);
  };
  const releaseHoldNow = () => {
    holdSelectionRef.current = false;
    if (releaseHoldTimerRef.current !== null) {
      window.clearTimeout(releaseHoldTimerRef.current);
      releaseHoldTimerRef.current = null;
    }
  };

  const handleCopyQuote = () => {
    releaseHoldNow();
    const key = anchorKey;
    void navigator.clipboard
      .writeText(formatQuotedSelection(anchor.text, quoteSource))
      .then(() => {
        setCopiedKey(key);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedKey((current) => (current === key ? null : current));
        }, COPIED_FEEDBACK_MS);
      })
      .catch(() => {
        addToast({ type: 'error', title: t('Copy failed') });
      });
  };

  return createPortal(
    <div
      data-enso="quote-selection-toolbar"
      style={{ top: anchor.top, left: anchor.left }}
      className="fixed z-50 inline-flex h-7 items-center overflow-hidden rounded-full border bg-card text-xs text-foreground shadow-float"
      // 按下时不能抢走选区，否则 click 时选区已经没了
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.pointerType !== 'mouse') holdSelection();
      }}
      onPointerUp={releaseSelectionHold}
      onPointerCancel={releaseSelectionHold}
    >
      <button
        type="button"
        data-enso="quote-selection"
        title={t('Quote into the input box')}
        onClick={() => {
          releaseHoldNow();
          const quote = buildQuoteSegment(anchor.text);
          if (!quote || !insertComposerQuote(quote, conversationId)) return;
          window.getSelection()?.removeAllRanges();
          setAnchor(null);
        }}
        className="inline-flex h-full items-center justify-center gap-1 px-2.5 transition-colors hover:bg-muted"
      >
        <Quote className="h-3 w-3" />
        {t('Quote')}
      </button>
      <button
        type="button"
        data-enso="copy-quote-selection"
        data-copied={copied ? 'true' : undefined}
        title={t('Copy quote')}
        onClick={handleCopyQuote}
        className="inline-flex h-full items-center justify-center gap-1 border-l border-border/60 px-2.5 transition-colors hover:bg-muted"
      >
        {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        {copied ? t('Copied') : t('Copy quote')}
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
            void Promise.all([import('@/stores/sessions'), import('@/lib/sidePanelDock')]).then(
              ([{ useSessionsStore }, { openSideQuestionTab }]) => {
                useSessionsStore.getState().enqueueSideQuestionQuote(sideQuestionParentId, quote);
                openSideQuestionTab(sideQuestionParentId);
              }
            );
            window.getSelection()?.removeAllRanges();
            setAnchor(null);
          }}
          className="inline-flex h-full items-center justify-center gap-1 border-l border-border/60 px-2.5 transition-colors hover:bg-muted"
        >
          <MessageCircleQuestion className="h-3 w-3" />
          {t('Side Question')}
        </button>
      )}
    </div>,
    document.body
  );
}
