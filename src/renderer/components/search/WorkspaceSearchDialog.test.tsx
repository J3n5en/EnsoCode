// @vitest-environment jsdom

import { zhTranslations } from '@shared/i18n';
import { act, type CSSProperties, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const queryMock = vi.hoisted(() => vi.fn(async () => ({ hits: [] })));
const commandMock = vi.hoisted(() => ({
  onItemHighlighted: undefined as ((value: string | undefined) => void) | undefined,
}));
const settingsMock = vi.hoisted(() => ({
  state: {
    projects: [] as Array<Record<string, unknown>>,
    scratchSessionsEnabled: true,
    keybindings: {},
  },
}));
const settingsCatalogMock = vi.hoisted(() => ({
  entries: [] as Array<Record<string, unknown>>,
}));
const i18nMock = vi.hoisted(() => ({ translations: {} as Record<string, string> }));

vi.mock('@/components/ui/command', () => {
  const Pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  const Input = ({
    value,
    onChange,
    onKeyDown,
  }: {
    value?: string;
    onChange?: (event: { currentTarget: { value: string } }) => void;
    onKeyDown?: (event: unknown) => void;
  }) =>
    createElement('input', {
      'data-testid': 'workspace-search-input',
      value: value ?? '',
      onChange: (event: { currentTarget: { value: string } }) =>
        onChange?.({ currentTarget: { value: event.currentTarget.value } }),
      onKeyDown,
    });
  return {
    Command: ({
      children,
      onItemHighlighted,
    }: {
      children?: ReactNode;
      onItemHighlighted?: (value: string | undefined) => void;
    }) => {
      commandMock.onItemHighlighted = onItemHighlighted;
      return createElement('div', null, children);
    },
    CommandDialog: ({ children }: { open?: boolean; children?: ReactNode }) =>
      createElement('div', null, children),
    CommandDialogPopup: ({
      children,
      className,
      style,
      decorations,
    }: {
      children?: ReactNode;
      className?: string;
      style?: CSSProperties;
      decorations?: ReactNode;
      viewportClassName?: string;
    }) =>
      createElement(
        'div',
        { className, style },
        ...(Array.isArray(children) ? children : [children]),
        decorations
      ),
    CommandEmpty: Pass,
    CommandFooter: Pass,
    CommandGroup: Pass,
    CommandGroupLabel: Pass,
    CommandInput: Input,
    CommandItem: ({
      children,
      onClick,
      value,
    }: {
      children?: ReactNode;
      onClick?: () => void;
      value?: string;
    }) => createElement('button', { type: 'button', onClick, 'data-value': value }, children),
    CommandList: Pass,
    CommandPanel: Pass,
    CommandShortcut: Pass,
  };
});
vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/components/ui/kbd', () => ({
  Kbd: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  KbdGroup: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/components/chat/ChatFindBar', () => ({ requestOpenChatFind: vi.fn() }));
vi.mock('@/components/settings/settingsCategories', () => ({ settingsEntryPath: () => '' }));
vi.mock('@/hooks/useSettingsCatalog', () => ({
  useSettingsCatalog: () => settingsCatalogMock.entries,
}));
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => i18nMock.translations[key] ?? key,
    locale: 'en',
  }),
}));
vi.mock('@/lib/keybindings', () => ({
  effectiveKeybindings: () => ({}),
  formatBinding: () => '',
}));
vi.mock('@/lib/sidePanelDock', () => ({ addSidePanelBrowser: vi.fn() }));
vi.mock('@/lib/time', () => ({ formatRelativeTime: () => '' }));
vi.mock('@/stores/appView', () => ({ openSettings: vi.fn() }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector(settingsMock.state),
}));
vi.mock('@/stores/yearInReview', () => ({
  openYearInReview: vi.fn(),
  reviewYearOf: () => 2026,
  useYearInReviewStore: () => 2026,
}));
vi.mock('@/stores/sessions', async () => {
  const { create } = await import('zustand');
  const useSessionsStore = create(() => ({
    conversations: {} as Record<string, unknown>,
    activeId: null as string | null,
    selectConversation: vi.fn(),
    selectTab: vi.fn(),
    newConversation: vi.fn(),
  }));
  return { useSessionsStore };
});
vi.mock('@/components/chat/TimelineRow', () => ({
  TimelineRow: ({
    item,
    secretarySession,
  }: {
    item: { kind: string; text?: string; name?: string; summary?: string };
    secretarySession?: boolean;
  }) =>
    createElement(
      'div',
      { 'data-timeline-kind': item.kind, 'data-secretary': secretarySession ? 'true' : 'false' },
      item.text ?? item.summary ?? item.name ?? item.kind
    ),
}));
vi.mock('@/components/chat/thinkingCollapse', () => ({
  ThinkingCollapseProvider: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}));
vi.mock('lucide-react', () => {
  const Icon = () => createElement('span');
  return {
    ArrowRight: Icon,
    Bot: Icon,
    FileText: Icon,
    Folder: Icon,
    Globe: Icon,
    MessageCircle: Icon,
    MessageCircleQuestion: Icon,
    Plus: Icon,
    Settings: Icon,
    Sparkles: Icon,
    X: Icon,
    Zap: Icon,
  };
});

import { useSessionsStore } from '@/stores/sessions';
import { SEARCH_DIALOG_SIZE_STORAGE_KEY } from './searchDialogSize';
import { WorkspaceSearchDialog } from './WorkspaceSearchDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const conversation = (id: string, text: string, title = id) => ({
  id,
  projectId: 'p1',
  title,
  messages: text
    ? [
        {
          id: `${id}-m1`,
          role: 'user' as const,
          content: [{ type: 'text' as const, text }],
          timestamp: 1,
        },
      ]
    : [],
  createdAt: 1,
  lastActiveAt: 2,
  started: true,
});

function createMemoryStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => [...entries.keys()][index] ?? null,
    removeItem: (key) => {
      entries.delete(key);
    },
    setItem: (key, value) => {
      entries.set(key, value);
    },
  };
}

describe('WorkspaceSearchDialog cold query', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    window.localStorage.clear();
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1440,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 900,
    });
    queryMock.mockClear();
    commandMock.onItemHighlighted = undefined;
    settingsMock.state.projects = [];
    settingsMock.state.scratchSessionsEnabled = true;
    settingsMock.state.keybindings = {};
    settingsCatalogMock.entries = [];
    i18nMock.translations = {};
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      browser: { listSearchableTabs: vi.fn(async () => []) },
      sshConnections: { list: vi.fn(async () => []) },
      workspaceSearch: { query: queryMock },
    };
    useSessionsStore.setState({
      activeId: 'c1',
      conversations: {
        c1: conversation('c1', 'hello body'),
        c2: conversation('c2', ''),
      },
    } as never);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const renderDialog = async () => {
    await act(async () => {
      root.render(<WorkspaceSearchDialog open onOpenChange={() => {}} />);
    });
  };

  const typeQuery = async (value: string) => {
    const input = container.querySelector(
      '[data-testid="workspace-search-input"]'
    ) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!
      .set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const findTab = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((button) =>
      new RegExp(`^${label}\\d*$`).test(button.textContent?.trim() ?? '')
    );

  const setViewport = async (width: number, height: number) => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: width,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: height,
    });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
  };

  const popup = () => container.querySelector('.workspace-search-dialog') as HTMLElement;
  const handle = (edge: string) =>
    container.querySelector(`[data-search-dialog-resize="${edge}"]`) as HTMLElement;

  it('会话内容流式更新但热会话集合未变时，不重复取消并重发冷查询', async () => {
    await act(async () => {
      root.render(<WorkspaceSearchDialog open onOpenChange={() => {}} />);
    });
    const input = container.querySelector(
      '[data-testid="workspace-search-input"]'
    ) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!
      .set!;
    await act(async () => {
      setter.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'hello', excludeConversationIds: ['c1'] })
    );

    const state = useSessionsStore.getState() as unknown as {
      conversations: Record<string, ReturnType<typeof conversation>>;
    };
    await act(async () => {
      useSessionsStore.setState({
        conversations: {
          ...state.conversations,
          c1: {
            ...state.conversations.c1,
            messages: [
              ...state.conversations.c1.messages,
              {
                id: 'c1-m2',
                role: 'assistant' as const,
                content: [{ type: 'text' as const, text: 'more' }],
                timestamp: 3,
              },
            ],
          },
        },
      } as never);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('键盘高亮切换结果时同步更新预览', async () => {
    useSessionsStore.setState({
      activeId: 'c1',
      conversations: {
        c1: conversation('c1', 'alpha', 'First convo'),
        c2: conversation('c2', 'alpha', 'Second convo'),
      },
    } as never);
    await renderDialog();
    await typeQuery('alpha');
    expect(container.querySelector('h3')?.textContent).toContain('First convo');
    await act(async () => {
      commandMock.onItemHighlighted?.('conv-c2-body');
    });
    expect(container.querySelector('h3')?.textContent).toContain('Second convo');
  });

  it('Top Hits 中的浏览器条目高亮时预览对应标签页', async () => {
    (
      window as unknown as { electronAPI: { browser: { listSearchableTabs: unknown } } }
    ).electronAPI.browser.listSearchableTabs = vi.fn(async () => [
      {
        tabId: 't1',
        conversationId: 'c1',
        title: 'Enso docs',
        url: 'https://enso.example',
        at: 10,
        live: true,
      },
    ]);
    useSessionsStore.setState({
      activeId: 'c1',
      conversations: { c1: conversation('c1', '', 'Enso') },
    } as never);
    await renderDialog();
    await act(async () => {
      await Promise.resolve();
    });
    await typeQuery('enso');
    const browserRow = container.querySelector('button[data-value="browser-t1"]');
    expect(browserRow).not.toBeNull();
    await act(async () => {
      commandMock.onItemHighlighted?.('browser-t1');
    });
    expect(container.querySelector('h3')?.textContent).toContain('Enso docs');
  });

  it('输入框有内容时 Cmd/Ctrl/Alt+←/→ 不切分类', async () => {
    await renderDialog();
    await typeQuery('hello');
    expect(findTab('All')?.getAttribute('aria-pressed')).toBe('true');
    const input = container.querySelector(
      '[data-testid="workspace-search-input"]'
    ) as HTMLInputElement;
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      await act(async () => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, ...modifier })
        );
      });
      expect(findTab('All')?.getAttribute('aria-pressed')).toBe('true');
    }
  });

  it('带前缀查询时点击分类 tab 会清除前缀并切换分类', async () => {
    await renderDialog();
    await typeQuery('#proxy');
    expect(findTab('Settings')?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      findTab('Projects')?.click();
    });
    const input = container.querySelector(
      '[data-testid="workspace-search-input"]'
    ) as HTMLInputElement;
    expect(input.value).toBe('proxy');
    expect(findTab('Projects')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('空查询点击分类 tab 展示该分类条目', async () => {
    settingsMock.state.projects = [
      { id: 'p1', name: 'EnsoProject', path: '/tmp/enso', kind: 'code' },
    ];
    await renderDialog();
    await act(async () => {
      findTab('Projects')?.click();
    });
    expect(findTab('Projects')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('EnsoProject');
  });

  it('分类下无结果时显示空态而不是被其他分类命中掩盖', async () => {
    await renderDialog();
    await typeQuery('hello');
    await act(async () => {
      findTab('Projects')?.click();
    });
    expect(container.textContent).toContain('No matching results');
  });

  it('井号前缀空查询展示设置项列表', async () => {
    settingsCatalogMock.entries = [{ id: 'general.proxy', category: 'general', title: 'Proxy' }];
    await renderDialog();
    await typeQuery('#');
    expect(container.textContent).toContain('Proxy');
  });

  it('分类过滤后预览回退到可见结果而不是隐藏分类命中', async () => {
    await renderDialog();
    await typeQuery('hello');
    await act(async () => {
      findTab('Files')?.click();
    });
    expect(container.querySelector('h3')).toBeNull();
    expect(container.textContent).toContain('Select a result to preview');
  });

  it('快捷动作说明提供中文译文', () => {
    expect(zhTranslations['Start a fresh conversation in the current project']).toBeTypeOf(
      'string'
    );
    expect(
      zhTranslations['Configure providers, proxy, MCP servers, skills, and shortcuts']
    ).toBeTypeOf('string');
    expect(zhTranslations.User).toBeTypeOf('string');
  });

  it('会话预览复用 TimelineRow 渲染消息正文', async () => {
    await renderDialog();
    await typeQuery('hello');
    const row = container.querySelector('[data-timeline-kind="user"]');
    expect(row?.textContent).toContain('hello');
  });

  it('会话预览透传 secretarySession 与 worktree 优先的 projectPath', async () => {
    settingsMock.state.projects = [
      { id: 'p-sec', name: 'Secretary', path: '/repo/main', kind: 'secretary' },
    ];
    useSessionsStore.setState({
      activeId: 'c-sec',
      conversations: {
        'c-sec': {
          ...conversation('c-sec', '秘书会话正文', '秘书'),
          projectId: 'p-sec',
          worktree: { path: '/repo/wt' },
          messages: [
            {
              id: 'm1',
              role: 'assistant' as const,
              content: [
                {
                  type: 'toolCall',
                  id: 'tc1',
                  name: 'read',
                  arguments: { path: '/repo/wt/src/app.ts' },
                },
              ],
              timestamp: 2,
            },
          ],
        },
      },
    } as never);
    await renderDialog();
    const row = container.querySelector('[data-timeline-kind="tool"]');
    expect(row?.getAttribute('data-secretary')).toBe('true');
    expect(row?.textContent).toBe('src/app.ts');
  });

  it('查询变化后旧的文件命中立即失效', async () => {
    const search = vi.fn(async ({ query }: { query: string }) => ({
      ok: true as const,
      mode: 'names' as const,
      hits: query === 'alpha' ? [{ relativePath: 'alpha.ts', name: 'alpha.ts' }] : [],
    }));
    (
      window as unknown as { electronAPI: { workspaceFiles: { search: typeof search } } }
    ).electronAPI.workspaceFiles = { search };
    await renderDialog();
    await typeQuery('alpha');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(130);
    });
    expect(container.textContent).toContain('alpha.ts');
    await typeQuery('beta');
    expect(container.textContent).not.toContain('alpha.ts');
  });

  it('默认尺寸为 960×672，并渲染八个拖拽手柄', async () => {
    await renderDialog();
    expect(popup().style.width).toBe('960px');
    expect(popup().style.height).toBe('672px');
    expect(container.querySelectorAll('[data-search-dialog-resize]')).toHaveLength(8);
    const layer = container.querySelector('[data-search-dialog-resize-layer]') as HTMLElement;
    expect(layer.style.left).toBe('240px');
    expect(layer.style.top).toBe('114px');
    expect(layer.style.width).toBe('960px');
    expect(layer.style.height).toBe('672px');
  });

  it('首帧直接读取已保存尺寸并按视口 clamp，不先闪默认尺寸', async () => {
    window.localStorage.setItem(
      SEARCH_DIALOG_SIZE_STORAGE_KEY,
      JSON.stringify({ width: 800, height: 600 })
    );
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 700 });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 500,
    });
    await renderDialog();
    expect(popup().style.width).toBe('668px');
    expect(popup().style.height).toBe('468px');
  });

  it('拖拽东边调整宽度，拖拽期间显示遮罩，松开后持久化', async () => {
    await renderDialog();
    const edge = handle('e');
    await act(async () => {
      edge.dispatchEvent(
        new window.MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 500,
          clientY: 300,
        })
      );
    });
    await act(async () => {
      document.dispatchEvent(
        new window.MouseEvent('mousemove', { bubbles: true, clientX: 540, clientY: 300 })
      );
    });
    expect(popup().style.width).toBe('1040px');
    expect(popup().style.height).toBe('672px');
    expect(container.querySelector('[data-search-dialog-resize-overlay]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
    });
    expect(container.querySelector('[data-search-dialog-resize-overlay]')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(SEARCH_DIALOG_SIZE_STORAGE_KEY) ?? '')).toEqual({
      width: 1040,
      height: 672,
    });
  });

  it('拖拽右下角同时调整宽高，并受视口上限约束', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 900 });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 700,
    });
    await renderDialog();
    expect(popup().style.width).toBe('868px');
    expect(popup().style.height).toBe('668px');
    const corner = handle('se');
    await act(async () => {
      corner.dispatchEvent(
        new window.MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 800,
          clientY: 600,
        })
      );
      document.dispatchEvent(
        new window.MouseEvent('mousemove', { bubbles: true, clientX: 900, clientY: 700 })
      );
    });
    expect(popup().style.width).toBe('868px');
    expect(popup().style.height).toBe('668px');
    await act(async () => {
      document.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
    });
    expect(JSON.parse(window.localStorage.getItem(SEARCH_DIALOG_SIZE_STORAGE_KEY) ?? '')).toEqual({
      width: 868,
      height: 668,
    });
  });

  it('窗口 resize 时只 clamp 显示尺寸，不覆盖已保存偏好', async () => {
    await renderDialog();
    expect(popup().style.width).toBe('960px');
    expect(popup().style.height).toBe('672px');
    await setViewport(700, 500);
    expect(popup().style.width).toBe('668px');
    expect(popup().style.height).toBe('468px');
    expect(window.localStorage.getItem(SEARCH_DIALOG_SIZE_STORAGE_KEY)).toBeNull();
    await setViewport(1440, 900);
    expect(popup().style.width).toBe('960px');
    expect(popup().style.height).toBe('672px');
  });

  it('双击拖拽手柄恢复默认尺寸并持久化', async () => {
    window.localStorage.setItem(
      SEARCH_DIALOG_SIZE_STORAGE_KEY,
      JSON.stringify({ width: 800, height: 600 })
    );
    await renderDialog();
    expect(popup().style.width).toBe('800px');
    expect(popup().style.height).toBe('600px');
    await act(async () => {
      handle('n').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    });
    expect(popup().style.width).toBe('960px');
    expect(popup().style.height).toBe('672px');
    expect(JSON.parse(window.localStorage.getItem(SEARCH_DIALOG_SIZE_STORAGE_KEY) ?? '')).toEqual({
      width: 960,
      height: 672,
    });
  });
});
