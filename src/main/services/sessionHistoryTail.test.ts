import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as projection from '../../agent/projection';
import {
  extractSessionCustomEntries,
  filterHistoryCustomEntries,
  projectParentHistoryAll,
  projectParentHistoryPage,
  projectParentHistoryTail,
  projectWindow,
  resolveParentHistoryFile,
} from './sessionHistoryTail';

const sessionDir = '/tmp/agent/sessions';

describe('resolveParentHistoryFile', () => {
  it('accepts a file inside the sessions directory', () => {
    expect(
      resolveParentHistoryFile(sessionDir, path.join(sessionDir, '2026-01-01T00-00-00-000Z.jsonl'))
    ).toBe(path.resolve(sessionDir, '2026-01-01T00-00-00-000Z.jsonl'));
  });

  it('rejects traversal and missing files', () => {
    expect(
      resolveParentHistoryFile(sessionDir, path.join(sessionDir, '../escape.jsonl'))
    ).toBeNull();
    expect(resolveParentHistoryFile(sessionDir, undefined)).toBeNull();
    expect(resolveParentHistoryFile(sessionDir, '')).toBeNull();
  });

  it('handles Windows drive and directory casing while rejecting escapes', () => {
    const winDir = 'C:\\Users\\Alice\\AppData\\Roaming\\EnsoCode\\agent\\sessions';
    const sameLowerDrive =
      'c:\\users\\alice\\appdata\\roaming\\ensocode\\agent\\sessions\\2026-01-01.jsonl';
    expect(resolveParentHistoryFile(winDir, sameLowerDrive, 'win32')).toBe(
      path.win32.resolve(sameLowerDrive)
    );
    expect(
      resolveParentHistoryFile(
        winDir,
        'C:\\Users\\Alice\\AppData\\Roaming\\EnsoCode\\agent\\sessions-other\\a.jsonl',
        'win32'
      )
    ).toBeNull();
    expect(
      resolveParentHistoryFile(
        winDir,
        'C:\\Users\\Alice\\AppData\\Roaming\\EnsoCode\\agent\\escape.jsonl',
        'win32'
      )
    ).toBeNull();
    expect(resolveParentHistoryFile(winDir, 'D:\\agent\\sessions\\a.jsonl', 'win32')).toBeNull();
  });
});

const makeBranch = (count: number, text = (i: number) => `m${i}`) =>
  Array.from({ length: count }, (_, i) => ({
    type: 'message',
    message: { role: 'user', content: [{ type: 'text', text: text(i) }], timestamp: i },
  }));

describe('projectParentHistoryPage', () => {
  it('只投影 beforeIndex 之前的短历史', () => {
    const page = projectParentHistoryPage(makeBranch(3) as never, 1);
    expect(page).toEqual({
      baseIndex: 0,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'm0' }], timestamp: 0 }],
    });
  });
  it('80 条历史在 beforeIndex=20 时只返回前 20 条', () => {
    const page = projectParentHistoryPage(makeBranch(80) as never, 20);
    expect(page.baseIndex).toBe(0);
    expect(page.messages).toHaveLength(20);
    expect(page.messages.at(-1)).toHaveProperty('timestamp', 19);
  });
  it('按 60 条预算先截页再投影，不扫整卷', () => {
    expect(projectParentHistoryPage).toBeTypeOf('function');
    const spy = vi.spyOn(projection, 'projectMessage');
    const page = projectParentHistoryPage(makeBranch(80) as never, 70);
    expect(page.baseIndex).toBe(10);
    expect(page.messages).toHaveLength(60);
    expect(spy).toHaveBeenCalledTimes(60);
    spy.mockRestore();
  });
  it('同时遵守 600KB 字节预算', () => {
    const page = projectParentHistoryPage(makeBranch(3, () => 'x'.repeat(300_000)) as never, 3);
    expect(page.baseIndex).toBe(2);
    expect(page.messages).toHaveLength(1);
  });
  it('beforeIndex 不大于 0 或历史为空时返回空页', () => {
    for (const beforeIndex of [-1, 0])
      expect(projectParentHistoryPage(makeBranch(2) as never, beforeIndex)).toEqual({
        messages: [],
        baseIndex: 0,
      });
    expect(projectParentHistoryPage([] as never, 10)).toEqual({ messages: [], baseIndex: 0 });
  });
});

describe('projectParentHistoryTail', () => {
  it('tail and page carry distinct persisted IDs even for identical user text', () => {
    const branch = makeBranch(3, () => 'continue').map((entry, i) => ({
      ...entry,
      id: `entry-${i}`,
    }));
    expect(
      projectParentHistoryTail(branch as never).messages.map((message) => message.entryId)
    ).toEqual(['entry-0', 'entry-1', 'entry-2']);
    expect(
      projectParentHistoryPage(branch as never, 2).messages.map((message) => message.entryId)
    ).toEqual(['entry-0', 'entry-1']);
    expect(branch[0].message).not.toHaveProperty('entryId');
  });
  it('projects and windows from the end', () => {
    const branch = [
      {
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
      },
      {
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 2 },
      },
      { type: 'custom', customType: 'other', data: {} },
    ];
    const tail = projectParentHistoryTail(branch as never);
    expect(tail.baseIndex).toBe(0);
    expect(tail.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 2 },
    ]);
  });

  it('drops unprojected fields', () => {
    const tail = projectParentHistoryTail([
      {
        type: 'message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'hi' }],
          providerData: { secret: true },
        },
      },
    ] as never);
    expect(tail.messages[0]).not.toHaveProperty('providerData');
  });

  it('先截尾窗再投影，不扫整卷', () => {
    const spy = vi.spyOn(projection, 'projectMessage');
    const branch = Array.from({ length: 80 }, (_, i) => ({
      type: 'message',
      message: { role: 'user', content: [{ type: 'text', text: `m${i}` }], timestamp: i },
    }));
    const tail = projectParentHistoryTail(branch as never);
    expect(tail.baseIndex).toBe(20);
    expect(tail.messages).toHaveLength(60);
    expect(spy).toHaveBeenCalledTimes(60);
    spy.mockRestore();
  });
});

describe('projectWindow 预计算字节预算', () => {
  it('传入 byteSizes 时按缓存字节数截窗，不再逐条序列化', () => {
    const big = 'x'.repeat(700_000);
    const raw = [0, 1, 2].map((i) => ({
      role: 'user',
      content: [{ type: 'text', text: `${i}${big}` }],
      timestamp: i,
    }));
    expect(projectWindow(raw, 3).baseIndex).toBe(2);
    expect(projectWindow(raw, 3, [10, 10, 10]).baseIndex).toBe(0);
  });
});

describe('privacy mask history', () => {
  it('冷读历史时把脱敏记录挂到其后的 assistant 消息', () => {
    const assistant = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 2 };
    const report = { hits: [], blocked: false, restored: 1 };
    const branch = [
      ...makeBranch(1),
      {
        type: 'custom',
        customType: 'enso-privacy-mask',
        data: { at: 1, provider: 'p', model: 'm', source: 'session', report },
      },
      { type: 'message', message: assistant },
    ];
    expect(projectParentHistoryTail(branch as never).messages[1]).toMatchObject({
      role: 'assistant',
      privacyMask: report,
    });
  });
});

describe('messageIds 选项', () => {
  const branch = [
    {
      type: 'message',
      id: 'u1',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
    },
    {
      type: 'message',
      id: 'a1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 2 },
    },
    {
      type: 'message',
      id: 't1',
      message: {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'out' }],
        timestamp: 3,
      },
    },
  ];

  it('开启后每种角色都带 jsonl entry id，分页与全量口径一致', () => {
    const ids = (messages: { messageId?: string }[]) => messages.map((m) => m.messageId);
    expect(ids(projectParentHistoryAll(branch as never, { messageIds: true }))).toEqual([
      'u1',
      'a1',
      't1',
    ]);
    expect(ids(projectParentHistoryTail(branch as never, { messageIds: true }).messages)).toEqual([
      'u1',
      'a1',
      't1',
    ]);
    expect(
      ids(projectParentHistoryPage(branch as never, 2, { messageIds: true }).messages)
    ).toEqual(['u1', 'a1']);
    expect(projectParentHistoryAll(branch as never, { messageIds: true })[0]?.entryId).toBe('u1');
  });

  it('默认不带，渲染层的历史投影不变', () => {
    for (const message of projectParentHistoryAll(branch as never))
      expect(message).not.toHaveProperty('messageId');
  });
});

describe('customEntries 冷读投影与分页裁剪', () => {
  it('提取合法 enso-agent-session custom entries，跳过非法和其它 customType', () => {
    const entries = extractSessionCustomEntries([
      {
        type: 'custom',
        customType: 'enso-agent-session',
        data: { kind: 'tool-batch-label', callId: 'c1', label: 'Read a.ts', at: 1 },
      },
      {
        type: 'custom',
        customType: 'enso-agent-session',
        data: { kind: 'task-wrap-up-nudge', count: 2, at: 2 },
      },
      { type: 'custom', customType: 'enso-agent-session', data: { kind: 'unknown' } },
      { type: 'custom', customType: 'other', data: { kind: 'tool-batch-label', callId: 'c2' } },
    ] as never);
    expect(entries).toEqual([
      { kind: 'tool-batch-label', callId: 'c1', label: 'Read a.ts', at: 1 },
      { kind: 'task-wrap-up-nudge', count: 2, at: 2 },
    ]);
  });

  it('首读保留非标签条目与命中尾窗的标签；上翻旧页仅补命中旧页的标签', () => {
    const entries = [
      { kind: 'tool-batch-label' as const, callId: 'old-call', label: 'Old step', at: 1 },
      { kind: 'task-wrap-up-nudge' as const, count: 1, at: 2 },
      { kind: 'tool-batch-label' as const, callId: 'tail-call', label: 'Tail step', at: 3 },
    ];
    const msgWith = (id: string) => ({
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id, name: 'read', arguments: {} }],
    });
    expect(filterHistoryCustomEntries(entries, [msgWith('tail-call')], false)).toEqual([
      { kind: 'task-wrap-up-nudge', count: 1, at: 2 },
      { kind: 'tool-batch-label', callId: 'tail-call', label: 'Tail step', at: 3 },
    ]);
    expect(filterHistoryCustomEntries(entries, [msgWith('old-call')], true)).toEqual([
      { kind: 'tool-batch-label', callId: 'old-call', label: 'Old step', at: 1 },
    ]);
  });
});
