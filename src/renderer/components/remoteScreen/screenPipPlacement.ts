import { readScreenPref, writeScreenPref } from './screenPrefs';

/** 收起的小窗（标题「显示器 1（主屏）」那个浮窗）贴着屏幕边缘留的缝 */
export const PIP_EDGE_GAP = 12;
/** 小窗宽度固定 w-48；高度由标题栏和 16:9 画面决定，量不到时按这个算 */
export const PIP_WIDTH = 192;
export const PIP_FALLBACK_HEIGHT = 132;
/** 没拖过时小窗贴在右下角，离底边这么高：让开输入框 */
export const PIP_DOCK_BOTTOM = 80;

/** 可放范围：小窗左上角能到的最小、最大位置（CSS px） */
export interface PipBounds {
  minLeft: number;
  maxLeft: number;
  minTop: number;
  maxTop: number;
}

/** 在可放范围里的比例位置（0..1）：旋转屏幕、换设备后仍落在可见处 */
export interface PipPlacement {
  x: number;
  y: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

export function pipBounds(
  viewport: { width: number; height: number },
  size: { width: number; height: number }
): PipBounds {
  const minLeft = PIP_EDGE_GAP;
  const minTop = PIP_EDGE_GAP;
  return {
    minLeft,
    minTop,
    // 可视区比小窗还小时宁可顶着左上角，也不算出负数把人顶出屏幕
    maxLeft: Math.max(minLeft, viewport.width - PIP_EDGE_GAP - size.width),
    maxTop: Math.max(minTop, viewport.height - PIP_EDGE_GAP - size.height),
  };
}

export function placementToBox(
  placement: PipPlacement,
  bounds: PipBounds
): { left: number; top: number } {
  return {
    left: bounds.minLeft + placement.x * (bounds.maxLeft - bounds.minLeft),
    top: bounds.minTop + placement.y * (bounds.maxTop - bounds.minTop),
  };
}

export function boxToPlacement(left: number, top: number, bounds: PipBounds): PipPlacement {
  const spanX = bounds.maxLeft - bounds.minLeft;
  const spanY = bounds.maxTop - bounds.minTop;
  return {
    x: spanX > 0 ? clamp01((left - bounds.minLeft) / spanX) : 0,
    y: spanY > 0 ? clamp01((top - bounds.minTop) / spanY) : 0,
  };
}

/** 没拖过时那一处：右下角、让开输入框 */
export function dockedPlacement(
  viewport: { width: number; height: number },
  size: { width: number; height: number }
): PipPlacement {
  const bounds = pipBounds(viewport, size);
  return boxToPlacement(bounds.maxLeft, viewport.height - PIP_DOCK_BOTTOM - size.height, bounds);
}

/** null：这台电脑上还没拖过，贴着右下角 */
export function loadPipPlacement(): PipPlacement | null {
  try {
    const raw = JSON.parse(readScreenPref('pip-position') ?? 'null') as PipPlacement | null;
    if (raw && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      return { x: clamp01(raw.x), y: clamp01(raw.y) };
    }
  } catch {}
  return null;
}

export function savePipPlacement(placement: PipPlacement): void {
  writeScreenPref('pip-position', JSON.stringify(placement));
}
