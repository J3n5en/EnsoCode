import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Move } from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { readScreenPref, writeScreenPref } from './screenPrefs';
import type { ScreenInsets } from './screenSafeArea';

const BALL_SIZE = 44;
const PAD_SIZE = 92;
const SNAP_PX = 8;
const DRAG_THRESHOLD_PX = 8;
const SCROLL_START_PX = 3;
const SCROLL_GAIN = 3;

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
   * 连接断开、换会话时递增。进行中的拖动和滚动就此作废，展开与否保留，
   * 免得手指还按着，重连后又滚一截。
   */
  gestureEpoch?: number;
}

interface Area {
  minLeft: number;
  minTop: number;
  maxLeft: number;
  maxTop: number;
}

/** 拖球和滚面板是同一次触摸的两种结局，不能同时成立 */
type Press =
  | {
      kind: 'move';
      pointerId: number | undefined;
      startX: number;
      startY: number;
      originLeft: number;
      originTop: number;
      moved: boolean;
    }
  | {
      kind: 'scroll';
      pointerId: number | undefined;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      started: boolean;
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

function samePointer<Kind extends Press['kind']>(
  press: Press | null,
  kind: Kind,
  pointerId: number | undefined
): press is Extract<Press, { kind: Kind }> {
  return press?.kind === kind && press.pointerId === pointerId;
}

/** 可拖的滚动球。轻点展开成四方滚动面板，面板只滚不挪位置。 */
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
  const [expanded, setExpanded] = useState(false);
  const [hot, setHot] = useState(false);
  const pressRef = useRef<Press | null>(null);
  /** 浏览器抬手后补的 click 要知道刚才是不是拖走了 */
  const lastPressRef = useRef<'tap' | 'move'>('tap');
  /** 收起滚动面板的那一下，click 会落在刚出现的圆球上，不能又展开 */
  const ignoreNextClickRef = useRef(false);
  const seenEpochRef = useRef(gestureEpoch);
  if (seenEpochRef.current !== gestureEpoch) {
    seenEpochRef.current = gestureEpoch;
    pressRef.current = null;
    if (hot) setHot(false);
  }
  const area = areaOf(insets, screen);
  const { left, top } = placed(position, area);
  const padLeft = clamp(
    left + BALL_SIZE / 2 - PAD_SIZE / 2,
    area.minLeft,
    Math.max(area.minLeft, screen.width - insets.right - PAD_SIZE)
  );
  const padTop = clamp(
    top + BALL_SIZE / 2 - PAD_SIZE / 2,
    area.minTop,
    Math.max(area.minTop, screen.height - insets.bottom - PAD_SIZE)
  );
  const rect: ScrollBallRect = expanded
    ? { left: padLeft, top: padTop, width: PAD_SIZE, height: PAD_SIZE }
    : { left, top, width: BALL_SIZE, height: BALL_SIZE };
  const boundsLeft = rect.left;
  const boundsTop = rect.top;
  const boundsWidth = rect.width;
  const boundsHeight = rect.height;

  useLayoutEffect(() => {
    onBoundsChange?.({
      left: boundsLeft,
      top: boundsTop,
      width: boundsWidth,
      height: boundsHeight,
    });
    return () => onBoundsChange?.(null);
  }, [onBoundsChange, boundsLeft, boundsTop, boundsWidth, boundsHeight]);

  const capture = (el: HTMLElement, pointerId: number | undefined) => {
    if (typeof pointerId !== 'number') return;
    try {
      el.setPointerCapture(pointerId);
    } catch {
      // jsdom 和已经抬起的指针都会拒绝
    }
  };

  const onBallDown = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    if (ev.isPrimary === false || ev.button !== 0) return;
    ev.stopPropagation();
    capture(ev.currentTarget, ev.pointerId);
    lastPressRef.current = 'tap';
    ignoreNextClickRef.current = false;
    pressRef.current = {
      kind: 'move',
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      originLeft: left,
      originTop: top,
      moved: false,
    };
  };

  const moveBall = (ev: ReactPointerEvent<HTMLButtonElement>, release: boolean) => {
    const press = pressRef.current;
    if (!samePointer(press, 'move', ev.pointerId)) return;
    ev.stopPropagation();
    const dx = ev.clientX - press.startX;
    const dy = ev.clientY - press.startY;
    if (!press.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    press.moved = true;
    lastPressRef.current = 'move';
    setHot(!release);
    const rawLeft = clamp(press.originLeft + dx, area.minLeft, area.maxLeft);
    const rawTop = clamp(press.originTop + dy, area.minTop, area.maxTop);
    const next = release ? snap(rawLeft, rawTop, area) : { left: rawLeft, top: rawTop };
    const normalized = normalize(next.left, next.top, area);
    setPosition(normalized);
    if (release) savePosition(normalized);
  };

  const onBallUp = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!samePointer(press, 'move', ev.pointerId)) return;
    moveBall(ev, true);
    pressRef.current = null;
    setHot(false);
  };

  const onBallCancel = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!samePointer(press, 'move', ev.pointerId)) return;
    pressRef.current = null;
    lastPressRef.current = 'move';
    setHot(false);
  };

  const onPadDown = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    if (ev.isPrimary === false || ev.button !== 0) return;
    ev.stopPropagation();
    capture(ev.currentTarget, ev.pointerId);
    pressRef.current = {
      kind: 'scroll',
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      lastX: ev.clientX,
      lastY: ev.clientY,
      started: false,
    };
  };

  const scrollPad = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!samePointer(press, 'scroll', ev.pointerId)) return;
    ev.stopPropagation();
    const deltaX = ev.clientX - press.lastX;
    const deltaY = ev.clientY - press.lastY;
    if (!press.started && Math.hypot(deltaX, deltaY) < SCROLL_START_PX) return;
    press.started = true;
    setHot(true);
    const dx = Math.round(deltaX * SCROLL_GAIN);
    const dy = Math.round(deltaY * SCROLL_GAIN);
    if (dx === 0 && dy === 0) return;
    press.lastX += dx / SCROLL_GAIN;
    press.lastY += dy / SCROLL_GAIN;
    onScrollDelta(dx, dy);
  };

  const onPadUp = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!samePointer(press, 'scroll', ev.pointerId)) return;
    scrollPad(ev);
    const started = press.started;
    const travel = Math.hypot(ev.clientX - press.startX, ev.clientY - press.startY);
    pressRef.current = null;
    setHot(false);
    if (started) onScrollEnd();
    else if (travel < DRAG_THRESHOLD_PX) {
      ignoreNextClickRef.current = true;
      setExpanded(false);
    }
  };

  const onPadCancel = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!samePointer(press, 'scroll', ev.pointerId)) return;
    pressRef.current = null;
    setHot(false);
    onScrollCancel();
  };

  const chrome = cn(
    'fixed z-20 flex touch-none select-none items-center justify-center rounded-full border border-white/40 bg-black/45 text-white shadow-lg backdrop-blur [-webkit-touch-callout:none]',
    hot && 'border-sky-300 bg-sky-500/80 text-white'
  );

  if (expanded) {
    return (
      <button
        type="button"
        data-enso="screen-scroll-strip"
        aria-label={t('Scroll the remote screen')}
        title={t('Drag to scroll in any direction, tap to collapse')}
        onPointerDown={onPadDown}
        onPointerMove={scrollPad}
        onPointerUp={onPadUp}
        onPointerCancel={onPadCancel}
        onMouseDown={(ev) => ev.preventDefault()}
        onClick={(ev) => {
          if (ev.detail !== 0) return;
          setExpanded(false);
        }}
        style={{ left: padLeft, top: padTop, width: PAD_SIZE, height: PAD_SIZE }}
        className={cn(chrome, 'relative')}
      >
        <ArrowUp className="absolute top-2 left-1/2 h-3 w-3 -translate-x-1/2" />
        <ArrowDown className="absolute bottom-2 left-1/2 h-3 w-3 -translate-x-1/2" />
        <ArrowLeft className="absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2" />
        <ArrowRight className="absolute top-1/2 right-2 h-3 w-3 -translate-y-1/2" />
        <div className="h-1.5 w-1.5 rounded-full bg-white/70" />
      </button>
    );
  }

  return (
    <button
      type="button"
      data-enso="screen-scroll-ball"
      aria-label={t('Scroll the remote screen')}
      title={t('Tap to open the scroll pad, drag to move')}
      onPointerDown={onBallDown}
      onPointerMove={(ev) => moveBall(ev, false)}
      onPointerUp={onBallUp}
      onPointerCancel={onBallCancel}
      onMouseDown={(ev) => ev.preventDefault()}
      onClick={(ev) => {
        if (ev.detail !== 0 && ignoreNextClickRef.current) {
          ignoreNextClickRef.current = false;
          return;
        }
        if (ev.detail !== 0 && lastPressRef.current !== 'tap') return;
        setExpanded(true);
      }}
      style={{ left, top, width: BALL_SIZE, height: BALL_SIZE }}
      className={chrome}
    >
      <Move className="h-5 w-5" />
    </button>
  );
}
