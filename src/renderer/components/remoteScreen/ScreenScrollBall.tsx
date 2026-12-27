import { Move } from 'lucide-react';
import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { readScreenPref, writeScreenPref } from './screenPrefs';
import type { ScreenInsets } from './screenSafeArea';

const BALL_SIZE = 44;
const SNAP_PX = 8;
const SCROLL_START_PX = 3;
const SCROLL_GAIN = 3;
const MOVE_HOLD_MS = 400;

interface ScrollBallPosition {
  x: number;
  y: number;
}

const DEFAULT_POSITION: ScrollBallPosition = { x: 1, y: 0.5 };

export interface ScrollBallRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ScreenScrollBallProps {
  insets: ScreenInsets;
  screen: { width: number; height: number };
  onScrollDelta: (dx: number, dy: number) => void;
  onScrollEnd: () => void;
  onScrollCancel: () => void;
  onBoundsChange?: (rect: ScrollBallRect | null) => void;
  /**
   * 连接断开、换会话时递增。进行中的触摸就此作废：长按计时清掉，
   * 还没松手的移动回到起点且不记位置。滚动由调用方自己 cancel。
   */
  gestureEpoch?: number;
}

interface Area {
  minLeft: number;
  minTop: number;
  maxLeft: number;
  maxTop: number;
}

/** 一次触摸只有一个结局。data-phase 把「已长按还没拖」和「正在拖」分开。 */
type Phase = 'idle' | 'scroll' | 'hold' | 'move';

type Press =
  | {
      kind: 'pending';
      pointerId: number | undefined;
      startX: number;
      startY: number;
      originLeft: number;
      originTop: number;
      origin: ScrollBallPosition;
    }
  | {
      kind: 'scroll';
      pointerId: number | undefined;
      lastX: number;
      lastY: number;
    }
  | {
      kind: 'move';
      pointerId: number | undefined;
      startX: number;
      startY: number;
      originLeft: number;
      originTop: number;
      origin: ScrollBallPosition;
      moved: boolean;
    };

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const clamp01 = (value: number) => clamp(value, 0, 1);

function areaOf(insets: ScreenInsets, screen: { width: number; height: number }): Area {
  const minLeft = insets.left;
  const minTop = insets.top;
  return {
    minLeft,
    minTop,
    maxLeft: Math.max(minLeft, screen.width - insets.right - BALL_SIZE),
    maxTop: Math.max(minTop, screen.height - insets.bottom - BALL_SIZE),
  };
}

function placed(position: ScrollBallPosition, area: Area) {
  return {
    left: area.minLeft + position.x * (area.maxLeft - area.minLeft),
    top: area.minTop + position.y * (area.maxTop - area.minTop),
  };
}

function normalize(left: number, top: number, area: Area): ScrollBallPosition {
  const rangeX = area.maxLeft - area.minLeft;
  const rangeY = area.maxTop - area.minTop;
  return {
    x: rangeX > 0 ? clamp01((left - area.minLeft) / rangeX) : 0,
    y: rangeY > 0 ? clamp01((top - area.minTop) / rangeY) : 0,
  };
}

/** 本地记住的比例。坏数据回到默认，超出 0..1 的夹回去。 */
function loadPosition(): ScrollBallPosition {
  try {
    const raw = JSON.parse(readScreenPref('scroll-ball') ?? 'null') as unknown;
    if (!raw || typeof raw !== 'object') return DEFAULT_POSITION;
    const { x, y } = raw as { x?: unknown; y?: unknown };
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return DEFAULT_POSITION;
    }
    return { x: clamp01(x), y: clamp01(y) };
  } catch {
    return DEFAULT_POSITION;
  }
}

function savePosition(position: ScrollBallPosition) {
  writeScreenPref('scroll-ball', JSON.stringify(position));
}

function snap(left: number, top: number, area: Area) {
  let x = left;
  let y = top;
  if (x - area.minLeft <= SNAP_PX) x = area.minLeft;
  else if (area.maxLeft - x <= SNAP_PX) x = area.maxLeft;
  if (y - area.minTop <= SNAP_PX) y = area.minTop;
  else if (area.maxTop - y <= SNAP_PX) y = area.maxTop;
  return { left: x, top: y };
}

/** 可拖的滚动球。拖动就滚动，长按才挪位置。 */
export function ScreenScrollBall({
  insets,
  screen,
  onScrollDelta,
  onScrollEnd,
  onScrollCancel,
  onBoundsChange,
  gestureEpoch = 0,
}: ScreenScrollBallProps) {
  const { t } = useI18n();
  const [position, setPosition] = useState(loadPosition);
  const [phase, setPhase] = useState<Phase>('idle');
  const pressRef = useRef<Press | null>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seenEpochRef = useRef(gestureEpoch);
  const clearHoldTimer = () => {
    if (holdTimerRef.current === null) return;
    clearTimeout(holdTimerRef.current);
    holdTimerRef.current = null;
  };
  if (seenEpochRef.current !== gestureEpoch) {
    seenEpochRef.current = gestureEpoch;
    clearHoldTimer();
    const press = pressRef.current;
    pressRef.current = null;
    if (press?.kind === 'move') setPosition(press.origin);
    if (phase !== 'idle') setPhase('idle');
  }
  const area = areaOf(insets, screen);
  const { left, top } = placed(position, area);

  useLayoutEffect(() => {
    onBoundsChange?.({ left, top, width: BALL_SIZE, height: BALL_SIZE });
    return () => onBoundsChange?.(null);
  }, [onBoundsChange, left, top]);

  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
    };
  }, []);

  const capture = (el: HTMLElement, pointerId: number | undefined) => {
    if (typeof pointerId !== 'number') return;
    try {
      el.setPointerCapture(pointerId);
    } catch {
      // jsdom 和已经抬起的指针都会拒绝
    }
  };

  const emitScroll = (
    press: Extract<Press, { kind: 'scroll' }>,
    clientX: number,
    clientY: number
  ) => {
    const dx = Math.round((clientX - press.lastX) * SCROLL_GAIN);
    const dy = Math.round((clientY - press.lastY) * SCROLL_GAIN);
    if (dx === 0 && dy === 0) return;
    press.lastX += dx / SCROLL_GAIN;
    press.lastY += dy / SCROLL_GAIN;
    onScrollDelta(dx, dy);
  };

  const beginScroll = (
    press: Extract<Press, { kind: 'pending' }>,
    clientX: number,
    clientY: number
  ) => {
    clearHoldTimer();
    const scroll: Extract<Press, { kind: 'scroll' }> = {
      kind: 'scroll',
      pointerId: press.pointerId,
      lastX: press.startX,
      lastY: press.startY,
    };
    pressRef.current = scroll;
    setPhase('scroll');
    emitScroll(scroll, clientX, clientY);
  };

  const onPointerDown = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    if (ev.isPrimary === false || ev.button !== 0) return;
    ev.stopPropagation();
    capture(ev.currentTarget, ev.pointerId);
    clearHoldTimer();
    pressRef.current = {
      kind: 'pending',
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      originLeft: left,
      originTop: top,
      origin: position,
    };
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      const press = pressRef.current;
      if (press?.kind !== 'pending') return;
      pressRef.current = {
        kind: 'move',
        pointerId: press.pointerId,
        startX: press.startX,
        startY: press.startY,
        originLeft: press.originLeft,
        originTop: press.originTop,
        origin: press.origin,
        moved: false,
      };
      setPhase('hold');
    }, MOVE_HOLD_MS);
  };

  const onPointerMove = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== ev.pointerId) return;
    ev.stopPropagation();
    if (press.kind === 'pending') {
      const travel = Math.hypot(ev.clientX - press.startX, ev.clientY - press.startY);
      if (travel < SCROLL_START_PX) return;
      beginScroll(press, ev.clientX, ev.clientY);
      return;
    }
    if (press.kind === 'scroll') {
      emitScroll(press, ev.clientX, ev.clientY);
      return;
    }
    const dx = ev.clientX - press.startX;
    const dy = ev.clientY - press.startY;
    const rawLeft = clamp(press.originLeft + dx, area.minLeft, area.maxLeft);
    const rawTop = clamp(press.originTop + dy, area.minTop, area.maxTop);
    if (!press.moved && rawLeft === press.originLeft && rawTop === press.originTop) return;
    press.moved = true;
    setPhase('move');
    setPosition(normalize(rawLeft, rawTop, area));
  };

  const onPointerUp = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== ev.pointerId) return;
    ev.stopPropagation();
    clearHoldTimer();
    pressRef.current = null;
    if (press.kind === 'scroll') {
      emitScroll(press, ev.clientX, ev.clientY);
      setPhase('idle');
      onScrollEnd();
      return;
    }
    if (press.kind !== 'move' || !press.moved) {
      setPhase('idle');
      return;
    }
    const dx = ev.clientX - press.startX;
    const dy = ev.clientY - press.startY;
    const rawLeft = clamp(press.originLeft + dx, area.minLeft, area.maxLeft);
    const rawTop = clamp(press.originTop + dy, area.minTop, area.maxTop);
    const next = snap(rawLeft, rawTop, area);
    const normalized = normalize(next.left, next.top, area);
    setPosition(normalized);
    setPhase('idle');
    savePosition(normalized);
  };

  const onPointerCancel = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== ev.pointerId) return;
    ev.stopPropagation();
    clearHoldTimer();
    pressRef.current = null;
    if (press.kind === 'scroll') {
      setPhase('idle');
      onScrollCancel();
      return;
    }
    if (press.kind === 'move') setPosition(press.origin);
    setPhase('idle');
  };

  const moving = phase === 'hold' || phase === 'move';

  return (
    <button
      type="button"
      data-enso="screen-scroll-ball"
      data-phase={phase}
      aria-label={t('Scroll the remote screen')}
      title={t('Drag to scroll, hold to move')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onMouseDown={(ev) => ev.preventDefault()}
      style={{ left, top, width: BALL_SIZE, height: BALL_SIZE }}
      className={cn(
        'fixed z-20 flex touch-none select-none items-center justify-center rounded-full border border-white/40 bg-black/45 text-white shadow-lg backdrop-blur [-webkit-touch-callout:none]',
        phase === 'scroll' && 'border-sky-300 bg-sky-500/80 text-white',
        moving && 'scale-110 border-sky-300 bg-sky-500 text-white ring-4 ring-sky-300/35'
      )}
    >
      <Move className="h-5 w-5" />
    </button>
  );
}
