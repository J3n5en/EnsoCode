import type { McpServerEntry } from '@shared/types';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type McpEditorModeControl, McpServerEditor } from './McpEditDialog';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const state = { addMcpServers: vi.fn(() => 1), updateMcpServer: vi.fn(), mcpServers: [] };
  const useSettingsStore = (select: (s: typeof state) => unknown) => select(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _v,
    size: _s,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogPanel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/ui/field', () => ({
  Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FieldLabel: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/components/ui/input', () => ({
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
}));
vi.mock('@/components/ui/textarea', () => ({
  Textarea: (props: ComponentProps<'textarea'>) => <textarea {...props} />,
}));
vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectItem: () => null,
  SelectPopup: () => null,
  SelectTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
}));
vi.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: { children?: ReactNode }) => <div data-mode-tabs="">{children}</div>,
  TabsList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsTab: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
}));
vi.mock('./CodeEditor', () => ({
  CodeEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea data-code-editor="" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));
vi.mock('./kit', () => ({ SettingsSaved: () => null }));

const fsServer: McpServerEntry = {
  id: 'mcp-1',
  name: 'Filesystem',
  enabled: true,
  transport: 'stdio',
  command: 'npx',
  args: ['-y', 'server-fs'],
  source: 'user',
};

let root: Root;
let container: HTMLElement;

const codeEditor = () => container.querySelector<HTMLTextAreaElement>('[data-code-editor]');
const commandInput = () => container.querySelector<HTMLInputElement>('input[placeholder="npx"]');
const typeInto = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = Object.getPrototypeOf(el);
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  await act(async () => {
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
};
const renderEditor = async (initialMode: 'form' | 'json') => {
  const control = createRef<McpEditorModeControl>();
  await act(async () =>
    root.render(
      <McpServerEditor server={fsServer} initialMode={initialMode} modeControl={control} />
    )
  );
  return control;
};

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('MCP 编辑器在连接配置与 JSON 源码之间切换', () => {
  it('外部切换模式时不显示编辑器自带的表单/JSON 切换', async () => {
    await renderEditor('form');
    expect(container.querySelector('[data-mode-tabs]')).toBeNull();
  });

  it('表单里没保存的改动切到 JSON 时带过去', async () => {
    const control = await renderEditor('form');
    await typeInto(commandInput()!, 'uvx');

    let switched = false;
    await act(async () => {
      switched = control.current!.switchMode('json');
    });
    expect(switched).toBe(true);
    expect(JSON.parse(codeEditor()!.value)).toMatchObject({ type: 'stdio', command: 'uvx' });
  });

  it('JSON 里没保存的改动切到表单时带过去', async () => {
    const control = await renderEditor('json');
    await typeInto(
      codeEditor()!,
      JSON.stringify({ type: 'stdio', command: 'bunx', args: ['server-git'] })
    );

    let switched = false;
    await act(async () => {
      switched = control.current!.switchMode('form');
    });
    expect(switched).toBe(true);
    expect(commandInput()?.value).toBe('bunx');
  });

  it('JSON 不合法时不准切走，并给出提示', async () => {
    const control = await renderEditor('json');
    await typeInto(codeEditor()!, '{ "type": "stdio", ');

    let switched = true;
    await act(async () => {
      switched = control.current!.switchMode('form');
    });
    expect(switched).toBe(false);
    expect(codeEditor()?.value).toBe('{ "type": "stdio", ');
    expect(container.querySelector('.text-destructive')?.textContent).toBe('Invalid JSON');
  });
});
