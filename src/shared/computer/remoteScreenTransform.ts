import { type ContainerRect, clamp01, type RemoteScreenScaleMode } from './remoteScreen';

export interface StageTransform {
  scaleMode: RemoteScreenScaleMode;
  zoom: number;
  panX: number;
  panY: number;
}

export interface StageSize {
  width: number;
  height: number;
}

export interface StagePan {
  panX: number;
  panY: number;
}

export interface PinchGestureInput {
  startTransform: StageTransform;
  container: ContainerRect;
  contentW: number;
  contentH: number;
  startDistance: number;
  currentDistance: number;
  startMidX: number;
  startMidY: number;
  currentMidX: number;
  currentMidY: number;
}

export const MIN_STAGE_ZOOM = 0.5;
export const MAX_STAGE_ZOOM = 4;

export const DEFAULT_STAGE_TRANSFORM: Readonly<StageTransform> = Object.freeze({
  scaleMode: 'fit',
  zoom: 1,
  panX: 0,
  panY: 0,
});

const PAN_BOUND_EPSILON = 1e-6;
const CAN_PAN_EPSILON = 1e-3;

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampStageZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MIN_STAGE_ZOOM;
  return clampNumber(zoom, MIN_STAGE_ZOOM, MAX_STAGE_ZOOM);
}

export function clampStageTransform(
  transform: StageTransform,
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number
): StageTransform {
  const zoom = clampStageZoom(transform.zoom);
  const base = computeStageBaseSize(
    containerW,
    containerH,
    contentW,
    contentH,
    transform.scaleMode
  );
  const pan = clampStagePan(
    transform.panX,
    transform.panY,
    containerW,
    containerH,
    base.width,
    base.height,
    zoom
  );
  return {
    scaleMode: transform.scaleMode,
    zoom,
    panX: pan.panX,
    panY: pan.panY,
  };
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function hasPositiveDimensions(
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number
): boolean {
  return (
    Number.isFinite(containerW) &&
    Number.isFinite(containerH) &&
    Number.isFinite(contentW) &&
    Number.isFinite(contentH) &&
    containerW > 0 &&
    containerH > 0 &&
    contentW > 0 &&
    contentH > 0
  );
}

export function computeStageBaseSize(
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number,
  scaleMode: RemoteScreenScaleMode
): StageSize {
  if (!hasPositiveDimensions(containerW, containerH, contentW, contentH)) {
    return { width: 0, height: 0 };
  }
  switch (scaleMode) {
    case 'fit': {
      const scale = Math.min(containerW / contentW, containerH / contentH);
      return { width: contentW * scale, height: contentH * scale };
    }
    case 'fill': {
      const scale = Math.max(containerW / contentW, containerH / contentH);
      return { width: contentW * scale, height: contentH * scale };
    }
    case 'original':
      return { width: contentW, height: contentH };
    default: {
      const _exhaustive: never = scaleMode;
      return _exhaustive;
    }
  }
}

export function clampStagePan(
  panX: number,
  panY: number,
  containerW: number,
  containerH: number,
  baseW: number,
  baseH: number,
  zoom: number
): StagePan {
  if (!hasPositiveDimensions(containerW, containerH, baseW, baseH)) {
    return { panX: 0, panY: 0 };
  }
  const safeZoom = clampStageZoom(zoom);
  const renderedW = baseW * safeZoom;
  const renderedH = baseH * safeZoom;
  const rawMaxPanX = (renderedW - containerW) / 2;
  const rawMaxPanY = (renderedH - containerH) / 2;
  const maxPanX = rawMaxPanX > PAN_BOUND_EPSILON ? rawMaxPanX : 0;
  const maxPanY = rawMaxPanY > PAN_BOUND_EPSILON ? rawMaxPanY : 0;
  const safePanX = Number.isFinite(panX) ? panX : 0;
  const safePanY = Number.isFinite(panY) ? panY : 0;
  return {
    panX: maxPanX === 0 ? 0 : normalizeZero(clampNumber(safePanX, -maxPanX, maxPanX)),
    panY: maxPanY === 0 ? 0 : normalizeZero(clampNumber(safePanY, -maxPanY, maxPanY)),
  };
}

export function computeStageRenderedRect(
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number,
  transform: StageTransform
): ContainerRect {
  const base = computeStageBaseSize(
    containerW,
    containerH,
    contentW,
    contentH,
    transform.scaleMode
  );
  if (base.width <= 0 || base.height <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const zoom = clampStageZoom(transform.zoom);
  const width = base.width * zoom;
  const height = base.height * zoom;
  const { panX, panY } = clampStagePan(
    transform.panX,
    transform.panY,
    containerW,
    containerH,
    base.width,
    base.height,
    zoom
  );
  return {
    left: normalizeZero((containerW - width) / 2 + panX),
    top: normalizeZero((containerH - height) / 2 + panY),
    width,
    height,
  };
}

export function clientPointToNormalizedTransformed(
  clientX: number,
  clientY: number,
  container: ContainerRect,
  contentW: number,
  contentH: number,
  transform: StageTransform
): { fx: number; fy: number; inside: boolean } {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(container.left) ||
    !Number.isFinite(container.top)
  ) {
    return { fx: 0, fy: 0, inside: false };
  }
  const rect = computeStageRenderedRect(
    container.width,
    container.height,
    contentW,
    contentH,
    transform
  );
  if (rect.width <= 0 || rect.height <= 0) {
    return { fx: 0, fy: 0, inside: false };
  }
  const localX = clientX - container.left;
  const localY = clientY - container.top;
  const rawFx = (localX - rect.left) / rect.width;
  const rawFy = (localY - rect.top) / rect.height;
  const inContainer =
    localX >= 0 && localX <= container.width && localY >= 0 && localY <= container.height;
  const inContent = rawFx >= 0 && rawFx <= 1 && rawFy >= 0 && rawFy <= 1;
  return {
    fx: clamp01(rawFx),
    fy: clamp01(rawFy),
    inside: inContainer && inContent,
  };
}

export function normalizedToTransformedPosition(
  fx: number,
  fy: number,
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number,
  transform: StageTransform
): { x: number; y: number } {
  const rect = computeStageRenderedRect(containerW, containerH, contentW, contentH, transform);
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0 };
  }
  return {
    x: rect.left + clamp01(fx) * rect.width,
    y: rect.top + clamp01(fy) * rect.height,
  };
}

export function applyPinchGesture(input: PinchGestureInput): StageTransform {
  const {
    startTransform,
    container,
    contentW,
    contentH,
    startDistance,
    currentDistance,
    startMidX,
    startMidY,
    currentMidX,
    currentMidY,
  } = input;
  const base = computeStageBaseSize(
    container.width,
    container.height,
    contentW,
    contentH,
    startTransform.scaleMode
  );
  const startZoom = clampStageZoom(startTransform.zoom);
  const clampedStartPan = clampStagePan(
    startTransform.panX,
    startTransform.panY,
    container.width,
    container.height,
    base.width,
    base.height,
    startZoom
  );
  if (
    base.width <= 0 ||
    base.height <= 0 ||
    !Number.isFinite(startDistance) ||
    !Number.isFinite(currentDistance) ||
    startDistance <= 0 ||
    currentDistance <= 0 ||
    !Number.isFinite(startMidX) ||
    !Number.isFinite(startMidY) ||
    !Number.isFinite(currentMidX) ||
    !Number.isFinite(currentMidY) ||
    !Number.isFinite(container.left) ||
    !Number.isFinite(container.top)
  ) {
    return {
      scaleMode: startTransform.scaleMode,
      zoom: startZoom,
      panX: clampedStartPan.panX,
      panY: clampedStartPan.panY,
    };
  }

  const startWidth = base.width * startZoom;
  const startHeight = base.height * startZoom;
  const startLeft = (container.width - startWidth) / 2 + clampedStartPan.panX;
  const startTop = (container.height - startHeight) / 2 + clampedStartPan.panY;

  const startLocalX = startMidX - container.left;
  const startLocalY = startMidY - container.top;
  const anchorFx = (startLocalX - startLeft) / startWidth;
  const anchorFy = (startLocalY - startTop) / startHeight;

  const nextZoom = clampStageZoom(startZoom * (currentDistance / startDistance));
  const nextWidth = base.width * nextZoom;
  const nextHeight = base.height * nextZoom;

  const currentLocalX = currentMidX - container.left;
  const currentLocalY = currentMidY - container.top;
  const nextLeft = currentLocalX - anchorFx * nextWidth;
  const nextTop = currentLocalY - anchorFy * nextHeight;
  const rawPanX = nextLeft - (container.width - nextWidth) / 2;
  const rawPanY = nextTop - (container.height - nextHeight) / 2;

  const { panX, panY } = clampStagePan(
    rawPanX,
    rawPanY,
    container.width,
    container.height,
    base.width,
    base.height,
    nextZoom
  );
  return {
    scaleMode: startTransform.scaleMode,
    zoom: nextZoom,
    panX,
    panY,
  };
}

export function applyPanDelta(
  transform: StageTransform,
  dx: number,
  dy: number,
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number
): StageTransform {
  const base = computeStageBaseSize(
    containerW,
    containerH,
    contentW,
    contentH,
    transform.scaleMode
  );
  const zoom = clampStageZoom(transform.zoom);
  const currentPan = clampStagePan(
    transform.panX,
    transform.panY,
    containerW,
    containerH,
    base.width,
    base.height,
    zoom
  );
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;
  const nextPan = clampStagePan(
    currentPan.panX + safeDx,
    currentPan.panY + safeDy,
    containerW,
    containerH,
    base.width,
    base.height,
    zoom
  );
  return {
    scaleMode: transform.scaleMode,
    zoom,
    panX: nextPan.panX,
    panY: nextPan.panY,
  };
}

/** 光标离画面区边缘不足 margin 时，画面还要平移多少才够；画面到头就只移到头 */
export function cursorFollowGap(
  cursor: { fx: number; fy: number },
  margin: number,
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number,
  transform: StageTransform
): { dx: number; dy: number } {
  const size = [containerW, containerH, contentW, contentH] as const;
  const { x, y } = normalizedToTransformedPosition(cursor.fx, cursor.fy, ...size, transform);
  const missing = (at: number, length: number) => {
    // 键盘开着的横屏画面区很矮，两边都留满就没有中间了
    const inset = Math.min(margin, length / 4);
    return clampNumber(at, inset, length - inset) - at;
  };
  const from = applyPanDelta(transform, 0, 0, ...size);
  const to = applyPanDelta(from, missing(x, containerW), missing(y, containerH), ...size);
  return { dx: to.panX - from.panX, dy: to.panY - from.panY };
}

export function canPanStage(
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number,
  transform: StageTransform
): boolean {
  const base = computeStageBaseSize(
    containerW,
    containerH,
    contentW,
    contentH,
    transform.scaleMode
  );
  if (base.width <= 0 || base.height <= 0) {
    return false;
  }
  const zoom = clampStageZoom(transform.zoom);
  return (
    base.width * zoom > containerW + CAN_PAN_EPSILON ||
    base.height * zoom > containerH + CAN_PAN_EPSILON
  );
}
