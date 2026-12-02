import { useEffect, useRef, useState } from 'react';
import {
  clampPan,
  clampZoom,
  IDENTITY_VIEW,
  MIN_ZOOM,
  type Point,
  panBounds,
  pinchZoom,
  pointerDistance,
  type ZoomView,
  zoomAbout,
} from '@/lib/imageZoom';

/** 手指或鼠标移出这个距离就不再算点击 */
const TAP_SLOP = 8;
/** 滚轮每 1px 的缩放指数，鼠标一格（约 100px）约 1.2 倍 */
const WHEEL_STEP = 0.002;

type Gesture =
  | { kind: 'idle' }
  | { kind: 'pan'; start: Point; origin: ZoomView }
  | { kind: 'pinch'; startDistance: number; startMid: Point; origin: ZoomView };

const IDLE: Gesture = { kind: 'idle' };

const touchPoint = (touch: Touch): Point => ({ x: touch.clientX, y: touch.clientY });
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/**
 * 全屏看图的缩放手势：双指捏合、放大后单指/鼠标拖动平移、滚轮以光标为中心缩放。
 * 图片须在 viewport 里居中；viewport 所在浮层自己设 touch-action: none。
 * 单击（没移动、没用双指）立刻调 onTap，不等待也不和双击抢：看图的关闭手势必须是即时的。
 * 状态随组件卸载丢弃，重新打开总是 1x 居中。
 */
export function useImageZoom(onTap?: () => void) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;
  const [view, setView] = useState<ZoomView>(IDENTITY_VIEW);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let current = IDENTITY_VIEW;
    let gesture: Gesture = IDLE;
    // 本次手势移动过或用过双指：随后浏览器补发的 click 不算点击
    let moved = false;

    /** 相对图片布局中心的坐标（图片在 viewport 里居中） */
    const local = (point: Point): Point => {
      const rect = viewport.getBoundingClientRect();
      return { x: point.x - rect.left - rect.width / 2, y: point.y - rect.top - rect.height / 2 };
    };
    const settle = (next: ZoomView) => {
      const image = imageRef.current;
      const bounds = image
        ? panBounds(
            { width: image.offsetWidth, height: image.offsetHeight },
            { width: viewport.clientWidth, height: viewport.clientHeight },
            next.zoom
          )
        : { x: 0, y: 0 };
      current = clampPan(next, bounds);
      setView(current);
    };

    const drag = (pan: Extract<Gesture, { kind: 'pan' }>, point: Point) => {
      const dx = point.x - pan.start.x;
      const dy = point.y - pan.start.y;
      if (Math.hypot(dx, dy) > TAP_SLOP) moved = true;
      if (!moved || pan.origin.zoom <= MIN_ZOOM) return;
      settle({ ...pan.origin, x: pan.origin.x + dx, y: pan.origin.y + dy });
    };

    /** 按当前按住的手指重新起算：双指捏合、单指平移，抬起一根后剩下那根接着拖 */
    const beginTouches = (touches: TouchList) => {
      if (touches.length >= 2) {
        const a = touchPoint(touches[0]);
        const b = touchPoint(touches[1]);
        moved = true;
        gesture = {
          kind: 'pinch',
          startDistance: pointerDistance(a, b),
          startMid: local(midpoint(a, b)),
          origin: current,
        };
      } else if (touches.length === 1) {
        gesture = { kind: 'pan', start: touchPoint(touches[0]), origin: current };
      } else {
        gesture = IDLE;
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (gesture.kind === 'idle') moved = false;
      beginTouches(e.touches);
    };
    const onTouchMove = (e: TouchEvent) => {
      // 页面自己的捏合缩放和滚动都不要
      if (e.cancelable) e.preventDefault();
      if (gesture.kind === 'pinch' && e.touches.length >= 2) {
        const a = touchPoint(e.touches[0]);
        const b = touchPoint(e.touches[1]);
        const zoom = pinchZoom(gesture.origin.zoom, gesture.startDistance, pointerDistance(a, b));
        const scaled = zoomAbout(gesture.origin, zoom, gesture.startMid);
        const mid = local(midpoint(a, b));
        settle({
          zoom,
          x: scaled.x + mid.x - gesture.startMid.x,
          y: scaled.y + mid.y - gesture.startMid.y,
        });
      } else if (gesture.kind === 'pan' && e.touches.length === 1) {
        drag(gesture, touchPoint(e.touches[0]));
      }
    };
    const onTouchEnd = (e: TouchEvent) => beginTouches(e.touches);

    // 鼠标走 pointer 事件；触屏走上面的 touch 事件，这里跳过免得算两遍
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      moved = false;
      gesture = { kind: 'pan', start: { x: e.clientX, y: e.clientY }, origin: current };
      viewport.setPointerCapture(e.pointerId);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && gesture.kind === 'pan') {
        drag(gesture, { x: e.clientX, y: e.clientY });
      }
    };
    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') gesture = IDLE;
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaMode === 0 ? e.deltaY : e.deltaY * 16;
      const zoom = clampZoom(current.zoom * Math.exp(-delta * WHEEL_STEP));
      if (zoom === current.zoom) return;
      settle(zoomAbout(current, zoom, local({ x: e.clientX, y: e.clientY })));
    };

    const onClick = () => {
      if (moved) {
        moved = false;
        return;
      }
      onTapRef.current?.();
    };

    const active: AddEventListenerOptions = { passive: false };
    viewport.addEventListener('touchstart', onTouchStart, active);
    viewport.addEventListener('touchmove', onTouchMove, active);
    viewport.addEventListener('touchend', onTouchEnd);
    viewport.addEventListener('touchcancel', onTouchEnd);
    viewport.addEventListener('pointerdown', onPointerDown);
    viewport.addEventListener('pointermove', onPointerMove);
    viewport.addEventListener('pointerup', onPointerUp);
    viewport.addEventListener('pointercancel', onPointerUp);
    viewport.addEventListener('wheel', onWheel, active);
    viewport.addEventListener('click', onClick);
    return () => {
      viewport.removeEventListener('touchstart', onTouchStart, active);
      viewport.removeEventListener('touchmove', onTouchMove, active);
      viewport.removeEventListener('touchend', onTouchEnd);
      viewport.removeEventListener('touchcancel', onTouchEnd);
      viewport.removeEventListener('pointerdown', onPointerDown);
      viewport.removeEventListener('pointermove', onPointerMove);
      viewport.removeEventListener('pointerup', onPointerUp);
      viewport.removeEventListener('pointercancel', onPointerUp);
      viewport.removeEventListener('wheel', onWheel, active);
      viewport.removeEventListener('click', onClick);
    };
  }, []);

  return { viewportRef, imageRef, view };
}
