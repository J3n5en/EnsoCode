import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeConversationSessionFiles } from '../sessionFileCleanup';
import { sanitizeConversationText } from './archiveFile';
import { yearArchiveCacheFile } from './archiveFileCache';
import {
  longestSessions,
  readAroundMoment,
  sampleUserMessages,
  scanYearSessionArchive,
} from './sessionArchive';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function sessionsDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-yir-test-'));
  tempDirs.push(root);
  const dir = path.join(root, 'sessions');
  mkdirSync(dir);
  return dir;
}

const at = (minute: number) => new Date(2026, 9, 18, 10, minute).getTime();

function writeSession(
  dir: string,
  name: string,
  userTexts: string[],
  cwd = '/Users/dev/enso-code'
): string {
  const file = path.join(dir, `${name}.jsonl`);
  const lines = [
    { type: 'session', id: name, cwd },
    ...userTexts.flatMap((content, i) => [
      { type: 'message', message: { role: 'user', timestamp: at(i * 2), content } },
      {
        type: 'message',
        message: { role: 'assistant', timestamp: at(i * 2 + 1), content: 'assistant reply' },
      },
    ]),
  ];
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'), 'utf8');
  return file;
}

describe('sanitizeConversationText', () => {
  it('strips fenced code blocks and redacts API keys', () => {
    const input =
      '帮我看下这段代码\n```ts\nconst x = 1;\n```\n我的 key 是 sk-ant-api03-1234567890abcdef1234567890abcdef';
    const cleaned = sanitizeConversationText(input, 300);
    expect(cleaned).not.toContain('const x = 1');
    expect(cleaned).not.toContain('sk-ant-api03-1234567890');
    expect(cleaned).toContain('[code]');
  });

  it.each([
    ['a fence that was never closed', '看下这段\n```ts\nsecretCall()'],
    ['a longer fence around a shorter one', '看下这段\n````md\n```ts\nsecretCall()\n```\n````'],
  ])('leaves no code behind: %s', (_name, input) => {
    const cleaned = sanitizeConversationText(input, 300);
    expect(cleaned).toContain('看下这段');
    expect(cleaned).not.toContain('secretCall');
  });
});

describe('scanYearSessionArchive and read-only archivist tools', () => {
  it('scans year sessions, extracts phrases/tools, and reads sanitized highlights', async () => {
    const dir = sessionsDir();

    const lines = [
      JSON.stringify({ type: 'session', id: 'sess-1', cwd: '/Users/dev/enso-code' }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'user',
          timestamp: new Date(2026, 9, 18, 23, 15).getTime(),
          content: '帮我看下这个拖拽问题',
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          timestamp: new Date(2026, 9, 18, 23, 20).getTime(),
          content: [
            { type: 'toolCall', name: 'bash' },
            { type: 'text', text: '已经修复了碰撞检测。\n```ts\nsecret()\n```' },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'user',
          timestamp: new Date(2026, 9, 18, 23, 25).getTime(),
          content: '帮我看下测试过了吗？漂亮！',
        },
      }),
    ].join('\n');

    writeFileSync(path.join(dir, 'sess-1.jsonl'), lines, 'utf8');

    const archive = await scanYearSessionArchive(dir, 2026);
    expect(archive.sessions).toHaveLength(1);
    expect(archive.extras.topTools).toEqual([{ name: 'bash', count: 1 }]);
    expect(archive.extras.firstMessage?.project).toBe('enso-code');

    expect(longestSessions(archive, 5, true)).toHaveLength(1);
    expect(longestSessions(archive, 5, false)[0]).not.toHaveProperty('opening');

    const around = await readAroundMoment(archive, 'sess-1', 0, 1200);
    expect(around.some((h) => h.text.includes('secret()'))).toBe(false);
    expect(around.some((h) => h.text.includes('已经修复了碰撞检测'))).toBe(true);
    expect(await readAroundMoment(archive, 'gone', 0, 1200)).toEqual([]);

    expect(sampleUserMessages(archive).lateNight.length).toBeGreaterThan(0);
  });
});

describe('only what the user typed counts as their words', () => {
  it('drops injected notices and keeps the text typed after them', async () => {
    const dir = sessionsDir();
    writeSession(dir, 'mine', [
      '<agent-notification>\nCI passed\n</agent-notification>',
      '<session-updates>\n- done\n</session-updates>',
      '[来自 Telegram 私聊 chatId=1 senderId=2 @x · 10:48] 别人的话',
      '[2026/12/16 19:31] Kathy: 粘贴来的聊天记录',
      '<workspace-branch-changed>\nnow on main\n</workspace-branch-changed>\n\n先别合并，再看一眼',
      '[Image #2] 标题被挡住了',
      '[Image: original 3024x1964, displayed at 2000x1299]',
    ]);
    const archive = await scanYearSessionArchive(dir, 2026);
    expect(archive.utterances.map((u) => u.text)).toEqual(['先别合并，再看一眼', '标题被挡住了']);
    expect(archive.sessions[0]?.userMessages).toBe(2);
  });

  it('ignores whole sessions started by an agent, a group chat or the secretary', async () => {
    const dir = sessionsDir();
    writeSession(dir, 'child', ['<role>\nYou are a scout\n</role>\n\n查一下入口', '继续查别的']);
    writeSession(dir, 'group', [
      '<group-info>\n群\n</group-info>\n<group-message from="A">hi</group-message>',
    ]);
    writeSession(dir, 'enso-p__cw-1', ['coworker task']);
    writeSession(dir, 'dispatched', ['请完成下面的开发任务']);
    const archive = await scanYearSessionArchive(
      dir,
      2026,
      undefined,
      new Set(['dispatched.jsonl'])
    );
    expect(archive.sessions).toHaveLength(4);
    expect(archive.utterances).toEqual([]);
    expect(archive.extras.firstMessage).toBeNull();

    const around = await readAroundMoment(archive, 'dispatched', 0, 1800);
    expect(around.map((h) => h.role)).toEqual(['assistant']);
  });
});

describe('text the host put in front of the user’s words', () => {
  it.each([
    ['one long skill', [25_000]],
    ['several skills that are long together', [12_000, 12_000]],
  ])('never quotes the skill body: %s', async (_name, sizes) => {
    const dir = sessionsDir();
    const skills = sizes.map(
      (size, i) =>
        `<skill name="s${i}" location="/Users/dev/s${i}/SKILL.md">\n${'技能正文 '.repeat(size / 5)}\n</skill>`
    );
    writeSession(dir, 'a', [`${skills.join('\n\n')}\n\n先跑一遍测试`]);
    const archive = await scanYearSessionArchive(dir, 2026);
    expect(archive.utterances.map((u) => u.text)).toEqual(['先跑一遍测试']);
  });

  it('keeps a message in which the user merely mentions such a tag', async () => {
    const dir = sessionsDir();
    writeSession(dir, 'a', ['<quote> 标签没渲染出来']);
    const archive = await scanYearSessionArchive(dir, 2026);
    expect(archive.utterances.map((u) => u.text)).toEqual(['<quote> 标签没渲染出来']);
  });
});

describe('a subagent forked from the user’s conversation', () => {
  it('is not the user’s session, and its task is not something the user said', async () => {
    const dir = sessionsDir();
    const message = (minute: number, role: string, content: string) => ({
      type: 'message',
      message: { role, timestamp: at(minute), content },
    });
    const parent = [message(0, 'user', '修一下登录'), message(1, 'assistant', '好')];
    const write = (name: string, lines: object[]) =>
      writeFileSync(
        path.join(dir, `${name}.jsonl`),
        [{ type: 'session', id: name, cwd: '/x/repo' }, ...lines]
          .map((line) => JSON.stringify(line))
          .join('\n')
      );
    // 文件名排在父会话前面，也不能把父会话的话算到它头上
    write('a-child', [
      ...parent,
      { type: 'custom', customType: 'enso-fork-prefix', data: { count: 2 } },
      message(
        2,
        'user',
        '<role>\nscout\n</role>\n\n<fork_context>\ncopied\n</fork_context>\n\n模型写的任务'
      ),
      message(3, 'assistant', 'done'),
      message(4, 'user', '主代理追加的任务'),
    ]);
    write('b-parent', parent);

    const archive = await scanYearSessionArchive(dir, 2026);
    expect(archive.utterances.map((u) => [u.sessionId, u.text])).toEqual([
      ['b-parent', '修一下登录'],
    ]);
    expect(archive.extras.ownSessions?.map((s) => s.sessionId)).toEqual(['b-parent']);
    expect(archive.extras.scannedSessionIds).toContain('a-child');
  });
});

describe('per-file archive cache', () => {
  it('reuses unchanged files, picks up changes, and forgets deleted sessions', async () => {
    const dir = sessionsDir();
    const file = writeSession(dir, 'a', ['第一句话在这里']);
    const first = await scanYearSessionArchive(dir, 2026);
    const cache = yearArchiveCacheFile(dir, file);
    const written = statSync(cache).mtimeMs;

    expect(await scanYearSessionArchive(dir, 2026)).toEqual(first);
    expect(statSync(cache).mtimeMs).toBe(written);

    writeSession(dir, 'a', ['第一句话在这里', '后来又补了一句']);
    expect((await scanYearSessionArchive(dir, 2026)).utterances).toHaveLength(2);

    writeFileSync(cache, '{broken', 'utf8');
    expect((await scanYearSessionArchive(dir, 2026)).utterances).toHaveLength(2);

    removeConversationSessionFiles({
      sessionDir: dir,
      conversationId: 'a',
      sessionFile: file,
      systemTemp: path.dirname(dir),
    });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(cache)).toBe(false);
  });

  it('returns an empty archive for a missing directory or an empty file', async () => {
    expect((await scanYearSessionArchive('/nonexistent/sessions', 2026)).sessions).toEqual([]);
    const dir = sessionsDir();
    writeFileSync(path.join(dir, 'empty.jsonl'), '', 'utf8');
    expect((await scanYearSessionArchive(dir, 2026)).sessions).toEqual([]);
  });
});

describe('prompt samples', () => {
  it('shows something the user said, not a pasted log', async () => {
    const dir = sessionsDir();
    const early = ['先看看登录逻辑', '嗯', '好', '继续'];
    const late = [
      '再帮我改得明显一些',
      '4|pick | [bot err] Error: 数量不符',
      'https://a.com/b 看这个链接',
    ];
    writeSession(dir, 'a', [...early, ...late, ...early.slice(1), ...late]);
    const evolution = (await scanYearSessionArchive(dir, 2026)).extras.promptEvolution;
    expect(evolution).toMatchObject({
      earlySample: '先看看登录逻辑',
      lateSample: '再帮我改得明显一些',
    });
  });
});

describe('messages that reach several session files', () => {
  it('counts a group message once, however many members received it', async () => {
    const dir = sessionsDir();
    const human = (seq: number, text: string) =>
      `<group-message from="用户" role="人类" seq="${seq}">${text}</group-message>`;
    const info = '<group-info>\n你在群聊中\n</group-info>\n';
    writeSession(dir, 'm1', [`${info}${human(1, '先看 a &amp; b')}`, human(3, '好')]);
    writeSession(dir, 'm2', [
      `${info}${human(1, '先看 a &amp; b')}\n<group-message from="Jason" role="工程师" seq="2">成员的话</group-message>`,
    ]);
    const archive = await scanYearSessionArchive(dir, 2026);
    expect(archive.utterances.map((u) => u.text)).toEqual(['先看 a & b', '好']);
    expect(archive.extras.ownSessions?.map((s) => s.sentAt.length)).toEqual([2]);
  });

  it('counts messages copied into a forked session once', async () => {
    const dir = sessionsDir();
    writeSession(dir, 'a', ['第一句话在这里', '第二句']);
    writeSession(dir, 'b-fork', ['第一句话在这里', '第二句', '分叉后说的']);
    const archive = await scanYearSessionArchive(dir, 2026);
    expect(archive.utterances.map((u) => u.text)).toEqual([
      '第一句话在这里',
      '第二句',
      '分叉后说的',
    ]);
  });
});

describe('work set off by a message', () => {
  const toolTurn = (minute: number, count: number) => ({
    type: 'message',
    message: {
      role: 'assistant',
      timestamp: at(minute),
      content: Array.from({ length: count }, () => ({ type: 'toolCall', name: 'bash' })),
    },
  });
  const user = (minute: number, content: string) => ({
    type: 'message',
    message: { role: 'user', timestamp: at(minute), content },
  });

  it('credits tool calls to the user’s message, not to later notices, and reads around it', async () => {
    const dir = sessionsDir();
    const lines = [
      { type: 'session', id: 'a', cwd: '/x/repo' },
      ...Array.from({ length: 20 }, (_, i) => user(i, `前面的话 ${i}`)),
      user(30, '看看日志'),
      toolTurn(31, 3),
      toolTurn(32, 2),
      user(33, '<agent-notification>\ndone\n</agent-notification>'),
      toolTurn(34, 50),
      user(40, '漂亮'),
    ];
    writeFileSync(path.join(dir, 'a.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
    const archive = await scanYearSessionArchive(dir, 2026);
    expect(archive.utterances.find((u) => u.text === '看看日志')?.toolCalls).toBe(5);

    const around = await readAroundMoment(archive, 'a', at(30), 1800);
    expect(around.map((h) => h.text)).toEqual(['前面的话 18', '前面的话 19', '看看日志', '漂亮']);
  });
});
