// @vitest-environment jsdom
import { type ComposerToolbarSettings, normalizeComposerToolbar } from '@shared/composerToolbar';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/popover', () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children, ...props }: { children: React.ReactNode }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  PopoverPopup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

let toolbar: ComposerToolbarSettings = normalizeComposerToolbar(undefined);
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({
      composerToolbar: toolbar,
      setComposerToolbar: (value: unknown) => {
        toolbar = normalizeComposerToolbar(value);
      },
    }),
}));

import { ComposerToolbarOverflow } from './ComposerToolbarOverflow';

let root: Root;
let host: HTMLElement;

const renderItem = (id: string) => <button type="button">{id}</button>;

function renderOverflow(pluginExtras?: { left?: string[]; right?: string[] }) {
  return act(async () =>
    root.render(
      <ComposerToolbarOverflow
        renderItem={renderItem as never}
        pluginExtras={pluginExtras as never}
      />
    )
  );
}

beforeEach(() => {
  toolbar = normalizeComposerToolbar(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('ComposerToolbarOverflow 插件条目', () => {
  it('取消固定左侧插件再固定时保留默认位置', async () => {
    const key = 'plugin:a.b';
    await renderOverflow({ left: [key] });

    const unpin = host.querySelector<HTMLButtonElement>(`[data-pin-item="${key}"]`);
    expect(unpin?.dataset.pinned).toBe('true');
    await act(async () => unpin?.click());
    expect(toolbar.order[0]).toBe(key);
    expect(toolbar.pinned).not.toContain(key);

    await renderOverflow({ left: [key] });
    const pin = host.querySelector<HTMLButtonElement>(`[data-pin-item="${key}"]`);
    expect(pin?.dataset.pinned).toBe('false');
    await act(async () => pin?.click());
    expect(toolbar.order[0]).toBe(key);
    expect(toolbar.pinned).toContain(key);
  });

  it('拖到自身行上方松手不会把按钮甩到末尾', async () => {
    const original = [...toolbar.order];
    await renderOverflow();
    const rows = [...host.querySelectorAll<HTMLElement>('[data-composer-toolbar-overflow] > div')];
    const grips = [...host.querySelectorAll<HTMLElement>('[draggable="true"]')];
    expect(rows).toHaveLength(original.length);

    await act(async () => {
      const start = new Event('dragstart', { bubbles: true });
      Object.assign(start, { dataTransfer: { setData: () => {}, effectAllowed: '' } });
      grips[0]!.dispatchEvent(start);
    });
    const target = rows[0]!.querySelector<HTMLElement>('div')!;
    await act(async () => {
      const over = new Event('dragover', { bubbles: true, cancelable: true });
      Object.defineProperty(over, 'clientY', { value: -1 });
      target.dispatchEvent(over);
    });
    await act(async () => {
      target.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    });
    expect(toolbar.order).toEqual(original);
  });
});
