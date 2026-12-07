import type { SecretaryTriggerView } from '@shared/types/secretary';
import { MotionGlobalConfig } from 'framer-motion';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      params?.[token] === undefined ? match : String(params[token])
    ),
  triggers: [] as SecretaryTriggerView[],
  removeTrigger: vi.fn(async () => ({
    ok: true as const,
    server: { host: '127.0.0.1' as const, port: 0, configuredPort: 0, status: 'stopped' as const },
  })),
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

import { SecretaryTriggerSection } from './SecretaryTriggerSection';

const trigger = (id: string, name: string): SecretaryTriggerView => ({
  id,
  name,
  enabled: true,
  coalesceMs: 0,
  createdAt: 1,
  updatedAt: 1,
  fireCount: 0,
  httpUrl: `http://127.0.0.1:47200/t/${id}`,
  wsUrl: `ws://127.0.0.1:47200/t/${id}`,
});

const API: { listTriggers: ReturnType<typeof vi.fn> } = { listTriggers: vi.fn() };

let root: Root;
let container: HTMLElement;

const confirmDialog = () => container.querySelector('[data-confirm-dialog]');
const expandButtons = () => [
  ...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
];
const removeButtons = () =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].filter(
    (button) => button.textContent?.trim() === 'Remove'
  );
const accept = () =>
  container.querySelector<HTMLButtonElement>('[data-confirm-accept]') as HTMLButtonElement;
const cancel = () =>
  container.querySelector<HTMLButtonElement>('[data-confirm-cancel]') as HTMLButtonElement;

async function mount() {
  await act(async () => root.render(<SecretaryTriggerSection secretaryId="sec-1" locale="en" />));
}

async function expandSecondTrigger() {
  await act(async () => expandButtons()[1].click());
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.triggers = [trigger('trg-1', 'WeChat watcher'), trigger('trg-2', 'Build watcher')];
  API.listTriggers.mockImplementation(async () => ({
    ok: true as const,
    server: {
      host: '127.0.0.1' as const,
      port: 47200,
      configuredPort: 47200,
      status: 'listening' as const,
      activeCount: 2,
    },
    triggers: harness.triggers,
  }));
  MotionGlobalConfig.skipAnimations = true;
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    electronAPI: {
      secretary: {
        listTriggers: API.listTriggers,
        onTriggersChanged: () => () => {},
        removeTrigger: harness.removeTrigger,
      },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  MotionGlobalConfig.skipAnimations = false;
  vi.unstubAllGlobals();
});

describe('设置 → 秘书 → 本机触发器：删除触发器需二次确认', () => {
  it('点删除先弹确认框，写明是哪个触发器，此时还没删', async () => {
    await mount();
    await expandSecondTrigger();
    expect(confirmDialog()).toBeNull();
    expect(removeButtons()).toHaveLength(1);

    await act(async () => removeButtons()[0].click());

    expect(harness.removeTrigger).not.toHaveBeenCalled();
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Remove trigger?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toContain(
      '"Build watcher"'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Remove');
    expect(dialog?.querySelector('[data-confirm-cancel]')?.textContent).toBe('Cancel');
  });

  it('取消后不删，两个触发器都还在，确认框关闭', async () => {
    await mount();
    await expandSecondTrigger();
    await act(async () => removeButtons()[0].click());
    await act(async () => cancel().click());

    expect(harness.removeTrigger).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(container.textContent).toContain('WeChat watcher');
    expect(container.textContent).toContain('Build watcher');
  });

  it('确认后才删，删的是展开的那条而不是第一条，并带上秘书 id', async () => {
    await mount();
    await expandSecondTrigger();
    await act(async () => removeButtons()[0].click());
    await act(async () => accept().click());

    expect(harness.removeTrigger).toHaveBeenCalledTimes(1);
    expect(harness.removeTrigger).toHaveBeenCalledWith('trg-2', 'sec-1');
    expect(confirmDialog()).toBeNull();
  });
});
