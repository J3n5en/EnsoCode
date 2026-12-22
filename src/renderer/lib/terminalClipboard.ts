import type { Terminal } from '@xterm/xterm';
import { copyText } from '@/lib/copyText';

/** 复制 xterm 当前选区，保留原始首尾空白 */
export function copyTerminalSelection(term: Terminal): void {
  const selection = term.getSelection();
  if (selection) void copyText(selection);
}

/** 从系统剪贴板读取并粘贴进 xterm；空剪贴板或读取失败时忽略 */
export async function pasteIntoTerminal(term: Terminal): Promise<void> {
  try {
    const text = await navigator.clipboard.readText();
    if (text) term.paste(text);
  } catch {
    // 剪贴板不可用或被拒绝
  }
}

/** 只处理 Ctrl/Cmd+Shift+C/V，不影响 Ctrl+C 的 SIGINT 与 Cmd+C 的默认复制 */
export function handleTerminalClipboardShortcut(term: Terminal, event: KeyboardEvent): boolean {
  if (event.type !== 'keydown' || !event.shiftKey || event.altKey) return true;
  if (!(event.ctrlKey || event.metaKey)) return true;
  const key = shortcutKey(event);
  if (!key) return true;
  event.preventDefault();
  if (key === 'c') copyTerminalSelection(term);
  else void pasteIntoTerminal(term);
  return false;
}

/** Latin 字符按键名识别以尊重键盘布局；IME 或非拉丁布局回退到物理键位 */
function shortcutKey(event: KeyboardEvent): 'c' | 'v' | null {
  const key = event.key.length === 1 ? event.key.toLowerCase() : '';
  if (key === 'c' || key === 'v') return key;
  if (key && key.charCodeAt(0) < 128) return null;
  if (event.code === 'KeyC') return 'c';
  if (event.code === 'KeyV') return 'v';
  return null;
}
