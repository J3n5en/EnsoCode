// @vitest-environment jsdom
import type { SessionReminder, SessionReminderSummary } from '@shared/reminders';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      params?.[token] === undefined ? match : String(params[token])
    ),
  sessions: {
    conversations: {
      'conv-a': { id: 'conv-a', title: 'Fix login' },
      'conv-b': { id: 'conv-b', title: 'Release notes' },
      'conv-child': { id: 'conv-child', title: 'child', parentId: 'conv-a' },
    } as Record<string, Record<string, unknown>>,
    order: ['conv-a', 'conv-b', 'conv-child'],
  },
  settings: {
    reminderBarVisible: true,
    setReminderBarVisible: vi.fn(),
  },
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t, locale: 'en' }) }));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: unknown) => unknown) => select(harness.sessions),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select(harness.settings),
}));
/** 弹窗与下拉换成同语义的普通节点：只验证行为，不验证 base-ui 的浮层定位 */
vi.mock('@/components/ui/dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
      open ? <div data-dialog="">{children}</div> : null,
    DialogContent: Pass,
    DialogHeader: Pass,
    DialogPanel: Pass,
    DialogFooter: Pass,
    DialogTitle: ({ children }: { children?: React.ReactNode }) => <h2>{children}</h2>,
  };
});
vi.mock('@/components/ui/select', () => ({
  Select: ({ value, disabled }: { value: string; disabled?: boolean }) => (
    <span data-select-value={value} data-select-disabled={disabled ? 'true' : undefined} />
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectPopup: () => null,
  SelectItem: () => null,
}));
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description?: string;
    confirmLabel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <h2>{title}</h2>
        <p data-confirm-description="">{description}</p>
        <button type="button" data-confirm-cancel="" onClick={() => onOpenChange(false)}>
          Cancel
        </button>
        <button
          type="button"
          data-confirm-accept=""
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

import { useSessionRemindersStore } from '@/stores/sessionReminders';
import { RemindersSettings } from './RemindersSettings';

const NOW = new Date(2026, 4, 1, 7, 0, 0).getTime();
const ok = async () => ({ ok: true });

const REMINDERS: Record<string, SessionReminderSummary[]> = {
  'conv-a': [
    {
      id: 'r0000000a',
      dueAt: NOW + 4 * 60_000,
      label: 'gtd 半小时巡检',
      everyMs: 30 * 60_000,
      origin: 'user',
    },
  ],
  // 暂停中且早已过点：仍要列出来，否则用户没法恢复或删除
  'conv-b': [{ id: 'r0000000b', dueAt: NOW - 60 * 60_000, label: 'Check CI', paused: true }],
};

const api = {
  listReminders: vi.fn(async () => REMINDERS),
  pauseReminder: vi.fn(ok),
  runReminderNow: vi.fn(ok),
  cancelReminders: vi.fn(ok),
  saveReminder: vi.fn(ok),
  reminderDetail: vi.fn(async (_sessionId: string): Promise<SessionReminder[]> => []),
};

let root: Root;
let container: HTMLDivElement;

const row = (id: string) =>
  container.querySelector<HTMLElement>(`[data-reminder-id="${id}"]`) as HTMLElement;
const action = (id: string, name: string) =>
  row(id).querySelector<HTMLButtonElement>(`[data-reminder-action="${name}"]`) as HTMLButtonElement;
const field = (name: string) =>
  container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[data-reminder-field="${name}"]`
  ) as HTMLInputElement | HTMLTextAreaElement;
const submit = () =>
  container.querySelector<HTMLButtonElement>('[data-reminder-submit]') as HTMLButtonElement;
const formError = () =>
  container.querySelector('[data-reminder-form-error]')?.getAttribute('data-reminder-form-error');

/** 走原生 setter 再派 input 事件，React 的受控输入才会收到 onChange */
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function mount() {
  await act(async () => root.render(<RemindersSettings />));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useSessionRemindersStore.setState({ byConversation: {} });
  harness.settings.reminderBarVisible = true;
  harness.settings.setReminderBarVisible.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { agent: api };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('设置 → 会话提醒', () => {
  it('顶部「显示」区提供提醒条开关，点开关写设置', async () => {
    await mount();
    const display = container.querySelector<HTMLElement>('[data-settings-row="reminders.showBar"]');
    expect(display?.textContent).toContain('Show the reminder bar above the composer');
    const toggle = display?.querySelector<HTMLElement>('[data-slot="switch"]') as HTMLElement;
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await act(async () => toggle.click());
    // base-ui 的 Switch 会在布尔值之后再带一个事件详情参数，只看第一个
    expect(harness.settings.setReminderBarVisible.mock.calls[0]?.[0]).toBe(false);
  });

  it('列出全部会话的提醒：会话名、周期、倒计时、暂停态与创建者', async () => {
    await mount();
    expect(api.listReminders).toHaveBeenCalledTimes(1);

    const active = row('r0000000a');
    expect(active.textContent).toContain('gtd 半小时巡检');
    expect(active.textContent).toContain('Fix login');
    expect(active.textContent).toContain('Every 30m');
    expect(active.textContent).toContain('Next 07:04 · in 4m');
    expect(active.textContent).toContain('Created by you');
    expect(active.querySelector('[data-reminder-paused]')).toBeNull();
    expect(action('r0000000a', 'pause').getAttribute('aria-label')).toBe('Pause');

    const paused = row('r0000000b');
    expect(paused.getAttribute('data-paused')).toBe('true');
    expect(paused.textContent).toContain('Release notes');
    expect(paused.textContent).toContain('Once');
    expect(paused.textContent).toContain('Created by the agent');
    expect(paused.querySelector('[data-reminder-paused]')).toBeTruthy();
    expect(paused.textContent).not.toContain('Next');
    expect(action('r0000000b', 'pause').getAttribute('aria-label')).toBe('Resume');
  });

  it('没有提醒时显示空态', async () => {
    api.listReminders.mockResolvedValueOnce({});
    await mount();
    expect(container.textContent).toContain('No reminders yet');
    expect(container.querySelector('[data-reminder-id]')).toBeNull();
  });

  it('暂停 / 恢复 / 立即运行调用对应接口', async () => {
    await mount();
    await act(async () => action('r0000000a', 'pause').click());
    expect(api.pauseReminder).toHaveBeenCalledWith('conv-a', 'r0000000a', true);

    await act(async () => action('r0000000b', 'pause').click());
    expect(api.pauseReminder).toHaveBeenCalledWith('conv-b', 'r0000000b', false);

    await act(async () => action('r0000000a', 'run').click());
    expect(api.runReminderNow).toHaveBeenCalledWith('conv-a', 'r0000000a');
  });

  it('接口失败时把原因挂在该行', async () => {
    api.runReminderNow.mockResolvedValueOnce({ ok: false, error: 'invalid reminder id' } as never);
    await mount();
    await act(async () => action('r0000000a', 'run').click());
    const alert = row('r0000000a').querySelector('[data-reminder-error]') as HTMLElement;
    // 后端错误码不进正文：正文只有本地化的一句话，原文留在 title 里
    expect(alert.textContent).toBe('Could not run the reminder.');
    expect(alert.getAttribute('title')).toBe('invalid reminder id');
  });

  it('删除先确认，取消不删，确认后才调用 cancelReminders 删点中的那条', async () => {
    await mount();
    await act(async () => action('r0000000b', 'delete').click());
    expect(api.cancelReminders).not.toHaveBeenCalled();
    expect(container.querySelector('[data-confirm-description]')?.textContent).toBe(
      '"Check CI" will no longer wake Release notes.'
    );

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-cancel]')?.click()
    );
    expect(api.cancelReminders).not.toHaveBeenCalled();

    await act(async () => action('r0000000b', 'delete').click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-accept]')?.click()
    );
    expect(api.cancelReminders).toHaveBeenCalledTimes(1);
    expect(api.cancelReminders).toHaveBeenCalledWith('conv-b', 'r0000000b');
  });

  it('新建：间隔 7s 不合法时禁用提交且不调用 saveReminder，改成 2h 后提交完整草稿', async () => {
    await mount();
    const create = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'New reminder'
    ) as HTMLButtonElement;
    await act(async () => create.click());

    // 子会话不进下拉，默认选第一个根会话
    expect(container.querySelector('[data-select-value]')?.getAttribute('data-select-value')).toBe(
      'conv-a'
    );
    expect(formError()).toBe('prompt-required');
    expect(submit().disabled).toBe(true);

    await type(field('prompt'), 'Check the PR queue');
    await type(field('timing'), '7s');
    expect(formError()).toBe('every-too-short');
    expect(container.textContent).toContain('Repeat at most once a minute (1m or longer).');
    expect(submit().disabled).toBe(true);
    await act(async () => {
      container
        .querySelector('[data-reminder-editor]')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(api.saveReminder).not.toHaveBeenCalled();

    await type(field('timing'), 'soon');
    expect(formError()).toBe('timing-invalid');

    await type(field('label'), 'PR sweep');
    await type(field('timing'), '2h');
    expect(formError()).toBeUndefined();
    expect(submit().disabled).toBe(false);
    await act(async () => submit().click());
    expect(api.saveReminder).toHaveBeenCalledWith(
      'conv-a',
      { prompt: 'Check the PR queue', label: 'PR sweep', everyMs: 2 * 3_600_000 },
      undefined
    );
    expect(container.querySelector('[data-dialog]')).toBeNull();
  });

  it('编辑：按 reminderDetail 预填名称、提示词与间隔，清空提示词时禁止提交', async () => {
    api.reminderDetail.mockResolvedValueOnce([
      {
        id: 'r0000000a',
        sessionId: 'conv-a',
        dueAt: NOW + 4 * 60_000,
        createdAt: NOW - 3_600_000,
        prompt: '巡检 GTD 收件箱',
        label: 'gtd 半小时巡检',
        ifIdle: true,
        chain: 1,
        everyMs: 30 * 60_000,
        origin: 'user',
      },
    ]);
    await mount();
    await act(async () => action('r0000000a', 'edit').click());

    expect(api.reminderDetail).toHaveBeenCalledWith('conv-a');
    expect(container.querySelector('[data-dialog] h2')?.textContent).toBe('Edit reminder');
    expect(field('label').value).toBe('gtd 半小时巡检');
    expect(field('prompt').value).toBe('巡检 GTD 收件箱');
    expect(field('timing').value).toBe('30m');
    expect(
      container.querySelector('[data-select-value]')?.getAttribute('data-select-disabled')
    ).toBe('true');

    await type(field('prompt'), '');
    expect(formError()).toBe('prompt-required');
    expect(submit().disabled).toBe(true);

    await type(field('prompt'), '巡检 GTD 收件箱并清空');
    await act(async () => submit().click());
    expect(api.saveReminder).toHaveBeenCalledWith(
      'conv-a',
      { prompt: '巡检 GTD 收件箱并清空', label: 'gtd 半小时巡检', everyMs: 30 * 60_000 },
      'r0000000a'
    );
  });

  it('读不到完整提醒时提示，再点一次会重试并打开弹窗', async () => {
    api.reminderDetail.mockRejectedValueOnce(new Error('worker gone'));
    api.reminderDetail.mockResolvedValueOnce([
      {
        id: 'r0000000b',
        sessionId: 'conv-b',
        dueAt: NOW - 60 * 60_000,
        pausedAt: NOW - 70 * 60_000,
        createdAt: NOW - 3_600_000,
        prompt: 'Check CI',
        ifIdle: true,
        chain: 1,
        paused: true,
      },
    ]);
    await mount();
    await act(async () => action('r0000000b', 'edit').click());

    expect(container.querySelector('[data-dialog]')).toBeNull();
    // worker 重启这类临时失败不能让这一行一直不能编辑
    expect(action('r0000000b', 'edit').disabled).toBe(false);
    expect(row('r0000000b').querySelector('[data-reminder-error]')?.textContent).toBe(
      'Could not load this reminder, so it cannot be edited.'
    );
    expect(action('r0000000a', 'edit').disabled).toBe(false);
    await act(async () => action('r0000000b', 'edit').click());
    expect(api.reminderDetail).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-dialog] h2')?.textContent).toBe('Edit reminder');

    expect(api.saveReminder).not.toHaveBeenCalled();
  });

  it('暂停中的单次提醒：编辑按暂停那一刻剩下的时间预填', async () => {
    api.reminderDetail.mockResolvedValueOnce([
      {
        id: 'r0000000b',
        sessionId: 'conv-b',
        // 暂停 10 分钟后到点，暂停期间时间不该继续跑
        dueAt: NOW - 5 * 60_000,
        pausedAt: NOW - 10 * 60_000,
        createdAt: NOW - 3_600_000,
        prompt: 'Check CI',
        ifIdle: true,
        chain: 1,
        paused: true,
      },
    ]);
    await mount();
    await act(async () => action('r0000000b', 'edit').click());
    expect(field('timing').value).toBe('5m');
  });
});
