// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppViewStore } from '@/stores/appView';
import { useSessionRemindersStore } from '@/stores/sessionReminders';
import { ReminderBar } from './ReminderBar';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(params[k] ?? '')) : key,
  }),
}));

describe('ReminderBar', () => {
  let container: HTMLDivElement;
  let root: Root;
  const cancelReminders = vi.fn(async () => ({ ok: true }));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 1, 14, 20, 0));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useSessionRemindersStore.setState({ byConversation: {} });
    cancelReminders.mockClear();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      agent: { cancelReminders },
    };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('单条重复提醒显示周期胶囊，点取消调用 cancelReminders 并清除本地投影；running 时隐藏', async () => {
    const dueAt = new Date(2026, 4, 1, 14, 25, 0).getTime();
    useSessionRemindersStore
      .getState()
      .replace('conv-1', [{ id: 'r00000001', dueAt, label: '盯 #482 CI', everyMs: 5 * 60_000 }]);

    act(() => {
      root.render(<ReminderBar conversationId="conv-1" sessionStatus="idle" />);
    });

    expect(container.querySelector('[data-enso="reminder-bar"]')).toBeTruthy();
    expect(container.textContent).toContain('盯 #482 CI');
    expect(container.textContent).toContain('Every 5m');
    expect(container.textContent).toContain('14:25');

    // running 时隐藏
    act(() => {
      root.render(<ReminderBar conversationId="conv-1" sessionStatus="running" />);
    });
    expect(container.querySelector('[data-enso="reminder-bar"]')).toBeNull();

    // 恢复 idle 并点击取消
    act(() => {
      root.render(<ReminderBar conversationId="conv-1" sessionStatus="idle" />);
    });
    const cancelBtn = container.querySelector(
      '[data-enso="reminder-bar-cancel"]'
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
    });

    expect(cancelReminders).toHaveBeenCalledWith('conv-1', 'r00000001');
    expect(container.querySelector('[data-enso="reminder-bar"]')).toBeNull();
  });

  it('多条提醒支持展开后单条取消', async () => {
    const due1 = new Date(2026, 4, 1, 14, 25, 0).getTime();
    const due2 = new Date(2026, 4, 1, 14, 40, 0).getTime();
    useSessionRemindersStore.getState().replace('conv-2', [
      { id: 'r00000001', dueAt: due1, label: '循环一', everyMs: 5 * 60_000 },
      { id: 'r00000002', dueAt: due2, label: '单次二' },
    ]);

    act(() => {
      root.render(<ReminderBar conversationId="conv-2" sessionStatus="idle" />);
    });

    expect(container.textContent).toContain('+1');
    const toggle = container.querySelector('button[aria-expanded]') as HTMLButtonElement;
    act(() => {
      toggle.click();
    });
    expect(container.querySelector('[data-enso="reminder-bar-list"]')).toBeTruthy();
    expect(container.textContent).toContain('单次二');

    const del2 = container.querySelector(
      '[data-enso="reminder-bar-cancel-r00000002"]'
    ) as HTMLButtonElement;
    await act(async () => {
      del2.click();
    });

    expect(cancelReminders).toHaveBeenCalledWith('conv-2', 'r00000002');
    expect(useSessionRemindersStore.getState().byConversation['conv-2']).toHaveLength(1);
  });

  it('点提醒名打开设置里的会话提醒页，展开/收起仍走 +N', async () => {
    useAppViewStore.setState({ settings: null });
    useSessionRemindersStore.getState().replace('conv-3', [
      { id: 'r00000001', dueAt: new Date(2026, 4, 1, 14, 25, 0).getTime(), label: '巡检' },
      { id: 'r00000002', dueAt: new Date(2026, 4, 1, 14, 40, 0).getTime(), label: '二' },
    ]);
    act(() => {
      root.render(<ReminderBar conversationId="conv-3" sessionStatus="idle" />);
    });

    const toggle = container.querySelector(
      '[data-enso="reminder-bar-toggle"]'
    ) as HTMLButtonElement;
    act(() => toggle.click());
    expect(container.querySelector('[data-enso="reminder-bar-list"]')).toBeTruthy();
    expect(useAppViewStore.getState().settings).toBeNull();

    const open = container.querySelector('[data-enso="reminder-bar-open"]') as HTMLButtonElement;
    act(() => open.click());
    expect(useAppViewStore.getState().settings?.link).toEqual({
      category: 'reminders',
      rowId: 'reminders.list',
    });
    // 打开设置不等于取消
    expect(cancelReminders).not.toHaveBeenCalled();
    expect(container.querySelector('[data-enso="reminder-bar-list"]')).toBeTruthy();
  });

  it('暂停的提醒显示「已暂停」且不显示倒计时；同会话还有未暂停的就以它为主行', () => {
    useSessionRemindersStore.getState().replace('conv-4', [
      // 暂停中且已过点很久：仍要显示
      {
        id: 'r00000001',
        dueAt: new Date(2026, 4, 1, 12, 0, 0).getTime(),
        label: '暂停的',
        paused: true,
      },
    ]);
    act(() => {
      root.render(<ReminderBar conversationId="conv-4" sessionStatus="idle" />);
    });
    expect(container.textContent).toContain('暂停的');
    expect(container.querySelector('[data-enso="reminder-bar-paused"]')?.textContent).toBe(
      'Paused'
    );
    expect(container.querySelector('[data-enso="reminder-bar-next"]')).toBeNull();

    act(() => {
      useSessionRemindersStore.getState().replace('conv-4', [
        {
          id: 'r00000001',
          dueAt: new Date(2026, 4, 1, 12, 0, 0).getTime(),
          label: '暂停的',
          paused: true,
        },
        { id: 'r00000002', dueAt: new Date(2026, 4, 1, 14, 30, 0).getTime(), label: '在跑的' },
      ]);
    });
    const open = container.querySelector('[data-enso="reminder-bar-open"]');
    expect(open?.textContent).toContain('在跑的');
    expect(container.querySelector('[data-enso="reminder-bar-paused"]')).toBeNull();
    expect(container.querySelector('[data-enso="reminder-bar-next"]')?.textContent).toContain(
      '14:30'
    );
  });
});
