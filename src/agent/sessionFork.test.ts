import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { UserMessage } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { PLUGIN_MESSAGE_TYPE } from '@shared/extensionPlugins/protocol';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  branchSessionAtLeaf,
  branchSessionFromPersistedFile,
  leafInOpenTurn,
  resolveForkLeafId,
} from './sessionFork';

describe('branchSessionAtLeaf', () => {
  it('锚点无效或未落盘则失败，不宣称成功', () => {
    expect(
      branchSessionAtLeaf(
        {
          createBranchedSession: () => undefined,
          getEntry: () => undefined,
        },
        'missing'
      )
    ).toEqual({ ok: false, error: 'anchor-not-found' });

    expect(
      branchSessionAtLeaf(
        {
          createBranchedSession: () => undefined,
          getEntry: () => ({ id: 'e1' }),
        },
        'e1'
      )
    ).toEqual({ ok: false, error: 'branch-not-persisted' });
  });

  it('成功返回新 jsonl 路径', () => {
    const createBranchedSession = vi.fn(() => '/tmp/new.jsonl');
    expect(
      branchSessionAtLeaf(
        {
          createBranchedSession,
          getEntry: (id) => (id === 'e1' ? { id } : undefined),
        },
        'e1'
      )
    ).toEqual({ ok: true, sessionFile: '/tmp/new.jsonl' });
    expect(createBranchedSession).toHaveBeenCalledWith('e1');
  });
});

describe('branchSessionFromPersistedFile', () => {
  it('在副本上分叉，不改源 sessionFile', async () => {
    const copyCreate = vi.fn(() => '/tmp/new.jsonl');
    expect(
      branchSessionFromPersistedFile(
        {
          getSessionFile: () => '/tmp/source.jsonl',
          getEntry: (id) => (id === 'e1' ? { id } : undefined),
        },
        'e1',
        () => ({
          getEntry: (id) => (id === 'e1' ? { id } : undefined),
          createBranchedSession: copyCreate,
        })
      )
    ).toEqual({ ok: true, sessionFile: '/tmp/new.jsonl' });
    expect(copyCreate).toHaveBeenCalledWith('e1');
  });
});

type ForkEntry = { id: string; type: string; customType?: string; message?: { role: string } };

function branch(entries: ForkEntry[]) {
  return entries;
}

describe('resolveForkLeafId', () => {
  const tree: ForkEntry[] = [
    { id: 'u1', type: 'message', message: { role: 'user' } },
    { id: 'a1', type: 'message', message: { role: 'assistant' } },
    { id: 'u2', type: 'message', message: { role: 'user' } },
    { id: 'a2', type: 'message', message: { role: 'assistant' } },
    { id: 'u3', type: 'message', message: { role: 'user' } },
  ];

  it('user 锚点扩到该轮最后一条，未回复则停在该 user', () => {
    expect(resolveForkLeafId(branch(tree), { turnIndexFromEnd: 2 })).toBe('a1');
    expect(resolveForkLeafId(branch(tree), { turnIndexFromEnd: 1 })).toBe('a2');
    expect(resolveForkLeafId(branch(tree), { turnIndexFromEnd: 0 })).toBe('u3');
  });

  it('指定 entry 时同样扩到该轮末，compaction 不扩', () => {
    expect(resolveForkLeafId(branch(tree), { entryId: 'u1' })).toBe('a1');
    expect(resolveForkLeafId(branch(tree), { entryId: 'a2' })).toBe('a2');
    const compacted: ForkEntry[] = [
      { id: 'c1', type: 'compaction' },
      { id: 'u1', type: 'message', message: { role: 'user' } },
    ];
    expect(resolveForkLeafId(branch(compacted), { entryId: 'c1' })).toBe('c1');
  });

  it('多次压缩后从早期轮次分叉：止于该轮末条，不带上之后才发生的压缩', () => {
    const history: ForkEntry[] = [
      { id: 'u1', type: 'message', message: { role: 'user' } },
      { id: 'a1', type: 'message', message: { role: 'assistant' } },
      { id: 'c1', type: 'compaction' },
      { id: 'u2', type: 'message', message: { role: 'user' } },
      { id: 'a2', type: 'message', message: { role: 'assistant' } },
      { id: 'c2', type: 'compaction' },
      { id: 'a2-tail', type: 'message', message: { role: 'assistant' } },
      { id: 'c3', type: 'compaction' },
      { id: 'u3', type: 'message', message: { role: 'user' } },
      { id: 'a3', type: 'message', message: { role: 'assistant' } },
    ];
    expect(resolveForkLeafId(branch(history), { entryId: 'u1' })).toBe('a1');
    expect(resolveForkLeafId(branch(history), { turnIndexFromEnd: 2 })).toBe('a1');
    // 压缩切在轮中：该轮后半段仍属本轮，止于后半段末条
    expect(resolveForkLeafId(branch(history), { entryId: 'u2' })).toBe('a2-tail');
    expect(resolveForkLeafId(branch(history), { entryId: 'u3' })).toBe('a3');
    expect(resolveForkLeafId(branch(history), { entryId: 'c1' })).toBe('c1');
  });

  it('插件投递是轮次输入；本轮写入的上下文条目带上，之后才发生的压缩/切模型不带', () => {
    const message = (id: string, role: string): ForkEntry => ({
      id,
      type: 'message',
      message: { role },
    });
    const custom = (id: string, customType: string): ForkEntry => ({
      id,
      type: 'custom_message',
      customType,
    });
    const history: ForkEntry[] = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      { id: 'c1', type: 'compaction' },
      custom('p1', PLUGIN_MESSAGE_TYPE),
      custom('h1', 'enso-branch-context'),
      message('a2', 'assistant'),
      custom('r2', 'output-limit-recovery'),
      { id: 'm2', type: 'model_change' },
      custom('p2', PLUGIN_MESSAGE_TYPE),
      message('u3', 'user'),
      message('a3', 'assistant'),
    ];
    expect(resolveForkLeafId(branch(history), { entryId: 'u1' })).toBe('a1');
    expect(resolveForkLeafId(branch(history), { turnIndexFromEnd: 3 })).toBe('a1');
    expect(resolveForkLeafId(branch(history), { turnIndexFromEnd: 2 })).toBe('r2');
    expect(resolveForkLeafId(branch(history), { turnIndexFromEnd: 1 })).toBe('p2');
    expect(resolveForkLeafId(branch(history), { turnIndexFromEnd: 0 })).toBe('a3');
    expect(resolveForkLeafId(branch(history), { turnIndexFromEnd: 4 })).toBe(undefined);
  });
});

describe('leafInOpenTurn', () => {
  const user = (id: string) => ({ id, type: 'message', message: { role: 'user' } });
  const assistant = (
    id: string,
    content: readonly { type: string; id?: string; text?: string }[] = [
      { type: 'text', text: 'ok' },
    ]
  ) => ({ id, type: 'message', message: { role: 'assistant', content } });
  const toolResult = (id: string, toolCallId: string) => ({
    id,
    type: 'message',
    message: { role: 'toolResult', toolCallId, content: [{ type: 'text', text: 'ok' }] },
  });

  it('运行中，叶子落在未完成的最后一轮则拒绝，更早的完整轮可以', () => {
    const history = [user('u1'), assistant('a1'), user('u2')];
    expect(leafInOpenTurn('running', history, 'u2')).toBe(true);
    expect(leafInOpenTurn('running', history, 'a1')).toBe(false);
  });

  it('idle 的最后一轮可以分叉', () => {
    const history = [user('u1'), assistant('a1')];
    expect(leafInOpenTurn('idle', history, 'a1')).toBe(false);
    expect(leafInOpenTurn('idle', history, 'u1')).toBe(false);
  });

  it('最后一轮有未配对的 toolCall 则拒绝，配上 toolResult 后可以', () => {
    const open = [
      user('u1'),
      assistant('a1'),
      user('u2'),
      assistant('a2', [{ type: 'toolCall', id: 'call-1' }]),
    ];
    expect(leafInOpenTurn('running', open, 'a2')).toBe(true);
    expect(leafInOpenTurn('running', open, 'a1')).toBe(false);
    expect(leafInOpenTurn('running', [...open, toolResult('t2', 'call-1')], 't2')).toBe(false);
  });

  it('运行中只有用户消息的最后一轮拒绝', () => {
    expect(leafInOpenTurn('running', [user('u1')], 'u1')).toBe(true);
  });

  it('当前用户消息还没落盘时，磁盘上的最后一轮已完成，运行中也可以分叉', () => {
    const persisted = [
      user('u1'),
      assistant('a1', [{ type: 'toolCall', id: 'call-1' }]),
      toolResult('t1', 'call-1'),
    ];
    expect(leafInOpenTurn('running', persisted, 't1')).toBe(false);
    expect(leafInOpenTurn('running', persisted, 'a1')).toBe(false);
  });
});

/**
 * pi 1.8 起 SessionManager.open(path) 不带 sessionDir 时，新会话（/new、分叉）落在 cwd 的默认会话
 * 目录，而不是被打开文件所在目录。supervisor 分叉时因此要带上父会话自己的会话目录。
 */
describe('分叉落盘的会话目录', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-fork-dir-'));
  const sessionDir = path.join(root, 'sessions');
  const cwd = path.join(root, 'project');

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const seeded = () => {
    const manager = SessionManager.create(cwd, sessionDir);
    const message: UserMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
      timestamp: 1,
    };
    manager.appendMessage(message);
    const sessionFile = manager.getSessionFile();
    const leaf = manager.getBranch().at(-1);
    if (!sessionFile || !leaf) throw new Error('seed failed');
    return { manager, sessionFile, leafId: leaf.id };
  };

  it('不带 sessionDir 打开：沿用默认会话目录，不是源文件目录', () => {
    const { sessionFile } = seeded();
    const reopened = SessionManager.open(sessionFile);
    expect(reopened.usesDefaultSessionDir()).toBe(true);
    expect(reopened.getCustomSessionDir()).toBeUndefined();
  });

  it('带上父会话的 getCustomSessionDir()：分叉落回源文件所在目录', () => {
    const { manager, sessionFile, leafId } = seeded();
    const reopened = SessionManager.open(sessionFile, manager.getCustomSessionDir());
    expect(reopened.getCustomSessionDir()).toBe(sessionDir);
    const branched = reopened.createBranchedSession(leafId);
    expect(branched).toBeDefined();
    expect(path.dirname(branched as string)).toBe(path.dirname(sessionFile));
  });

  it('末行写到一半时仍能打开，并且能从已完成的叶子分叉', () => {
    const manager = SessionManager.create(cwd, sessionDir);
    manager.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
      timestamp: 1,
    });
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      api: 'openai-completions',
      provider: 'test',
      model: 'test',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 2,
    });
    const sessionFile = manager.getSessionFile();
    const leaf = manager.getBranch().at(-1);
    if (!sessionFile || !leaf) throw new Error('seed failed');
    const completeIds = new Set(manager.getBranch().map((entry) => entry.id));
    appendFileSync(sessionFile, '{"type":"message","id":"half"');

    const reopened = SessionManager.open(sessionFile, manager.getCustomSessionDir());
    expect(reopened.getBranch().map((entry) => entry.id)).toEqual([...completeIds]);
    expect(reopened.getBranch().some((entry) => entry.id === 'half')).toBe(false);

    const branched = branchSessionFromPersistedFile(manager, leaf.id, (file) =>
      SessionManager.open(file, manager.getCustomSessionDir())
    );
    expect(branched.ok).toBe(true);
    if (!branched.ok) return;
    const copy = SessionManager.open(branched.sessionFile);
    expect(copy.getEntry(leaf.id)).toBeDefined();
    expect(copy.getBranch().some((entry) => entry.id === 'half')).toBe(false);
  });
});
