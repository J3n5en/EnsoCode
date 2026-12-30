import { parseHTML } from 'linkedom';
import { act, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FilesSearchFileActions, FilesSearchPane } from './FilesSearchPane';

const search = vi.hoisted(() => vi.fn());
const settingsState = vi.hoisted(() => ({ filesShowHiddenEntries: false }));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: { filesShowHiddenEntries: boolean }) => unknown) =>
    select(settingsState),
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => <button {...props} />,
}));
vi.mock('@/components/ui/input', () => ({
  Input: (props: React.ComponentProps<'input'>) => <input {...props} />,
}));
vi.mock('@/components/ui/context-menu', async () => {
  const { cloneElement, createContext, useContext, useState } = await import('react');
  const State = createContext({ open: false, show: () => {} });
  return {
    ContextMenu: ({ children }: { children: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return (
        <State.Provider value={{ open, show: () => setOpen(true) }}>{children}</State.Provider>
      );
    },
    ContextMenuTrigger: ({ render }: { render: ReactElement }) => {
      const { show } = useContext(State);
      return cloneElement(render as ReactElement<{ onContextMenu: (event: Event) => void }>, {
        onContextMenu: (event: Event) => {
          event.preventDefault();
          show();
        },
      });
    },
    ContextMenuPopup: ({ children }: { children: ReactNode }) =>
      useContext(State).open ? <span role="menu">{children}</span> : null,
    ContextMenuItem: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
      <button type="button" role="menuitem" onClick={onClick}>
        {children}
      </button>
    ),
    ContextMenuSeparator: () => null,
  };
});

let root: Root;
let container: HTMLElement;

function actions(local = true) {
  return {
    local,
    onOpenFile: vi.fn<(rel: string) => void>(),
    onPreview: vi.fn<(rel: string) => void>(),
    onBrowser: vi.fn<(rel: string) => void>(),
    onCopyPath: vi.fn<(rel: string) => void>(),
    onCopyRel: vi.fn<(rel: string) => void>(),
    onCopyFile: vi.fn<(rel: string) => void>(),
    onReveal: vi.fn<(rel: string) => void>(),
    onNewFile: vi.fn<(parent: string) => void>(),
    onNewFolder: vi.fn<(parent: string) => void>(),
    onRename: vi.fn<(rel: string, name: string) => void>(),
    onDelete: vi.fn<(rel: string, name: string) => void>(),
    onSend: vi.fn<(rel: string, name: string) => void>(),
  };
}

async function render(props: { menu: FilesSearchFileActions; onOpenFile: (rel: string) => void }) {
  await act(async () => {
    root.render(
      <FilesSearchPane
        conversationId="conv"
        projectId="project"
        onOpenFile={props.onOpenFile}
        onClose={() => undefined}
        menu={props.menu}
      />
    );
  });
}

function setInput(value: string) {
  const input = container.querySelector('input');
  if (!input) throw new Error('missing search input');
  const propKey = Object.keys(input).find((name) => name.startsWith('__reactProps'));
  const props = propKey
    ? (
        input as unknown as Record<
          string,
          { onChange?: (event: { target: { value: string } }) => void }
        >
      )[propKey]
    : undefined;
  props?.onChange?.({ target: { value } });
}

async function searchFor(query: string) {
  await act(async () => {
    setInput(query);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
}

async function openMenu(selector: string) {
  const hit = container.querySelector(selector);
  expect(hit).not.toBeNull();
  await act(async () => {
    hit?.dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
}

function item(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('[role="menuitem"]')].find(
    (node) => node.textContent === label
  ) as HTMLButtonElement | undefined;
}

beforeEach(() => {
  settingsState.filesShowHiddenEntries = false;
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('navigator', { userAgent: 'Windows' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, { electronAPI: { workspaceFiles: { search } } });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  search.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('FilesSearchPane context menu', () => {
  it('文件名结果右键给出与文件树相同的文件操作', async () => {
    search.mockResolvedValue({
      ok: true,
      mode: 'names',
      hits: [{ relativePath: 'src/app.ts', name: 'app.ts' }],
    });
    const menu = actions();
    await render({ menu, onOpenFile: menu.onOpenFile });
    await searchFor('app');

    await openMenu('[data-search-hit="src/app.ts"]');
    expect(item('Copy Path')).toBeTruthy();
    expect(item('Copy')).toBeTruthy();
    expect(item('Reveal in File Explorer')).toBeTruthy();
    expect(item('Rename')).toBeTruthy();
    expect(item('Send to conversation')).toBeTruthy();

    await act(async () => {
      item('Copy Path')?.click();
    });
    expect(menu.onCopyPath).toHaveBeenCalledWith('src/app.ts');
  });

  it('内容结果右键作用在所在文件，远程工作区隐藏本地操作', async () => {
    search.mockResolvedValue({
      ok: true,
      mode: 'content',
      hits: [
        {
          relativePath: 'docs/readme.md',
          line: 4,
          column: 1,
          matchLength: 3,
          content: 'hello',
        },
      ],
      truncated: false,
    });
    const menu = actions(false);
    await render({ menu, onOpenFile: menu.onOpenFile });
    await searchFor('hello');

    await openMenu('[data-search-hit="docs/readme.md:4:1"]');
    expect(item('Copy')).toBeUndefined();
    expect(item('Open in Browser')).toBeUndefined();
    expect(item('Reveal in File Explorer')).toBeUndefined();
    expect(item('Open Markdown Preview')).toBeTruthy();

    await act(async () => {
      item('Delete')?.click();
    });
    expect(menu.onDelete).toHaveBeenCalledWith('docs/readme.md', 'readme.md');
  });
});

describe('FilesSearchPane 隐藏条目开关刷新', () => {
  it('开关变化后重新发起搜索', async () => {
    search.mockResolvedValue({ ok: true, mode: 'names', hits: [] });
    const menu = actions();
    await render({ menu, onOpenFile: menu.onOpenFile });
    await searchFor('app');
    expect(search).toHaveBeenCalledTimes(1);

    settingsState.filesShowHiddenEntries = true;
    await render({ menu, onOpenFile: menu.onOpenFile });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(search).toHaveBeenCalledTimes(2);
  });
});
