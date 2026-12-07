import type { SecretaryScheduleView } from '@shared/types/secretary';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      params?.[token] === undefined ? match : String(params[token])
    ),
  onReload: vi.fn(async () => {}),
  removeSchedule: vi.fn(async () => ({ ok: true as const, scheduleId: 'sch-1' })),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t, locale: 'en' }) }));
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

import { SecretarySchedulePanel } from './SecretarySchedulePanel';

const schedules: SecretaryScheduleView[] = [
  { id: 'sch-1', name: 'Morning digest', prompt: 'digest', cron: '0 9 * * *' },
  { id: 'sch-2', name: 'Weekly review', prompt: 'review', cron: '0 18 * * 5' },
  { id: 'sch-system', name: 'Daily brief', prompt: 'brief', system: 'daily-brief' },
];

let root: Root;
let container: HTMLElement;

const confirmDialog = () => container.querySelector('[data-confirm-dialog]');
const deleteButtons = () => [
  ...container.querySelectorAll<HTMLButtonElement>('button[title="Delete"]'),
];
const accept = () =>
  container.querySelector<HTMLButtonElement>('[data-confirm-accept]') as HTMLButtonElement;
const cancel = () =>
  container.querySelector<HTMLButtonElement>('[data-confirm-cancel]') as HTMLButtonElement;
const rowNames = () =>
  [...container.querySelectorAll('[data-enso="secretary-schedule"]')].map(
    (row) => row.querySelector('p')?.textContent
  );

async function mount() {
  await act(async () =>
    root.render(
      <SecretarySchedulePanel
        schedules={schedules}
        name="小安"
        onReload={harness.onReload}
        secretaryId="sec-1"
      />
    )
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    electronAPI: { secretary: { removeSchedule: harness.removeSchedule } },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('秘书侧栏 → 定时：删除定时任务需二次确认', () => {
  it('系统条目没有删除按钮，只有秘书自己定的条目能删', async () => {
    await mount();
    expect(deleteButtons()).toHaveLength(2);
  });

  it('点删除先弹确认框，写明是哪条定时，此时还没删', async () => {
    await mount();
    expect(confirmDialog()).toBeNull();

    await act(async () => deleteButtons()[1].click());

    expect(harness.removeSchedule).not.toHaveBeenCalled();
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Delete scheduled task?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toBe(
      'Weekly review will stop running at its schedule. This cannot be undone.'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Delete');
    expect(dialog?.querySelector('[data-confirm-cancel]')?.textContent).toBe('Cancel');
  });

  it('取消后不删，条目都还在，确认框关闭', async () => {
    await mount();
    await act(async () => deleteButtons()[0].click());
    await act(async () => cancel().click());

    expect(harness.removeSchedule).not.toHaveBeenCalled();
    expect(harness.onReload).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(rowNames()).toEqual(['Daily brief', 'Morning digest', 'Weekly review']);
  });

  it('确认后才删，删的是点中的那条而不是第一条，并重新拉列表', async () => {
    await mount();
    await act(async () => deleteButtons()[1].click());
    await act(async () => accept().click());

    expect(harness.removeSchedule).toHaveBeenCalledTimes(1);
    expect(harness.removeSchedule).toHaveBeenCalledWith('sch-2', 'sec-1');
    expect(harness.onReload).toHaveBeenCalledTimes(1);
    expect(confirmDialog()).toBeNull();
  });
});
