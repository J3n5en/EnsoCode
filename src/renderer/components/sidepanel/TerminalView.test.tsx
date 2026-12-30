import { parseHTML } from 'linkedom';
import { act, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalView } from './TerminalView';

const harness = vi.hoisted(() => {
  const term = {
    cols: 80,
    rows: 24,
    getSelection: vi.fn(() => ''),
    selectAll: vi.fn(),
    clear: vi.fn(),
    paste: vi.fn(),
    clearSelection: vi.fn(),
    focus: vi.fn(),
    onSelectionChange: vi.fn(),
  };
  return {
    term,
    selectionListeners: [] as Array<() => void>,
    insertComposerText: vi.fn(),
    requestFocusComposer: vi.fn(),
    clipboard: {
      writeText: vi.fn(async (_text: string) => {}),
      readText: vi.fn(async () => ''),
    },
  };
});

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

vi.mock('@/hooks/useBackgroundImage', () => ({ useEffectiveBackground: () => null }));

vi.mock('@/lib/ghosttyTheme', () => ({
  getXtermTheme: () => ({ background: '#000000' }),
  withTransparentBackground: (theme: unknown) => theme,
}));

vi.mock('@/stores/settings', () => {
  const state = {
    terminalTheme: 'Dark',
    terminalFontFamily: 'mono',
    terminalFontSize: 14,
    terminalFontWeight: undefined,
    terminalFontWeightBold: undefined,
  };
  const useSettingsStore = (selector: (value: typeof state) => unknown) => selector(state);
  return { useSettingsStore: Object.assign(useSettingsStore, { getState: () => state }) };
});

vi.mock('@/components/chat/composerMentionBridge', () => ({
  insertComposerText: harness.insertComposerText,
  requestFocusComposer: harness.requestFocusComposer,
}));

vi.mock('@/stores/sessions', () => {
  const state = {
    conversations: {} as Record<string, unknown>,
    startSideQuestion: vi.fn(),
    enqueueSideQuestionQuote: vi.fn(),
  };
  const useSessionsStore = (selector: (value: typeof state) => unknown) => selector(state);
  return { useSessionsStore: Object.assign(useSessionsStore, { getState: () => state }) };
});

vi.mock('@/lib/sidePanelDock', () => ({
  openSideQuestionTab: vi.fn(),
}));

vi.mock('@/lib/terminalRegistry', () => {
  harness.term.onSelectionChange.mockImplementation((listener: () => void) => {
    harness.selectionListeners.push(listener);
    return { dispose: vi.fn() };
  });
  return {
    attachTerminal: vi.fn(() => ({
      term: harness.term,
      fit: { fit: vi.fn() },
      opened: true,
    })),
    detachTerminal: vi.fn(),
    updateTerminalAppearance: vi.fn(),
    findInTerminal: vi.fn(),
    clearTerminalSearch: vi.fn(),
  };
});

vi.mock('@/components/ui/context-menu', async () => {
  const { Children, cloneElement, createContext, useContext, useState } = await import('react');
  const State = createContext({ open: false, show: () => {} });
  return {
    ContextMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return (
        <State.Provider value={{ open, show: () => setOpen(true) }}>
          {Children.toArray(children)}
        </State.Provider>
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
    ContextMenuPopup: ({ children }: { children?: ReactNode }) =>
      useContext(State).open ? <span role="menu">{Children.toArray(children)}</span> : null,
    ContextMenuItem: ({
      children,
      disabled,
      onClick,
    }: {
      children?: ReactNode;
      disabled?: boolean;
      onClick?: () => void;
    }) => (
      <button type="button" role="menuitem" disabled={disabled} onClick={onClick}>
        {children}
      </button>
    ),
  };
});

let root: Root;
let container: HTMLElement;

function item(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('[role="menuitem"]')].find(
    (node) => node.textContent === label
  ) as HTMLButtonElement | undefined;
}

async function renderView() {
  await act(async () => {
    root.render(<TerminalView termId="term-1" conversationId="conv-1" projectId="proj-1" />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function openMenu() {
  const pane = container.querySelector('[data-slot="terminal-pane"]');
  expect(pane).not.toBeNull();
  await act(async () => {
    pane?.dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
}

async function click(label: string) {
  const button = item(label);
  expect(button, `missing menu item: ${label}`).toBeTruthy();
  await act(async () => {
    button?.click();
    await Promise.resolve();
  });
}

beforeEach(() => {
  harness.term.getSelection.mockReset().mockReturnValue('');
  harness.term.selectAll.mockReset();
  harness.term.clear.mockReset();
  harness.term.paste.mockReset();
  harness.term.clearSelection.mockReset();
  harness.term.focus.mockReset();
  harness.term.onSelectionChange.mockClear();
  harness.insertComposerText.mockReset();
  harness.requestFocusComposer.mockReset();
  harness.clipboard.writeText.mockReset().mockResolvedValue(undefined);
  harness.clipboard.readText.mockReset().mockResolvedValue('');
  harness.selectionListeners.length = 0;

  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('navigator', { userAgent: 'Linux', clipboard: harness.clipboard });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 0)
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  Object.assign(dom.window, {
    electronAPI: {
      terminal: {
        create: vi.fn(),
        resize: vi.fn(),
      },
    },
  });
  Object.defineProperty(dom.document, 'fonts', {
    configurable: true,
    value: { load: vi.fn(async () => []) },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 400,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 300,
  });

  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('TerminalView context menu', () => {
  it('无选区时禁用复制与发送到对话，选区变化后实时启用', async () => {
    await renderView();
    expect(harness.selectionListeners.length).toBeGreaterThan(0);
    await openMenu();

    expect(item('Copy')?.disabled).toBe(true);
    expect(item('Send to conversation')?.disabled).toBe(true);
    expect(item('Paste')?.disabled).toBe(false);
    expect(item('Select All')?.disabled).toBe(false);
    expect(item('Clear Terminal')?.disabled).toBe(false);

    harness.term.getSelection.mockReturnValue('hello');
    await act(async () => {
      for (const listener of harness.selectionListeners) listener();
    });

    expect(item('Copy')?.disabled).toBe(false);
    expect(item('Send to conversation')?.disabled).toBe(false);
  });

  it('复制保留原始选区空白，发送到对话仍 trim', async () => {
    harness.term.getSelection.mockReturnValue('  line one\n');
    await renderView();
    await openMenu();

    await click('Copy');
    expect(harness.clipboard.writeText).toHaveBeenCalledWith('  line one\n');

    await click('Send to conversation');
    expect(harness.insertComposerText).toHaveBeenCalledWith('line one');
    expect(harness.requestFocusComposer).toHaveBeenCalledTimes(1);
    expect(harness.term.clearSelection).toHaveBeenCalledTimes(1);
  });

  it('粘贴读取剪贴板并写入终端，空剪贴板与读取失败不崩', async () => {
    await renderView();
    await openMenu();

    harness.clipboard.readText.mockResolvedValue('echo hi\r');
    await click('Paste');
    expect(harness.term.paste).toHaveBeenCalledWith('echo hi\r');

    harness.term.paste.mockClear();
    harness.clipboard.readText.mockResolvedValue('');
    await click('Paste');
    expect(harness.term.paste).not.toHaveBeenCalled();

    harness.clipboard.readText.mockRejectedValue(new Error('clipboard denied'));
    await click('Paste');
    expect(harness.term.paste).not.toHaveBeenCalled();
  });

  it('全选调用 selectAll 并经选区监听启用复制，清空调用 clear', async () => {
    harness.term.selectAll.mockImplementation(() => {
      harness.term.getSelection.mockReturnValue('all text');
      for (const listener of harness.selectionListeners) listener();
    });
    await renderView();
    await openMenu();

    await click('Select All');
    expect(harness.term.selectAll).toHaveBeenCalledTimes(1);
    expect(item('Copy')?.disabled).toBe(false);

    await click('Clear Terminal');
    expect(harness.term.clear).toHaveBeenCalledTimes(1);
  });

  it('清空终端同时清除选区，避免残留选区让复制与发送仍可用', async () => {
    let selection = 'old selection';
    harness.term.getSelection.mockImplementation(() => selection);
    harness.term.clearSelection.mockImplementation(() => {
      selection = '';
      for (const listener of harness.selectionListeners) listener();
    });

    await renderView();
    await openMenu();
    expect(item('Copy')?.disabled).toBe(false);

    await click('Clear Terminal');
    expect(harness.term.clear).toHaveBeenCalledTimes(1);
    expect(harness.term.clearSelection).toHaveBeenCalledTimes(1);
    expect(item('Copy')?.disabled).toBe(true);
    expect(item('Send to conversation')?.disabled).toBe(true);
  });
});
