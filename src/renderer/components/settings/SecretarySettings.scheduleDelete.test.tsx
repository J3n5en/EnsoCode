import type { SecretaryProfile, SecretaryScheduleView } from '@shared/types/secretary';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      params?.[token] === undefined ? match : String(params[token])
    ),
  schedules: [] as SecretaryScheduleView[],
  listSchedules: vi.fn(),
  removeSchedule: vi.fn(async () => ({ ok: true as const, scheduleId: 'sch-1' })),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t, locale: 'en' }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: unknown) => unknown) => select({ skills: [], projects: [] }),
}));
vi.mock('@/components/secretary/SecretaryProfileForm', () => ({
  SecretaryProfileForm: () => null,
}));
vi.mock('@/components/secretary/SecretaryResetDialog', () => ({
  SecretaryResetDialog: () => null,
}));
vi.mock('@/components/secretary/SecretaryDeleteDialog', () => ({
  SecretaryDeleteDialog: () => null,
}));
vi.mock('@/components/bots/AvatarCropDialog', () => ({ AvatarCropDialog: () => null }));
/** base-ui 勾选框在 linkedom 里点不动：换成同语义的按钮 */
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={Boolean(checked)}
      disabled={disabled}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
}));
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    cancelLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description?: string;
    confirmLabel: string;
    cancelLabel?: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <h2>{title}</h2>
        <p data-confirm-description="">{description}</p>
        <button type="button" data-confirm-cancel="" onClick={() => onOpenChange(false)}>
          {cancelLabel ?? 'Cancel'}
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

import { SecretarySettings } from './SecretarySettings';

const profile: SecretaryProfile = {
  version: 1,
  name: '小安',
  avatar: { color: '#7c5cff' },
  takeoverScope: { mode: 'explicit' },
  visibleProjectIds: 'all',
  maxRunningDispatches: 2,
  patrolEnabled: true,
  replyLanguage: 'ui',
  style: 'concise',
  notify: 'needs-user',
  updatedAt: 1,
};

let root: Root;
let container: HTMLElement;

const SCHEDULE_SECTION = '[data-settings-row="secretary.schedules"]';
const confirmDialog = () => container.querySelector('[data-confirm-dialog]');
const accept = () =>
  container.querySelector<HTMLButtonElement>('[data-confirm-accept]') as HTMLButtonElement;
const cancel = () =>
  container.querySelector<HTMLButtonElement>('[data-confirm-cancel]') as HTMLButtonElement;
const removeButtons = () =>
  [
    ...(container.querySelector(SCHEDULE_SECTION)?.querySelectorAll<HTMLButtonElement>('button') ??
      []),
  ].filter((button) => button.textContent?.trim() === 'Remove');

async function mount() {
  await act(async () => root.render(<SecretarySettings />));
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.schedules = [
    { id: 'sch-1', name: 'Morning digest', prompt: 'digest', cron: '0 9 * * *' },
    { id: 'sch-2', name: 'Weekly review', prompt: 'review', cron: '0 18 * * 5' },
    { id: 'sch-system', name: 'Daily brief', prompt: 'brief', system: 'daily-brief' },
  ];
  harness.listSchedules.mockImplementation(async () => ({
    ok: true as const,
    schedules: harness.schedules,
  }));
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    electronAPI: {
      secretary: {
        list: async () => [{ id: 'sec-1', projectId: null, name: '小安', avatar: null, order: 0 }],
        onListChanged: () => () => {},
        getProfile: async () => ({ ok: true, profile, persona: '' }),
        saveProfile: async () => ({ ok: true, profile }),
        setAvatar: async () => ({ ok: true, profile }),
        listSchedules: harness.listSchedules,
        removeSchedule: harness.removeSchedule,
        listSkills: async () => ({ ok: true, skills: [] }),
        listTools: async () => ({ ok: true, tools: [] }),
        listTakeovers: async () => ({ ok: true, takeovers: [] }),
        onStateChanged: () => () => {},
        listUntracked: async () => ({ ok: true, untracked: [] }),
      },
      extensionPlugins: { list: async () => [] },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('设置 → 秘书：删除定时任务需二次确认', () => {
  it('内置条目没有删除按钮，只有秘书自己定的两条可以删', async () => {
    await mount();
    expect(removeButtons()).toHaveLength(2);
    expect(container.querySelector(SCHEDULE_SECTION)?.textContent).toContain('Built-in');
  });

  it('点删除先弹确认框，写明是哪条定时，此时还没删', async () => {
    await mount();
    expect(confirmDialog()).toBeNull();

    await act(async () => removeButtons()[1].click());

    expect(harness.removeSchedule).not.toHaveBeenCalled();
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Delete scheduled task?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toBe(
      'Weekly review will stop running at its schedule. This cannot be undone.'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Delete');
    expect(dialog?.querySelector('[data-confirm-cancel]')?.textContent).toBe('Cancel');
  });

  it('取消后不删，两条定时都还在，确认框关闭', async () => {
    await mount();
    await act(async () => removeButtons()[0].click());
    await act(async () => cancel().click());

    expect(harness.removeSchedule).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(container.querySelector(SCHEDULE_SECTION)?.textContent).toContain('Morning digest');
    expect(container.querySelector(SCHEDULE_SECTION)?.textContent).toContain('Weekly review');
  });

  it('确认后才删，删的是点中的那条而不是第一条，弹窗关闭', async () => {
    await mount();
    await act(async () => removeButtons()[1].click());
    await act(async () => accept().click());

    expect(harness.removeSchedule).toHaveBeenCalledTimes(1);
    expect(harness.removeSchedule).toHaveBeenCalledWith('sch-2', undefined);
    expect(confirmDialog()).toBeNull();
  });
});
