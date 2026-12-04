/** 图片预览缩放的纯计算。坐标都以图片布局中心为原点，变换为 translate3d(x, y, 0) scale(zoom)，变换原点在图片中心 */

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface ZoomView {
  zoom: number;
  x: number;
  y: number;
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 5;
export const IDENTITY_VIEW: ZoomView = { zoom: 1, x: 0, y: 0 };

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function clampZoom(zoom: number): number {
  return clamp(zoom, MIN_ZOOM, MAX_ZOOM);
}

export function pointerDistance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** 双指缩放：起始倍率 × 当前指距 / 起始指距，夹在 1x–5x */
export function pinchZoom(startZoom: number, startDistance: number, distance: number): number {
  if (startDistance <= 0) return clampZoom(startZoom);
  return clampZoom((startZoom * distance) / startDistance);
}

/** 居中的图片放大后每个方向最多能平移多远：放大后仍装得下视口的方向不能动 */
export function panBounds(content: Size, viewport: Size, zoom: number): Point {
  return {
    x: Math.max(0, (content.width * zoom - viewport.width) / 2),
    y: Math.max(0, (content.height * zoom - viewport.height) / 2),
  };
}

export function clampPan(view: ZoomView, bounds: Point): ZoomView {
  return {
    zoom: view.zoom,
    x: clamp(view.x, -bounds.x, bounds.x),
    y: clamp(view.y, -bounds.y, bounds.y),
  };
}

/** 换到新倍率，同时让 point（相对图片布局中心）下的那一点留在原地 */
export function zoomAbout(view: ZoomView, zoom: number, point: Point): ZoomView {
  const ratio = zoom / view.zoom;
  return {
    zoom,
    x: point.x - ratio * (point.x - view.x),
    y: point.y - ratio * (point.y - view.y),
  };
}

/** 平移量取到 0.01px：浮点误差不会写成 1e-15px 这种指数形式 */
const px = (value: number) => Math.round(value * 100) / 100;

export function zoomTransform(view: ZoomView): string {
  return `translate3d(${px(view.x)}px, ${px(view.y)}px, 0) scale(${view.zoom})`;
}
