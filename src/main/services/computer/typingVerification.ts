import type { AxTreeNode } from '@shared/computer/axTree';
import type { TypingVerificationResult } from '@shared/computer/types';

export interface TypingProbeSnapshot {
  /** 目标当前获得焦点的 AX 元素；null 表示无焦点元素 */
  element: AxTreeNode | null;
  /** 本次 AX 探测是否成功可用；false 表示无权限、超时或后端不支持 */
  axAvailable: boolean;
}

export interface VerifyTypingInput {
  text: string;
  delivery: 'background' | 'foreground';
  before: TypingProbeSnapshot;
  after: TypingProbeSnapshot;
  /** 目标窗口号；用于识别焦点实际落在同应用其它窗口（目标窗口非 key） */
  targetWindowId?: number;
  /** 目标进程 pid；用于识别焦点实际落在其它进程 */
  targetPid?: number;
}

const SINGLE_LINE_ROLES = new Set([
  'axtextfield',
  'axsearchfield',
  'axcombobox',
  'textfield',
  'textbox',
  'searchfield',
  'searchbox',
  'combobox',
  'edit',
  'spinbutton',
]);
const TEXT_INPUT_ROLES = new Set([...SINGLE_LINE_ROLES, 'axtextarea', 'textarea']);
/** 值没变化时最多再等这么久：Chromium 系异步同步无障碍树，常比按键晚一百多毫秒 */
const VALUE_REFRESH_TIMEOUT_MS = 600;
const VALUE_REFRESH_POLL_MS = 60;

function normalizeRole(role: string | undefined): string {
  return (role ?? '').trim().toLowerCase();
}

function isSecureRole(node: AxTreeNode | null): boolean {
  const role = normalizeRole(node?.role);
  return role.includes('secure') || role.includes('password');
}

function isTextInputRole(node: AxTreeNode | null): boolean {
  if (!node || isSecureRole(node)) return false;
  return TEXT_INPUT_ROLES.has(normalizeRole(node.role));
}

function isSameElement(a: AxTreeNode | null, b: AxTreeNode | null): boolean {
  if (!a || !b) return false;
  if (a.ref && b.ref) return a.ref === b.ref;
  return (
    normalizeRole(a.role) === normalizeRole(b.role) &&
    (a.title ?? '') === (b.title ?? '') &&
    (a.description ?? '') === (b.description ?? '') &&
    a.pid === b.pid &&
    a.windowId === b.windowId
  );
}

function extractPrintableText(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = haystack.indexOf(needle, offset);
    if (idx === -1) return count;
    count += 1;
    offset = idx + needle.length;
  }
}

function textAppeared(before: string, after: string, printable: string): boolean {
  if (after === before) return false;
  if (after.includes(printable)) {
    if (!before.includes(printable)) return true;
    if (countOccurrences(after, printable) > countOccurrences(before, printable)) return true;
    if (after.length > before.length) return true;
  }
  const beforeLower = before.toLowerCase();
  const afterLower = after.toLowerCase();
  const printableLower = printable.toLowerCase();
  if (afterLower.includes(printableLower)) {
    if (!beforeLower.includes(printableLower)) return true;
    if (
      countOccurrences(afterLower, printableLower) > countOccurrences(beforeLower, printableLower)
    ) {
      return true;
    }
    if (after.length > before.length) return true;
  }
  return false;
}

function sharesTypedCharacter(before: string, after: string, printable: string): boolean {
  const beforeCounts = new Map<string, number>();
  for (const ch of before.toLowerCase()) {
    beforeCounts.set(ch, (beforeCounts.get(ch) ?? 0) + 1);
  }
  const afterCounts = new Map<string, number>();
  for (const ch of after.toLowerCase()) {
    afterCounts.set(ch, (afterCounts.get(ch) ?? 0) + 1);
  }
  for (const ch of printable.toLowerCase()) {
    if ((afterCounts.get(ch) ?? 0) > (beforeCounts.get(ch) ?? 0)) return true;
  }
  return false;
}

/**
 * 三态打字结果核验：
 * - landed：通过 AXValue 变化或聚焦控件状态明确确认输入已落入目标
 * - failed：确认输入被静默丢弃（可编辑文本框值完全未变、目标窗口非 key 或焦点在别的进程）
 * - unverifiable：无法通过 AX 核验（无 AX、密码框、非文本/画布控件、含回车提交等）
 */
export function verifyTyping(input: VerifyTypingInput): TypingVerificationResult {
  if (input.text.length === 0) {
    return { status: 'landed', reason: 'empty text' };
  }
  if (!input.before.axAvailable || !input.after.axAvailable) {
    return {
      status: 'unverifiable',
      reason: 'AX unavailable; cannot verify whether keystrokes landed',
    };
  }

  const beforeEl = input.before.element;
  const afterEl = input.after.element;

  if (
    input.targetPid !== undefined &&
    afterEl?.pid !== undefined &&
    afterEl.pid !== input.targetPid
  ) {
    return {
      status: 'failed',
      reason: `focused element belongs to process ${afterEl.pid}, not target process ${input.targetPid}; keystrokes did not land in target app`,
    };
  }
  if (
    input.targetWindowId !== undefined &&
    afterEl?.windowId !== undefined &&
    afterEl.windowId !== input.targetWindowId
  ) {
    return {
      status: 'failed',
      reason: `focused element belongs to window ${afterEl.windowId}, not target window ${input.targetWindowId} (window is not key); keystrokes did not land in target window`,
    };
  }

  if (isSecureRole(beforeEl) || isSecureRole(afterEl)) {
    const beforeLen = beforeEl?.value?.length ?? 0;
    const afterLen = afterEl?.value?.length ?? 0;
    if (typeof afterEl?.value === 'string' && afterLen > beforeLen) {
      return { status: 'landed', reason: 'secure text field value length increased after typing' };
    }
    return {
      status: 'unverifiable',
      reason: 'secure text field masks AXValue; cannot verify keystrokes',
    };
  }

  if (!beforeEl && !afterEl) {
    return {
      status: 'unverifiable',
      reason: 'no focused AX element reported by target; cannot verify keystrokes',
    };
  }
  if (!afterEl) {
    return {
      status: 'unverifiable',
      reason: 'focused AX element disappeared after typing; verify target state',
    };
  }

  const isTextRole = isTextInputRole(beforeEl) || isTextInputRole(afterEl);
  const hasReadableValue = typeof beforeEl?.value === 'string' || typeof afterEl.value === 'string';
  if (!isTextRole && !hasReadableValue) {
    return {
      status: 'unverifiable',
      reason: `focused element (${afterEl.role}) does not expose editable text via AXValue`,
    };
  }

  const beforeVal = beforeEl?.value ?? '';
  const afterVal = afterEl.value ?? '';
  const hasSubmit = /[\r\n]/u.test(input.text);
  const printable = extractPrintableText(input.text);

  if (printable.length === 0) {
    if (afterVal !== beforeVal) {
      return { status: 'landed', reason: 'focused element value changed after control keystroke' };
    }
    if (beforeEl && !isSameElement(beforeEl, afterEl)) {
      return { status: 'landed', reason: 'focus moved after control keystroke' };
    }
    return {
      status: 'unverifiable',
      reason: 'control-only keystrokes cannot be reliably verified via AXValue',
    };
  }

  if (afterVal !== beforeVal) {
    if (textAppeared(beforeVal, afterVal, printable)) {
      return { status: 'landed', reason: 'typed text confirmed in focused AX element value' };
    }
    if (hasSubmit && afterVal.length < beforeVal.length) {
      return {
        status: 'unverifiable',
        reason: 'text included newline/enter and focused field value was cleared or shortened',
      };
    }
    if (
      afterVal.length > beforeVal.length &&
      sharesTypedCharacter(beforeVal, afterVal, printable)
    ) {
      return {
        status: 'landed',
        reason: 'focused AX element value grew with typed characters',
      };
    }
    return {
      status: 'unverifiable',
      reason: 'focused AX element value changed, but typed text could not be matched',
    };
  }

  if (beforeEl && !isSameElement(beforeEl, afterEl)) {
    return {
      status: 'unverifiable',
      reason: 'focus moved to another element during typing; verify target state',
    };
  }
  if (hasSubmit) {
    return {
      status: 'unverifiable',
      reason: 'text included newline/enter which may have submitted and cleared the field',
    };
  }
  // 误报 failed 会让模型重打一遍，文字或命令就输了两次。多行控件常是终端或代码编辑器的输入代理：
  // xterm / Monaco 的隐藏 textarea 恒为空，密码提示不回显；UIA 把它们也报成单行 Edit
  if (
    !SINGLE_LINE_ROLES.has(normalizeRole(afterEl.role)) ||
    (input.delivery === 'foreground' && afterVal === '')
  ) {
    return {
      status: 'unverifiable',
      reason: `focused element (${afterEl.role}) did not reflect the typed text; terminals and code editors never do, so take a screenshot before typing it again`,
    };
  }
  return {
    status: 'failed',
    reason:
      input.delivery === 'background'
        ? 'focused text element value did not change after background typing; keystrokes were silently dropped (target window may not be key)'
        : 'focused text element value did not change after typing; keystrokes did not land',
  };
}

/** 反复探测直到结果不再是 failed 或到点，避免把 AXValue 晚刷新误报成丢键 */
export async function verifyTypingSettled(
  input: Omit<VerifyTypingInput, 'after'>,
  probe: () => Promise<TypingProbeSnapshot>
): Promise<TypingVerificationResult> {
  const deadline = Date.now() + VALUE_REFRESH_TIMEOUT_MS;
  while (true) {
    const result = verifyTyping({ ...input, after: await probe() });
    if (result.status !== 'failed' || Date.now() >= deadline) return result;
    await new Promise((resolve) => setTimeout(resolve, VALUE_REFRESH_POLL_MS));
  }
}
