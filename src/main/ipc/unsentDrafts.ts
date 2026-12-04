import { ipcMain, type RendererContents } from '@platform';
import { IPC_CHANNELS } from '@shared/types/ipc';

/** 报了「有未发送草稿」的 renderer；窗口 / 远端页面关掉即撤 */
const withDraft = new Set<number>();
/** 各 renderer 最近一次收到键盘输入 / IME 组词的时间戳（Main 时钟） */
const lastInputBySender = new Map<number, number>();
const watched = new Set<number>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function watchSender(sender: RendererContents): void {
  if (watched.has(sender.id)) return;
  watched.add(sender.id);
  sender.once('destroyed', () => {
    const hadDraft = withDraft.delete(sender.id);
    const hadInput = lastInputBySender.delete(sender.id);
    watched.delete(sender.id);
    if (hadDraft || hadInput) notifyListeners();
  });
}

/** 有输入框里重启后会丢的草稿：自动重启先等 */
export function anyUnsentDraft(): boolean {
  return withDraft.size > 0;
}

/** 任意本地或远程 renderer 最近 withinMs 内有过键盘输入或 IME 组词 */
export function anyRendererInputActive(withinMs: number, now = Date.now()): boolean {
  for (const [id, at] of lastInputBySender) {
    if (now - at < withinMs) return true;
    lastInputBySender.delete(id);
  }
  return false;
}

/** 订阅草稿或输入活跃变更，供自动更新器即时重置/重评空闲计时 */
export function onUserInputActivityChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 仅测试用：清空内存态 */
export function resetUserInputTracking(): void {
  withDraft.clear();
  lastInputBySender.clear();
  watched.clear();
  listeners.clear();
}

export function registerUnsentDraftHandlers(): void {
  ipcMain.on(IPC_CHANNELS.COMPOSER_UNSENT_DRAFT, (event, has: unknown) => {
    if (typeof has !== 'boolean') return;
    const sender = event.sender;
    if (!has) {
      if (withDraft.delete(sender.id)) notifyListeners();
      return;
    }
    const added = !withDraft.has(sender.id);
    withDraft.add(sender.id);
    watchSender(sender);
    if (added) notifyListeners();
  });

  ipcMain.on(IPC_CHANNELS.COMPOSER_INPUT_ACTIVITY, (event) => {
    const sender = event.sender;
    lastInputBySender.set(sender.id, Date.now());
    watchSender(sender);
    notifyListeners();
  });
}
