import type { McpServerEntry } from '@shared/types';
import { parseHTML } from 'linkedom';
import { act, type ChangeEvent, type ComponentProps, createRef, type ReactNode } from 'react';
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
// linkedom 下 React 的 onChange 收不到 input 事件，替身改用 onInput 转发
vi.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) => (
    <input
      {...props}
      onInput={(event) =>
        onChange?.({ ...event, target: event.currentTarget } as ChangeEvent<HTMLInputElement>)
      }
    />
  ),
}));
vi.mock('@/components/ui/textarea', () => ({
  Textarea: ({ onChange, ...props }: ComponentProps<'textarea'>) => (
    <textarea
      {...props}
      onInput={(event) =>
        onChange?.({ ...event, target: event.currentTarget } as ChangeEvent<HTMLTextAreaElement>)
      }
    />
  ),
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
// linkedom 的 textarea 首次挂载拿不到受控值，用单行 input 代替代码编辑器
vi.mock('./CodeEditor', () => ({
  CodeEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <input
      data-code-editor=""
      value={value}
      onInput={(event) => onChange(event.currentTarget.value)}
    />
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

const codeEditor = () => container.querySelector<HTMLInputElement>('[data-code-editor]');
const commandInput = () => container.querySelector<HTMLInputElement>('input[placeholder="npx"]');
const typeInto = async (el: HTMLInputElement, value: string) => {
  el.value = value;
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
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
  vi.stubGlobal('HTMLTextAreaElement', dom.window.HTMLTextAreaElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('Event', dom.window.Event);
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

describe('MCP 编辑器的未保存改动', () => {
  const nameInput = () =>
    [...container.querySelectorAll<HTMLInputElement>('input')].find(
      (input) => input.value === 'Filesystem'
    );
  const renderTracked = async (server: McpServerEntry | 'new', initialMode: 'form' | 'json') => {
    const dirty = vi.fn();
    const control = createRef<McpEditorModeControl>();
    await act(async () =>
      root.render(
        <McpServerEditor
          server={server}
          initialMode={initialMode}
          modeControl={control}
          onDirtyChange={dirty}
        />
      )
    );
    return { dirty, control };
  };

  it('表单改了才算有改动，改回原值又算没改', async () => {
    const { dirty } = await renderTracked(fsServer, 'form');
    expect(dirty).toHaveBeenLastCalledWith(false);
    await typeInto(commandInput()!, 'uvx');
    expect(dirty).toHaveBeenLastCalledWith(true);
    await typeInto(commandInput()!, 'npx');
    expect(dirty).toHaveBeenLastCalledWith(false);
  });

  it('只切 JSON 与表单、不改内容不算有改动', async () => {
    const { dirty, control } = await renderTracked(fsServer, 'json');
    expect(dirty).toHaveBeenLastCalledWith(false);
    await act(async () => {
      control.current!.switchMode('form');
    });
    expect(dirty).toHaveBeenLastCalledWith(false);
    await act(async () => {
      control.current!.switchMode('json');
    });
    expect(dirty).toHaveBeenLastCalledWith(false);
  });

  it('JSON 改坏了也算有改动', async () => {
    const { dirty } = await renderTracked(fsServer, 'json');
    await typeInto(codeEditor()!, '{ "type": ');
    expect(dirty).toHaveBeenLastCalledWith(true);
  });

  it('名称改了算有改动', async () => {
    const { dirty } = await renderTracked(fsServer, 'form');
    await typeInto(nameInput()!, 'Files');
    expect(dirty).toHaveBeenLastCalledWith(true);
  });

  it('新建表单空着不算有改动，填了才算', async () => {
    const { dirty } = await renderTracked('new', 'form');
    expect(dirty).toHaveBeenLastCalledWith(false);
    await typeInto(commandInput()!, 'npx');
    expect(dirty).toHaveBeenLastCalledWith(true);
  });

  it('卸载时撤销改动标记', async () => {
    const { dirty } = await renderTracked(fsServer, 'form');
    await typeInto(commandInput()!, 'uvx');
    await act(async () => root.render(<div />));
    expect(dirty).toHaveBeenLastCalledWith(false);
  });
});
