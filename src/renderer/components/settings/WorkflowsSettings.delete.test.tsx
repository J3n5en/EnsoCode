import type { WorkflowPresetSummary } from '@shared/types/workflow';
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
  presets: [] as WorkflowPresetSummary[],
  list: vi.fn(),
  removePreset: vi.fn(),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) => select(harness.state),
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
vi.mock('@shared/workflowDesign', () => ({
  generateWorkflowScript: () => 'return 1;',
  parseWorkflowDesign: () => ({ phases: [] }),
}));
vi.mock('@/lib/formatScript', () => ({
  formatScript: async (code: string) => ({ ok: true as const, code }),
}));
vi.mock('./CodeEditor', () => ({ CodeEditor: () => <i data-code-editor="true" /> }));
vi.mock('./WorkflowDesigner', () => ({ WorkflowDesigner: () => <i data-designer="true" /> }));
vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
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
vi.mock('@/components/ui/checkbox', () => ({ Checkbox: () => <input type="checkbox" /> }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-dialog="open">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogPanel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/ui/field', () => ({
  Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FieldLabel: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/components/ui/input', () => ({
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
}));
vi.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsTab: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
}));
vi.mock('./kit', () => ({
  SettingsPage: ({ children, actions }: { children?: ReactNode; actions?: ReactNode }) => (
    <div>
      {actions}
      {children}
    </div>
  ),
  SettingsSection: ({ children, title }: { children?: ReactNode; title?: ReactNode }) => (
    <section>
      {title}
      {children}
    </section>
  ),
  SettingsRow: ({ children, label }: { children?: ReactNode; label?: ReactNode }) => (
    <div data-row="true">
      {label}
      {children}
    </div>
  ),
  SettingsButton: ({
    variant: _variant,
    ...props
  }: ComponentProps<'button'> & { variant?: string }) => <button type="button" {...props} />,
  SettingsSwitch: () => <i data-settings-switch="true" />,
  SettingsEmptyState: ({ title, actions }: { title?: ReactNode; actions?: ReactNode }) => (
    <div>
      {title}
      {actions}
    </div>
  ),
  SettingsPreview: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { WorkflowsSettings } from './WorkflowsSettings';

const preset = (id: string, name: string): WorkflowPresetSummary => ({
  id,
  source: 'custom',
  name,
  description: `${name} description`,
  args: [],
});

const builtin: WorkflowPresetSummary = {
  id: 'research',
  source: 'builtin',
  name: 'Research',
  description: 'Builtin research flow',
  args: [],
};

const presets: WorkflowPresetSummary[] = [
  preset('flow-a', 'Alpha flow'),
  preset('flow-b', 'Beta flow'),
  builtin,
];

let root: Root;
let container: HTMLElement;

const deleteButtons = () => [
  ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Delete"]'),
];
const confirmDialog = () => container.querySelector('[data-confirm-dialog]');
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
};
const flush = async () => {
  await act(async () => undefined);
};

const renderSettings = async () => {
  harness.state = {
    disabledWorkflowPresets: [],
    toggleWorkflowPreset: vi.fn(),
    disabledBuiltinAgentTypes: [],
    agentTypes: [],
  };
  await act(async () => root.render(<WorkflowsSettings />));
  await flush();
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
  harness.presets = presets;
  harness.list.mockReset();
  harness.list.mockImplementation(async () => harness.presets);
  harness.removePreset.mockReset();
  harness.removePreset.mockImplementation(async () => ({ ok: true }));
  Object.assign(dom.window, {
    electronAPI: {
      workflowPresets: {
        list: harness.list,
        delete: harness.removePreset,
        read: vi.fn(async () => null),
        save: vi.fn(async () => ({ ok: true as const })),
      },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('WorkflowsSettings 删除自定义预设需二次确认', () => {
  it('点删除先弹确认框，写明被点中预设的名字与不可恢复，此时还没删', async () => {
    await renderSettings();
    expect(deleteButtons()).toHaveLength(2);
    expect(confirmDialog()).toBeNull();

    await click(deleteButtons()[1]);

    expect(harness.removePreset).not.toHaveBeenCalled();
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Delete workflow preset?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toBe(
      'This permanently deletes the "Beta flow" workflow preset. This cannot be undone.'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Delete');
  });

  it('取消后不删除，两个自定义预设仍在，确认框关闭', async () => {
    await renderSettings();
    await click(deleteButtons()[0]);
    await click(container.querySelector('[data-confirm-cancel]'));

    expect(harness.removePreset).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(deleteButtons()).toHaveLength(2);
    expect(container.textContent).toContain('Alpha flow');
    expect(container.textContent).toContain('Beta flow');
  });

  it('确认后才删除，且删的是被点中的那个预设而不是第一个，删完重新拉列表并关闭确认框', async () => {
    await renderSettings();
    expect(harness.list).toHaveBeenCalledTimes(1);

    await click(deleteButtons()[1]);
    await click(container.querySelector('[data-confirm-accept]'));
    await flush();

    expect(harness.removePreset).toHaveBeenCalledTimes(1);
    expect(harness.removePreset).toHaveBeenCalledWith('flow-b');
    expect(harness.list).toHaveBeenCalledTimes(2);
    expect(confirmDialog()).toBeNull();
  });
});
