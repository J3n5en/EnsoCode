import {
  clampStageTransform,
  computeStageRenderedRect,
  MAX_STAGE_ZOOM,
  MIN_STAGE_ZOOM,
  type StageSize,
  type StageTransform,
} from '@shared/computer/remoteScreenTransform';

export interface KeyboardShiftInput {
  /** 键盘弹出前的基准舞台尺寸 */
  baseStage: StageSize;
  /** 键盘弹出后的当前可见舞台尺寸 */
  currentStage: StageSize;
  /** 远端画面内容尺寸 */
  content: StageSize;
  /** 键盘弹出前保存的画布变换 */
  baseTransform: StageTransform;
  /** 输入框 / 光标的归一化坐标（0..1） */
  focus: { fx: number; fy: number };
}

/** 舞台被键盘压矮超过此像素才启用防缩放上移 */
export const MIN_KEYBOARD_SHRINK_PX = 80;
/** 输入法模式无系统软键盘时，额外预留给裸键盘条的防误触发余量 */
const IME_BAR_SHRINK_MARGIN_PX = 40;
/** 输入框在键盘上方可见区中保留的最小安全边距 */
const EDGE_MARGIN_PX = 36;
/** 需要上移时，把输入框放到可见区偏下 68% 的舒适阅读位置（留出上方上下文） */
const TARGET_BOTTOM_RATIO = 0.68;

/**
 * 计算当前键盘状态下触发防缩放平移所需的最小高度缩减量：
 * - `ime` 模式下当系统软键盘已收起（`softKeyboardInset < MIN_KEYBOARD_SHRINK_PX`）时，
 *   底部辅助条与实时输入条自身高度（约 80~130px）不应触发或维持画面放大；
 *   Android `adjustResize` 虽然 `softKeyboardInset === 0`，但真实键盘弹起时缩减量会显著超过底部条高度。
 */
export function resolveMinKeyboardShrinkPx(
  keyboardMode: 'ime' | 'computer',
  softKeyboardInset: number,
  bottomBarHeight: number
): number {
  if (keyboardMode === 'ime' && softKeyboardInset < MIN_KEYBOARD_SHRINK_PX) {
    const safeBar = Number.isFinite(bottomBarHeight) && bottomBarHeight > 0 ? bottomBarHeight : 0;
    return Math.max(MIN_KEYBOARD_SHRINK_PX, safeBar + IME_BAR_SHRINK_MARGIN_PX);
  }
  return MIN_KEYBOARD_SHRINK_PX;
}

/**
 * 软键盘弹起时避免整个桌面被 fit 缩放成邮票：
 * - 通过等价补偿 zoom 维持键盘弹出前的实际画面字号大小；
 * - 优先保持原位（顶部对齐），只有当输入点会被键盘或顶边遮住时才计算最小 panY 移入可见区；
 * - 仍经 clampStageTransform 钳制，与点击映射、波纹、拖拽共享完全一致的坐标系。
 */
export function computeKeyboardShiftTransform(input: KeyboardShiftInput): StageTransform | null {
  const { baseStage, currentStage, content, baseTransform, focus } = input;
  if (
    baseStage.width <= 0 ||
    baseStage.height <= 0 ||
    currentStage.width <= 0 ||
    currentStage.height <= 0 ||
    content.width <= 0 ||
    content.height <= 0
  ) {
    return null;
  }
  if (baseStage.height - currentStage.height < MIN_KEYBOARD_SHRINK_PX) {
    return null;
  }

  const prevRect = computeStageRenderedRect(
    baseStage.width,
    baseStage.height,
    content.width,
    content.height,
    baseTransform
  );
  const unitRect = computeStageRenderedRect(
    currentStage.width,
    currentStage.height,
    content.width,
    content.height,
    { ...baseTransform, zoom: 1, panX: 0, panY: 0 }
  );
  if (prevRect.height <= 0 || unitRect.height <= 0) return null;

  const targetZoom = Math.min(
    MAX_STAGE_ZOOM,
    Math.max(MIN_STAGE_ZOOM, prevRect.height / unitRect.height)
  );

  // 先算出“保持原顶部位置不变”时，在新舞台里对应的 panY：
  // prevRect.top = (baseStage.height - prevRect.height)/2 + baseTransform.panY
  // newRect.top  = (currentStage.height - newH)/2 + panY
  // 要让 newRect.top === prevRect.top -> panY = prevRect.top - (currentStage.height - newH)/2
  const scaledHeight = unitRect.height * targetZoom;
  const scaledWidth = unitRect.width * targetZoom;
  const preserveTopPanY = prevRect.top - (currentStage.height - scaledHeight) / 2;
  const preserveLeftPanX = prevRect.left - (currentStage.width - scaledWidth) / 2;

  const fy = Math.min(1, Math.max(0, Number.isFinite(focus.fy) ? focus.fy : 0.5));
  const fx = Math.min(1, Math.max(0, Number.isFinite(focus.fx) ? focus.fx : 0.5));

  const margin = Math.min(EDGE_MARGIN_PX, currentStage.height * 0.25);
  const focusYAtPreserved = prevRect.top + fy * scaledHeight;

  let nextPanY = preserveTopPanY;
  if (focusYAtPreserved > currentStage.height - margin) {
    // 输入框落进键盘遮挡区：上移画面，把输入点放到可见区 68% 处（留足上方对话上下文）
    const desiredY = Math.max(
      margin,
      Math.min(currentStage.height - margin, currentStage.height * TARGET_BOTTOM_RATIO)
    );
    nextPanY = desiredY - fy * scaledHeight - (currentStage.height - scaledHeight) / 2;
  } else if (focusYAtPreserved < margin) {
    // 输入框跑到了顶边之上：下移画面使其完整露出
    nextPanY = margin - fy * scaledHeight - (currentStage.height - scaledHeight) / 2;
  }

  let nextPanX = preserveLeftPanX;
  const focusXAtPreserved = prevRect.left + fx * scaledWidth;
  if (focusXAtPreserved < margin || focusXAtPreserved > currentStage.width - margin) {
    nextPanX = currentStage.width / 2 - fx * scaledWidth - (currentStage.width - scaledWidth) / 2;
  }

  return clampStageTransform(
    {
      scaleMode: baseTransform.scaleMode,
      zoom: targetZoom,
      panX: nextPanX,
      panY: nextPanY,
    },
    currentStage.width,
    currentStage.height,
    content.width,
    content.height
  );
}
