// @vitest-environment jsdom
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationRow } from './Sidebar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sessions = vi.hoisted(() => ({ state: { conversations: {} } as Record<string, unknown> }));
vi.mock('@/stores/sessions', () => {
  const useSessionsStore = Object.assign(
    (select: (state: unknown) => unknown) => select(sessions.state),
    { getState: () => sessions.state, subscribe: () => () => {} }
  );
  return { useSessionsStore };
});
vi.mock('@/stores/settings', () => {
  const state = { projects: [] };
  const useSettingsStore = Object.assign((select: (value: unknown) => unknown) => select(state), {
    getState: () => state,
    subscribe: () => () => {},
  });
  return { useSettingsStore };
});
vi.mock('@/stores/secretary', () => ({
  useSecretaryStore: (select: (state: unknown) => unknown) =>
    select({ states: {}, secretary: undefined }),
}));
vi.mock('@/stores/sessionReminders', () => ({
  usePendingReminder: () => ({ reminder: undefined, now: 0 }),
  useSessionRemindersStore: () => undefined,
}));
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params?.[name] ?? '')),
    locale: 'en',
  }),
}));
vi.mock('@/components/secretary/SecretaryTakeover', () => ({
  useTakeover: () => undefined,
  SecretaryTakeoverBadge: () => null,
}));
vi.mock('./SessionTabCounts', () => ({ SessionTabCounts: () => null }));
vi.mock('@/components/chat/SubagentMarker', () => ({ SubagentMarker: () => null }));
vi.mock('@/components/chat/ReminderMarker', () => ({ ReminderMarker: () => null }));
vi.mock('@/components/backgroundTasks/BackgroundTaskMarker', () => ({
  BackgroundTaskMarker: () => null,
}));
vi.mock('@/plugins/sessionBadges', () => ({
  PluginSessionBadges: () => null,
  useKnownBadgePlugins: () => [],
}));

const renderRow = (conversation: {
  status?: string;
  unread?: boolean;
  memoryHidden?: boolean;
  forkedFromConversationId?: string;
}) => {
  const noop = () => {};
  const { document } = parseHTML(
    `<body>${renderToStaticMarkup(
      <ConversationRow
        id="c1"
        conversation={{
          title: 'Hello',
          status: 'idle',
          spawning: false,
          createdAt: 1,
          projectId: 'p',
          messages: [],
          ...conversation,
        }}
        active={false}
        locale="en"
        nowTick={1}
        onSelect={noop}
        onTogglePin={noop}
        onToggleArchive={noop}
        onRemove={noop}
      />
    )}</body>`
  );
  return {
    badge: document.querySelector('[data-enso="session-memory-hidden"]'),
    branchedFrom: document.querySelector('[data-enso="session-branched-from"]'),
    dot: document.querySelector('[data-enso="session-memory-hidden-dot"]'),
    status: document.querySelector('[data-enso="session-status"]'),
    row: document.querySelector('[data-enso="session-row"]'),
  };
};

const mounted: Array<{ root: Root; host: HTMLElement }> = [];

const mountRow = async (conversation: {
  sessionFile?: string;
  status?: string;
  unread?: boolean;
  memoryHidden?: boolean;
  forkedFromConversationId?: string;
}) => {
  const noop = () => {};
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <ConversationRow
        id="c1"
        conversation={{
          title: 'Hello',
          status: 'idle',
          spawning: false,
          createdAt: 1,
          projectId: 'p',
          messages: [],
          ...conversation,
        }}
        active={false}
        locale="en"
        nowTick={1}
        onSelect={noop}
        onTogglePin={noop}
        onToggleArchive={noop}
        onRemove={noop}
      />
    );
  });
  mounted.push({ root, host });
  return {
    host,
    branchedFrom: host.querySelector('[data-enso="session-branched-from"]') as HTMLElement | null,
    row: host.querySelector('[data-enso="session-row"]') as HTMLElement | null,
  };
};

const hover = async (element: HTMLElement) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, clientX: 5, clientY: 5 }));
    element.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 700));
  });
};

afterEach(() => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!;
    act(() => root.unmount());
    host.remove();
  }
  document.body.innerHTML = '';
});

describe('ConversationRow 隐身标识', () => {
  it('隐身会话一眼可辨：标题旁有隐身徽标，空闲时圆点位画虚线圈', () => {
    const { badge, dot } = renderRow({ memoryHidden: true });
    expect(badge?.textContent).toBe('Incognito');
    expect(dot).not.toBeNull();
  });

  it('普通会话没有隐身徽标也没有虚线圈', () => {
    const { badge, dot } = renderRow({});
    expect(badge).toBeNull();
    expect(dot).toBeNull();
  });

  it('隐身会话有未读等状态时，圆点位让给状态指示，徽标仍在', () => {
    const { badge, dot, status } = renderRow({ memoryHidden: true, unread: true });
    expect(badge).not.toBeNull();
    expect(dot).toBeNull();
    expect(status).not.toBeNull();
  });
});

describe('ConversationRow 定位锚点', () => {
  it('行带上定位要用的会话 id，「在侧栏中定位」靠它滚动与高亮', () => {
    const { row } = renderRow({});
    expect(row?.getAttribute('data-conversation-id')).toBe('c1');
  });
});

describe('ConversationRow 复制对话路径', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function openCopyItem(sessionFile?: string) {
    const { row } = await mountRow({ sessionFile });
    await act(async () => {
      row?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
      );
    });
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (entry) => entry.textContent === 'Copy conversation path'
    );
    assert.isDefined(item);
    return item;
  }

  it('原样复制右键选中的非活跃对话的记录文件路径', async () => {
    const path = String.raw`D:\会话记录\my chat.jsonl`;
    const item = await openCopyItem(path);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await act(async () => item.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(path);
  });

  it('尚无记录文件时禁用复制', async () => {
    const item = await openCopyItem();
    expect(item.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('ConversationRow 分支来源', () => {
  const sourceTitle = '@先看看 /tmp/a1 很长的来源会话标题';
  const branchLabel = `Branched from ${sourceTitle}`;

  beforeEach(() => {
    sessions.state = { conversations: { source: { title: sourceTitle } } };
  });

  it('来自其它会话时默认只显示分支图标，不显示来源文本', async () => {
    const { row, branchedFrom } = await mountRow({ forkedFromConversationId: 'source' });
    expect(row?.textContent).not.toContain('Branched from');
    expect(row?.textContent).not.toContain(sourceTitle);
    expect(branchedFrom?.querySelector('svg')).not.toBeNull();
    expect(branchedFrom?.getAttribute('title')).toBeNull();
    expect(branchedFrom?.getAttribute('aria-label')).toBe(branchLabel);
    expect(document.body.textContent).not.toContain(branchLabel);
  });

  it('hover 后弹出完整来源标题，移出后收起', async () => {
    const { host, branchedFrom } = await mountRow({ forkedFromConversationId: 'source' });
    expect(branchedFrom).not.toBeNull();
    await hover(branchedFrom!);

    const popup = document.body.querySelector('[data-slot="tooltip-popup"]');
    expect(popup).not.toBeNull();
    expect(host.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
    expect(popup?.textContent).toBe(branchLabel);
    expect(popup?.textContent).not.toContain('…');

    await act(async () => {
      branchedFrom!.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(document.body.textContent).not.toContain(branchLabel);
  });

  it('来源会话没有标题或不存在时不显示图标，也不出现空提示', () => {
    sessions.state = { conversations: { source: { title: '' } } };
    const blank = renderRow({ forkedFromConversationId: 'source' });
    expect(blank.branchedFrom).toBeNull();
    expect(blank.row?.textContent).not.toContain('Branched from');

    const missing = renderRow({ forkedFromConversationId: 'gone' });
    expect(missing.branchedFrom).toBeNull();
    expect(missing.row?.textContent).not.toContain('Branched from');
  });
});
