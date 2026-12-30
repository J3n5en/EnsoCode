import { parseHTML } from 'linkedom';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationRow } from './Sidebar';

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

describe('ConversationRow 分支来源', () => {
  const sourceTitle = '@先看看 /tmp/a1 很长的来源会话标题';

  beforeEach(() => {
    sessions.state = { conversations: { source: { title: sourceTitle } } };
  });

  it('来自其它会话时默认只显示分支图标，不显示来源文本', () => {
    const { row, branchedFrom } = renderRow({ forkedFromConversationId: 'source' });
    expect(row?.textContent).not.toContain('Branched from');
    expect(row?.textContent).not.toContain(sourceTitle);
    expect(branchedFrom?.querySelector('svg')).not.toBeNull();
  });

  it('hover 提示带完整来源标题，不截断', () => {
    const { branchedFrom } = renderRow({ forkedFromConversationId: 'source' });
    expect(branchedFrom?.getAttribute('title')).toBe(`Branched from ${sourceTitle}`);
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
