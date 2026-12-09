// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppViewStore } from '@/stores/appView';
import { useSessionRemindersStore } from '@/stores/sessionReminders';
import { ReminderBar } from './ReminderBar';

/** 用真的 zustand store 代替设置 store：切换 setState 后组件必须自己重渲染，才能验证「即时生效」 */
const settingsStore = vi.hoisted(() => ({
  current: undefined as unknown as {
    getState: () => { reminderBarVisible: boolean };
    setState: (patch: { reminderBarVisible: boolean }) => void;
  },
}));

vi.mock('@/stores/settings', async () => {
  const { create } = await import('zustand');
  const useSettingsStore = create<{ reminderBarVisible: boolean }>(() => ({
    reminderBarVisible: true,
  }));
  settingsStore.current = useSettingsStore as unknown as typeof settingsStore.current;
  return { useSettingsStore };
});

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
    settingsStore.current.setState({ reminderBarVisible: true });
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

  it('切换设置后已挂载的提醒条立即消失、定时器立即停掉；再打开立即恢复', () => {
    const dueAt = new Date(2026, 4, 1, 14, 25, 0).getTime();
    useSessionRemindersStore
      .getState()
      .replace('conv-hidden', [
        { id: 'r00000001', dueAt, label: '盯 #482 CI', everyMs: 5 * 60_000 },
      ]);

    act(() => root.render(<ReminderBar conversationId="conv-hidden" sessionStatus="idle" />));
    expect(container.querySelector('[data-enso="reminder-bar"]')).toBeTruthy();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    // 关掉开关：不重新挂载，只写设置，界面必须自己收敛到「什么都没有」
    act(() => settingsStore.current.setState({ reminderBarVisible: false }));
    expect(container.innerHTML).toBe('');
    expect(vi.getTimerCount()).toBe(0);
    // 关掉的只是这条 UI：提醒数据仍在，调度与唤醒链不受影响
    expect(useSessionRemindersStore.getState().byConversation['conv-hidden']).toHaveLength(1);

    act(() => settingsStore.current.setState({ reminderBarVisible: true }));
    expect(container.querySelector('[data-enso="reminder-bar"]')).toBeTruthy();
    expect(container.textContent).toContain('盯 #482 CI');
  });
});
