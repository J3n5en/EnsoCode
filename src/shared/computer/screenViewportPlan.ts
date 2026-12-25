import {
  REMOTE_SCREEN_LIMITS,
  type RemoteScreenScaleMode,
  type RemoteScreenWindow,
} from './remoteScreen';
import { computeStageBaseSize, MAX_STAGE_ZOOM, MIN_STAGE_ZOOM } from './remoteScreenTransform';

export interface StreamSizeBudget {
  maxWidth: number;
  maxHeight: number;
}

export interface AdaptiveStreamSizeInput {
  viewportWidth: number;
  viewportHeight: number;
  dpr: number;
  scaleMode: RemoteScreenScaleMode;
  zoom: number;
  ceiling: StreamSizeBudget;
  sourceWidth: number;
  sourceHeight: number;
}

const MAX_EFFECTIVE_DPR = 4;
const MACROBLOCK_ALIGNMENT = 16;
const DEFAULT_RESIZE_THRESHOLD_RATIO = 0.12;
const MIN_REASONABLE_WINDOW_WIDTH = 200;
const MIN_REASONABLE_WINDOW_HEIGHT = 160;

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function alignDimension16(raw: number, min: number, max: number): number {
  const clamped = clampNumber(raw, min, max);
  // 向上取整：流比显示区小一点就要放大，文字会发虚
  const rounded = Math.ceil(clamped / MACROBLOCK_ALIGNMENT) * MACROBLOCK_ALIGNMENT;
  if (rounded > max) {
    const floored = Math.floor(max / MACROBLOCK_ALIGNMENT) * MACROBLOCK_ALIGNMENT;
    return floored >= min ? floored : Math.floor(max);
  }
  return rounded;
}

function isReasonableWindow(window: RemoteScreenWindow): boolean {
  return (
    window.id.trim().length > 0 &&
    Number.isFinite(window.width) &&
    Number.isFinite(window.height) &&
    window.width >= MIN_REASONABLE_WINDOW_WIDTH &&
    window.height >= MIN_REASONABLE_WINDOW_HEIGHT
  );
}

export function computeAdaptiveStreamSize(input: AdaptiveStreamSizeInput): StreamSizeBudget {
  const ceilW = clampNumber(
    Number.isFinite(input.ceiling.maxWidth)
      ? input.ceiling.maxWidth
      : REMOTE_SCREEN_LIMITS.maxWidth,
    REMOTE_SCREEN_LIMITS.minWidth,
    REMOTE_SCREEN_LIMITS.maxWidth
  );
  const ceilH = clampNumber(
    Number.isFinite(input.ceiling.maxHeight)
      ? input.ceiling.maxHeight
      : REMOTE_SCREEN_LIMITS.maxHeight,
    REMOTE_SCREEN_LIMITS.minHeight,
    REMOTE_SCREEN_LIMITS.maxHeight
  );

  if (
    !Number.isFinite(input.viewportWidth) ||
    !Number.isFinite(input.viewportHeight) ||
    input.viewportWidth <= 0 ||
    input.viewportHeight <= 0
  ) {
    return {
      maxWidth: alignDimension16(ceilW, REMOTE_SCREEN_LIMITS.minWidth, ceilW),
      maxHeight: alignDimension16(ceilH, REMOTE_SCREEN_LIMITS.minHeight, ceilH),
    };
  }

  const effectiveDpr = Number.isFinite(input.dpr)
    ? clampNumber(input.dpr, 1, MAX_EFFECTIVE_DPR)
    : 1;
  const effectiveZoom = Number.isFinite(input.zoom)
    ? clampNumber(input.zoom, MIN_STAGE_ZOOM, MAX_STAGE_ZOOM)
    : MIN_STAGE_ZOOM;

  let baseWidth = input.viewportWidth;
  let baseHeight = input.viewportHeight;

  if (
    Number.isFinite(input.sourceWidth) &&
    Number.isFinite(input.sourceHeight) &&
    input.sourceWidth > 0 &&
    input.sourceHeight > 0
  ) {
    const base = computeStageBaseSize(
      input.viewportWidth,
      input.viewportHeight,
      input.sourceWidth,
      input.sourceHeight,
      input.scaleMode
    );
    if (base.width > 0 && base.height > 0) {
      baseWidth = base.width;
      baseHeight = base.height;
    }
  }

  const demandWidth = baseWidth * effectiveDpr * effectiveZoom;
  const demandHeight = baseHeight * effectiveDpr * effectiveZoom;

  // 档位上限按横屏写的，竖向画面要把长短边对调，否则高度先被卡住
  const portrait = demandHeight > demandWidth;
  const longSide = Math.max(ceilW, ceilH);
  const shortSide = Math.min(ceilW, ceilH);

  return {
    maxWidth: alignDimension16(
      demandWidth,
      REMOTE_SCREEN_LIMITS.minWidth,
      portrait ? shortSide : longSide
    ),
    maxHeight: alignDimension16(
      demandHeight,
      REMOTE_SCREEN_LIMITS.minHeight,
      portrait ? longSide : shortSide
    ),
  };
}

export function shouldNegotiateAdaptiveResize(
  current: StreamSizeBudget,
  next: StreamSizeBudget,
  thresholdRatio = DEFAULT_RESIZE_THRESHOLD_RATIO
): boolean {
  if (
    !Number.isFinite(next.maxWidth) ||
    !Number.isFinite(next.maxHeight) ||
    next.maxWidth <= 0 ||
    next.maxHeight <= 0
  ) {
    return false;
  }
  if (
    !Number.isFinite(current.maxWidth) ||
    !Number.isFinite(current.maxHeight) ||
    current.maxWidth <= 0 ||
    current.maxHeight <= 0
  ) {
    return true;
  }
  if (current.maxWidth === next.maxWidth && current.maxHeight === next.maxHeight) {
    return false;
  }
  // 变大一点也要跟上，否则画面会被放大显示；只有变小才攒够幅度再调
  if (next.maxWidth > current.maxWidth || next.maxHeight > current.maxHeight) {
    return true;
  }
  const threshold =
    Number.isFinite(thresholdRatio) && thresholdRatio >= 0
      ? thresholdRatio
      : DEFAULT_RESIZE_THRESHOLD_RATIO;
  const widthDeltaRatio = (current.maxWidth - next.maxWidth) / current.maxWidth;
  const heightDeltaRatio = (current.maxHeight - next.maxHeight) / current.maxHeight;
  return widthDeltaRatio >= threshold || heightDeltaRatio >= threshold;
}

export function isPortraitViewport(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false;
  }
  return height > width;
}

export function pickPortraitFocusWindow(
  windows: readonly RemoteScreenWindow[],
  activeSourceId: string | null
): RemoteScreenWindow | null {
  const candidates = windows.filter(isReasonableWindow);
  if (candidates.length === 0) {
    return null;
  }

  const focused = candidates.find((win) => win.focused === true);
  if (focused) {
    return focused.id === activeSourceId ? null : focused;
  }

  if (activeSourceId !== null && windows.some((win) => win.id === activeSourceId)) {
    return null;
  }

  return candidates[0];
}
