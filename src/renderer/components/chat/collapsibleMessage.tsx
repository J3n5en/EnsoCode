import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { MESSAGE_COLLAPSE_PREFIX } from '@/stores/turnCollapse';
import { useSessionCollapseTarget } from './sessionCollapse';
import { captureThinkingCollapseAnchor, settleThinkingCollapseAnchor } from './thinkingCollapse';
import { useRowCollapseMemory } from './toolRowCollapse';

/** 超长用户消息默认收缩的内容高度上限（px），约十来行正文 */
export const COLLAPSIBLE_MESSAGE_MAX_HEIGHT = 320;

/** 会话内搜索在这条消息里的当前命中；空串 = 当前命中不在这条消息 */
export const MessageSearchHitContext = createContext('');

const MessageCollapseScopeContext = createContext<{
  conversationId?: string;
  collapseKey: string;
} | null>(null);

/** 给消息气泡里的长消息折叠块一个跨重挂稳定的身份，收起状态写入会话折叠覆盖 */
export function MessageCollapseScope({
  id,
  conversationId,
  children,
}: {
  id: string;
  conversationId?: string;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ conversationId, collapseKey: `${MESSAGE_COLLAPSE_PREFIX}${id}` }),
    [conversationId, id]
  );
  return (
    <MessageCollapseScopeContext.Provider value={value}>
      {children}
    </MessageCollapseScopeContext.Provider>
  );
}

/**
 * 超长消息默认收成一段带渐隐的预览，点击展开 / 收起。
 * 只裁容器高度，不拆正文：Markdown、代码块、表格和长 URL 都保持原样渲染，
 * 展开只是去掉 max-height，不重新解析正文。
 */
export function CollapsibleMessageBody({
  contentKey,
  children,
}: {
  /** 正文变化信号：变化时重新量高度（乐观消息更新、流式内容等） */
  contentKey: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const scope = useContext(MessageCollapseScopeContext);
  // 默认收起；展开在会话折叠覆盖里记 false，重挂/切会话后仍保持
  const memory = useRowCollapseMemory(scope?.conversationId, scope?.collapseKey ?? '', true);
  const [expanded, setExpanded] = useState(() => !memory.collapsed);
  const lastCollapsedRef = useRef(memory.collapsed);
  useEffect(() => {
    if (lastCollapsedRef.current === memory.collapsed) return;
    lastCollapsedRef.current = memory.collapsed;
    setExpanded(!memory.collapsed);
  }, [memory.collapsed]);
  const searchHit = useContext(MessageSearchHitContext);
  // 当前命中可能在裁切区里，跳过来就展开
  useLayoutEffect(() => {
    if (searchHit) setExpanded(true);
  }, [searchHit]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 正文变化时重新量高度
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    // scrollHeight 是内容全高，不受 max-height 影响，折叠 / 展开下判定一致
    const measure = () => setOverflowing(body.scrollHeight > COLLAPSIBLE_MESSAGE_MAX_HEIGHT + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [contentKey]);

  const clipped = overflowing && !expanded;

  /** 键盘聚焦到裁切区里的链接时，浏览器会滚动 overflow: hidden 的预览；改为展开，免得开头被滚走回不来 */
  const expandWhenScrolled = () => {
    const body = bodyRef.current;
    if (!clipped || !body?.scrollTop) return;
    setExpanded(true);
    // 等 Virtuoso 按新高度量完行（ResizeObserver 之后再隔一帧）才滚，立刻滚会把这一行滚出渲染范围而卸载
    let frames = 3;
    const revealFocused = () => {
      if (--frames > 0) return requestAnimationFrame(revealFocused);
      const focused = document.activeElement;
      if (focused && body.contains(focused)) focused.scrollIntoView({ block: 'nearest' });
    };
    if (body.contains(document.activeElement)) requestAnimationFrame(revealFocused);
  };

  const toggle = () => {
    const body = bodyRef.current;
    const next = !expanded;
    // 收起会少掉几千 px：按收起前的位置放回消息开头，否则视口落到后面的消息上
    const anchor = expanded && body ? captureThinkingCollapseAnchor(body, body) : null;
    flushSync(() => setExpanded(next));
    memory.remember(!next);
    if (anchor && body) settleThinkingCollapseAnchor(anchor, body);
  };

  useSessionCollapseTarget(overflowing && expanded, () => {
    setExpanded(false);
    memory.remember(true);
  });

  return (
    <>
      <div
        ref={bodyRef}
        onScroll={expandWhenScrolled}
        data-collapsible-body=""
        data-clipped={clipped ? '' : undefined}
        style={clipped ? { maxHeight: COLLAPSIBLE_MESSAGE_MAX_HEIGHT } : undefined}
        className={cn(clipped && 'overflow-hidden mask-b-from-60%')}
      >
        {children}
      </div>
      {overflowing && (
        <button
          type="button"
          data-collapsible-toggle=""
          data-quote-skip=""
          aria-expanded={expanded}
          onClick={toggle}
          className="mt-1 block text-[11px] text-muted-foreground/80 select-none hover:text-foreground"
        >
          {expanded ? t('Show less') : t('Show full text')}
        </button>
      )}
    </>
  );
}
