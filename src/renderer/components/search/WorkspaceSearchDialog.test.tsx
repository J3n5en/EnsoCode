// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const queryMock = vi.hoisted(() => vi.fn(async () => ({ hits: [] })));

vi.mock('@/components/ui/command', () => {
  const Pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  const Input = ({
    value,
    onChange,
  }: {
    value?: string;
    onChange?: (event: { currentTarget: { value: string } }) => void;
  }) =>
    createElement('input', {
      'data-testid': 'workspace-search-input',
      value: value ?? '',
      onChange: (event: { currentTarget: { value: string } }) =>
        onChange?.({ currentTarget: { value: event.currentTarget.value } }),
    });
  return {
    Command: Pass,
    CommandDialog: ({ children }: { open?: boolean; children?: ReactNode }) =>
      createElement('div', null, children),
    CommandDialogPopup: Pass,
    CommandEmpty: Pass,
    CommandFooter: Pass,
    CommandGroup: Pass,
    CommandGroupLabel: Pass,
    CommandInput: Input,
    CommandItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
      createElement('button', { type: 'button', onClick }, children),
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
vi.mock('@/hooks/useSettingsCatalog', () => ({ useSettingsCatalog: () => [] }));
vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/lib/keybindings', () => ({
  effectiveKeybindings: () => ({}),
  formatBinding: () => '',
}));
vi.mock('@/lib/sidePanelDock', () => ({ addSidePanelBrowser: vi.fn() }));
vi.mock('@/lib/time', () => ({ formatRelativeTime: () => '' }));
vi.mock('@/stores/appView', () => ({ openSettings: vi.fn() }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({ projects: [], scratchSessionsEnabled: true, keybindings: {} }),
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
vi.mock('lucide-react', () => {
  const Icon = () => createElement('span');
  return {
    ArrowRight: Icon,
    Bot: Icon,
    FileText: Icon,
    Folder: Icon,
    Globe: Icon,
    MessageCircle: Icon,
    Plus: Icon,
    Settings: Icon,
    Sparkles: Icon,
    X: Icon,
    Zap: Icon,
  };
});

import { useSessionsStore } from '@/stores/sessions';
import { WorkspaceSearchDialog } from './WorkspaceSearchDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const conversation = (id: string, text: string) => ({
  id,
  projectId: 'p1',
  title: id,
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

describe('WorkspaceSearchDialog cold query', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    queryMock.mockClear();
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
});
