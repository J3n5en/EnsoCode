import { ChevronsUpDown } from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { readScreenPref, writeScreenPref } from './screenPrefs';
import type { ScreenInsets } from './screenSafeArea';

const SIZE = 44;
const EDGE_GAP = 12;
/** 给顶部的倍率徽标、拖选和卡顿提示留的高度 */
const TOP_GAP = 48;
/** 滚动条和圆钮之间留的空隙 */
const STRIP_GAP = 8;
const DRAG_THRESHOLD_PX = 8;
/** 通知贴着屏幕底部弹，这个高度以内的圆钮会被它盖住 */
const TOAST_BAND_PX = 240;
/** 通知自带至少 16 的底边距，留一半当间隔 */
const TOAST_OVERLAP_PX = 8;

/** 收起后滚动条在画面区里的触摸范围；下边留出圆钮默认待的右下角 */
export const COLLAPSED_SCROLL_STRIP = {
  top: 64,
  right: 0,
  bottom: EDGE_GAP + SIZE + STRIP_GAP,
  width: 44,
};

/** 在可放范围里的比例位置：屏幕旋转、键盘弹出后仍落在可见处 */
interface HandlePosition {
  x: number;
  y: number;
}

const DEFAULT_POSITION: HandlePosition = { x: 1, y: 1 };

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function loadPosition(): HandlePosition {
  try {
    const raw = JSON.parse(readScreenPref('toolbar-handle') ?? 'null') as HandlePosition | null;
    if (raw && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      return { x: clamp01(raw.x), y: clamp01(raw.y) };
    }
  } catch {}
  return DEFAULT_POSITION;
}

function savePosition(position: HandlePosition): void {
  writeScreenPref('toolbar-handle', JSON.stringify(position));
}

export interface ScreenToolbarHandleProps {
  insets: ScreenInsets;
  screen: { width: number; height: number };
  onShow: () => void;
  /** 通知要抬高多少才不盖住圆钮；离底部够远时为 0 */
  onToastClearance: (px: number) => void;
}

/** 工具栏收起后唯一留下的按钮：点一下展开，挡住画面时可以拖开 */
export function ScreenToolbarHandle({
  insets,
  screen,
  onShow,
  onToastClearance,
}: ScreenToolbarHandleProps) {
  const { t } = useI18n();
  const [position, setPosition] = useState(loadPosition);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ id: number; x: number; y: number; from: HandlePosition } | null>(null);
  const draggedRef = useRef(false);

  const minLeft = insets.left + EDGE_GAP;
  const minTop = insets.top + TOP_GAP;
  const rangeX = Math.max(0, screen.width - insets.right - EDGE_GAP - SIZE - minLeft);
  const rangeY = Math.max(0, screen.height - insets.bottom - EDGE_GAP - SIZE - minTop);
  const top = minTop + position.y * rangeY;
  // 和滚动条同高时让到它左边，否则两个会抢同一根手指
  const strip = COLLAPSED_SCROLL_STRIP;
  const besideStrip =
    top + SIZE > insets.top + strip.top && top < screen.height - insets.bottom - strip.bottom;
  const maxLeft = besideStrip
    ? screen.width - insets.right - strip.right - strip.width - STRIP_GAP - SIZE
    : Number.POSITIVE_INFINITY;
  const left = Math.min(minLeft + position.x * rangeX, maxLeft);

  const fromBottom = screen.height - top;
  const clearance = fromBottom > TOAST_BAND_PX ? 0 : fromBottom - TOAST_OVERLAP_PX;
  useLayoutEffect(() => {
    onToastClearance(clearance);
    return () => onToastClearance(0);
  }, [clearance, onToastClearance]);

  const handlePointerDown = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    draggedRef.current = false;
    // 从看得见的位置算起，被滚动条挤开后往左拖才会立刻跟手
    const from = { x: rangeX > 0 ? (left - minLeft) / rangeX : position.x, y: position.y };
    dragRef.current = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, from };
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {}
  };

  const handlePointerMove = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== ev.pointerId) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (!draggedRef.current && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    draggedRef.current = true;
    setDragging(true);
    setPosition({
      x: rangeX > 0 ? clamp01(drag.from.x + dx / rangeX) : drag.from.x,
      y: rangeY > 0 ? clamp01(drag.from.y + dy / rangeY) : drag.from.y,
    });
  };

  const endDrag = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.id !== ev.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (draggedRef.current) savePosition(position);
  };

  return (
    <button
      type="button"
      data-enso="screen-toolbars-show"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      // 不抢焦点，键盘开着时不会被收掉
      onMouseDown={(ev) => ev.preventDefault()}
      onContextMenu={(ev) => ev.preventDefault()}
      onClick={() => {
        if (draggedRef.current) draggedRef.current = false;
        else onShow();
      }}
      aria-label={t('Show toolbars')}
      title={t('Show toolbars (drag to move)')}
      style={{ left, top, width: SIZE, height: SIZE }}
      className={cn(
        'fixed z-20 flex touch-none select-none items-center justify-center rounded-full border border-white/40 bg-black/45 text-white shadow-lg backdrop-blur transition-colors hover:bg-black/65 motion-reduce:transition-none',
        dragging && 'bg-black/70'
      )}
    >
      <ChevronsUpDown className="h-5 w-5" />
    </button>
  );
}
