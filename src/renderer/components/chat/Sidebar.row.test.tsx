import { parseHTML } from 'linkedom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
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
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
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

const renderRow = (conversation: { status?: string; unread?: boolean; memoryHidden?: boolean }) => {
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
