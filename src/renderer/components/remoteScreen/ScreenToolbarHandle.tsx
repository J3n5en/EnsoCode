import type { RemoteScreenPointerMode } from '@shared/computer/screenTouchGesture';
import { ChevronsUpDown, Keyboard } from 'lucide-react';
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { ScrollBallRect } from './ScreenScrollBall';
import { TOUCH_MODES } from './ScreenTouchGuide';
import { readScreenPref, writeScreenPref } from './screenPrefs';
import type { ScreenInsets } from './screenSafeArea';

const SIZE = 44;
const EDGE_GAP = 12;
/** 给顶部的倍率徽标、拖选和卡顿提示留的高度 */
const TOP_GAP = 48;
/** 滚动球和圆钮之间留的空隙 */
const STRIP_GAP = 8;
const DRAG_THRESHOLD_PX = 8;
const HOLD_MS = 450;
const FADE_AFTER_MS = 3_000;
const MENU_GAP = 8;
/** 每行 44，加上下内边距和边框 */
const menuHeightOf = (rows: number) => rows * 44 + 10;
/** 通知贴着屏幕底部弹，这个高度以内的圆钮会被它盖住 */
const TOAST_BAND_PX = 240;
/** 通知自带至少 16 的底边距，留一半当间隔 */
const TOAST_OVERLAP_PX = 8;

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

/** 圆钮上的一次触摸：只会是点、长按、拖动中的一种 */
type Press = 'tap' | 'hold' | 'drag';

export interface ScreenQuickMenu {
  mode: RemoteScreenPointerMode;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  /** 长按后松手 */
  onHold: () => void;
  /** 菜单有几行，用来算高度 */
  rows: number;
  children: ReactNode;
}

export interface ScreenToolbarHandleProps {
  insets: ScreenInsets;
  /** 屏幕顶上这么高的一条不能放：Windows 的系统按钮在那里 */
  topClear?: number;
  /** 滚动球（展开时是滚动面板）占的地方，圆钮跟它重叠就让开 */
  scrollBall?: ScrollBallRect | null;
  screen: { width: number; height: number };
  onShow: () => void;
  /** 通知要抬高多少才不盖住圆钮；离底部够远时为 0 */
  onToastClearance: (px: number) => void;
  /** 手机上点一下出菜单、长按开键盘、松手贴边；不给就是点一下展开工具栏 */
  quickMenu?: ScreenQuickMenu;
}

/** 工具栏收起后唯一留下的按钮，挡住画面时可以拖开 */
export function ScreenToolbarHandle({
  insets,
  topClear = 0,
  scrollBall = null,
  screen,
  onShow,
  onToastClearance,
  quickMenu,
}: ScreenToolbarHandleProps) {
  const { t } = useI18n();
  const [position, setPosition] = useState(loadPosition);
  const [press, setPress] = useState<Press | null>(null);
  const [faded, setFaded] = useState(false);
  const touchRef = useRef<{
    id: number;
    x: number;
    y: number;
    from: HandlePosition;
    kind: Press;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  /** 浏览器抬手后补的 click 要知道刚才是不是点 */
  const lastPressRef = useRef<Press>('tap');
  const snapped = quickMenu !== undefined && press !== 'drag';

  const minLeft = insets.left + EDGE_GAP;
  const floor = screen.height - insets.bottom - SIZE;
  // 横屏开着键盘时画面很矮，宁可挡住顶部提示也不能掉到键盘下面
  const minTop = Math.max(insets.top, topClear, Math.min(insets.top + TOP_GAP, floor));
  const rangeX = Math.max(0, screen.width - insets.right - EDGE_GAP - SIZE - minLeft);
  const rangeY = Math.max(0, floor - EDGE_GAP - minTop);
  const top = minTop + position.y * rangeY;
  const shownX = snapped ? Math.round(position.x) : position.x;
  const limit = minLeft + rangeX;
  let left = minLeft + shownX * rangeX;
  // 和滚动球叠在一起时，让到离球心更远的那一侧，两边才不会抢同一根手指
  if (
    scrollBall &&
    top < scrollBall.top + scrollBall.height + STRIP_GAP &&
    top + SIZE > scrollBall.top - STRIP_GAP &&
    left < scrollBall.left + scrollBall.width + STRIP_GAP &&
    left + SIZE > scrollBall.left - STRIP_GAP
  ) {
    const towardLeft = left + SIZE / 2 < scrollBall.left + scrollBall.width / 2;
    const pushed = towardLeft
      ? Math.max(minLeft, Math.min(left, scrollBall.left - STRIP_GAP - SIZE))
      : Math.min(limit, Math.max(left, scrollBall.left + scrollBall.width + STRIP_GAP));
    left = Math.min(limit, Math.max(minLeft, pushed));
  }

  const fromBottom = screen.height - top;
  const clearance = fromBottom > TOAST_BAND_PX ? 0 : fromBottom - TOAST_OVERLAP_PX;
  useLayoutEffect(() => {
    onToastClearance(clearance);
    return () => onToastClearance(0);
  }, [clearance, onToastClearance]);

  useEffect(() => () => clearTimeout(touchRef.current?.timer), []);

  const busy = press !== null || quickMenu?.open === true;
  const canFade = quickMenu !== undefined;
  useEffect(() => {
    setFaded(false);
    if (busy || !canFade) return;
    const timer = setTimeout(() => setFaded(true), FADE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [busy, canFade]);

  const setKind = (kind: Press) => {
    if (touchRef.current) touchRef.current.kind = kind;
    lastPressRef.current = kind;
    setPress(kind);
  };

  const handlePointerDown = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    if (ev.isPrimary === false) return;
    clearTimeout(touchRef.current?.timer);
    touchRef.current = {
      id: ev.pointerId,
      x: ev.clientX,
      y: ev.clientY,
      // 从看得见的位置算起，被滚动球挤开后往左拖才会立刻跟手
      from: { x: rangeX > 0 ? (left - minLeft) / rangeX : position.x, y: position.y },
      kind: 'tap',
      timer: quickMenu && setTimeout(() => setKind('hold'), HOLD_MS),
    };
    setKind('tap');
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {}
  };

  const handlePointerMove = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const touch = touchRef.current;
    if (!touch || touch.id !== ev.pointerId) return;
    const dx = ev.clientX - touch.x;
    const dy = ev.clientY - touch.y;
    if (touch.kind !== 'drag') {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      clearTimeout(touch.timer);
      setKind('drag');
      quickMenu?.onClose();
    }
    setPosition({
      x: rangeX > 0 ? clamp01(touch.from.x + dx / rangeX) : touch.from.x,
      y: rangeY > 0 ? clamp01(touch.from.y + dy / rangeY) : touch.from.y,
    });
  };

  const endTouch = (ev: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const touch = touchRef.current;
    if (!touch || touch.id !== ev.pointerId) return;
    clearTimeout(touch.timer);
    touchRef.current = null;
    setPress(null);
    if (touch.kind === 'drag') {
      const next = quickMenu ? { ...position, x: Math.round(position.x) } : position;
      setPosition(next);
      savePosition(next);
    } else if (touch.kind === 'hold' && !cancelled) {
      quickMenu?.onHold();
    }
  };

  const Icon =
    quickMenu === undefined
      ? ChevronsUpDown
      : press === 'hold'
        ? Keyboard
        : TOUCH_MODES[quickMenu.mode].icon;
  const label = quickMenu
    ? `${t('Quick menu')} · ${t(TOUCH_MODES[quickMenu.mode].label)}`
    : t('Show toolbars');

  const menuTop = Math.max(insets.top, topClear) + MENU_GAP;
  const menuRoom = Math.max(0, screen.height - insets.bottom - MENU_GAP - menuTop);
  // 一列放不下（横屏开着键盘）就排两列
  const rows = quickMenu?.rows ?? 0;
  const twoColumns = menuRoom < menuHeightOf(rows);
  const menuHeight = Math.min(menuRoom, menuHeightOf(twoColumns ? Math.ceil(rows / 2) : rows));
  const menuStyle = {
    top: Math.max(menuTop, Math.min(top, menuTop + menuRoom - menuHeight)),
    maxHeight: menuHeight,
    ...(left + SIZE / 2 < screen.width / 2
      ? { left: left + SIZE + MENU_GAP }
      : { right: screen.width - left + MENU_GAP }),
  };

  return (
    <>
      <button
        type="button"
        data-enso={quickMenu ? 'screen-quick-handle' : 'screen-toolbars-show'}
        data-mode={quickMenu?.mode}
        data-faded={faded}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(ev) => endTouch(ev, false)}
        onPointerCancel={(ev) => endTouch(ev, true)}
        // 不抢焦点，键盘开着时不会被收掉
        onMouseDown={(ev) => ev.preventDefault()}
        onContextMenu={(ev) => ev.preventDefault()}
        onClick={(ev) => {
          // detail 为 0 是读屏或键盘触发的，和刚才那次触摸无关
          if (ev.detail !== 0 && lastPressRef.current !== 'tap') return;
          if (quickMenu) quickMenu.onToggle();
          else onShow();
        }}
        aria-expanded={quickMenu?.open}
        aria-label={label}
        title={
          quickMenu
            ? t('Tap for the menu, hold for the keyboard, drag to move')
            : t('Show toolbars (drag to move)')
        }
        style={{ left, top, width: SIZE, height: SIZE }}
        className={cn(
          'fixed z-20 flex touch-none select-none items-center justify-center rounded-full border border-white/40 bg-black/45 text-white shadow-lg backdrop-blur transition-colors [-webkit-touch-callout:none] hover:bg-black/65 motion-reduce:transition-none',
          quickMenu && 'bg-black/65',
          quickMenu && press !== 'drag' && 'transition-[left,top,opacity,scale] duration-200',
          press === 'drag' && 'bg-black/70',
          press === 'hold' && 'scale-115 border-sky-300 bg-sky-500 hover:bg-sky-500',
          faded && 'opacity-50'
        )}
      >
        <Icon className="h-5 w-5" />
      </button>
      {quickMenu?.open && (
        <div
          data-enso="screen-quick-menu"
          onPointerDown={(ev) => ev.stopPropagation()}
          style={menuStyle}
          className={cn(
            'fixed z-20 overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-neutral-950/95 p-1 text-white shadow-2xl backdrop-blur select-none',
            twoColumns ? 'grid w-[320px] grid-cols-2' : 'w-[184px]'
          )}
        >
          {quickMenu.children}
        </div>
      )}
    </>
  );
}
