import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { MessageTimeline, type MessageTimelineHandle } from './MessageTimeline';
import type { NavRailItem } from './NavRail';

const settings = {
  autoCollapseTurns: false,
  autoCollapseOldTurns: false,
  autoCollapseOldTurnsHours: 24,
  pureModeEnabled: false,
  pureModeKeepTurns: 5,
  collapseLiveActivity: false,
  collapseCompletedActivity: false,
  liveActivityFoldDelaySec: 0,
};
const memoryStorage = new Map<string, string>();
let navItems: NavRailItem[] = [];
let navJump: (key: string) => void = () => {};
/** 跳到哪一行：非虚拟化路径用 scrollIntoView，记下被滚的那行的 data-nav-key */
const scrolled: string[] = [];

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: Object.assign((select: (state: object) => unknown) => select(settings), {
    persist: {
      hasHydrated: () => true,
      onFinishHydration: () => () => {},
    },
  }),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryFace: () => null }));
vi.mock('@/components/secretary/SecretaryAvatar', () => ({ SecretaryAvatar: () => null }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: ComponentProps<'button'>) =>
    createElement('button', { type: 'button', ...props }),
}));
vi.mock('react-virtuoso', () => ({ Virtuoso: () => null }));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./NavRail', () => ({
  NavRail: (props: { items: NavRailItem[]; onJump: (key: string) => void }) => {
    navItems = props.items;
    navJump = props.onJump;
    return null;
  },
}));
// 用真实的折叠实现：聚合行与展开行都是被测行为
vi.mock('./useFoldedTimeline', async () => {
  const timeline = await import('@/stores/sessions/timeline');
  return {
    useFoldedTimeline: (
      rows: TimelineItem[],
      running: boolean,
      groups: ReadonlySet<string>,
      prep: object
    ) => timeline.foldTimeline(rows, running, groups, prep),
  };
});
vi.mock('./TimelineRow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./TimelineRow')>()),
  ReplyHeader: () => null,
  TimelineRow: ({ item }: { item: TimelineItem }) => createElement('p', null, item.kind),
}));

/** worker 拼的到点注入（与 src/agent/reminders.ts reminderNotice 一致） */
const notice = (id: string): string =>
  `<agent-notification>\nReminder ${id} "gtd 半小时巡检" is due: you set it yourself with remind_me ` +
  'at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. Your note:\n巡检 GTD 半小时\n</agent-notification>';

const msg = (role: string, text: string, timestamp: number): ProjectedMessage => ({
  role,
  content: [{ type: 'text', text }],
  timestamp,
});

/** 三次提醒触发（用户行 key 是消息下标：0/2/4，回复行 1-0/3-0/5-0），再跟一轮普通对话 */
const messages = [
  msg('user', notice('r0000000a'), 1_000),
  msg('assistant', '第一次：无变化', 2_000),
  msg('user', notice('r0000000b'), 3_000),
  msg('assistant', '第二次：CI 红了', 4_000),
  msg('user', notice('r0000000c'), 5_000),
  msg('assistant', '第三次：无变化', 6_000),
  msg('user', '顺便问一句', 7_000),
  msg('assistant', '好', 8_000),
];
const items = buildTimeline(messages, false);

let root: Root;
let container: HTMLElement;
let timelineRef: React.RefObject<MessageTimelineHandle | null>;

const row = (key: string) => container.querySelector(`[data-nav-key="${key}"]`);
const rowCount = () => container.querySelectorAll('[data-nav-key]').length;

async function mount(rows = items) {
  timelineRef = createRef<MessageTimelineHandle>();
  await act(async () =>
    root.render(
      createElement(MessageTimeline, {
        ref: timelineRef,
        items: rows,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: false,
      })
    )
  );
}

const jump = (key: string) =>
  act(async () => {
    timelineRef.current?.scrollToKey(key);
  });

beforeEach(() => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  settings.autoCollapseTurns = false;
  settings.autoCollapseOldTurns = false;
  settings.autoCollapseOldTurnsHours = 24;
  settings.pureModeEnabled = false;
  settings.pureModeKeepTurns = 5;
  settings.collapseLiveActivity = false;
  settings.collapseCompletedActivity = false;
  useTurnCollapseStore.setState({
    byConversation: {},
    toolRowsByConversation: {},
    pureModeByConversation: {},
    recent: [],
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => memoryStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memoryStorage.set(key, value);
      },
      removeItem: (key: string) => {
        memoryStorage.delete(key);
      },
    },
  });
  window.addEventListener('keydown', () => {});
  navItems = [];
  scrolled.length = 0;
  container = window.document.getElementById('root') as unknown as HTMLElement;
  // linkedom 没有 scrollIntoView：记下被滚到的那一行
  const proto = Object.getPrototypeOf(window.document.body) as {
    scrollIntoView: (this: HTMLElement) => void;
  };
  proto.scrollIntoView = function scrollIntoView(this: HTMLElement) {
    scrolled.push(this.getAttribute('data-nav-key') ?? '');
  };
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('导航条/搜索跳进提醒聚合行', () => {
  it('搜索命中收起的过程说明时展开并定位到原文，再次跳转不关闭摘要', async () => {
    settings.collapseLiveActivity = true;
    settings.collapseCompletedActivity = true;
    const rows: TimelineItem[] = [
      { kind: 'user', key: 'q', text: 'question', images: [] },
      { kind: 'thinking', key: 'step-1', text: 'first', streaming: false, durationMs: null },
      { kind: 'text', key: 'progress', text: 'progress', streaming: false },
      { kind: 'thinking', key: 'step-2', text: 'next', streaming: false, durationMs: null },
      { kind: 'text', key: 'final', text: 'answer', streaming: false, turnEnd: true },
    ];
    await mount(rows);
    expect(row('progress')).toBeNull();
    expect(row('final')).not.toBeNull();
    await jump('progress');
    expect(row('progress')).not.toBeNull();
    await jump('step-1');
    expect(scrolled).toEqual(['progress', 'step-1']);
  });
  it('聚合行默认收起：三次触发只露一行，各次触发的行不在时间线上', async () => {
    await mount();
    expect(navItems.map((item) => item.key)).toEqual(['0', '2', '4', '6']);
    // 聚合行 + 后面那轮普通对话的两行
    expect(rowCount()).toBe(3);
    expect(row('0')).toBe(null);
    expect(row('2')).toBe(null);
  });

  it('跳到聚合行里的某一次触发：先展开，再滚到那一次的行', async () => {
    await mount();
    await jump('2');
    // 展开后每一次触发与它们各自的回复都在
    for (const key of ['0', '1-0', '2', '3-0', '4', '5-0']) expect(row(key)).not.toBe(null);
    // 滚到的是那一次触发的行，不是聚合行头
    expect(scrolled).toEqual(['2']);
  });

  it('跳到聚合行里某一轮的回复：先展开，再滚到那条回复', async () => {
    await mount();
    await jump('3-0');
    expect(row('3-0')).not.toBe(null);
    expect(scrolled).toEqual(['3-0']);
  });

  it('展开后点导航条跳到另一次触发：不再收起，直接滚到那一行', async () => {
    await mount();
    await jump('2');
    scrolled.length = 0;
    navJump('4');
    expect(row('4')).not.toBe(null);
    expect(scrolled).toEqual(['4']);
  });

  it('纯模式下跳到被裁的旧提醒回复行：临时展开并定位，不写前一个 user 轮覆盖', async () => {
    settings.pureModeEnabled = true;
    settings.pureModeKeepTurns = 1;
    const reminderUser = (key: string, id: string): TimelineItem => ({
      kind: 'user',
      key,
      text: notice(id),
      images: [],
      timestamp: 1000,
    });
    const rows: TimelineItem[] = [
      reminderUser('r1', 'r0000000a'),
      { kind: 'thinking', key: 'r-think1', text: 't1', streaming: false, durationMs: null },
      { kind: 'text', key: 'r-final1', text: '巡检完成1', streaming: false },
      reminderUser('r2', 'r0000000b'),
      { kind: 'thinking', key: 'r-think2', text: 't2', streaming: false, durationMs: null },
      { kind: 'text', key: 'r-final2', text: '巡检完成2', streaming: false },
      { kind: 'user', key: 'u3', text: 'q3', images: [] },
      { kind: 'text', key: 'final3', text: 'a3', streaming: false },
    ];
    await mount(rows);
    expect(row('r-think1')).toBeNull();
    await jump('r-think1');
    expect(row('r-think1')).not.toBeNull();
    expect(scrolled).toEqual(['r-think1']);
    expect(useTurnCollapseStore.getState().byConversation).toEqual({});
  });

  it('纯模式下跳到旧 plugin 轮次被裁行：临时展开并定位，不误写前一个 user 轮覆盖', async () => {
    settings.pureModeEnabled = true;
    settings.pureModeKeepTurns = 1;
    const rows: TimelineItem[] = [
      { kind: 'user', key: 'u1', text: 'q1', images: [] },
      { kind: 'text', key: 'a1', text: 'answer1', streaming: false },
      {
        kind: 'plugin-message',
        key: 'pm1',
        text: '插件投递',
        pluginId: 'p1',
        pluginName: 'Plugin',
      },
      { kind: 'thinking', key: 'pm-think', text: 't', streaming: false, durationMs: null },
      { kind: 'text', key: 'pm-answer', text: '插件结论', streaming: false },
      { kind: 'user', key: 'u2', text: 'q2', images: [] },
      { kind: 'text', key: 'a2', text: 'answer2', streaming: false },
    ];
    await mount(rows);
    expect(row('pm-think')).toBeNull();
    await jump('pm-think');
    expect(row('pm-think')).not.toBeNull();
    expect(scrolled).toEqual(['pm-think']);
    expect(useTurnCollapseStore.getState().byConversation).toEqual({});
  });
});
