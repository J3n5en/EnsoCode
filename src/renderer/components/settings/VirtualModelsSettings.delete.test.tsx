import type { ModelProvider } from '@shared/types';
import type { VirtualModelEntry } from '@shared/virtualModels';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      params?.[token] === undefined ? match : String(params[token])
    ),
  state: {} as Record<string, unknown>,
  providers: [] as ModelProvider[],
  removeEntry: vi.fn(),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) => select(harness.state),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useUsableProviders: () => harness.providers,
  useUsableClassifierProviders: () => [],
  useMaterializedProviders: () => harness.providers,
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
vi.mock('@/components/chat/ModelPicker', () => ({
  MODEL_PICKER_FORM_TRIGGER_CLASS: 'form-trigger',
  ModelPicker: ({ modelId }: { modelId: string }) => <span data-member={modelId} />,
}));
vi.mock('./kit', () => ({
  SettingsSection: ({ children, actions }: { children?: ReactNode; actions?: ReactNode }) => (
    <section>
      {actions}
      {children}
    </section>
  ),
  SettingsButton: ({
    variant: _variant,
    ...props
  }: ComponentProps<'button'> & { variant?: string }) => <button type="button" {...props} />,
  SettingsSubRow: ({ label, children }: { label?: ReactNode; children?: ReactNode }) => (
    <div data-sub-row="true">
      {label}
      {children}
    </div>
  ),
  SettingsExpandableRow: ({
    label,
    control,
    children,
  }: {
    label?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div data-expandable="true">
      <div data-control="true">
        {label}
        {control}
      </div>
      <div data-region="true">{children}</div>
    </div>
  ),
}));

import { VirtualModelsSettings } from './VirtualModelsSettings';

const providers: ModelProvider[] = [
  {
    id: 'api',
    name: 'API entry',
    api: 'openai-completions',
    apiKey: 'secret',
    baseUrl: 'https://example.test/v1',
    enabled: true,
    models: [
      { id: 'fast', label: 'Fast' },
      { id: 'smart', label: 'Smart' },
    ],
  },
];

const virtualModel = (id: string, name: string): VirtualModelEntry => ({
  id,
  name,
  enabled: true,
  primary: { providerId: 'api', modelId: 'smart' },
  fallbacks: [{ providerId: 'api', modelId: 'fast' }],
});

const entries: VirtualModelEntry[] = [
  virtualModel('auto-a', 'Auto A'),
  virtualModel('auto-b', 'Auto B'),
];

let root: Root;
let container: HTMLElement;

const cards = () => [...container.querySelectorAll('[data-slot="virtual-model-card"]')];
const deleteButton = (index: number) =>
  cards()[index].querySelector<HTMLButtonElement>('[data-control] button[aria-label="Delete"]');
const confirmDialog = () => container.querySelector('[data-confirm-dialog]');
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
};

const renderSettings = async () => {
  harness.state = {
    virtualModels: entries,
    addVirtualModel: vi.fn(),
    updateVirtualModel: vi.fn(),
    removeVirtualModel: harness.removeEntry,
    defaultModel: { providerId: 'api', modelId: 'smart' },
  };
  await act(async () => root.render(<VirtualModelsSettings />));
};

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent: vi.fn(), detachEvent: vi.fn() });
  harness.providers = providers;
  harness.removeEntry.mockClear();
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('VirtualModelsSettings 删除虚拟模型需二次确认', () => {
  it('点删除只弹被点中卡片的确认框，写明名字与不可恢复，此时还没删', async () => {
    await renderSettings();
    expect(cards()).toHaveLength(2);
    expect(confirmDialog()).toBeNull();

    await click(deleteButton(1));

    expect(harness.removeEntry).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[data-confirm-dialog]')).toHaveLength(1);
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Delete virtual model?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toBe(
      'This removes the "Auto B" virtual model and its routing settings. This cannot be undone.'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Delete');
  });

  it('取消后不删除，两个虚拟模型仍在，确认框关闭', async () => {
    await renderSettings();
    await click(deleteButton(0));
    await click(container.querySelector('[data-confirm-cancel]'));

    expect(harness.removeEntry).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(cards()).toHaveLength(2);
    expect(container.textContent).toContain('Auto A');
    expect(container.textContent).toContain('Auto B');
  });

  it('确认后才删除，且删的是被点中的那个虚拟模型而不是第一个，确认框关闭', async () => {
    await renderSettings();
    await click(deleteButton(1));
    await click(container.querySelector('[data-confirm-accept]'));

    expect(harness.removeEntry).toHaveBeenCalledTimes(1);
    expect(harness.removeEntry).toHaveBeenCalledWith('auto-b');
    expect(confirmDialog()).toBeNull();
  });
});
