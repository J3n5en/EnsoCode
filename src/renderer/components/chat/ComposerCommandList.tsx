import type { SlashCommand } from '@shared/types/agent';
import { SlashSquare } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

/**
 * 命令/技能补全弹窗。候选不截断，超过 max-h-64 时列表自己滚动，
 * 键盘上下移动选中项时把它滚进可视区。
 */
export function ComposerCommandList({
  items,
  activeIndex,
  skillQuery,
  onActiveIndexChange,
  onPick,
}: {
  items: readonly SlashCommand[];
  activeIndex: number;
  /** 非 null 时是 `$` 技能补全，行首显示 `$name` 而不是 `/skill:name` */
  skillQuery: string | null;
  onActiveIndexChange: (index: number) => void;
  onPick: (item: SlashCommand) => void;
}) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const count = items.length;
  useEffect(() => {
    const item = listRef.current?.children[activeIndex] as HTMLElement | undefined;
    item?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  if (count === 0) return null;
  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={t('Command suggestions')}
      className="absolute bottom-full left-0 z-10 mb-1.5 max-h-64 w-full overflow-y-auto rounded-lg border bg-popover p-1 shadow-md"
    >
      {items.map((item, index) => (
        <button
          key={item.name}
          type="button"
          role="option"
          aria-selected={index === activeIndex}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onActiveIndexChange(index);
            onPick(item);
          }}
          onMouseMove={() => onActiveIndexChange(index)}
          className={cn(
            'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs',
            // 同 MentionPicker：浅色主题下 bg-muted 在纯白 popover 上不可见
            index === activeIndex && 'bg-foreground/10'
          )}
        >
          <SlashSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-mono font-medium">
            {skillQuery !== null ? `$${item.name.slice('/skill:'.length)}` : item.name}
          </span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {t(item.description)}
          </span>
        </button>
      ))}
    </div>
  );
}
