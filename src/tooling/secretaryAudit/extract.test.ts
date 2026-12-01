import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  analyzeUserText,
  discoverConversations,
  extractAll,
  extractTurns,
  forkParentId,
  orderForkParentsFirst,
  parseActiveBranch,
  readTurnsCache,
  writeTurnsCache,
} from './extract';
import { auditDir, turnsCachePath } from './paths';
import type { InboundTurn } from './types';

const FIXTURES = path.join(__dirname, '__fixtures__');

let appData: string;

function sessionPath(name: string): string {
  return path.join(appData, 'agent', 'sessions', name);
}

function setupAppData(): void {
  appData = fs.mkdtempSync(path.join(os.tmpdir(), 'secretary-extract-'));
  fs.mkdirSync(path.join(appData, 'agent', 'sessions'), { recursive: true });
  for (const name of ['main.jsonl', 'gen1.jsonl', 'fork.jsonl', 'empty.jsonl']) {
    fs.copyFileSync(path.join(FIXTURES, name), sessionPath(name));
  }
  const registry = {
    migrationVersion: 1,
    projects: [
      {
        projectId: 'p-def',
        canonicalPath: path.join(appData, 'secretary', 'workspace'),
        kind: 'secretary',
      },
      {
        projectId: 'p-mem',
        canonicalPath: path.join(appData, 'secretary', 'members', 's-0000beef', 'workspace'),
        kind: 'secretary',
      },
      { projectId: 'p-other', canonicalPath: path.join(appData, 'elsewhere'), kind: 'project' },
    ],
    conversations: [
      // 分叉会话排在原会话之前（registry 真实格式：forkedFrom 是对象）：仍应把分叉里的那份标成重复
      {
        conversationId: 'conv-fork',
        projectId: 'p-def',
        sessionFile: sessionPath('fork.jsonl'),
        forkedFrom: { conversationId: 'conv-main', entryId: 'a1' },
      },
      {
        conversationId: 'conv-main',
        projectId: 'p-def',
        previousSessionFiles: [sessionPath('gone.jsonl'), sessionPath('main.jsonl')],
        sessionFile: sessionPath('gen1.jsonl'),
      },
      { conversationId: 'conv-empty', projectId: 'p-mem', sessionFile: sessionPath('empty.jsonl') },
      { conversationId: 'conv-none', projectId: 'p-mem' },
      {
        conversationId: 'conv-other',
        projectId: 'p-other',
        sessionFile: sessionPath('main.jsonl'),
      },
      'not-an-object',
    ],
  };
  fs.writeFileSync(path.join(appData, 'agent', 'source-registry.json'), JSON.stringify(registry));
}

beforeEach(setupAppData);
afterEach(() => {
  fs.rmSync(appData, { recursive: true, force: true });
  delete process.env.ENSO_SECRETARY_AUDIT_DIR;
});

function byText(turns: InboundTurn[], fragment: string): InboundTurn[] {
  return turns.filter((turn) => turn.rawText.includes(fragment));
}

describe('discoverConversations', () => {
  it('只取秘书项目的会话，按代排序并跳过缺失文件和无文件会话', () => {
    const { conversations, stats } = discoverConversations(appData);
    expect(conversations.map((conv) => conv.conversationId)).toEqual([
      'conv-fork',
      'conv-main',
      'conv-empty',
    ]);
    const main = conversations.find((conv) => conv.conversationId === 'conv-main');
    expect(main?.member).toBe('default');
    expect(main?.files).toEqual([
      { generation: 1, path: sessionPath('main.jsonl') },
      { generation: 2, path: sessionPath('gen1.jsonl') },
    ]);
    expect(conversations.find((conv) => conv.conversationId === 'conv-empty')?.member).toBe(
      's-0000beef'
    );
    expect(stats).toMatchObject({
      secretaryProjects: 2,
      conversations: 4,
      files: 4,
      missingFiles: 1,
      noSessionFile: 1,
    });
  });

  it('registry 缺失或损坏时返回空结果并记录错误，不抛出', () => {
    fs.writeFileSync(path.join(appData, 'agent', 'source-registry.json'), '{broken');
    const { conversations, stats } = discoverConversations(appData);
    expect(conversations).toEqual([]);
    expect(stats.errors).toHaveLength(1);
  });
});

describe('parseActiveBranch', () => {
  it('空文件返回空分支', () => {
    expect(parseActiveBranch('')).toEqual({ entries: [], badLines: 0 });
  });

  it('跳过损坏行与非对象行，只保留从最后一条回溯的活跃分支', () => {
    const branch = parseActiveBranch(fs.readFileSync(sessionPath('main.jsonl'), 'utf8'));
    expect(branch.badLines).toBe(2);
    expect(branch.entries.map((entry) => entry.id)).toEqual([
      'h0',
      'u1',
      'a1',
      't1',
      'a2',
      'u3',
      'a3',
      't3',
      'rw',
    ]);
  });

  it('parentId 成环时停止，缺 id 的行不进分支', () => {
    const text = [
      JSON.stringify({ type: 'message', note: 'no id' }),
      JSON.stringify({ id: 'x', parentId: 'y' }),
      JSON.stringify({ id: 'y', parentId: 'x' }),
    ].join('\n');
    expect(parseActiveBranch(text).entries.map((entry) => entry.id)).toEqual(['x', 'y']);
  });

  it('整份文件都没有 id 时按原顺序返回', () => {
    const text = `${JSON.stringify({ a: 1 })}\n\n${JSON.stringify({ a: 2 })}\n`;
    expect(parseActiveBranch(text).entries).toEqual([{ a: 1 }, { a: 2 }]);
  });
});

describe('extractTurns', () => {
  const ctx = { member: 'default', conversationId: 'c', generation: 0, sessionFile: 'f' };

  it('用户回合：步骤配对工具结果、累加用量、取最后一段文本为最终回复', () => {
    const { entries } = parseActiveBranch(fs.readFileSync(sessionPath('main.jsonl'), 'utf8'));
    const [typed, system] = extractTurns(entries, ctx);
    expect(typed).toMatchObject({
      key: 'default:c:u1',
      origin: 'typed',
      role: null,
      reaction: 'speak',
      silence: false,
      finalText: '合成构建已完成。',
      durationMs: 5000,
      model: 'fake-model',
      events: [],
    });
    expect(typed?.usage).toEqual({
      input: 200,
      output: 40,
      cacheRead: 100,
      cacheWrite: 20,
      cost: 0.03,
      calls: 2,
    });
    expect(typed?.steps.map((step) => step.type)).toEqual(['text', 'tool', 'text']);
    const tool = typed?.steps[1];
    expect(tool?.type === 'tool' && tool.call).toMatchObject({
      name: 'session_list',
      args: { limit: 5 },
      resultText: '没有运行中的会话',
      isError: false,
    });
    expect(tool?.type === 'tool' && tool.call.requestKey).toMatch(/^session_list:[0-9a-f]{16}$/);

    expect(system?.origin).toBe('system');
    expect(system?.reaction).toBe('silence');
    expect(system?.events.map((event) => [event.kind, event.session, event.hostVerified])).toEqual([
      ['goal-complete', 'fake-sess-1', true],
      ['needs-user', 'fake-sess-3', false],
    ]);
    expect(system?.events[0]?.body).toContain('这一行在不可信正文里');
  });

  it('只有插件消息的回合：GitHub 拆条细分 kind，Telegram owner 归 plugin-owner，旧静默标记算静默', () => {
    const { entries } = parseActiveBranch(fs.readFileSync(sessionPath('gen1.jsonl'), 'utf8'));
    const turns = extractTurns(entries, ctx);
    expect(turns).toHaveLength(2);
    const [github, telegram] = turns;
    expect(github).toMatchObject({
      origin: 'plugin-system',
      role: 'external',
      pluginId: 'enso.github',
      reaction: 'silence',
      silence: true,
      finalText: '',
    });
    expect(github?.events.map((event) => event.kind)).toEqual([
      'pr_ready',
      'ci_failed',
      'mention',
      'poll-failed',
    ]);
    expect(telegram).toMatchObject({
      origin: 'plugin-owner',
      role: 'owner',
      pluginId: 'enso.telegram',
      reaction: 'speak',
    });
    expect(telegram?.events).toMatchObject([
      { tag: 'plugin', kind: 'telegram', head: '[Telegram 消息，来自 合成用户]' },
    ]);
    // secretary-brief 不是入站，也不打断上一回合
    expect(telegram?.durationMs).toBe(3000);
  });

  it('工具失败与 tools-only 反应', () => {
    const { entries } = parseActiveBranch(fs.readFileSync(sessionPath('fork.jsonl'), 'utf8'));
    const last = extractTurns(entries, ctx).at(-1);
    expect(last).toMatchObject({ origin: 'channel-user', reaction: 'tools-only' });
    expect(last?.steps[0]?.type === 'tool' && last.steps[0].call).toMatchObject({
      isError: true,
      requestKey: null,
    });
  });
});

describe('analyzeUserText', () => {
  it('纯注入块是 system，夹带手打字是 typed，其他注入归 user-other', () => {
    expect(analyzeUserText('<secretary-flush>\n换代\n</secretary-flush>')).toMatchObject({
      origin: 'system',
      events: [{ tag: 'secretary-flush', kind: 'flush' }],
    });
    expect(
      analyzeUserText('<secretary-todo>\n- [todo todoId=t-1] 合成待办\n</secretary-todo>')
    ).toMatchObject({
      origin: 'system',
      events: [{ tag: 'secretary-todo', kind: 'todo', head: '合成待办' }],
    });
    expect(
      analyzeUserText(
        '看一下\n<session-updates>\n- [failed session:s1] 合成失败\n</session-updates>'
      ).origin
    ).toBe('typed');
    expect(analyzeUserText('<agent-notification>\n合成通知\n</agent-notification>').origin).toBe(
      'user-other'
    );
    expect(analyzeUserText('').origin).toBe('typed');
  });

  it('quote/skill/unattended 等注入块外有手打正文判 typed，纯注入块才是 user-other', () => {
    expect(analyzeUserText('<quote>合成引用</quote> 好').origin).toBe('typed');
    expect(analyzeUserText('<quote>\n合成引用\n</quote>\n做').origin).toBe('typed');
    expect(
      analyzeUserText('<skill name="loop" location="/tmp/x">\n合成技能\n</skill>\n\n合成要求')
        .origin
    ).toBe('typed');
    expect(
      analyzeUserText('<unattended>\n合成\n</unattended>\n\n<quote>引用</quote>\n去做吧').origin
    ).toBe('typed');
    expect(
      analyzeUserText('<goal-continuation>\n合成目标\n</goal-continuation>\n\n继续').origin
    ).toBe('typed');
    // 反例：只有注入块
    expect(analyzeUserText('<quote>\n合成引用\n</quote>\n').origin).toBe('user-other');
    expect(
      analyzeUserText('<skill name="x">合成</skill>\n<unattended>合成</unattended>').origin
    ).toBe('user-other');
    expect(analyzeUserText('<goal-continuation>\n合成目标\n</goal-continuation>').origin).toBe(
      'user-other'
    );
    // 截断没闭合的注入块分不清手打部分，保守归 user-other
    expect(analyzeUserText('<quote>\n合成引用没闭合 好').origin).toBe('user-other');
    // 渠道前缀在注入块之后也认
    expect(analyzeUserText('<quote>引用</quote>\n[来自 合成渠道] 好').origin).toBe('channel-user');
  });
});

describe('silence 与 reaction（宿主口径）', () => {
  const ctx = { member: 'default', conversationId: 'c', generation: 0, sessionFile: 'f' };
  let seq = 0;
  const user = (text: string) => ({
    type: 'message',
    id: `e${++seq}`,
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1000 },
  });
  const plugin = (text: string, role: string) => ({
    type: 'custom_message',
    id: `e${++seq}`,
    customType: 'enso-plugin-message',
    content: text,
    details: { pluginId: 'enso.telegram', role },
    timestamp: 1000,
  });
  const assistant = (text: string, silenceTool: boolean) => ({
    type: 'message',
    id: `e${++seq}`,
    message: {
      role: 'assistant',
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...(silenceTool
          ? [{ type: 'toolCall', id: `c${seq}`, name: 'silence_turn', arguments: {} }]
          : []),
      ],
      timestamp: 2000,
    },
  });
  const updates = '<session-updates>\n- [goal-complete session:s1] 合成完成\n</session-updates>';

  it('用户手打的回合调了 silence_turn：silence=true，但用户看得到正文 → speak', () => {
    const [turn] = extractTurns([user('合并部署'), assistant('已启动，盯着。', true)], ctx);
    expect(turn).toMatchObject({ origin: 'typed', silence: true, reaction: 'speak' });
  });

  it('渠道用户与 quote+手打 的回合同样不被静默', () => {
    const [channel] = extractTurns([user('[来自 合成渠道] 在吗'), assistant('在。', true)], ctx);
    expect(channel).toMatchObject({ origin: 'channel-user', silence: true, reaction: 'speak' });
    const [quoted] = extractTurns([user('<quote>引用</quote>\n做'), assistant('好。', true)], ctx);
    expect(quoted).toMatchObject({ origin: 'typed', silence: true, reaction: 'speak' });
  });

  it('手打回合只调 silence_turn 没正文：宿主不静默，记 tools-only', () => {
    const [turn] = extractTurns([user('合成'), assistant('', true)], ctx);
    expect(turn).toMatchObject({ silence: true, reaction: 'tools-only' });
  });

  it('系统回传调 silence_turn 或只回静默标记 → silence', () => {
    const [a, b] = extractTurns(
      [
        user(updates),
        assistant('看过了', true),
        user(updates),
        assistant('<secretary-silent/>', false),
      ],
      ctx
    );
    expect(a).toMatchObject({ origin: 'system', silence: true, reaction: 'silence' });
    expect(b).toMatchObject({
      origin: 'system',
      silence: true,
      reaction: 'silence',
      finalText: '',
    });
  });

  it('系统回传夹带手打字时静默请求不生效', () => {
    const [turn] = extractTurns([user(`看一下\n${updates}`), assistant('好的', true)], ctx);
    expect(turn).toMatchObject({ origin: 'typed', silence: true, reaction: 'speak' });
  });

  it('插件投递（owner 与 external）调 silence_turn：宿主不通知 → silence', () => {
    const [owner, external] = extractTurns(
      [
        plugin('合成消息', 'owner'),
        assistant('收到', true),
        plugin('合成群聊', 'external'),
        assistant('', true),
      ],
      ctx
    );
    expect(owner).toMatchObject({ origin: 'plugin-owner', silence: true, reaction: 'silence' });
    expect(external).toMatchObject({ origin: 'plugin-system', silence: true, reaction: 'silence' });
  });

  it('没请求静默时 silence=false', () => {
    const [turn] = extractTurns([user(updates), assistant('合成汇报', false)], ctx);
    expect(turn).toMatchObject({ silence: false, reaction: 'speak' });
  });
});

describe('分叉排序', () => {
  it('forkedFrom 兼容对象与字符串', () => {
    expect(forkParentId({ conversationId: 'a', entryId: 'x' })).toBe('a');
    expect(forkParentId('a')).toBe('a');
    expect(forkParentId({ entryId: 'x' })).toBeNull();
    expect(forkParentId(undefined)).toBeNull();
  });

  it('原会话排前，分叉的分叉更靠后，与 registry 顺序无关；成环不死循环', () => {
    const ordered = orderForkParentsFirst([
      { conversationId: 'fork2', forkedFrom: 'fork1' },
      { conversationId: 'fork1', forkedFrom: 'orig' },
      { conversationId: 'orig', forkedFrom: null },
      { conversationId: 'loopA', forkedFrom: 'loopB' },
      { conversationId: 'loopB', forkedFrom: 'loopA' },
    ]);
    expect(ordered.map((conv) => conv.conversationId).slice(0, 3)).toEqual([
      'orig',
      'fork1',
      'fork2',
    ]);
    expect(ordered).toHaveLength(5);
  });
});

describe('extractAll + 缓存', () => {
  it('多代文件、分叉重复、空文件一起抽取并统计', () => {
    const { turns, stats } = extractAll(appData);
    expect(stats).toMatchObject({
      inboundTurns: 6,
      forkDuplicates: 1,
      uniqueTurns: 5,
      badLines: 2,
      unreadableFiles: 0,
    });
    const copies = byText(turns, '帮我看看合成构建怎么样了');
    expect(copies.map((turn) => [turn.conversationId, turn.forkDuplicate])).toEqual([
      ['conv-main', false],
      ['conv-fork', true],
    ]);
    expect(stats.byMember).toEqual({ default: 5 });
    expect(stats.byOrigin).toEqual({
      typed: 1,
      system: 1,
      'plugin-system': 1,
      'plugin-owner': 1,
      'channel-user': 1,
    });
    expect(byText(turns, 'GitHub 动态')[0]?.generation).toBe(2);
    expect(new Set(turns.map((turn) => turn.key)).size).toBe(turns.length);
  });

  it('单个会话文件读取失败不阻断整体', () => {
    fs.rmSync(sessionPath('gen1.jsonl'));
    fs.mkdirSync(sessionPath('gen1.jsonl'));
    const { turns, stats } = extractAll(appData);
    expect(stats.unreadableFiles).toBe(1);
    expect(turns.length).toBe(4);
  });

  it('缓存写入 AUDIT/data/turns.jsonl 后原样读回，损坏行跳过', () => {
    process.env.ENSO_SECRETARY_AUDIT_DIR = path.join(appData, 'audit');
    expect(auditDir()).toBe(path.join(appData, 'audit'));
    const { turns } = extractAll(appData);
    const file = writeTurnsCache(turns);
    expect(file).toBe(path.join(appData, 'audit', 'data', 'turns.jsonl'));
    fs.appendFileSync(turnsCachePath(), '{bad\n');
    expect(readTurnsCache()).toEqual(turns);
  });

  it('空缓存与缺失缓存', () => {
    const file = path.join(appData, 'audit', 'empty.jsonl');
    writeTurnsCache([], file);
    expect(readTurnsCache(file)).toEqual([]);
    expect(() => readTurnsCache(path.join(appData, 'nope.jsonl'))).toThrow(/extract/);
  });
});
