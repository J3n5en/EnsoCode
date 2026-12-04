import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
vi.mock('@platform', () => ({
  ipcMain: {
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      listeners.set(channel, listener);
    },
  },
}));

const {
  anyRendererInputActive,
  anyUnsentDraft,
  onUserInputActivityChange,
  registerUnsentDraftHandlers,
  resetUserInputTracking,
} = await import('./unsentDrafts');

function fakeSender(id: number) {
  const destroyListeners: Array<() => void> = [];
  return {
    id,
    once: (event: string, cb: () => void) => {
      if (event === 'destroyed') destroyListeners.push(cb);
    },
    destroy: () => {
      for (const cb of destroyListeners.splice(0)) cb();
    },
  };
}

describe('unsentDrafts & renderer input activity', () => {
  beforeEach(() => {
    listeners.clear();
    resetUserInputTracking();
    registerUnsentDraftHandlers();
  });

  it('草稿与输入活跃按 sender 追踪，销毁时自动撤销并通知订阅者', () => {
    const notify = vi.fn();
    const off = onUserInputActivityChange(notify);
    const s1 = fakeSender(1);
    const s2 = fakeSender(2);
    const onDraft = listeners.get(IPC_CHANNELS.COMPOSER_UNSENT_DRAFT);
    const onInput = listeners.get(IPC_CHANNELS.COMPOSER_INPUT_ACTIVITY);
    expect(onDraft).toBeTypeOf('function');
    expect(onInput).toBeTypeOf('function');

    // 脏入参被收窄忽略
    onDraft?.({ sender: s1 }, 'yes');
    expect(anyUnsentDraft()).toBe(false);
    expect(notify).not.toHaveBeenCalled();

    onDraft?.({ sender: s1 }, true);
    expect(anyUnsentDraft()).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);

    // 窗口关闭后自动清除草稿并通知
    s1.destroy();
    expect(anyUnsentDraft()).toBe(false);
    expect(notify).toHaveBeenCalledTimes(2);

    // 输入活跃在窗口期内返回 true，超窗或销毁后归 false
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      onInput?.({ sender: s2 });
      expect(anyRendererInputActive(5_000, 14_999)).toBe(true);
      expect(anyRendererInputActive(5_000, 15_000)).toBe(false);

      vi.setSystemTime(20_000);
      onInput?.({ sender: s2 });
      expect(anyRendererInputActive(5_000, 21_000)).toBe(true);
      s2.destroy();
      expect(anyRendererInputActive(5_000, 21_000)).toBe(false);
    } finally {
      vi.useRealTimers();
      off();
    }
  });
});
