import type { SourceAuthorityProjection } from '@shared/types/agent';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bindSessionProjection,
  installSessionGlobals,
  loadSessionModules,
  onConversationsPatch,
  readChildHistory,
  readParentHistoryTail,
  resetSessionHarness,
  sessionsModule,
} from './index.testUtils';
import { chatTimelineActivity } from './messageCache';

bindSessionProjection({
  sourceProjection: { projects: [], conversations: [] } as SourceAuthorityProjection,
  nextConversationId: 'parent',
});
installSessionGlobals();

let patchSeq = 2_000_000;
let activityAt = 1_000;
let releasePeek: (() => void) | undefined;

const target = () => sessionsModule.useSessionsStore.getState().conversations.target;
const activity = () => chatTimelineActivity(target());
const peek = () => {
  releasePeek = sessionsModule.peekConversation('target', { readOnly: true });
};

/** 别的窗口推进了活跃时间 */
function pushActivity() {
  activityAt += 1_000;
  onConversationsPatch?.({
    upserts: { target: { set: { lastActiveAt: activityAt }, unset: [] } },
    removes: [],
    seq: ++patchSeq,
  });
}

function mockParentRead(texts: string[]) {
  readParentHistoryTail.mockResolvedValue({
    ok: true,
    messages: texts.map((text) => ({ role: 'assistant', content: [{ type: 'text', text }] })),
    baseIndex: 0,
  });
}

function mockChildRead(texts: string[]) {
  readChildHistory.mockResolvedValue({
    ok: true,
    projection: {
      records: texts.map((text, at) => ({ type: 'safe-assistant-text', text, at })),
      partial: false,
    },
  } as never);
}

const cases = [
  {
    name: '正在看的主会话',
    parentId: undefined,
    open: () => sessionsModule.useSessionsStore.getState().selectConversation('target'),
    mockRead: mockParentRead,
    read: readParentHistoryTail,
  },
  {
    name: '正在看的子会话',
    parentId: 'parent',
    open: () => sessionsModule.useSessionsStore.getState().selectTab('parent', 'target'),
    mockRead: mockChildRead,
    read: readChildHistory,
  },
  {
    name: '弹窗里旁观的主会话',
    parentId: undefined,
    open: peek,
    mockRead: mockParentRead,
    read: readParentHistoryTail,
  },
  {
    name: '弹窗里旁观的子会话',
    parentId: 'parent',
    open: peek,
    mockRead: mockChildRead,
    read: readChildHistory,
  },
];

describe('读空过的会话正开在屏幕上时，别的窗口带来新内容', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    await resetSessionHarness();
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        target: {
          ...state.conversations.parent,
          id: 'target',
          activeTabId: undefined,
          started: false,
          spawning: false,
          status: 'idle',
          sessionFile: '/tmp/target.jsonl',
          lastActiveAt: activityAt,
          messages: [],
          customEntries: [],
          historyLoadAttempted: undefined,
        },
      },
      activeId: 'parent',
    }));
  });

  afterEach(() => {
    releasePeek?.();
    releasePeek = undefined;
  });

  describe.each(cases)('$name', ({ parentId, open, mockRead, read }) => {
    beforeEach(async () => {
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: { ...state.conversations, target: { ...target(), parentId } },
      }));
      mockRead([]);
      open();
      await expect.poll(activity).toBeNull();
      expect(target().messages).toEqual([]);
      read.mockClear();
    });

    it('不用切走再切回，正文直接出现', async () => {
      mockRead(['别处写的回复']);
      pushActivity();
      await expect
        .poll(() => target().messages.map((message) => message.content))
        .toEqual([[{ type: 'text', text: '别处写的回复' }]]);
    });

    it('再读还是空：只读一次，回到空态而不是一直显示正在读取', async () => {
      pushActivity();
      await expect.poll(activity).toBeNull();
      expect(read).toHaveBeenCalledTimes(1);
      expect(target().messages).toEqual([]);
    });
  });
});
