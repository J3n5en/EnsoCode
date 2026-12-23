import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

/** 超长用户消息默认收缩的内容高度上限（px），约十来行正文 */
export const COLLAPSIBLE_MESSAGE_MAX_HEIGHT = 320;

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
  const [expanded, setExpanded] = useState(false);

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
  return (
    <>
      <div
        ref={bodyRef}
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
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 block text-[11px] text-muted-foreground/80 select-none hover:text-foreground"
        >
          {expanded ? t('Show less') : t('Show full text')}
        </button>
      )}
    </>
  );
}
