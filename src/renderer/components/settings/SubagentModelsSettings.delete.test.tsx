import type { ModelProvider, SubagentModelEntry } from '@shared/types';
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
  ModelPicker: () => <i data-model-picker="true" />,
}));
vi.mock('@/components/ui/switch', () => ({ Switch: () => <i data-switch="true" /> }));
vi.mock('@/components/ui/textarea', () => ({
  Textarea: ({ size: _size, ...props }: ComponentProps<'textarea'> & { size?: string }) => (
    <textarea {...props} />
  ),
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock('./kit', () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ children, label }: { children?: ReactNode; label?: ReactNode }) => (
    <div data-row="true">
      {label}
      {children}
    </div>
  ),
  SettingsSwitch: () => <i data-settings-switch="true" />,
  SettingsEmptyState: ({ title, actions }: { title?: ReactNode; actions?: ReactNode }) => (
    <div>
      {title}
      {actions}
    </div>
  ),
  SettingsButton: ({
    variant: _variant,
    ...props
  }: ComponentProps<'button'> & { variant?: string }) => <button type="button" {...props} />,
  SettingsExpandableRow: ({ label, children }: { label?: ReactNode; children?: ReactNode }) => (
    <div>
      {label}
      {children}
    </div>
  ),
}));

import { SubagentModelsSettings } from './SubagentModelsSettings';

const providers: ModelProvider[] = [
  {
    id: 'api',
    name: 'API entry',
    api: 'openai-completions',
    apiKey: 'secret',
    baseUrl: 'https://example.test/v1',
    enabled: true,
    models: [
      { id: 'alpha', label: 'Alpha' },
      { id: 'beta', label: 'Beta' },
    ],
  },
];

const entries: SubagentModelEntry[] = [
  { id: 'alpha', providerId: 'api', modelId: 'alpha', description: 'alpha role' },
  { id: 'beta', providerId: 'api', modelId: 'beta', description: 'beta role' },
];

let root: Root;
let container: HTMLElement;

const rows = () => [...container.querySelectorAll('[data-slot="subagent-model-row"]')];
const deleteButton = (index: number) =>
  rows()[index].querySelector<HTMLButtonElement>('button[aria-label="Delete"]');
const confirmDialog = () => container.querySelector('[data-confirm-dialog]');
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
};

const renderSettings = async () => {
  harness.state = {
    subagentModelsEnabled: true,
    subagentModels: entries,
    setSubagentModelsEnabled: vi.fn(),
    addSubagentModel: vi.fn(),
    updateSubagentModel: vi.fn(),
    removeSubagentModel: harness.removeEntry,
    moveSubagentModel: vi.fn(),
    virtualModels: [],
    defaultModel: { providerId: 'api', modelId: 'alpha' },
  };
  await act(async () => root.render(<SubagentModelsSettings />));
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

describe('SubagentModelsSettings 删除子代理模型需二次确认', () => {
  it('点删除先弹确认框，写明被点中条目的名字与不可恢复，此时还没删', async () => {
    await renderSettings();
    expect(confirmDialog()).toBeNull();

    await click(deleteButton(1));

    expect(harness.removeEntry).not.toHaveBeenCalled();
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Delete subagent model?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toBe(
      'This removes "API entry / Beta" from the models the agent can pick for subagents. This cannot be undone.'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Delete');
  });

  it('取消后不删除，条目仍在列表里，确认框关闭', async () => {
    await renderSettings();
    await click(deleteButton(0));
    await click(container.querySelector('[data-confirm-cancel]'));

    expect(harness.removeEntry).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it('确认后才删除，且删的是被点中的那个条目而不是第一个，确认框关闭', async () => {
    await renderSettings();
    await click(deleteButton(1));
    await click(container.querySelector('[data-confirm-accept]'));

    expect(harness.removeEntry).toHaveBeenCalledTimes(1);
    expect(harness.removeEntry).toHaveBeenCalledWith('beta');
    expect(confirmDialog()).toBeNull();
  });
});
