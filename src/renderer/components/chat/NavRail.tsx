import { useState } from 'react';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import { navRailEnabled, navRailSideOf } from './navRailVisibility';

export interface NavRailItem {
  key: string;
  question: string;
  answer: string;
}

interface NavRailProps {
  items: NavRailItem[];
  activeKey: string | null;
  onJump: (key: string) => void;
}

/** 最多同时显示的条数；超出时以当前轮次为中心取滑动窗口，保持条子可点尺寸 */
const MAX_BARS = 40;

/** Codex 风格的轮次快速导航条：每条 user 轮次一条小横线，hover 预览问答，点击跳转 */
export function NavRail({ items, activeKey, onJump }: NavRailProps) {
  const side = navRailSideOf(useSettingsStore((s) => s.navRailSide));
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  if (!navRailEnabled(side, items.length)) return null;
  const right = side === 'right';

  // 轮次超过容量时，以 active 为中心截取窗口；首尾渐隐提示还有更多
  const activeIndex = Math.max(
    0,
    items.findIndex((item) => item.key === activeKey)
  );
  const start = Math.min(
    Math.max(0, activeIndex - Math.floor(MAX_BARS / 2)),
    Math.max(0, items.length - MAX_BARS)
  );
  const visible = items.slice(start, start + MAX_BARS);
  const clippedTop = start > 0;
  const clippedBottom = start + MAX_BARS < items.length;

  /** Dock 式波浪：hover 处最长，按距离衰减回基础长度 */
  const widthOf = (index: number, active: boolean): number => {
    const base = active ? 24 : 12;
    if (hoverIndex === null) return base;
    const distance = Math.abs(index - hoverIndex);
    const boost = Math.max(0, 16 - distance * 6);
    return base + boost;
  };

  return (
    // 外层只负责 hover 分组，整体指针穿透，不挡正文的选区、按钮和滚轮。
    // 贴边感应带只占正文 16px 内边距里的一条窄带，负责触发显示；容器宽不足时整体不显示，
    // 阈值 = 列宽 42rem + 两侧留白，由父级 @container 提供查询上下文
    <div
      onMouseLeave={() => setHoverIndex(null)}
      data-ui-slot="nav-rail"
      className={cn(
        'group/rail pointer-events-none absolute top-0 z-30 hidden h-full w-14 @min-[52rem]:block',
        right ? 'right-0' : 'left-0'
      )}
    >
      {/* 感应带落在正文左/右 16px 内边距里；右侧让开 8px 滚动条命中区 */}
      <div
        aria-hidden="true"
        data-ui-slot="nav-rail-sensor"
        className={cn('pointer-events-auto absolute inset-y-0 w-3', right ? 'right-2' : 'left-0')}
      />
      <div
        data-ui-slot="nav-rail-bars"
        className={cn(
          'pointer-events-none absolute top-1/2 -translate-y-1/2 opacity-0 transition-opacity duration-200 group-hover/rail:pointer-events-auto group-hover/rail:opacity-100',
          right ? 'right-2' : 'left-2'
        )}
        onMouseLeave={() => setHoverIndex(null)}
      >
        <div
          className="relative flex flex-col justify-center gap-[5px]"
          style={{
            maskImage:
              clippedTop || clippedBottom
                ? `linear-gradient(to bottom, ${clippedTop ? 'transparent, black 24px' : 'black'}, ${clippedBottom ? 'black calc(100% - 24px), transparent' : 'black'})`
                : undefined,
          }}
        >
          {visible.map((item, index) => {
            const active = item.key === activeKey;
            const hovered = index === hoverIndex;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => onJump(item.key)}
                onMouseEnter={() => setHoverIndex(index)}
                className={cn('flex h-[7px] w-10 items-center', right && 'justify-end')}
              >
                <span
                  className={cn(
                    'rounded-full transition-all duration-150',
                    active || hovered ? 'h-[3px] bg-foreground' : 'h-[2px] bg-muted-foreground/40'
                  )}
                  style={{ width: widthOf(index, active) }}
                />
              </button>
            );
          })}
        </div>

        {hoverIndex !== null && visible[hoverIndex] && (
          <div
            data-ui-slot="nav-rail-preview"
            className={cn(
              'pointer-events-none absolute z-30 w-72 -translate-y-1/2 rounded-xl border border-border/70 bg-popover p-3 shadow-lg',
              right ? 'right-10' : 'left-10'
            )}
            style={{ top: `${((hoverIndex + 0.5) / visible.length) * 100}%` }}
          >
            <p className="line-clamp-2 text-xs font-semibold">{visible[hoverIndex].question}</p>
            {visible[hoverIndex].answer && (
              <p className="mt-1 line-clamp-3 text-xs text-muted-foreground">
                {visible[hoverIndex].answer}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
