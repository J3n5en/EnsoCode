import type { SourceRect } from '@shared/computer/remoteScreen';
import { axEnablementAttribute } from './axEnablement';

/** 焦点元素里判断「能不能打字」需要的部分；内容和标题一概不读 */
export interface FocusedField {
  role: string;
  writable: boolean;
  bounds?: SourceRect;
}

export interface FocusProbe {
  field: FocusedField | null;
  /** Electron 应用的标志：平时不给焦点，要写 AXManualAccessibility 才给 */
  manualSettable: boolean;
}

// 复选框、滑块也报告 AXValue 可写，所以要先认角色
const TEXT_ROLES = new Set(['AXTextField', 'AXTextArea', 'AXComboBox']);

/** 终端的文字区报告 AXValue 不可写，和只读文字分不开，只能按应用认 */
const TERMINALS = new Set(['com.apple.Terminal', 'com.googlecode.iterm2', 'com.mitchellh.ghostty']);

function covers(bounds: SourceRect | undefined, point: { x: number; y: number }): boolean {
  return (
    bounds !== undefined &&
    point.x >= bounds.x &&
    point.y >= bounds.y &&
    point.x <= bounds.x + bounds.width &&
    point.y <= bounds.y + bounds.height
  );
}

/**
 * 刚点的这一下是不是落进了能打字的地方。
 * 落点不在焦点元素里，说明焦点是原来就有的或电脑自己切的，不算。
 */
export function isTypingTarget({
  probe: { field, manualSettable },
  bundleId,
  point,
  textCursor,
}: {
  probe: FocusProbe;
  bundleId: string;
  point: { x: number; y: number };
  /** 电脑光标现在是不是 I 形 */
  textCursor: () => boolean;
}): boolean {
  if (field && TEXT_ROLES.has(field.role) && field.writable) {
    // 网页终端的输入框只有光标处一小格，落点多半在它外面
    return covers(field.bounds, point) || textCursor();
  }
  if (field) {
    return TERMINALS.has(bundleId) && field.role === 'AXTextArea' && covers(field.bounds, point);
  }
  // Chrome 和 Electron 默认不给焦点；强开会让 VS Code 等切到读屏模式并变慢，所以改看光标。
  // 代价是点网页正文这类可选中的文字也会算
  return axEnablementAttribute({ manualSettable, bundleId }) !== undefined && textCursor();
}
