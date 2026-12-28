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

function ceilAlign16(raw: number, min: number, max: number): number {
  const clamped = clampNumber(raw, min, max);
  const rounded = Math.ceil(clamped / MACROBLOCK_ALIGNMENT) * MACROBLOCK_ALIGNMENT;
  if (rounded > max) {
    const floored = Math.floor(max / MACROBLOCK_ALIGNMENT) * MACROBLOCK_ALIGNMENT;
    return floored >= min ? floored : Math.floor(max);
  }
  return rounded;
}

function alignDimension16(raw: number, min: number, max: number): number {
  return ceilAlign16(raw, min, max);
}

/**
 * 将横屏书写的画质上限（如 1920×1200）按目标画面的长宽比对齐：
 * 竖屏且比标准 16:10 更修长（如 20:9 手机虚拟屏）时按同像素面积预算换算高宽上限，
 * 避免 1056×2196（2.32M px）在 1920×1200（2.30M px）档位被高度硬卡成 922×1920 二次缩放发虚。
 */
export function orientCeilingForSource(
  ceiling: StreamSizeBudget,
  source: { width: number; height: number }
): StreamSizeBudget {
  const ceilW = clampNumber(
    Number.isFinite(ceiling.maxWidth) ? ceiling.maxWidth : REMOTE_SCREEN_LIMITS.maxWidth,
    REMOTE_SCREEN_LIMITS.minWidth,
    REMOTE_SCREEN_LIMITS.maxWidth
  );
  const ceilH = clampNumber(
    Number.isFinite(ceiling.maxHeight) ? ceiling.maxHeight : REMOTE_SCREEN_LIMITS.maxHeight,
    REMOTE_SCREEN_LIMITS.minHeight,
    REMOTE_SCREEN_LIMITS.maxHeight
  );
  const validSource =
    Number.isFinite(source.width) &&
    Number.isFinite(source.height) &&
    source.width > 0 &&
    source.height > 0;
  if (!validSource || source.height <= source.width) {
    return { maxWidth: ceilW, maxHeight: ceilH };
  }
  const longSide = Math.max(ceilW, ceilH);
  const shortSide = Math.min(ceilW, ceilH);
  const tallRatio = source.height / source.width;
  if (tallRatio <= longSide / shortSide) {
    return { maxWidth: shortSide, maxHeight: longSide };
  }
  const maxPortraitLongSide = Math.min(REMOTE_SCREEN_LIMITS.maxHeight, Math.round(longSide * 1.35));
  const maxHeight = ceilAlign16(
    Math.min(shortSide * tallRatio, maxPortraitLongSide),
    longSide,
    REMOTE_SCREEN_LIMITS.maxHeight
  );
  return { maxWidth: shortSide, maxHeight };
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

  // 档位上限按横屏写的，竖向画面要把长短边对调；超修长竖屏（20:9 手机等）按同像素面积预算放开高度，避免二次缩放发虚
  const portrait = demandHeight > demandWidth;
  const oriented = portrait
    ? orientCeilingForSource(
        { maxWidth: ceilW, maxHeight: ceilH },
        { width: demandWidth, height: demandHeight }
      )
    : { maxWidth: Math.max(ceilW, ceilH), maxHeight: Math.min(ceilW, ceilH) };

  return {
    maxWidth: alignDimension16(demandWidth, REMOTE_SCREEN_LIMITS.minWidth, oriented.maxWidth),
    maxHeight: alignDimension16(demandHeight, REMOTE_SCREEN_LIMITS.minHeight, oriented.maxHeight),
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
