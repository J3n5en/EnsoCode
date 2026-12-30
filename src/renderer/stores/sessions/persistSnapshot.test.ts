import { describe, expect, it } from 'vitest';
import {
  cachedPartializeSessions,
  hydratePersistedConversation,
  hydratePersistedSessions,
} from './persistSnapshot';

const conv = (id: string, extra: { title?: string; text?: string } = {}) => ({
  id,
  projectId: 'p',
  title: extra.title ?? id,
  started: true,
  spawning: false,
  createdAt: 1,
  sessionFile: '/tmp/a.jsonl',
  historyLoading: true,
  status: 'running' as const,
  messages: [
    { timestamp: 10, role: 'assistant', content: [{ type: 'text', text: extra.text ?? 'x' }] },
  ],
  commands: [{ name: 'x' }],
  customEntries: [1],
  lastSeq: 99,
  lastOutputAt: 8,
});

describe('cachedPartializeSessions', () => {
  it('上下文占用只存合计，不存逐项条目', () => {
    const occupancy = {
      buckets: { system: 1, tools: 2 },
      used: 3,
      percent: 1,
      parts: [{ kind: 'tools', tokens: 2, items: [{ name: 'bash', tag: '', tokens: 2 }] }],
    };
    const persisted = cachedPartializeSessions({
      conversations: { o: { ...conv('o'), occupancy } },
      order: ['o'],
      activeId: 'o',
    });
    expect(persisted.conversations.o.occupancy).toEqual({
      buckets: { system: 1, tools: 2 },
      used: 3,
      percent: 1,
    });
  });

  it('同一会话对象删掉 queuedStart 后，持久化不再带旧值', () => {
    const conversation: ReturnType<typeof conv> & {
      queuedStart?: { queuedAt: number; text: string };
    } = {
      ...conv('q'),
      queuedStart: { queuedAt: 1, text: 'first' },
    };
    const slice = {
      conversations: { q: conversation },
      order: ['q'],
      activeId: 'q',
    };
    expect(cachedPartializeSessions(slice).conversations.q.queuedStart).toEqual({
      queuedAt: 1,
      text: 'first',
    });
    delete conversation.queuedStart;
    const next = cachedPartializeSessions(slice);
    expect(next.conversations.q.queuedStart).toBeUndefined();
    expect('queuedStart' in next.conversations.q).toBe(false);
  });

  it('preserves empty worktree drafts and their names across serialization', () => {
    const worktree = {
      conversationId: 'a',
      projectId: 'p',
      repoPath: '/repo',
      path: '/managed/a',
      branch: 'enso/a',
      baseBranch: 'main',
      baseCommit: 'abc',
      createdAt: 1,
      name: 'Feature',
    };
    const persisted = cachedPartializeSessions({
      conversations: {
        a: {
          ...conv('a'),
          title: '',
          started: false,
          sessionFile: undefined,
          messages: [],
          worktree,
        },
      },
      order: ['a'],
      activeId: 'a',
    });
    const restored = hydratePersistedSessions(
      JSON.parse(JSON.stringify(persisted))
    ) as typeof persisted;
    expect(restored.conversations.a.worktree).toEqual(worktree);
    expect(restored.conversations.a.messages).toEqual([]);
    expect(restored.order).toEqual(['a']);
    expect(restored.activeId).toBe('a');
  });

  it('静音标记随会话元数据保留，取消后不再留下', () => {
    const muted = cachedPartializeSessions({
      conversations: { a: { ...conv('a'), muted: true } },
      order: ['a'],
      activeId: 'a',
    });
    expect(muted.conversations.a.muted).toBe(true);
    expect('messages' in muted.conversations.a).toBe(false);
    const cleared = cachedPartializeSessions({
      conversations: { a: { ...conv('a') } },
      order: ['a'],
      activeId: 'a',
    });
    expect(cleared.conversations.a.muted).toBeUndefined();
  });
  it('strips messages and returns the same object when only transcript changes', () => {
    const first = cachedPartializeSessions({
      conversations: { a: conv('a', { text: 'one' }) },
      order: ['a'],
      activeId: 'a',
    });
    const second = cachedPartializeSessions({
      conversations: { a: conv('a', { text: 'two' }) },
      order: ['a'],
      activeId: 'a',
    });
    expect(first).toBe(second);
    expect('messages' in first.conversations.a).toBe(false);
    expect('commands' in first.conversations.a).toBe(false);
    expect('customEntries' in first.conversations.a).toBe(false);
    expect('toolOutputs' in first.conversations.a).toBe(false);
    expect('toolStartedAt' in first.conversations.a).toBe(false);
    expect(first.conversations.a.lastActiveAt).toBe(10);
    expect(first.conversations.a.status).toBe('idle');
    expect(first.conversations.a.historyLoading).toBeUndefined();

    const hydrated = hydratePersistedConversation(first.conversations.a);
    expect(hydrated.messages).toEqual([]);
    expect(hydrated.commands).toEqual([]);
    expect(hydrated.customEntries).toEqual([]);
    expect(hydrated.toolOutputs).toEqual({});
    expect(hydrated.toolStartedAt).toEqual({});
    expect(hydrated.started).toBe(false);
    expect(hydrated.spawning).toBe(false);
    expect(hydrated.lastSeq).toBe(0);
  });

  it('rebuilds when a persisted field changes', () => {
    const first = cachedPartializeSessions({
      conversations: { a: conv('a') },
      order: ['a'],
      activeId: 'a',
    });
    const next = cachedPartializeSessions({
      conversations: { a: conv('a', { title: 'renamed' }) },
      order: ['a'],
      activeId: 'a',
    });
    expect(next).not.toBe(first);
    expect(next.conversations.a.title).toBe('renamed');
  });

  it('reuses untouched conversations when another one changes', () => {
    const b = conv('b');
    const first = cachedPartializeSessions({
      conversations: { a: conv('a'), b },
      order: ['a', 'b'],
      activeId: 'a',
    });
    const next = cachedPartializeSessions({
      conversations: { a: conv('a', { title: 'renamed' }), b },
      order: ['a', 'b'],
      activeId: 'a',
    });
    expect(next).not.toBe(first);
    expect(next.conversations.b).toBe(first.conversations.b);
  });

  it('rebuilds when order or active conversation changes', () => {
    const a = conv('a');
    const b = conv('b');
    const first = cachedPartializeSessions({
      conversations: { a, b },
      order: ['a', 'b'],
      activeId: 'a',
    });
    const reordered = cachedPartializeSessions({
      conversations: { a, b },
      order: ['b', 'a'],
      activeId: 'a',
    });
    expect(reordered).not.toBe(first);
    expect(reordered.order).toEqual(['b', 'a']);
    const switched = cachedPartializeSessions({
      conversations: { a, b },
      order: ['b', 'a'],
      activeId: 'b',
    });
    expect(switched).not.toBe(reordered);
    expect(switched.activeId).toBe('b');
  });

  it('persists non-empty side questions without sidebar order and omits empty btw drafts', () => {
    const persisted = cachedPartializeSessions({
      conversations: {
        a: conv('a'),
        btwSaved: { ...conv('btwSaved'), btwParentId: 'a', btwRolePrompt: 'secret' },
        btwDraft: {
          ...conv('btwDraft'),
          btwParentId: 'a',
          btwRolePrompt: 'secret',
          started: false,
          sessionFile: undefined,
          messages: [],
        },
      },
      order: ['a', 'btwSaved', 'btwDraft'],
      activeId: 'btwSaved',
    });
    expect(persisted.conversations.btwDraft).toBeUndefined();
    expect(persisted.conversations.btwSaved).toMatchObject({ btwParentId: 'a' });
    expect('btwRolePrompt' in persisted.conversations.btwSaved).toBe(false);
    expect(persisted.conversations.a).toBeDefined();
    expect(persisted.order).toEqual(['a']);
    expect(persisted.activeId).toBe('a');
  });

  it('keeps child conversations but drops them from sidebar order', () => {
    const persisted = cachedPartializeSessions({
      conversations: {
        a: conv('a'),
        child: { ...conv('child'), parentId: 'a', title: 'review' },
      },
      order: ['child', 'a'],
      activeId: 'child',
    });
    expect(persisted.conversations.child).toMatchObject({ parentId: 'a', title: 'review' });
    expect(persisted.conversations.a).toBeDefined();
    expect(persisted.order).toEqual(['a']);
    expect(persisted.activeId).toBe('a');
  });

  it('被应用退出打断的会话重启后仍是 interrupted，提示与原因一起留着', () => {
    const persisted = cachedPartializeSessions({
      conversations: {
        cut: {
          ...conv('cut'),
          status: 'interrupted',
          interrupted: { at: 9, kind: 'update', unfinishedTools: ['bash'] },
        },
      },
      order: ['cut'],
      activeId: 'cut',
    });
    expect(persisted.conversations.cut).toMatchObject({
      status: 'interrupted',
      interrupted: { at: 9, kind: 'update', unfinishedTools: ['bash'] },
    });
  });
});
