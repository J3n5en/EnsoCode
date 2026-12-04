const holders = new Set<unknown>();
let reported = false;

const INPUT_ACTIVITY_THROTTLE_MS = 1_000;
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock']);
let lastActivitySentAt = -Infinity;

/**
 * 输入框里的草稿只在内存里，应用重启就丢：各输入框报自己有没有，
 * 汇总后只在有无变化时告诉 Main（自动重启据此先等）
 */
export function setUnsentDraft(holder: unknown, has: boolean): void {
  if (has) holders.add(holder);
  else holders.delete(holder);
  const next = holders.size > 0;
  if (next === reported) return;
  reported = next;
  window.electronAPI?.updater?.reportUnsentDraft?.(next);
}

/** 渲染层有键盘输入或 IME 组词时节流上报给 Main，首键立即发送 */
export function reportInputActivity(now = Date.now()): void {
  if (now - lastActivitySentAt < INPUT_ACTIVITY_THROTTLE_MS) return;
  lastActivitySentAt = now;
  window.electronAPI?.updater?.reportInputActivity?.();
}

/** 仅测试用：重置节流时间戳 */
export function resetInputActivityThrottle(): void {
  lastActivitySentAt = -Infinity;
}

/**
 * 全局监听键盘输入与 IME 组词（覆盖主输入框、Bot、秘书、问答、表单以及远程浏览器），
 * 通知 Main 暂缓自动更新重启。
 */
export function installInputActivityMonitor(target: EventTarget = window): () => void {
  const onInput = () => reportInputActivity();
  const onKeyDown = (event: Event) => {
    const key = (event as KeyboardEvent).key;
    if (key && MODIFIER_KEYS.has(key)) return;
    reportInputActivity();
  };
  const options = { capture: true } as const;
  target.addEventListener('keydown', onKeyDown, options);
  target.addEventListener('input', onInput, options);
  target.addEventListener('compositionstart', onInput, options);
  target.addEventListener('compositionupdate', onInput, options);
  return () => {
    target.removeEventListener('keydown', onKeyDown, options);
    target.removeEventListener('input', onInput, options);
    target.removeEventListener('compositionstart', onInput, options);
    target.removeEventListener('compositionupdate', onInput, options);
  };
}
